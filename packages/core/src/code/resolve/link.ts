import type { CodeRef, Import, ImportedName } from '../model.js';
import { errorMessage, unlink, withoutLinkFailure, type ParsedFile } from '../parse.js';
import { nameOnly, resolveCalls } from './calls.js';
import type { Resolver } from './resolver.js';
import { createTracer, submoduleIn, type Tracer } from './trace.js';

const allPaths = (files: readonly ParsedFile[]): Set<string> => new Set(files.map((f) => f.file.path));

/** A file's imports and references resolved against the snapshot; throws whatever the resolver throws. */
function resolveFileImports(parsed: ParsedFile, resolver: Resolver): ParsedFile {
  const context = { sysPathEdited: parsed.sysPathEdited ?? false };
  return {
    ...parsed,
    refs: parsed.refs.map((stated): CodeRef => {
      const ref: CodeRef = { ...stated, ...resolver.ref(stated) };
      if (ref.status !== 'resolved') delete ref.resolved;
      return ref;
    }),
    imports: parsed.imports.map((stated): Import => {
      const resolution = resolver.resolve(parsed.file.path, stated.anchored ?? stated.spec, stated.kind, context);
      const imp: Import = { ...stated, ...resolution };
      if (imp.status !== 'resolved') delete imp.resolved;
      if (resolution.packageFolder === undefined) delete imp.packageFolder;
      if (imp.names) {
        imp.names = imp.names.map((name) => {
          const fresh = { ...name };
          delete fresh.definedIn;
          return fresh;
        });
      }
      return imp;
    }),
  };
}

/** A file's imports and references with their current resolution and no evidence from an earlier link pass. */
function withResolvedImports(parsed: ParsedFile, resolver: Resolver): ParsedFile {
  // A failure from an earlier link pass is this pass's to prove again; a parse failure stays.
  const clean = withoutLinkFailure(parsed);
  try {
    return resolveFileImports(clean, resolver);
  } catch (error) {
    // Containment (COD-59): a throw leaves the file's imports and references unlinked, so no stale resolution survives.
    return { ...clean, ...unlink(clean), failed: { stage: 'link', message: errorMessage(error) } };
  }
}

/** Resolves import and reference paths in `only` (all files by default) without parsing; the next pass proves `definedIn`. */
export function resolveImports(files: readonly ParsedFile[], resolver: Resolver, only?: ReadonlySet<string>): ParsedFile[] {
  const paths = only ?? allPaths(files);
  return files.map((f) => (paths.has(f.file.path) ? withResolvedImports(f, resolver) : f));
}

function withDefinitions(imp: Import, trace: Tracer, files: ReadonlyMap<string, ParsedFile>): Import {
  if (!imp.names) return imp;
  const names = imp.names.map((stated): ImportedName => {
    const name = { ...stated };
    delete name.definedIn;
    // `from nspkg import mod` on a namespace package: the import has no file, but `mod` is a module in its folder.
    if (imp.packageFolder !== undefined && name.imported !== '*') {
      const file = submoduleIn(files, imp.packageFolder, name.imported);
      return file ? { ...name, definedIn: file } : name;
    }
    if (imp.status !== 'resolved' || !imp.resolved || name.local === '*') return name;
    const found = name.imported === '*' ? { file: imp.resolved, binding: '*' } : trace(imp.resolved, name.imported);
    return typeof found === 'object' ? { ...name, definedIn: found.file } : name;
  });
  return { ...imp, names };
}

export interface LinkPass {
  /** Files whose imported names get a fresh `definedIn`. */
  definitions?: ReadonlySet<string>;
  /** Files whose calls get a fresh target. */
  calls?: ReadonlySet<string>;
}

/**
 * Adds `definedIn` and call targets to files whose imports were just resolved. One export tracer serves the whole pass,
 * so a barrel is followed once no matter how many names point through it. Calls see the names the pass just proved,
 * which is how a call through a barrel or a submodule finds its target in the same pass.
 */
export function linkResolved(files: readonly ParsedFile[], pass: LinkPass): ParsedFile[] {
  const map = new Map(files.map((f) => [f.file.path, f]));
  const trace = createTracer(map);
  const after = new Map(map);
  for (const path of pass.definitions ?? []) {
    const parsed = map.get(path);
    if (!parsed) continue;
    try {
      after.set(path, { ...parsed, imports: parsed.imports.map((imp) => withDefinitions(imp, trace, map)) });
    } catch (error) {
      // Containment (COD-59): a failure unlinks the file at once, so later traces this pass cannot follow its imports.
      const failed = { ...parsed, ...unlink(parsed), failed: { stage: 'link' as const, message: errorMessage(error) } };
      map.set(path, failed);
      after.set(path, failed);
    }
  }
  for (const [path, resolved] of resolveCalls(after, pass.calls ?? new Set(), trace)) {
    const parsed = after.get(path);
    if (parsed) after.set(path, { ...parsed, ...resolved });
  }
  // Containment (COD-59): a file that failed anywhere in this pass is unproven, so it is unlinked and names its calls only.
  for (const [path, parsed] of after) if (parsed.failed?.stage === 'link') after.set(path, { ...parsed, ...unlink(parsed), calls: parsed.calls.map(nameOnly) });
  return files.map((f) => after.get(f.file.path)!);
}

/**
 * Resolves every file's imports with `resolver`, then follows each imported name through re-exports to the file
 * that defines it. Files not passed in count as unparsed: names reaching them get no `definedIn`.
 */
export function linkImports(files: readonly ParsedFile[], resolver: Resolver): ParsedFile[] {
  const resolved = resolveImports(files, resolver);
  return linkResolved(resolved, { definitions: allPaths(resolved) });
}

/** Imports and calls of every file, linked against the full set. */
export function linkCode(files: readonly ParsedFile[], resolver: Resolver): ParsedFile[] {
  const resolved = resolveImports(files, resolver);
  const paths = allPaths(resolved);
  return linkResolved(resolved, { definitions: paths, calls: paths });
}
