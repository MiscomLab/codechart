import ts from 'typescript';

/**
 * The TypeScript compiler API used as the test oracle for call scoping: the checker decides what a callee name means
 * at its call site, and its declaration is compared with what core resolved. The oracle only observes TypeScript; it
 * shares no rule with core.
 */
export interface TsDeclaration {
  /** The `ts.SyntaxKind` name of the declaration node: `Parameter`, `BindingElement`, `VariableDeclaration`… */
  kind: string;
  /** The file holding the declaration: repo-relative for the in-memory tree, absolute for a lib file. */
  file: string;
  /** 1-based line of the declaration's name, where the name is written. */
  line: number;
  /** 0-based column of the declaration's name, where the name is written. */
  column: number;
  /** Character offset of the declaration node in its file; tells whether it sits inside a container's span. */
  start: number;
  /** Character offset just past the declaration node in its file. */
  end: number;
  parentKind: string;
  name: string;
}

/** The declarations the checker binds a written name to, before and after following an alias. */
export interface TsBinding {
  /** The symbol's own declarations (an `import { f }` alias declares the import, not the function). */
  own: TsDeclaration[];
  /** The declarations aliases resolve to; the same as `own` for a symbol that is not an alias. */
  target: TsDeclaration[];
}

/** A node that opens a value scope around a call: parameters, locals, catch bindings and declarations are filed in it. */
export interface TsContainer {
  kind: string;
  /** Character offsets of the node in the call's own file. */
  start: number;
  end: number;
}

export type TsCallInfo =
  | { found: false }
  | {
      found: true;
      /** The identifier of a bare call, or the property name of `a.b()` / a tagged template's tag. */
      callee: TsBinding | undefined;
      /** For `a.b()`, the object when it is a plain identifier other than `this`. */
      receiver: TsBinding | undefined;
      /** The scope-opening nodes around the call, innermost first; also the innermost one that holds the call. */
      containers: TsContainer[];
    };

const ROOT = '/repo/';

const OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: false,
  jsx: ts.JsxEmit.Preserve,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  // Strictness follows the file: an ES module or a `"use strict"` file is strict, a plain script is not.
  alwaysStrict: false,
  strict: false,
  noEmit: true,
  skipLibCheck: true,
};

const normalize = (path: string): string => path.replace(/\\/g, '/');

/** Lib files are parsed once per run: a program per test would otherwise hold a copy of every lib each. */
const libFiles = new Map<string, ts.SourceFile | undefined>();

function libFile(base: ts.CompilerHost, fileName: string, languageVersion: ts.ScriptTarget | ts.CreateSourceFileOptions): ts.SourceFile | undefined {
  if (!libFiles.has(fileName)) libFiles.set(fileName, base.getSourceFile(fileName, languageVersion));
  return libFiles.get(fileName);
}

/** A CompilerHost serving the in-memory tree under `/repo/`, and the real host for lib files. */
function createHost(tree: Record<string, string>): ts.CompilerHost {
  const base = ts.createCompilerHost(OPTIONS);
  const textOf = (fileName: string): string | undefined => {
    const normalized = normalize(fileName);
    return normalized.startsWith(ROOT) ? tree[normalized.slice(ROOT.length)] : undefined;
  };
  return {
    ...base,
    getCurrentDirectory: () => ROOT.slice(0, -1),
    getCanonicalFileName: normalize,
    directoryExists: (dir) => (normalize(dir).startsWith(ROOT.slice(0, -1)) ? true : (base.directoryExists?.(dir) ?? false)),
    fileExists: (fileName) => textOf(fileName) !== undefined || base.fileExists(fileName),
    readFile: (fileName) => textOf(fileName) ?? base.readFile(fileName),
    getSourceFile: (fileName, languageVersion) => {
      const text = textOf(fileName);
      return text === undefined ? libFile(base, fileName, languageVersion) : ts.createSourceFile(fileName, text, languageVersion, true);
    },
    writeFile: () => {},
  };
}

const programs = new WeakMap<Record<string, string>, ts.Program>();

function programOf(tree: Record<string, string>): ts.Program {
  const cached = programs.get(tree);
  if (cached) return cached;
  const host = createHost(tree);
  const program = ts.createProgram(Object.keys(tree).map((path) => ROOT + path), OPTIONS, host);
  programs.set(tree, program);
  return program;
}

function sourceFileOf(program: ts.Program, file: string): ts.SourceFile | undefined {
  const wanted = ROOT + normalize(file);
  return program.getSourceFiles().find((sf) => normalize(sf.fileName) === wanted);
}

/** A call or tagged template starting where core's `CallRef.range.start` says (1-based line, 0-based column). */
type CallLike = ts.CallExpression | ts.TaggedTemplateExpression;

function callAt(sourceFile: ts.SourceFile, line: number, column: number): CallLike | undefined {
  const starting: CallLike[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      if (start.line + 1 === line && start.character === column) starting.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return starting.sort((a, b) => a.getEnd() - b.getEnd())[0];
}

const calleeNode = (call: CallLike): ts.Node | undefined => (ts.isTaggedTemplateExpression(call) ? call.tag : call.expression);

/** The written name node: the identifier called, the property name of `a.b()`, or a template's tag. */
const nameNode = (call: CallLike): ts.Identifier | undefined => {
  const node = calleeNode(call);
  if (!node) return undefined;
  if (ts.isIdentifier(node)) return node;
  if (ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node.name) ? node.name : undefined;
  return undefined;
};

/** The receiver identifier of `a.b()`, when `a` is a plain name; `this.b()` has none. */
const receiverNode = (call: CallLike): ts.Identifier | undefined => {
  const node = calleeNode(call);
  if (!node || !ts.isPropertyAccessExpression(node)) return undefined;
  return ts.isIdentifier(node.expression) ? node.expression : undefined;
};

function describeDeclaration(declaration: ts.Declaration): TsDeclaration {
  const sourceFile = declaration.getSourceFile();
  const name = ts.getNameOfDeclaration(declaration);
  const nameNode = name ?? declaration;
  const position = sourceFile.getLineAndCharacterOfPosition(nameNode.getStart(sourceFile));
  // A module's symbol (the aliased target of a namespace import) declares at the SourceFile, which has no parent.
  const parentKind = declaration.parent ? (ts.SyntaxKind[declaration.parent.kind] ?? String(declaration.parent.kind)) : '';
  return {
    kind: ts.SyntaxKind[declaration.kind] ?? String(declaration.kind),
    file: normalize(sourceFile.fileName).startsWith(ROOT) ? normalize(sourceFile.fileName).slice(ROOT.length) : sourceFile.fileName,
    line: position.line + 1,
    column: position.character,
    start: declaration.getStart(sourceFile),
    end: declaration.getEnd(),
    parentKind,
    name: name ? name.getText(sourceFile) : '',
  };
}

function bindingOf(checker: ts.TypeChecker, node: ts.Node | undefined): TsBinding | undefined {
  if (!node) return undefined;
  const symbol = checker.getSymbolAtLocation(node);
  if (!symbol) return undefined;
  const own = (symbol.declarations ?? []).map(describeDeclaration);
  // A symbol that merges a function with a namespace carries the alias flag without being an import: follow only the
  // declaration kinds that name another symbol.
  const alias = (symbol.declarations ?? []).some(
    (d) => ts.isImportSpecifier(d) || ts.isNamespaceImport(d) || ts.isImportClause(d) || ts.isImportEqualsDeclaration(d) || ts.isExportSpecifier(d),
  );
  if (!alias) return { own, target: own };
  const target = checker.getAliasedSymbol(symbol);
  return { own, target: (target.declarations ?? []).map(describeDeclaration) };
}

/** Nodes that open a value scope in the design: parameters, variables and declarations are filed in the nearest one. */
const CONTAINERS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.ClassStaticBlockDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.ModuleBlock,
]);

function containersOf(call: CallLike, sourceFile: ts.SourceFile): TsContainer[] {
  const out: TsContainer[] = [];
  for (let node = call.parent; node; node = node.parent) {
    const kind = ts.SyntaxKind[node.kind];
    if (!kind || !CONTAINERS.has(node.kind)) continue;
    out.push({ kind, start: node.getStart(sourceFile), end: node.getEnd() });
  }
  return out;
}

/**
 * What the checker binds the call's callee (and receiver) to at (`line`, `column`), and the scope-opening containers
 * around the call. The callee is the identifier of a bare call, the property name of `a.b()`, or a template's tag; the
 * receiver is `a` in `a.b()`. `found: false` means no call starts there, a harness bug, not a name with no binding.
 */
export function tsCallInfoAt(tree: Record<string, string>, file: string, line: number, column: number): TsCallInfo {
  const program = programOf(tree);
  const sourceFile = sourceFileOf(program, file);
  if (!sourceFile) return { found: false };
  const call = callAt(sourceFile, line, column);
  if (!call) return { found: false };
  const checker = program.getTypeChecker();
  const name = nameNode(call);
  return {
    found: true,
    callee: name ? bindingOf(checker, name) : undefined,
    receiver: bindingOf(checker, receiverNode(call)),
    containers: containersOf(call, sourceFile),
  };
}

/** Whether a declaration lies inside one of the call's value containers, in the call's own file. */
export function insideContainer(declaration: TsDeclaration, containers: readonly TsContainer[]): boolean {
  return containers.some((container) => declaration.start >= container.start && declaration.end <= container.end);
}
