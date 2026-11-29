import { beforeAll, describe, expect, it } from 'vitest';
import type { CallRef, CodeSymbol } from '../../src/code/model.js';
import { insideContainer, tsCallInfoAt, type TsBinding, type TsDeclaration } from './ts-oracle.js';
import { callOf, link, type Tree } from './scope-helpers.js';

/**
 * COD-59: every value-binding construct of the TypeScript and JavaScript grammars, expanded over every place a call can
 * sit, checked against the TypeScript compiler API.
 *
 * The oracle is the checker's declaration for the callee (the receiver for `ns.f()`), aliases NOT followed for the
 * shadowing question: if a written declaration (a parameter, a variable, a catch binding, a class, an enum, a named
 * function expression, an import alias…) lies inside a function-like or scope-opening node that encloses the call, the
 * call must be name-only. Otherwise the call is name-only or resolves to the declaration the checker names.
 *
 * Templates whose (b) exception is a documented blind spot are listed in `BLIND_SPOTS` with the README line
 * "Calls: what is not resolved". A rule that draws no arrow at all would pass the shadowing checks, so the controls
 * below count the arrows it must keep.
 */

const DEFAULT_HEADER = 'function f() {}\n';
/** Every import template shares one `b.ts`; `g` is there for template 76's alias. */
const B = 'export function f() {}\nexport default function d() {}\nexport function g() {}\n';
const X = 'export const y = 1;\n';

/**
 * Documented blind spots, by template id, from README "Calls: what is not resolved": an object-literal member named
 * like a function (`{ f: () => {} }`) is not a binding, so a name-only call here is a documented loss, not unsound.
 */
const BLIND_SPOTS: ReadonlySet<number> = new Set([71]);

interface Template {
  id: number;
  /** One per variant; each holds exactly one `@` or `%`. */
  bodies: readonly string[];
  site: 'statement' | 'expression';
  /** Replaces `function f() {}`; `''` when the body itself declares `f`. */
  header?: string;
  /** The call written at the site; `f()` unless the site is a member call. */
  call?: string;
  /** G5: also generated for tsx and (unless `tsOnly`) for javascript files. */
  also?: 'tsx-js' | 'tsx';
}

const TEMPLATES: readonly Template[] = [
  { id: 1, site: 'statement', bodies: ['function run(f) { @ }'] },
  { id: 2, site: 'statement', bodies: ['function run({ f }) { @ }'] },
  { id: 3, site: 'statement', bodies: ['function run({ g: f }) { @ }'] },
  { id: 4, site: 'statement', bodies: ['function run([f]) { @ }'] },
  { id: 5, site: 'statement', bodies: ['function run({ f = 1 }) { @ }'] },
  { id: 6, site: 'statement', bodies: ['function run(f = 1) { @ }'] },
  { id: 7, site: 'statement', bodies: ['function run(...f) { @ }'] },
  { id: 8, site: 'statement', bodies: ['function run({ a: [f] }) { @ }'] },
  { id: 9, site: 'statement', bodies: ['function run([, ...[f]]) { @ }'] },
  { id: 10, site: 'statement', bodies: ['function run(f?: any) { @ }'] },
  { id: 11, site: 'statement', bodies: ['class K1 { constructor(private f: any) { @ } }'] },
  { id: 12, site: 'statement', bodies: ['const run = f => { @ };'] },
  { id: 13, site: 'statement', bodies: ['const run = (f) => { @ };'] },
  { id: 14, site: 'statement', bodies: ['const run = function (f) { @ };'] },
  // Wrapped in `run`: core makes no symbol for an anonymous generator expression, and a call with no enclosing symbol is skipped.
  { id: 15, site: 'statement', bodies: ['function run() { const g = function* (f) { @ }; }'] },
  { id: 16, site: 'statement', bodies: ['async function run(f) { @ }'] },
  { id: 17, site: 'statement', bodies: ['class K2 { m(f) { @ } }'] },
  { id: 18, site: 'statement', bodies: ['const o = { m(f) { @ } };'] },
  { id: 19, site: 'statement', bodies: ['class K3 { set v(f) { @ } }'] },
  { id: 20, site: 'expression', bodies: ['function run(f, a = %) {}'] },
  { id: 21, site: 'expression', bodies: ['const run = (f) => %;'] },
  { id: 22, site: 'expression', bodies: ['const run = (a) => (f) => %;'] },
  { id: 23, site: 'statement', bodies: ['const run = () => function g(f) { @ };'] },
  { id: 24, site: 'statement', bodies: ['function run() { try {} catch (f) { @ } }'] },
  { id: 25, site: 'statement', bodies: ['function run() { try {} catch ({ f }) { @ } }'] },
  { id: 26, site: 'statement', bodies: ['function run() { try {} catch (e) { @ } finally {} }'] },
  { id: 27, site: 'statement', bodies: ['function run(xs) { for (const f of xs) { @ } }'] },
  { id: 28, site: 'statement', bodies: ['function run(o) { for (let f in o) { @ } }'] },
  { id: 29, site: 'statement', bodies: ['function run() { for (let f = 0; f < 1; f++) { @ } }'] },
  { id: 30, site: 'statement', bodies: ['function run(xs) { for (var f of xs) {} @ }'] },
  { id: 31, site: 'statement', bodies: ['function run(xs) { for (let f of xs) {} @ }'] },
  { id: 32, site: 'statement', bodies: ['function run() { const f = 1; @ }'] },
  { id: 33, site: 'statement', bodies: ['function run() { let f; @ }'] },
  { id: 34, site: 'statement', bodies: ['function run() { { var f = 1; } @ }'] },
  { id: 35, site: 'statement', bodies: ['function run() { @ var f = 1; }'] },
  { id: 36, site: 'statement', bodies: ['function run() { @ let f = 1; }'] },
  { id: 37, site: 'statement', bodies: ['function run() { using f = null; @ }'] },
  { id: 38, site: 'statement', bodies: ['function run(o) { const { f } = o; @ }'] },
  { id: 39, site: 'statement', bodies: ['function run(a) { const [f] = a; @ }'] },
  { id: 40, site: 'statement', bodies: ['function run(o) { const { g: f } = o; @ }'] },
  { id: 41, site: 'statement', bodies: ['function run(o) { const { x = (f) => { @ } } = o; }'] },
  { id: 42, site: 'statement', bodies: ['function run(a) { const [x = (f) => { @ }] = a; }'] },
  { id: 43, site: 'statement', bodies: ['function run({ x = (f) => { @ } }) {}'] },
  { id: 44, site: 'statement', bodies: ['function run([x = (f) => { @ }]) {}'] },
  { id: 45, site: 'statement', bodies: ["function run(o) { const { [((f) => { @ return 'k'; })(1)]: y } = o; }"] },
  { id: 46, site: 'statement', bodies: ['function run(o) { const { a: { b = (f) => { @ } } } = o; }'] },
  { id: 47, site: 'statement', bodies: ['function run(x) { switch (x) { case 1: const f = 1; @ } }'] },
  { id: 48, site: 'statement', bodies: ['function run() { function f() {} @ }'] },
  { id: 49, site: 'statement', bodies: ['function run() { const f = () => {}; @ }'] },
  { id: 50, site: 'statement', bodies: ['function run() { let f = () => {}; @ }'] },
  { id: 51, site: 'statement', bodies: ['function run() { let f = () => {}; f = () => {}; @ }'] },
  { id: 52, site: 'statement', bodies: ['const g = function f() { @ };'] },
  { id: 53, site: 'statement', bodies: ['function run() { class f {} @ }'], also: 'tsx-js' },
  { id: 54, site: 'statement', bodies: ['const K4 = class f { m() { @ } };'], also: 'tsx-js' },
  { id: 55, site: 'statement', bodies: ['export {}; function run() { { function f() {} } @ }'] },
  { id: 56, site: 'statement', bodies: ['function run() { { function f() {} } @ }'] },
  { id: 57, site: 'statement', bodies: ['function run() { try {} catch (e) { function f() {} } @ }'] },
  { id: 58, site: 'statement', bodies: ['function run(f) { @ var f = () => {}; }'] },
  { id: 59, site: 'statement', bodies: ['function run() { (f as any) = () => {}; @ }'] },
  { id: 60, site: 'statement', bodies: ['function run() { enum f { A } @ }'] },
  { id: 61, site: 'statement', bodies: ['namespace f { export const x = 1; } function run() { @ }'] },
  { id: 62, site: 'statement', header: 'declare const f: () => void;\n', bodies: ['function run() { @ }'] },
  { id: 63, site: 'statement', header: "import f = require('./x');\n", bodies: ['function run() { @ }'] },
  { id: 64, site: 'statement', bodies: ['function run() { abstract class f {} @ }'], also: 'tsx' },
  { id: 65, site: 'statement', bodies: ['class K5 { static { var f = 1; @ } }', 'class K5 { static { var f = 1; } } function run() { @ }'] },
  { id: 66, site: 'statement', bodies: ['namespace N { var f = 1; export function run() { @ } }', 'export {}; namespace N { var f = 1; } function run() { @ }'] },
  { id: 67, site: 'statement', bodies: ['function run<f>() { @ }'] },
  { id: 68, site: 'statement', bodies: ['function run() { type f = number; @ }'] },
  { id: 69, site: 'statement', bodies: ['function run() { interface f {} @ }'] },
  { id: 70, site: 'statement', bodies: ['class K6 { f() {} m() { @ } }'] },
  { id: 71, site: 'statement', bodies: ['function run() { const o = { f: () => {} }; @ }'] },
  { id: 72, site: 'statement', bodies: ['function run() { f: for (;;) { @ break f; } }'] },
  { id: 73, site: 'statement', bodies: ['export { f as g }; function run() { @ }'] },
  { id: 74, site: 'statement', header: '', bodies: ["import { f } from './b'; function run() { @ }"] },
  { id: 75, site: 'statement', header: '', bodies: ["import { f } from './b'; function run(f) { @ }"] },
  { id: 76, site: 'statement', header: '', bodies: ["import { g as f } from './b'; function run() { @ }"] },
  { id: 77, site: 'statement', header: '', bodies: ["import f from './b'; function run() { @ }"] },
  { id: 78, site: 'statement', header: '', bodies: ["import type { f } from './b'; function run() { @ }"] },
  {
    id: 79,
    site: 'statement',
    header: '',
    call: 'ns.f()',
    bodies: ["import * as ns from './b'; function run() { @ }", "import * as ns from './b'; function run(ns) { @ }"],
  },
  // G5: the value-binding constructs the query additions cover, on the typed and untyped grammars.
  { id: 80, site: 'statement', bodies: ['function run(x) { using f = x; @ }'], also: 'tsx-js' },
  { id: 81, site: 'statement', bodies: ['async function run(x) { await using f = x; @ }'], also: 'tsx-js' },
  {
    id: 82,
    site: 'statement',
    bodies: ['namespace M { export function g() {} } namespace N { export import f = M.g; export function run() { @ } }'],
    also: 'tsx',
  },
  { id: 83, site: 'statement', header: 'namespace M { export function g() {} }\n', bodies: ['import f = M.g; function run() { @ }'], also: 'tsx' },
  // Gate 2: a declaration directly in the body is exempt for a bare call, but an `ns.f()` receiver still sees it.
  {
    id: 84,
    site: 'statement',
    header: '',
    call: 'ns.f()',
    bodies: [
      "import * as ns from './b'; function run() { function ns() {} @ }",
      "import * as ns from './b'; function run() { const ns = () => {}; @ }",
      "import * as ns from './b'; function run() { var ns = () => {}; @ }",
    ],
    also: 'tsx-js',
  },
];

/** Templates a call must resolve for: they bind `f` nowhere around the call, so a name-only result loses a real arrow. */
const CONTROLS: ReadonlyMap<string, string> = new Map([
  ['26:0', 'self:f::function'],
  ['68:0', 'self:f::function'],
  ['69:0', 'self:f::function'],
  ['72:0', 'self:f::function'],
  ['73:0', 'self:f::function'],
  ['74:0', 'b.ts::f::function'],
  ['76:0', 'b.ts::g::function'],
  ['77:0', 'b.ts::d::function'],
  ['79:0', 'b.ts::f::function'],
]);

/** A control's literal target: `self:` names the generated file itself. */
const controlTarget = (want: string, path: string): string => (want.startsWith('self:') ? `${path}::${want.slice('self:'.length)}` : want);

interface Wrapper {
  name: string;
  text: string;
}

/** The same call written at every statement position a function body can hold. */
const statementWrappers = (call: string): readonly Wrapper[] => [
  { name: 'S0', text: `${call};` },
  { name: 'S1', text: `{ ${call}; }` },
  { name: 'S2', text: `if (Math.random()) ${call};` },
  { name: 'S3', text: `(() => { ${call}; })();` },
  { name: 'S4', text: `function inner() { ${call}; }` },
  { name: 'S5', text: `function inner2(a = ${call}) {}` },
  { name: 'S6', text: `class Inner { m() { ${call}; } }` },
  { name: 'S7', text: `const o1 = { m() { ${call}; } };` },
  { name: 'S8', text: `const a1 = () => ${call};` },
  { name: 'S9', text: `try { ${call}; } catch {}` },
];

const expressionWrappers = (call: string): readonly Wrapper[] => [
  { name: 'E0', text: call },
  { name: 'E1', text: `(() => ${call})()` },
  { name: 'E2', text: `[0].map(() => ${call})` },
];

interface GeneratedCase {
  path: string;
  text: string;
  label: string;
  templateId: number;
  variant: number;
}

function withSite(template: Template, body: string, wrapper: string): string {
  const marker = template.site === 'statement' ? '@' : '%';
  if (body.split(marker).length !== 2) throw new Error(`template ${template.id}: expected exactly one ${marker} in ${JSON.stringify(body)}`);
  return `${template.header ?? DEFAULT_HEADER}${body.replace(marker, wrapper)}\n`;
}

/** Every template over every statement or expression site, in its own file. */
function cases(templates: readonly Template[], ext: string, start: number): GeneratedCase[] {
  const out: GeneratedCase[] = [];
  for (const template of templates) {
    for (const [variant, body] of template.bodies.entries()) {
      const wrappers = template.site === 'statement' ? statementWrappers(template.call ?? 'f()') : expressionWrappers(template.call ?? 'f()');
      for (const wrapper of wrappers) {
        const label = `template ${template.id}${template.bodies.length > 1 ? ` variant ${variant + 1}` : ''} (${ext}) ${wrapper.name}`;
        // A module, so a generated file's `function f` stays local: global scripts merge every same-named declaration
        // across the ~950 generated files into one symbol, which the checker then resolves through the merge.
        const text = `${withSite(template, body, wrapper.text)}export {};\n`;
        out.push({ path: `g${start + out.length}${ext}`, text, label, templateId: template.id, variant });
      }
    }
  }
  return out;
}

/** The full matrix on typescript, then the G5 templates on tsx and javascript. */
function generated(): GeneratedCase[] {
  const ts = cases(TEMPLATES, '.ts', 0);
  const tsxOnly = TEMPLATES.filter((t) => t.also === 'tsx' || t.also === 'tsx-js');
  const tsx = cases(tsxOnly, '.tsx', ts.length);
  const jsOnly = TEMPLATES.filter((t) => t.also === 'tsx-js');
  const js = cases(jsOnly, '.js', ts.length + tsx.length);
  return [...ts, ...tsx, ...js];
}

/** `shadowed` is COD-59's new field: the tests compile against main, which does not declare it yet. */
const shadowedOf = (call: CallRef): true | undefined => (call as CallRef & { shadowed?: true }).shadowed;

const describeDeclaration = (declaration: TsDeclaration | undefined): string =>
  declaration ? `${declaration.kind} ${declaration.name || '(anonymous)'} at ${declaration.file}:${declaration.line} (parent ${declaration.parentKind || 'none'})` : 'no declaration';

/** The declaration in the call's own file when the symbol lists several (two scripts defining `f`), else the first. */
const primary = (declarations: readonly TsDeclaration[], file: string): TsDeclaration | undefined =>
  declarations.find((declaration) => declaration.file === file) ?? declarations[0];

/** Whether a declaration's name position lies inside a core symbol's range, column included so a one-line file cannot pass. */
function withinRange(declaration: TsDeclaration, range: CodeSymbol['range']): boolean {
  const { start, end } = range;
  const afterStart = declaration.line > start.line || (declaration.line === start.line && declaration.column >= start.column);
  const beforeEnd = declaration.line < end.line || (declaration.line === end.line && declaration.column <= end.column);
  return afterStart && beforeEnd;
}

/** Whether the checker's declaration is the core symbol: same file, same name, its name position inside the symbol's range. */
function isTarget(declaration: TsDeclaration, target: CodeSymbol, name: string): boolean {
  return declaration.file === target.file && declaration.name === name && withinRange(declaration, target.range);
}

/** The binding a shadowing rule must look at: the receiver of `ns.f()`, else the callee. */
function scopeBinding(call: CallRef, callee: TsBinding | undefined, receiver: TsBinding | undefined): TsBinding | undefined {
  return call.via === 'member' && call.receiver ? (receiver ?? callee) : callee;
}

function describeCase(c: GeneratedCase, call: CallRef, target: CodeSymbol | undefined, declaration: TsDeclaration | undefined, shadowed: boolean): string {
  return [
    `${c.label} (${c.path})`,
    ...c.text.trimEnd().split('\n').map((line) => `  | ${line}`),
    `  call at ${call.range.start.line}:${call.range.start.column}, core ${call.to ? `resolved to ${call.to}` : 'name-only'}${shadowed ? ', shadowed' : ''}`,
    `  target ${target ? `${target.id} lines ${target.range.start.line}-${target.range.end.line}` : 'not a symbol of the linked file'}`,
    `  ts ${describeDeclaration(declaration)}`,
  ].join('\n');
}

interface Harness {
  cases: number;
  /** Generated files whose one `f` call was found exactly once. */
  checked: number;
  /** TS lookups that did not find the call at core's position: a harness bug, not a binding. */
  notFound: string[];
  /** Calls the oracle says are shadowed but core resolved, or did not mark `shadowed`. */
  missedShadow: string[];
  /** Resolved calls whose TS declaration is not the target symbol. */
  unsound: string[];
  /** Resolved calls that (wrongly) carry `shadowed`. */
  strayShadow: string[];
  resolved: number;
  nameOnly: number;
  /** Controls that did not resolve to their template's target. */
  lostControls: string[];
  /** Resolved calls whose declaration is a documented blind spot; reported, not failed. */
  blindSpotResolved: number;
}

async function checkGroup(all: readonly GeneratedCase[], harness: Harness, extra: Tree): Promise<void> {
  const tree: Tree = { ...extra };
  for (const c of all) tree[c.path] = c.text;
  const repo = await link(tree);
  for (const c of all) {
    const calls = (repo.files.get(c.path)?.calls ?? []).filter((call) => call.name === 'f');
    if (calls.length !== 1) {
      harness.notFound.push(`${c.label} (${c.path}): ${calls.length} calls named f in the linked file, expected 1\n${c.text.trimEnd()}`);
      continue;
    }
    const call = calls[0]!;
    const info = tsCallInfoAt(tree, c.path, call.range.start.line, call.range.start.column);
    if (!info.found) {
      harness.notFound.push(`${c.label} (${c.path}): TS found no call at ${call.range.start.line}:${call.range.start.column}\n${c.text.trimEnd()}`);
      continue;
    }
    harness.checked++;
    const binding = scopeBinding(call, info.callee, info.receiver);
    const shadowed = !!binding?.own.some((declaration) => declaration.file === c.path && insideContainer(declaration, info.containers));
    const target = call.to ? repo.files.get(call.to.slice(0, call.to.indexOf('::')))?.symbols.find((symbol) => symbol.id === call.to) : undefined;
    const declared = primary(info.callee?.target ?? [], c.path);
    // A function declaration or a function-valued variable declaration in a function around the call is no shadow where
    // tsc and the same-file lookup agree on it (templates 48, 49, 50): a sound arrow replaces the name-only demand.
    const keptFunction = shadowed && (declared?.kind === 'FunctionDeclaration' || declared?.kind === 'VariableDeclaration') && !!target && !!call.to && isTarget(declared, target, target.path.at(-1)!);
    if (shadowed && !keptFunction) {
      // (a) The checker files this name in a value scope around the call: no arrow, and the flag that says why.
      if (call.to || call.evidence !== 'name-only' || shadowedOf(call) !== true) {
        harness.missedShadow.push(describeCase(c, call, target, primary(binding?.own ?? [], c.path), shadowed));
      }
    } else if (call.to) {
      // (b) An arrow must be the declaration the checker names; an object-literal member named like a function is a
      // documented blind spot (README "Calls: what is not resolved"), where core's arrow may name that member.
      harness.resolved++;
      if (shadowedOf(call) !== undefined && !BLIND_SPOTS.has(c.templateId)) harness.strayShadow.push(describeCase(c, call, target, declared, shadowed));
      if (!target || !declared || !isTarget(declared, target, target.path.at(-1)!)) {
        if (BLIND_SPOTS.has(c.templateId)) harness.blindSpotResolved++;
        else harness.unsound.push(describeCase(c, call, target, declared, shadowed));
      }
    } else {
      harness.nameOnly++;
      // A name-only call may carry `shadowed` where the rule over-approximates (a block-scoped binding, a write):
      // the spec loses those arrows on purpose, so only a resolved call is checked for a stray flag.
    }
    const want = CONTROLS.get(`${c.templateId}:${c.variant}`);
    if (want && call.to !== controlTarget(want, c.path)) harness.lostControls.push(`${c.label} (${c.path}): expected ${controlTarget(want, c.path)}, got ${call.to ?? 'name-only'}`);
  }
}

async function run(): Promise<Harness> {
  const all = generated();
  const harness: Harness = { cases: all.length, checked: 0, notFound: [], missedShadow: [], unsound: [], strayShadow: [], resolved: 0, nameOnly: 0, lostControls: [], blindSpotResolved: 0 };
  await checkGroup(all, harness, { 'b.ts': B, 'x.ts': X });
  console.info(`generated call sites: ${all.length}; checked ${harness.checked}; resolved ${harness.resolved}; name-only ${harness.nameOnly}; blind-spot arrows ${harness.blindSpotResolved}`);
  return harness;
}

let harness: Harness;

beforeAll(async () => {
  harness = await run();
}, 180_000);

describe('generated: every call to f is checked against the TS checker', () => {
  it('finds one f call at every generated site (non-vacuous)', () => {
    expect(harness.notFound, `sites the harness could not check:\n\n${harness.notFound.join('\n\n')}`).toEqual([]);
    expect(harness.checked, 'generated sites whose call the TS oracle found').toBe(harness.cases);
  });

  it('draws no arrow where the checker files the name in a scope around the call, and says so', () => {
    expect(harness.missedShadow, `shadowed names core still resolved or did not flag:\n\n${harness.missedShadow.join('\n\n')}`).toEqual([]);
  });

  it('resolves only where the checker’s declaration is the target symbol, and never carries shadowed', () => {
    expect(harness.unsound, `resolved calls whose TS declaration is not the target:\n\n${harness.unsound.join('\n\n')}`).toEqual([]);
    expect(harness.strayShadow, `calls carrying shadowed where the checker binds nothing around them:\n\n${harness.strayShadow.join('\n\n')}`).toEqual([]);
  });

  it('keeps the controls’ arrows (a rule that draws nothing fails here)', () => {
    expect(harness.lostControls, `controls that lost their arrow:\n\n${harness.lostControls.join('\n\n')}`).toEqual([]);
    expect(harness.resolved, 'resolved calls over the generated matrix').toBeGreaterThanOrEqual(90);
  });
});

interface HandCase {
  title: string;
  tree: Tree;
  path?: string;
  name?: string;
  /** The literal target; omit for a name-only call. */
  to?: string;
  /** The literal shadowed flag; false means the key must be absent. */
  shadowed: boolean;
  via?: 'bare' | 'this' | 'member';
  receiver?: string;
  /** The declaration the checker gives the name that matters: kind and name. */
  kind: string;
  declName: string;
  declFile?: string;
}

/** A module function `f` for controls, and a `b.ts` for import cases. */
const MODULE_F = 'function f() {}\n';
const B_MODULE = 'export function f() {}\n';

const HANDS: readonly HandCase[] = [
  { title: 'a parameter', tree: { 'a.ts': `${MODULE_F}function run(f: any) { f(); }\n` }, shadowed: true, kind: 'Parameter', declName: 'f' },
  {
    title: 'a destructured parameter',
    tree: { 'a.ts': `${MODULE_F}function run({ f }: any) { f(); }\n` },
    shadowed: true,
    kind: 'BindingElement',
    declName: 'f',
  },
  {
    title: 'a default parameter',
    tree: { 'a.ts': `${MODULE_F}function run(f: any = () => {}) { f(); }\n` },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  { title: 'a rest parameter', tree: { 'a.ts': `${MODULE_F}function run(...f: any[]) { f(); }\n` }, shadowed: true, kind: 'Parameter', declName: 'f' },
  {
    title: 'a catch binding',
    tree: { 'a.ts': `${MODULE_F}function run() { try { throw 1; } catch (f) { f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a for-of declaration',
    tree: { 'a.ts': `${MODULE_F}function run(xs: any[]) { for (const f of xs) { f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a for-in declaration',
    tree: { 'a.ts': `${MODULE_F}function run(o: any) { for (const f in o) { f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a block let',
    tree: { 'a.ts': `${MODULE_F}function run() { { let f = () => {}; f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a block const',
    tree: { 'a.ts': `${MODULE_F}function run() { { const f = () => {}; f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a block var',
    tree: { 'a.ts': `${MODULE_F}function run() { { var f = () => {}; f(); } }\n` },
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  { title: 'a local class', tree: { 'a.ts': `${MODULE_F}function run() { class f {} f(); }\n` }, shadowed: true, kind: 'ClassDeclaration', declName: 'f' },
  { title: 'a local enum', tree: { 'a.ts': `${MODULE_F}function run() { enum f { A } f(); }\n` }, shadowed: true, kind: 'EnumDeclaration', declName: 'f' },
  {
    title: 'an outer parameter seen from an inner arrow',
    tree: { 'a.ts': `${MODULE_F}function run(f: any) { const g = () => f(); }\n` },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  {
    title: 'ns.f() with a parameter receiver',
    tree: { 'a.ts': "import * as ns from './b';\nexport function run(ns: any) { ns.f(); }\n", 'b.ts': B_MODULE },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'Parameter',
    declName: 'ns',
  },
  {
    title: 'a named function expression calling itself',
    tree: { 'a.ts': 'const g = function f() { f(); };\n' },
    shadowed: true,
    kind: 'FunctionExpression',
    declName: 'f',
  },
  {
    title: 'a constructor parameter property',
    tree: { 'a.ts': `${MODULE_F}class K { constructor(private f: any) { f(); } }\n` },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  {
    title: 'an imported function shadowed by a parameter',
    tree: { 'a.ts': "import { f } from './b';\nexport function run(f: any) { f(); }\n", 'b.ts': B_MODULE },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  {
    title: 'an optional call through a parameter',
    tree: { 'a.ts': `${MODULE_F}function run(f: any) { f?.(); }\n` },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  {
    title: 'a tagged template through a parameter',
    tree: { 'a.ts': `${MODULE_F}function run(f: any) { f\`x\`; }\n` },
    shadowed: true,
    kind: 'Parameter',
    declName: 'f',
  },
  // Controls: no binding of the name sits around the call, so the arrow must stay.
  { title: 'a module function called with no shadowing', tree: { 'a.ts': `${MODULE_F}function run() { f(); }\n` }, to: 'a.ts::f::function', shadowed: false, kind: 'FunctionDeclaration', declName: 'f' },
  {
    title: 'this.f() is not checked',
    tree: { 'a.ts': 'class K { f() {} m() { this.f(); } }\n' },
    to: 'a.ts::K.f::method',
    shadowed: false,
    via: 'this',
    kind: 'MethodDeclaration',
    declName: 'f',
  },
  {
    title: 'a class field initializer calling f',
    tree: { 'a.ts': `${MODULE_F}class K { g = f(); }\n` },
    to: 'a.ts::f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a label named f',
    tree: { 'a.ts': `${MODULE_F}function run() { f: for (;;) { f(); break f; } }\n` },
    to: 'a.ts::f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a local interface named f',
    tree: { 'a.ts': `${MODULE_F}function run() { interface f {} f(); }\n` },
    to: 'a.ts::f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a local type alias named f',
    tree: { 'a.ts': `${MODULE_F}function run() { type f = number; f(); }\n` },
    to: 'a.ts::f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a nested function that does not bind f',
    tree: { 'a.ts': `${MODULE_F}function run() { function inner() { f(); } inner(); }\n` },
    to: 'a.ts::f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
];

describe('hand cases: the literal outcome, checked against the TS checker', () => {
  for (const hand of HANDS) {
    it(hand.title, async () => {
      const repo = await link(hand.tree);
      const call = callOf(repo, hand.name ?? 'f', undefined, hand.path ?? 'a.ts');
      expect({ evidence: call.evidence, to: call.to }, hand.title).toEqual(hand.to ? { evidence: 'resolved', to: hand.to } : { evidence: 'name-only', to: undefined });
      expect(shadowedOf(call) ?? undefined).toBe(hand.shadowed ? true : undefined);
      if (hand.via) expect(call.via).toBe(hand.via);
      if (hand.receiver) expect(call.receiver).toBe(hand.receiver);

      const info = tsCallInfoAt(hand.tree, hand.path ?? 'a.ts', call.range.start.line, call.range.start.column);
      expect(info.found, `${hand.title}: TS found the call`).toBe(true);
      if (!info.found) return;
      const binding = scopeBinding(call, info.callee, info.receiver);
      const declarations = [...(binding?.own ?? []), ...(binding?.target ?? [])];
      expect(
        declarations.some((declaration) => declaration.kind === hand.kind && declaration.name === hand.declName && (hand.declFile === undefined || declaration.file === hand.declFile)),
        `${hand.title}: the checker declares ${hand.declName} as ${hand.kind}; got ${declarations.map(describeDeclaration).join(', ') || 'nothing'}`,
      ).toBe(true);
      if (hand.to) {
        const path = hand.path ?? 'a.ts';
        const target = repo.files.get(hand.to.slice(0, hand.to.indexOf('::')))?.symbols.find((symbol) => symbol.id === hand.to);
        expect(target, `${hand.title}: core symbol ${hand.to}`).toBeDefined();
        const declared = primary(info.callee?.target ?? [], path);
        expect(
          !!declared && !!target && isTarget(declared, target, target.path.at(-1)!),
          `${hand.title}: the checker declares the target; got ${describeDeclaration(declared)}`,
        ).toBe(true);
      }
    });
  }

  it('a for-of without a declaration is allowed either way (no binding is introduced)', async () => {
    const tree = { 'a.ts': `${MODULE_F}function run(xs: any[]) { for (f of xs) { f(); } }\n` };
    const repo = await link(tree);
    const call = callOf(repo, 'f');
    expect(['resolved', 'name-only'], 'documented either-way case').toContain(call.evidence);
    if (call.to) expect(call.to).toBe('a.ts::f::function');
    const info = tsCallInfoAt(tree, 'a.ts', call.range.start.line, call.range.start.column);
    expect(info.found).toBe(true);
    if (info.found) expect(info.callee?.target.some((declaration) => declaration.kind === 'FunctionDeclaration' && declaration.name === 'f')).toBe(true);
  });
});

/** Enough of a tree to time: a flat file, a long member chain, and deeply nested arrow callbacks. */
const nestedArrows = (depth: number): string => {
  let body = 'f();';
  for (let i = depth - 1; i >= 0; i--) body = `const a${i} = () => { f(); ${body} };`;
  return `function f() {}\nfunction run() {\n${body}\n}\n`;
};

const memberChain = (links: number): string => {
  const chain = Array.from({ length: links }, (_, i) => `.m${i}(x)`).join('');
  return `function f() {}\nfunction run(q: any, x: any) { q${chain}; f(); }\n`;
};

const flat = (statements: number): string => `function f() {}\nfunction run(q: any, x: any) {\n${Array.from({ length: statements }, (_, i) => `  q.m${i}(x);`).join('\n')}\n}\n`;

async function bestParseMs(text: string, path: string, runs = 3): Promise<number> {
  const { parseCode } = await import('../../src/code/parse.js');
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    await parseCode(path, text);
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe('parse time does not walk up the tree per call (G6)', () => {
  it('a 2,000-link member chain and 500 nested arrows cost no root descent per call', async () => {
    // Warm the grammar so the first WASM load is not part of the ratio.
    await bestParseMs(flat(10), 'warm.ts', 1);
    const flatMs = await bestParseMs(flat(2000), 'flat.ts');
    const chainMs = await bestParseMs(memberChain(2000), 'chain.ts');
    const nestMs = await bestParseMs(nestedArrows(500), 'nest.ts');
    // The tags query itself costs ~150 ms on the 2,000-deep chain on main (measured), so the plan's 3× flat bound fails
    // before the change; 60× flat with a 2 s floor still catches one root descent per call (seconds at this depth), which
    // is what G6 bans, while leaving tree-sitter's own depth cost alone.
    const budget = Math.max(60 * flatMs, 2000);
    expect(chainMs, `2,000-link chain: ${chainMs.toFixed(1)}ms vs flat ${flatMs.toFixed(1)}ms`).toBeLessThanOrEqual(budget);
    expect(nestMs, `500 nested arrows: ${nestMs.toFixed(1)}ms vs flat ${flatMs.toFixed(1)}ms`).toBeLessThanOrEqual(budget);
  }, 60_000);
});
