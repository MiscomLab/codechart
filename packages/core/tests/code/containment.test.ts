import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallRef, Import } from '../../src/code/model.js';
import { openCodeIndex, type CodeIndex } from '../../src/code/code-index.js';
import { parseCode, type ParsedFile } from '../../src/code/parse.js';
import { parseRepo } from '../../src/code/repo.js';
import { linkCode, linkResolved, resolveImports } from '../../src/code/resolve/link.js';
import { createResolver, type Resolver } from '../../src/code/resolve/resolver.js';

/**
 * COD-59 containment: a file that throws while parsing or linking is skipped and reported, while the rest of the index
 * survives. The failure shape is `ParsedFile.failed` (a COD-59 field, not declared on main): the file stays listed
 * with its info and an empty body for a parse failure, or with its symbols and name-only calls for a link failure.
 */

/** `failed` is new in COD-59; the tests compile against main, which does not declare it yet. */
type FailedFile = ParsedFile & { failed?: { stage: 'parse' | 'link'; message: string } };

const failedOf = (parsed: ParsedFile | undefined): { stage: 'parse' | 'link'; message: string } | undefined => (parsed as FailedFile | undefined)?.failed;

const boom = vi.hoisted(() => ({ path: 'boom.ts' }));

// Deterministic parse failure: one path throws from parseCode, the containment wrapper must turn it into a failed entry.
vi.mock('../../src/code/parse.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/code/parse.js')>();
  const parseCode: typeof actual.parseCode = async (path, text, lastGood, options) => {
    if (path === boom.path) throw new RangeError(`mock parse failure for ${path}`);
    return actual.parseCode(path, text, lastGood, options);
  };
  return { ...actual, parseCode };
});

// Deterministic link failure: the tracer throws while following src/b.ts, which is exactly the link stage's work.
const tracer = vi.hoisted(() => ({ file: 'src/b.ts', brokenHash: '' }));
vi.mock('../../src/code/resolve/trace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/code/resolve/trace.js')>();
  const createTracer: typeof actual.createTracer = (files) => {
    const inner = actual.createTracer(files);
    return (file, name) => {
      if (file === tracer.file && files.get(file)?.file.hash === tracer.brokenHash) throw new Error(`tracer refuses ${file}`);
      return inner(file, name);
    };
  };
  return { ...actual, createTracer };
});

// A resolver that can be told to refuse one import: the link pass must unlink that file, not keep its last resolution.
const refuse = vi.hoisted(() => ({ from: '', spec: '' }));
vi.mock('../../src/code/resolve/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/code/resolve/resolver.js')>();
  const createResolver: typeof actual.createResolver = (files, read, probes) => {
    const inner = actual.createResolver(files, read, probes);
    return {
      resolve: (from, spec, kind, context) => {
        if (from === refuse.from && spec === refuse.spec) throw new Error(`resolver refuses ${spec} from ${from}`);
        return inner.resolve(from, spec, kind, context);
      },
      ref: (ref) => inner.ref(ref),
    };
  };
  return { ...actual, createResolver };
});

const DEEP = `x = ${'['.repeat(200_000)}${']'.repeat(200_000)}\n`;
const GOOD_PY = 'def f():\n    return 1\n\nclass K:\n    pass\n';
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

let repo: string;

const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

/** The shape a parse failure must have: the file stays listed, empty, with a stage. */
function expectParseFailure(parsed: ParsedFile | undefined, path: string, text: string, lang: ParsedFile['file']['lang']): void {
  expect(parsed, `${path} is still listed`).toBeDefined();
  expect(parsed!.file).toStrictEqual({ path, lang, hash: hash(text) });
  expect(parsed!.symbols).toStrictEqual([]);
  expect(parsed!.imports).toStrictEqual([]);
  expect(parsed!.calls).toStrictEqual([]);
  expect(parsed!.entities).toStrictEqual([]);
  expect(parsed!.refs).toStrictEqual([]);
  expect(parsed!.kept).toStrictEqual([]);
  expect(parsed!.parseErrors).toStrictEqual([]);
  expect(parsed!.exports).toStrictEqual({ names: [], complete: false });
  expect(failedOf(parsed)).toMatchObject({ stage: 'parse' });
  expect(failedOf(parsed)!.message.length, 'a reason is reported').toBeGreaterThan(0);
}

const callNamed = (parsed: ParsedFile | undefined, name: string): CallRef => {
  const calls = (parsed?.calls ?? []).filter((call) => call.name === name);
  expect(calls.length, `one ${name} call`).toBe(1);
  return calls[0]!;
};

const importOf = (parsed: ParsedFile | undefined, spec: string): Import | undefined => (parsed?.imports ?? []).find((item) => item.spec === spec);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'codechart-contain-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('parseRepo survives a file that throws while parsing (200,000 brackets)', () => {
  it('returns the bad file and the good one after it, the bad one marked and empty', async () => {
    write('deep.py', DEEP);
    write('good.py', GOOD_PY);
    const files = await parseRepo(repo);
    expect(files.map((file) => file.file.path)).toEqual(['deep.py', 'good.py']);
    expectParseFailure(files.find((file) => file.file.path === 'deep.py'), 'deep.py', DEEP, 'python');
    const good = files.find((file) => file.file.path === 'good.py')!;
    expect(good.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['f', 'K']);
    expect(failedOf(good)).toBeUndefined();
  }, 30_000);

  it('turns a throwing parseCode into the same entry (deterministic, vi.mock)', async () => {
    write('boom.ts', 'export function f(): void {}\n');
    write('good.ts', 'export function g(): void {}\n');
    const files = await parseRepo(repo);
    expect(files.map((file) => file.file.path)).toEqual(['boom.ts', 'good.ts']);
    expectParseFailure(files.find((file) => file.file.path === 'boom.ts'), 'boom.ts', 'export function f(): void {}\n', 'typescript');
    expect(files.find((file) => file.file.path === 'good.ts')!.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['g']);
  });
});

describe('openCodeIndex survives and recovers (good -> deep -> good)', () => {
  it('lists the deep file at start without rejecting', async () => {
    write('deep.py', DEEP);
    write('good.py', GOOD_PY);
    const index = await openCodeIndex(repo);
    expect(index.files.map((file) => file.file.path)).toEqual(['deep.py', 'good.py']);
    expectParseFailure(index.file('deep.py'), 'deep.py', DEEP, 'python');
    expect(index.file('good.py')!.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['f', 'K']);
  }, 30_000);

  it('flips an edited file to failed and back, restoring the importer’s arrow', async () => {
    write('mod.py', 'def f():\n    return 1\n');
    write('a.py', 'from mod import f\n\ndef run():\n    f()\n');
    const index: CodeIndex = await openCodeIndex(repo);
    expect(index.file('mod.py')!.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['f']);
    expect(callNamed(index.file('a.py'), 'f').to).toBe('mod.py::f::function');

    write('mod.py', DEEP);
    await index.update(['mod.py']);
    expectParseFailure(index.file('mod.py'), 'mod.py', DEEP, 'python');
    const failedImport = importOf(index.file('a.py'), 'mod')!;
    expect(failedImport.status).toBe('resolved');
    expect(failedImport.resolved).toBe('mod.py');
    expect(failedImport.names?.some((name) => name.definedIn !== undefined), 'no name is proven through the failed file').toBe(false);
    expect(callNamed(index.file('a.py'), 'f')).toMatchObject({ evidence: 'name-only' });
    expect(callNamed(index.file('a.py'), 'f').to).toBeUndefined();

    write('mod.py', 'def f():\n    return 2\n');
    await index.update(['mod.py']);
    expect(failedOf(index.file('mod.py'))).toBeUndefined();
    expect(index.file('mod.py')!.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['f']);
    expect(importOf(index.file('a.py'), 'mod')?.status).toBe('resolved');
    expect(callNamed(index.file('a.py'), 'f')).toMatchObject({ to: 'mod.py::f::function', evidence: 'resolved' });
  }, 30_000);
});

describe('linkCode contains a resolver throw to the file it was resolving', () => {
  it('marks that file failed, keeps its symbols, and still links another file’s call', async () => {
    const tree = {
      'a.ts': "import { c } from './c';\nexport function ra() { c(); }\n",
      'b.ts': "import { c } from './boom';\nexport function rb() { c(); }\n",
      'c.ts': 'export function c() {}\n',
    };
    const parsed = (await Promise.all(Object.entries(tree).map(([path, text]) => parseCode(path, text)))).filter((file): file is ParsedFile => !!file);
    const inner = createResolver(Object.keys(tree), (path) => tree[path as keyof typeof tree]);
    const throwing: Resolver = {
      resolve: (from, spec, kind, context) => {
        if (from === 'b.ts' && spec === './boom') throw new Error('resolver refuses ./boom');
        return inner.resolve(from, spec, kind, context);
      },
      ref: (ref) => inner.ref(ref),
    };
    const linked = new Map(linkCode(parsed, throwing).map((file) => [file.file.path, file]));

    const b = linked.get('b.ts')!;
    expect(failedOf(b)).toMatchObject({ stage: 'link' });
    expect(failedOf(b)!.message.length).toBeGreaterThan(0);
    expect(b.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['rb']);
    const bCall = callNamed(b, 'c');
    expect(bCall.evidence).toBe('name-only');
    expect(bCall.to).toBeUndefined();
    expect(importOf(b, './boom')?.status).toBe('unknown');

    const a = linked.get('a.ts')!;
    expect(callNamed(a, 'c')).toMatchObject({ to: 'c.ts::c::function', evidence: 'resolved' });
    expect(failedOf(a)).toBeUndefined();
  });
});

describe('openCodeIndex recovers a link failure caused by another file', () => {
  const X = "import { f } from './b';\nexport function run() { f(); }\n";
  const OTHER = "import { c } from './c';\nexport function other() { c(); }\n";

  beforeEach(async () => {
    write('src/c.ts', 'export function c() {}\n');
    write('src/b.ts', 'export function f() {}\n');
    write('src/x.ts', X);
    write('src/other.ts', OTHER);
  });

  it('marks the importer failed when its import throws, then relinks it once the target is fixed', async () => {
    const index = await openCodeIndex(repo);
    expect(callNamed(index.file('src/x.ts'), 'f').to).toBe('src/b.ts::f::function');
    expect(callNamed(index.file('src/other.ts'), 'c').to).toBe('src/c.ts::c::function');

    write('src/b.ts', 'export function g() {}\n// BOOM\n');
    tracer.brokenHash = hash('export function g() {}\n// BOOM\n');
    await index.update(['src/b.ts']);
    expect(failedOf(index.file('src/x.ts'))).toMatchObject({ stage: 'link' });
    expect(failedOf(index.file('src/x.ts'))!.message.length).toBeGreaterThan(0);
    expect(index.file('src/x.ts')!.symbols.map((symbol) => symbol.path.join('.'))).toEqual(['run']);
    expect(failedOf(index.file('src/b.ts'))).toBeUndefined();
    expect(callNamed(index.file('src/x.ts'), 'f').evidence).toBe('name-only');
    expect(callNamed(index.file('src/x.ts'), 'f').to).toBeUndefined();
    // Another file's call into a third file is untouched by x.ts's failure.
    expect(callNamed(index.file('src/other.ts'), 'c')).toMatchObject({ to: 'src/c.ts::c::function', evidence: 'resolved' });

    write('src/b.ts', 'export function f() {}\n// fixed\n');
    tracer.brokenHash = '';
    await index.update(['src/b.ts']);
    expect(failedOf(index.file('src/x.ts'))).toBeUndefined();
    expect(callNamed(index.file('src/x.ts'), 'f')).toMatchObject({ to: 'src/b.ts::f::function', evidence: 'resolved' });
  }, 30_000);
});

describe('a relink that throws unlinks the file and names its calls only', () => {
  it('drops a previous resolution and every call target when the resolver refuses the import', async () => {
    const tree = {
      'a.ts': "import { c } from './c';\nexport function f() {}\nexport function run() { c(); f(); }\n",
      'c.ts': 'export function c() {}\n',
    };
    const parsed = (await Promise.all(Object.entries(tree).map(([path, text]) => parseCode(path, text)))).filter((file): file is ParsedFile => !!file);
    const good = createResolver(Object.keys(tree), (path) => tree[path as keyof typeof tree]);
    const first = new Map(linkCode(parsed, good).map((file) => [file.file.path, file]));
    expect(importOf(first.get('a.ts'), './c')).toMatchObject({ status: 'resolved', resolved: 'c.ts' });

    const throwing: Resolver = {
      resolve: (from, spec, kind, context) => {
        if (from === 'a.ts' && spec === './c') throw new Error('resolver refuses ./c');
        return good.resolve(from, spec, kind, context);
      },
      ref: (ref) => good.ref(ref),
    };
    const second = new Map(linkCode([...first.values()], throwing).map((file) => [file.file.path, file]));
    const a = second.get('a.ts')!;
    expect(failedOf(a)).toMatchObject({ stage: 'link' });
    const imp = importOf(a, './c')!;
    expect(imp.status).toBe('unknown');
    expect(imp.resolved).toBeUndefined();
    expect(imp.names?.[0]?.definedIn).toBeUndefined();
    expect(callNamed(a, 'c').evidence).toBe('name-only');
    expect(callNamed(a, 'c').to).toBeUndefined();
    // Same-file calls go name-only too: the file as a whole is unproven.
    expect(callNamed(a, 'f').evidence).toBe('name-only');
    expect(callNamed(a, 'f').to).toBeUndefined();
  });
});

describe('openCodeIndex update: a resolver throw is reported and recovers', () => {
  const A = "import { c } from './b';\nexport function f() {}\nexport function run() { c(); f(); }\n";

  beforeEach(async () => {
    write('package.json', '{"name":"x"}\n');
    write('src/a.ts', A);
    write('src/b.ts', 'export function c() {}\n');
  });

  it('names a.ts calls only and lists it relinked, then recovers on the next config update', async () => {
    const index: CodeIndex = await openCodeIndex(repo);
    expect(callNamed(index.file('src/a.ts'), 'c').to).toBe('src/b.ts::c::function');

    refuse.from = 'src/a.ts';
    refuse.spec = './b';
    write('package.json', '{"name":"y"}\n');
    const failed = await index.update(['package.json']);
    expect(failedOf(index.file('src/a.ts'))).toMatchObject({ stage: 'link' });
    expect(importOf(index.file('src/a.ts'), './b')?.status).toBe('unknown');
    expect(callNamed(index.file('src/a.ts'), 'c').evidence).toBe('name-only');
    expect(callNamed(index.file('src/a.ts'), 'c').to).toBeUndefined();
    expect(callNamed(index.file('src/a.ts'), 'f').to).toBeUndefined();
    expect(failed.relinked).toContain('src/a.ts');

    refuse.from = '';
    refuse.spec = '';
    write('package.json', '{"name":"z"}\n');
    const recovered = await index.update(['package.json']);
    expect(failedOf(index.file('src/a.ts'))).toBeUndefined();
    expect(callNamed(index.file('src/a.ts'), 'c')).toMatchObject({ to: 'src/b.ts::c::function', evidence: 'resolved' });
    expect(callNamed(index.file('src/a.ts'), 'f')).toMatchObject({ to: 'src/a.ts::f::function', evidence: 'resolved' });
    expect(recovered.relinked).toContain('src/a.ts');
  }, 30_000);
});

describe('a file failing the definitions or calls stage is unlinked (COD-59 gate 2 round 2)', () => {
  const B = 'export function f() {}\n';

  beforeEach(() => {
    tracer.brokenHash = '';
  });

  it('drops an already-linked import and its definedIn when the definitions stage throws', async () => {
    const tree = { 'a.ts': "import { f } from './b';\nexport function ra() { f(); }\n", 'b.ts': B };
    const parsed = (await Promise.all(Object.entries(tree).map(([path, text]) => parseCode(path, text)))).filter((file): file is ParsedFile => !!file);
    const first = new Map(linkCode(parsed, createResolver(Object.keys(tree), (path) => tree[path as keyof typeof tree])).map((file) => [file.file.path, file]));
    expect(importOf(first.get('a.ts'), './b')).toMatchObject({ status: 'resolved', resolved: 'b.ts', names: [{ definedIn: 'b.ts' }] });

    tracer.file = 'b.ts';
    tracer.brokenHash = hash(B);
    const paths = new Set(['a.ts', 'b.ts']);
    const again = new Map(linkResolved([...first.values()], { definitions: paths, calls: paths }).map((file) => [file.file.path, file]));
    const a = again.get('a.ts')!;
    expect(failedOf(a)).toMatchObject({ stage: 'link' });
    const imp = importOf(a, './b')!;
    expect(imp.status).toBe('unknown');
    expect(imp.resolved).toBeUndefined();
    expect(imp.names?.[0]?.definedIn).toBeUndefined();
    expect(callNamed(a, 'f')).toMatchObject({ evidence: 'name-only' });
    expect(callNamed(a, 'f').to).toBeUndefined();
  });

  it('drops the resolved import when only the calls stage throws', async () => {
    const tree = { 'a.ts': "import * as ns from './b';\nexport function run() { ns.f(); }\n", 'b.ts': B };
    const parsed = (await Promise.all(Object.entries(tree).map(([path, text]) => parseCode(path, text)))).filter((file): file is ParsedFile => !!file);
    const resolved = resolveImports(parsed, createResolver(Object.keys(tree), (path) => tree[path as keyof typeof tree]));
    tracer.file = 'b.ts';
    tracer.brokenHash = hash(B);
    const paths = new Set(['a.ts', 'b.ts']);
    const linked = new Map(linkResolved(resolved, { definitions: paths, calls: paths }).map((file) => [file.file.path, file]));
    const a = linked.get('a.ts')!;
    expect(failedOf(a)).toMatchObject({ stage: 'link' });
    const imp = importOf(a, './b')!;
    expect(imp.status).toBe('unknown');
    expect(imp.resolved).toBeUndefined();
    expect(imp.names?.[0]?.definedIn).toBeUndefined();
    expect(callNamed(a, 'f')).toMatchObject({ evidence: 'name-only' });
    expect(callNamed(a, 'f').to).toBeUndefined();
  });
});

describe('an update whose only link change is a new failure reports it (COD-59 gate 2 round 2)', () => {
  beforeEach(async () => {
    write('package.json', '{"name":"x"}\n');
    write('src/a.ts', "import { c } from './missing';\nexport function ra() {}\n");
  });

  it('lists the file in relinked although its imports and calls did not change', async () => {
    const index: CodeIndex = await openCodeIndex(repo);
    expect(importOf(index.file('src/a.ts'), './missing')?.status).toBe('unknown');

    refuse.from = 'src/a.ts';
    refuse.spec = './missing';
    write('package.json', '{"name":"y"}\n');
    const update = await index.update(['package.json']);
    expect(failedOf(index.file('src/a.ts'))).toMatchObject({ stage: 'link' });
    expect(importOf(index.file('src/a.ts'), './missing')?.status).toBe('unknown');
    expect(update.relinked).toContain('src/a.ts');

    refuse.from = '';
    refuse.spec = '';
    write('package.json', '{"name":"z"}\n');
    const recovered = await index.update(['package.json']);
    expect(failedOf(index.file('src/a.ts'))).toBeUndefined();
    expect(recovered.relinked).toContain('src/a.ts');
  }, 30_000);
});
