import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CallRef } from '../../src/code/model.js';
import { openCodeIndex } from '../../src/code/code-index.js';
import { parseCode } from '../../src/code/parse.js';
import { linkCode } from '../../src/code/resolve/link.js';
import { createResolver } from '../../src/code/resolve/resolver.js';
import { callsNamed, fileOfFiles, linkFiles, type LinkedFiles } from './scope-helpers.js';

/**
 * COD-59 Python: every binding construct, expanded over call positions, checked by running the program under CPython
 * 3.13 (`py-runtime-oracle.py`). The program's repo defs append their qualname to a trace; a class construction appends
 * its qualname through a metaclass; every non-repo callable a binding can hold appends a `!` marker. Core's arrow, if
 * any, must be the def the marked call actually ran; when no repo def ran, core must be name-only.
 *
 * The oracle is CPython's own execution, never a reimplementation of core's walk. Missing interpreter, SyntaxError and
 * a program that never reached its marked call all fail the suite.
 */

const PRELUDE = `import builtins

__file_tag__ = "a.py"
builtins.__chart_trace__ = __trace__ = []
__mark__ = builtins.__chart_mark__ = {"called": False}


class _P:
    def __call__(self):
        __trace__.append("!param")

    def __iadd__(self, other):
        return self


class _CM:
    def __enter__(self):
        return _P()

    def __exit__(self, *args):
        return False


class _E(Exception):
    def __call__(self):
        __trace__.append("!except")


class _EG(ExceptionGroup):
    def __call__(self):
        __trace__.append("!exceptstar")


class _Meta(type):
    def __call__(cls, *args, **kwargs):
        __trace__.append(__file_tag__ + "::class:" + cls.__qualname__.replace(".<locals>.", "."))
        return super().__call__(*args, **kwargs)


def _deco(value):
    return lambda target: target


def _invoke(fn):
    __mark__["called"] = True
    return fn()


def f():
    __trace__.append(__file_tag__ + "::def:f")
`;

/** The module the local-import programs import. */
const MODULE_M = `import builtins

__file_tag__ = "m.py"


def f():
    builtins.__chart_trace__.append(__file_tag__ + "::def:f")
`;

const CLEAR = '__trace__.clear()';
const MARK = '__mark__["called"] = True';

type Position = 'body' | 'block' | 'nested' | 'lambda' | 'comprehension';

/** The same call written at every position a call can sit in, with the mark set just before it runs. */
function siteLines(position: Position, indent: string, call: string): string[] {
  const inner = `${indent}    `;
  switch (position) {
    case 'body':
      return [`${indent}${CLEAR}`, `${indent}${MARK}`, `${indent}${call}`];
    case 'block':
      return [`${indent}${CLEAR}`, `${indent}if True:`, `${inner}${MARK}`, `${inner}${call}`];
    case 'nested':
      return [`${indent}def inner():`, `${inner}${MARK}`, `${inner}${call}`, `${indent}${CLEAR}`, `${indent}inner()`];
    case 'lambda':
      return [`${indent}${CLEAR}`, `${indent}_invoke(lambda: ${call})`];
    case 'comprehension':
      return [`${indent}${CLEAR}`, `${indent}[_invoke(lambda: ${call}) for _ in range(1)]`];
  }
}

interface Binding {
  title: string;
  /** Between `def run`'s parameter parens. */
  params?: string;
  /** PEP 695 type parameters, between the name and the parens. */
  typeParams?: string;
  decorators?: string[];
  /** Body lines; a line holding `{site}` is replaced by the site at that line's indentation. */
  body: string[];
  /** The literal after `run`, e.g. `(_P())`. */
  args: string;
  call?: string;
  deps?: Record<string, string>;
  control?: boolean;
}

const MATRIX: readonly Binding[] = [
  { title: 'a parameter', params: 'f', body: ['    {site}'], args: '(_P())' },
  { title: '*args', params: '*f', body: ['    {site}'], args: '(_P())' },
  { title: '**kwargs', params: '**f', body: ['    {site}'], args: '(f=_P())' },
  { title: 'a default parameter', params: 'f=_P()', body: ['    {site}'], args: '()' },
  { title: 'a keyword-only parameter', params: '*, f=_P()', body: ['    {site}'], args: '()' },
  { title: 'an assignment', body: ['    f = _P()', '    {site}'], args: '()' },
  { title: 'an augmented assignment', body: ['    f = _P()', '    f += 1', '    {site}'], args: '()' },
  { title: 'an annotated assignment', body: ['    f: object = _P()', '    {site}'], args: '()' },
  { title: 'a tuple unpacking', body: ['    _, f = 0, _P()', '    {site}'], args: '()' },
  { title: 'a for loop variable', body: ['    for f in [_P()]:', '        {site}'], args: '()' },
  { title: 'a with-as binding', body: ['    with _CM() as f:', '        {site}'], args: '()' },
  { title: 'an except-as binding', body: ['    try:', '        raise _E()', '    except _E as f:', '        {site}'], args: '()' },
  { title: 'an except*-as binding', body: ['    try:', '        raise _EG("g", [_E()])', '    except* _E as f:', '        {site}'], args: '()' },
  { title: 'a walrus binding', body: ['    if (f := _P()):', '        {site}'], args: '()' },
  { title: 'a match capture', body: ['    match _P():', '        case f:', '            {site}'], args: '()' },
  { title: 'a del of the parameter', body: ['    f = _P()', '    del f', '    {site}'], args: '()' },
  { title: 'a walrus in a nested def default', body: ['    def inner(x=(f := _P())):', '        pass', '    {site}'], args: '()' },
  { title: 'a walrus in a nested def annotation', body: ['    def inner(x: (f := object) = 1):', '        pass', '    {site}'], args: '()' },
  { title: 'a walrus in a class base', body: ['    class K((f := object)):', '        pass', '    {site}'], args: '()' },
  { title: 'a walrus in a class keyword', body: ['    class K(metaclass=(f := type)):', '        pass', '    {site}'], args: '()' },
  { title: 'a typed *f', params: '*f: object', body: ['    {site}'], args: '(_P())' },
  { title: 'a typed **f', params: '**f: object', body: ['    {site}'], args: '(f=_P())' },
  { title: 'a def type parameter', typeParams: '[f]', body: ['    {site}'], args: '()' },
  { title: 'a local type alias', body: ['    type f = int', '    {site}'], args: '()' },
  { title: 'a walrus in a decorator', decorators: ['@_deco(f := _P())'], body: ['    {site}'], args: '()' },
  { title: 'a global statement', body: ['    global f', '    {site}'], args: '()', control: true },
  { title: 'a plain call', body: ['    {site}'], args: '()', control: true },
  { title: 'a nested def', body: ['    def f():', '        __trace__.append(__file_tag__ + "::def:run.f")', '    {site}'], args: '()', control: true },
  { title: 'a nested class', body: ['    class f(metaclass=_Meta):', '        pass', '    {site}'], args: '()', control: true },
  { title: 'a local from-import', body: ['    from m import f', '    {site}'], args: '()', deps: { 'm.py': MODULE_M }, control: true },
  { title: 'a local module import', body: ['    import m', '    {site}'], args: '()', call: 'm.f()', deps: { 'm.py': MODULE_M }, control: true },
];

interface Special {
  title: string;
  lines: string[];
  deps?: Record<string, string>;
  control?: boolean;
  /** The marked call's name; `f` when omitted. */
  call?: string;
}

/** Programs whose call must sit somewhere a position wrapper cannot reach. */
const SPECIALS: readonly Special[] = [
  {
    title: 'a lambda parameter',
    lines: ['def run():', `    ${CLEAR}`, '    (lambda f: _invoke(lambda: f()))(_P())', 'run()'],
  },
  {
    title: 'a comprehension variable',
    lines: ['def run():', `    ${CLEAR}`, '    [_invoke(lambda: f()) for f in [_P()]]', 'run()'],
  },
  {
    title: 'a lambda parameter inside a parameter annotation',
    lines: ['def run(x=(lambda f: _invoke(lambda: f()))(_P())):', '    pass', 'run()'],
  },
  {
    title: 'a lambda parameter inside a return annotation',
    lines: ['def run() -> (lambda f: _invoke(lambda: f()))(_P()):', '    pass', 'run()'],
  },
  {
    title: 'a def type parameter used in an annotation',
    lines: ['def run[f](x: f = None):', `    ${CLEAR}`, `    ${MARK}`, '    f()', 'run()'],
  },
  {
    title: 'a nonlocal write',
    lines: ['def run():', '    f = _P()', '    def inner():', '        nonlocal f', `        ${CLEAR}`, `        ${MARK}`, '        f()', '    inner()', 'run()'],
  },
  // Gate 2 round 2: a type parameter binds its own name, never the bound or constraint expressions.
  {
    title: 'a type parameter bound',
    call: 'Base',
    lines: ['class Base(metaclass=_Meta):', '    pass', '', '', 'def run[T: Base]():', `    ${CLEAR}`, `    ${MARK}`, '    Base()', 'run()'],
  },
  {
    title: 'a type parameter constraint tuple',
    call: 'Base',
    lines: [
      'class Base(metaclass=_Meta):',
      '    pass',
      '',
      'class Other(metaclass=_Meta):',
      '    pass',
      '',
      'def run[T: (Base, Other)]():',
      `    ${CLEAR}`,
      `    ${MARK}`,
      '    Base()',
      'run()',
    ],
  },
  {
    title: 'a type parameter receiver bound',
    call: 'join',
    deps: { 'm.py': 'import builtins\n\nclass Base:\n    pass\n\ndef join(x):\n    builtins.__chart_trace__.append("m.py::def:join")\n    return x\n' },
    lines: ['import m', '', 'def run[T: m.Base]():', `    ${CLEAR}`, `    ${MARK}`, "    m.join('a')", 'run()'],
  },
];

interface Program {
  title: string;
  text: string;
  deps?: Record<string, string>;
  control: boolean;
  call?: string;
}

function programs(): Program[] {
  const out: Program[] = [];
  const positions: Position[] = ['body', 'block', 'nested', 'lambda', 'comprehension'];
  for (const binding of MATRIX) {
    for (const position of positions) {
      const body = binding.body.flatMap((line) => {
        const at = line.indexOf('{site}');
        return at < 0 ? [line] : siteLines(position, line.slice(0, at), binding.call ?? 'f()');
      });
      const lines = [...(binding.decorators ?? []), `def run${binding.typeParams ?? ''}(${binding.params ?? ''}):`, ...body, `run${binding.args}`];
      out.push({ title: `${binding.title} (${position})`, text: `${PRELUDE}\n${lines.join('\n')}\n`, deps: binding.deps, control: !!binding.control });
    }
  }
  for (const special of SPECIALS) out.push({ title: special.title, text: `${PRELUDE}\n${special.lines.join('\n')}\n`, deps: special.deps, control: !!special.control, call: special.call });
  return out;
}

interface OracleResult {
  ok: boolean;
  called: boolean;
  trace: string[];
  error: string | null;
}

/** The interpreter: `CODECHART_TEST_PYTHON` when set, else `python` on Windows and `python3.13` then `python3`. */
function resolvePython(): string {
  const candidates = process.env.CODECHART_TEST_PYTHON
    ? [process.env.CODECHART_TEST_PYTHON]
    : process.platform === 'win32'
      ? ['python']
      : ['python3.13', 'python3'];
  const tried: string[] = [];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-I', '-c', 'import sys; print(sys.version.split()[0])'], { encoding: 'utf8', timeout: 30_000 });
      return candidate;
    } catch (error) {
      tried.push(`${candidate}: ${(error as Error).message.split('\n')[0]}`);
    }
  }
  throw new Error(`no CPython found (set CODECHART_TEST_PYTHON); tried ${tried.join('; ')}`);
}

/** `<file>::<def|class>:<qualname>` as the program appends it, mapped to core's symbol id. */
function traceTarget(entry: string): string | undefined {
  const match = /^(.*)::(def|class):(.+)$/.exec(entry);
  if (!match) return undefined;
  const qualname = match[3]!.replace(/\.<locals>\./g, '.');
  return `${match[1]}::${qualname}::${match[2] === 'def' ? 'function' : 'class'}`;
}

interface Outcome {
  title: string;
  control: boolean;
  call: CallRef | undefined;
  error: string | undefined;
  called: boolean;
  /** The def the marked call ran, from CPython; undefined when no repo def ran. */
  ran: string | undefined;
  trace: string[];
  runtimeError: string | null;
  coreCalls: number;
}

const outcomes: Outcome[] = [];

const describeOutcome = (outcome: Outcome): string =>
  [
    outcome.title,
    `  core: ${outcome.call ? `${outcome.call.to ?? 'name-only'} (${outcome.call.evidence})` : 'no call found'}`,
    `  CPython ran: ${outcome.ran ?? 'no repo def'} (trace ${JSON.stringify(outcome.trace)}, called ${outcome.called}${outcome.runtimeError ? `, raised ${outcome.runtimeError}` : ''})`,
  ].join('\n');

/** Fails with every entry spelled out; `expect` alone would only print the array. */
const expectNone = (label: string, entries: readonly string[]): void => {
  expect(entries.length ? `${label}\n\n${entries.join('\n\n')}` : '').toBe('');
};

beforeAll(async () => {
  const python = resolvePython();
  const oracle = join(import.meta.dirname, 'py-runtime-oracle.py');
  const root = mkdtempSync(join(tmpdir(), 'codechart-shadow-py-'));
  try {
    let index = 0;
    for (const program of programs()) {
      const dir = join(root, `p${index++}`);
      mkdirSync(dir);
      writeFileSync(join(dir, 'a.py'), program.text);
      const tree = { ...(program.deps ?? {}), 'a.py': program.text };
      for (const [path, text] of Object.entries(tree)) writeFileSync(join(dir, path), text);
      let oracleResult: OracleResult;
      let error: string | undefined;
      try {
        oracleResult = JSON.parse(execFileSync(python, ['-I', oracle, join(dir, 'a.py')], { encoding: 'utf8', timeout: 30_000 })) as OracleResult;
        if (!oracleResult.ok) error = oracleResult.error ?? 'oracle failed';
      } catch (thrown) {
        error = (thrown as Error).message.split('\n')[0];
        oracleResult = { ok: false, called: false, trace: [], error: error ?? null };
      }
      const files: LinkedFiles = await linkFiles(tree);
      const calls = callsNamed(files, program.call ?? 'f', 'a.py');
      const call = calls.length === 1 ? calls[0] : undefined;
      outcomes.push({
        title: program.title,
        control: program.control,
        call,
        error,
        called: oracleResult.called,
        ran: oracleResult.trace[0] === undefined || oracleResult.trace[0].startsWith('!') ? undefined : traceTarget(oracleResult.trace[0]),
        trace: oracleResult.trace,
        runtimeError: oracleResult.error ?? null,
        coreCalls: calls.length,
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);

describe('Python programs run under CPython 3.13', () => {
  it('every program runs and reaches its marked call (non-vacuous)', () => {
    const broken = outcomes.filter((outcome) => outcome.error || !outcome.called || outcome.coreCalls !== 1);
    expectNone('programs that did not run, did not reach the call, or did not give core exactly one call', broken.map((outcome) => `${describeOutcome(outcome)}${outcome.error ? `\n  oracle: ${outcome.error}` : ''}`));
    expect(outcomes.length).toBeGreaterThanOrEqual(100);
  });

  it('draws an arrow only to the def the call actually ran', () => {
    const wrong = outcomes.filter((outcome) => {
      if (!outcome.call) return true;
      if (!outcome.ran) return outcome.call.to !== undefined || outcome.call.evidence !== 'name-only';
      return outcome.call.to !== outcome.ran;
    });
    expectNone('arrows that disagree with CPython', wrong.map(describeOutcome));
  });

  it('keeps the controls’ arrows (a rule that draws nothing fails here)', () => {
    const controls = outcomes.filter((outcome) => outcome.control);
    const lost = controls.filter((outcome) => !outcome.ran || outcome.call?.to !== outcome.ran);
    expectNone('controls that lost their arrow', lost.map(describeOutcome));
    expect(controls.length).toBeGreaterThanOrEqual(25);
  });
});

describe('a module-level type alias (G8)', () => {
  it('adds no export and no definedIn, as main does today', async () => {
    const files = await linkFiles({
      'm.py': 'type X = int\ndef f() -> X:\n    return 1\n',
      'a.py': 'from m import X\n\ndef run(x: X) -> X:\n    return x\n',
    });
    expect(fileOfFiles(files, 'm.py').exports).toStrictEqual({ names: [{ name: 'f' }], complete: true });
    expect(fileOfFiles(files, 'a.py').exports).toStrictEqual({ names: [{ name: 'X', local: 'X' }, { name: 'run' }], complete: true });
    const imp = fileOfFiles(files, 'a.py').imports.find((item) => item.spec === 'm');
    expect(imp).toBeDefined();
    const { range, ...rest } = imp!;
    expect(range.start.line).toBe(1);
    expect(rest).toStrictEqual({
      file: 'a.py',
      spec: 'm',
      status: 'resolved',
      resolved: 'm.py',
      kind: 'import',
      names: [{ imported: 'X', local: 'X' }],
    });
  });
});

describe('a module-level def signature binds no module name (COD-59 follow-up)', () => {
  // The values main prints for the same tree (parseCode/linkCode): a lambda in a default is no module binding, so `k`
  // stays the module's one binding and the importer proves it.
  it('keeps k the module binding it was, and no lambda parameter becomes an export', async () => {
    const files = await linkFiles({
      'm.py': 'def f(key=lambda k: k):\n    pass\n\ndef g(x=(lambda u: u)):\n    pass\n\nk = 1\n',
      'a.py': 'from m import k\n',
    });
    expect(fileOfFiles(files, 'm.py').exports).toStrictEqual({ names: [{ name: 'f' }, { name: 'g' }, { name: 'k' }], complete: true });
    expect(fileOfFiles(files, 'a.py').exports).toStrictEqual({ names: [{ name: 'k', local: 'k' }], complete: true });
    const imp = fileOfFiles(files, 'a.py').imports.find((item) => item.spec === 'm');
    expect(imp?.names).toStrictEqual([{ imported: 'k', local: 'k', definedIn: 'm.py' }]);
  });
});

describe('a deeply nested default (COD-59 gate 2)', () => {
  it('parses 50,000 nested brackets, keeps both defs and the call, and marks no failure', async () => {
    const text = `def f():\n    pass\n\ndef g(a=${'['.repeat(50_000)}${']'.repeat(50_000)}):\n    f()\n`;
    const parsed = await parseCode('a.py', text);
    expect(parsed).toBeDefined();
    expect(parsed!.failed).toBeUndefined();
    expect(parsed!.symbols.map((symbol) => symbol.path.join('.')).sort()).toEqual(['f', 'g']);
    expect(parsed!.calls.map((call) => call.name)).toContain('f');
  }, 60_000);
});

describe('a module-level signature walrus adds no export (COD-59 gate 2 round 2)', () => {
  // Main's literal output for this file, from parseCode on 139609c.
  it('keeps main’s exports for def g(x=(h := 1))', async () => {
    const files = await linkFiles({ 'm.py': 'def g(x=(h := 1)):\n    pass\n' });
    expect(fileOfFiles(files, 'm.py').exports).toStrictEqual({ names: [{ name: 'g' }], complete: true });
  });
});

describe('a PEP 696 default binds no name (COD-59 gate 2 round 3)', () => {
  const link = (parsed: NonNullable<Awaited<ReturnType<typeof parseCode>>>[], tree: Record<string, string>): LinkedFiles =>
    new Map(linkCode(parsed, createResolver(Object.keys(tree), (path) => tree[path])).map((file) => [file.file.path, file]));

  it('keeps the module arrow for Base after [T = Base] is added to run', async () => {
    const before = 'def Base():\n    return "m"\n\n\ndef run():\n    def inner():\n        return Base()\n';
    const after = 'def Base():\n    return "m"\n\n\ndef run[T = Base]():\n    def inner():\n        return Base()\n';
    const first = (await parseCode('a.py', before))!;
    expect(callsNamed(link([first], { 'a.py': before }), 'Base', 'a.py')[0]).toMatchObject({ to: 'a.py::Base::function' });
    const edited = (await parseCode('a.py', after, first))!;
    expect(callsNamed(link([edited], { 'a.py': after }), 'Base', 'a.py')[0]).toMatchObject({ to: 'a.py::Base::function', evidence: 'resolved' });
  });

  it('keeps the m.join arrow after [T = m.Base]', async () => {
    const m = 'class Base:\n    pass\n\n\ndef join(x):\n    return x\n';
    const before = 'import m\n\n\ndef run():\n    def inner():\n        return m.join("a")\n';
    const after = 'import m\n\n\ndef run[T = m.Base]():\n    def inner():\n        return m.join("a")\n';
    const mFile = (await parseCode('m.py', m))!;
    const first = (await parseCode('a.py', before))!;
    expect(callsNamed(link([first, mFile], { 'a.py': before, 'm.py': m }), 'join', 'a.py')[0]).toMatchObject({ to: 'm.py::join::function' });
    const edited = (await parseCode('a.py', after, first))!;
    expect(callsNamed(link([edited, mFile], { 'a.py': after, 'm.py': m }), 'join', 'a.py')[0]).toMatchObject({ to: 'm.py::join::function', evidence: 'resolved' });
  });
});

describe('PEP 696 defaults: every parameter name binds, no default value does (COD-59 gate 2 round 4)', () => {
  const DEFS = [
    'def f():', '    return 1', '', 'def U():', '    return 2', '', 'def int():', '    return 3', '',
    'def T():', '    return 4', '', 'def Ts():', '    return 5', '', 'def V():', '    return 6', '',
    'def Other():', '    return 7', '', 'def C():', '    return 8', '', 'def A():', '    return 9', '',
    'def B():', '    return 10', '', 'def Base():', '    return 11', '',
  ].join('\n');
  const program = (form: string, calls: readonly string[]): string =>
    `${DEFS}\ndef run${form}():\n    def inner():\n${calls.map((call) => `        return ${call}()`).join('\n')}\n`;

  const CASES: readonly { title: string; form: string; calls: readonly [string, boolean][] }[] = [
    { title: '[f, U = int]', form: '[f, U = int]', calls: [['f', false]] },
    { title: '[U = int, f]', form: '[U = int, f]', calls: [['f', false]] },
    { title: '[*f, U = int]', form: '[*f, U = int]', calls: [['f', false]] },
    { title: '[f: int, U = int]', form: '[f: int, U = int]', calls: [['f', false]] },
    { title: '[T: object = Other]', form: '[T: object = Other]', calls: [['T', false], ['Other', true]] },
    { title: '[*Ts = int]', form: '[*Ts = int]', calls: [['Ts', false], ['int', true]] },
    { title: '[T, U = int]', form: '[T, U = int]', calls: [['T', false]] },
    { title: '[T = int, U]', form: '[T = int, U]', calls: [['U', false]] },
    { title: '[T, U = int, V]', form: '[T, U = int, V]', calls: [['T', false], ['V', false]] },
    { title: '[T: Base, U = Other]', form: '[T: Base, U = Other]', calls: [['T', false], ['Other', true]] },
    { title: '[*Ts, T = int]', form: '[*Ts, T = int]', calls: [['Ts', false]] },
    { title: '[T: (A, B) = C]', form: '[T: (A, B) = C]', calls: [['T', false], ['C', true]] },
  ];

  const expectCalls = (files: LinkedFiles, calls: readonly [string, boolean][]): void => {
    for (const [name, arrow] of calls) {
      const call = callsNamed(files, name, 'a.py')[0]!;
      expect({ name, evidence: call.evidence, to: call.to }).toEqual({ name, evidence: arrow ? 'resolved' : 'name-only', to: arrow ? `a.py::${name}::function` : undefined });
    }
  };

  const edit = async (form: string, calls: readonly string[]): Promise<LinkedFiles> => {
    const first = (await parseCode('a.py', program('', calls)))!;
    const edited = (await parseCode('a.py', program(form, calls), first))!;
    return new Map(linkCode([edited], createResolver(['a.py'], () => program(form, calls))).map((file) => [file.file.path, file]));
  };

  for (const c of CASES) {
    it(c.title, async () => {
      expectCalls(await edit(c.form, c.calls.map(([name]) => name)), c.calls);
    });
  }

  for (const c of [CASES[0]!, CASES[4]!]) {
    it(`${c.title} through openCodeIndex.update`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'codechart-pep696-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: dir });
        writeFileSync(join(dir, 'a.py'), program('', c.calls.map(([name]) => name)));
        const index = await openCodeIndex(dir);
        writeFileSync(join(dir, 'a.py'), program(c.form, c.calls.map(([name]) => name)));
        await index.update(['a.py']);
        expectCalls(new Map(index.files.map((file) => [file.file.path, file])), c.calls);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
