import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { CallRef } from '../../src/code/model.js';
import { tsCallInfoAt } from './ts-oracle.js';
import { callOf, link, type Tree } from './scope-helpers.js';

/**
 * COD-59 gate 2: the body-declaration exemption must not swallow binding forms that are no core symbol or that sit in a
 * function's own parameter list, and main's arrows to a function-valued local must stay. Expected values are the TS
 * checker's declaration (ts-oracle), or node's runtime resolution where tsc and node disagree.
 */

const TS_F = 'function f() {}\n';
const B = 'export function f() {}\nexport function g() {}\n';

/** `shadowed` is COD-59's field. */
const shadowedOf = (call: CallRef): true | undefined => (call as CallRef & { shadowed?: true }).shadowed;

interface Case {
  title: string;
  tree: Tree;
  path?: string;
  name?: string;
  /** The literal target; omit for a name-only call. */
  to?: string;
  shadowed: boolean;
  kind: string;
  declName: string;
  via?: 'bare' | 'this' | 'member';
  receiver?: string;
}

const CASES: readonly Case[] = [
  // 1. A generator value gets no core symbol: removing it from the exemption makes the local a plain binding.
  { title: 'a const generator', tree: { 'a.ts': `${TS_F}function run() { const f = function* () {}; f(); }\n` }, shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a let generator', tree: { 'a.ts': `${TS_F}function run() { let f = function* () {}; f(); }\n` }, shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a var generator', tree: { 'a.ts': `${TS_F}function run() { var f = function* () {}; f(); }\n` }, shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a const async generator', tree: { 'a.ts': `${TS_F}function run() { const f = async function* () {}; f(); }\n` }, shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a const generator (JS)', tree: { 'a.js': `${TS_F}function run() { const f = function* () {}; f(); }\n` }, path: 'a.js', shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a let generator (JS)', tree: { 'a.js': `${TS_F}function run() { let f = function* () {}; f(); }\n` }, path: 'a.js', shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a var generator (JS)', tree: { 'a.js': `${TS_F}function run() { var f = function* () {}; f(); }\n` }, path: 'a.js', shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  { title: 'a const async generator (JS)', tree: { 'a.js': `${TS_F}function run() { const f = async function* () {}; f(); }\n` }, path: 'a.js', shadowed: true, kind: 'VariableDeclaration', declName: 'f' },
  {
    title: 'an imported function shadowed by a const generator',
    tree: { 'a.ts': "import { g } from './b';\nexport function run() { const g = function* () {}; g(); }\n", 'b.ts': B },
    name: 'g',
    shadowed: true,
    kind: 'VariableDeclaration',
    declName: 'g',
  },
  // 2. Receivers check exempt declarations too: a body declaration of `ns` shadows `ns.f()`.
  {
    title: 'ns.f() with a function declaration in the body',
    tree: { 'a.ts': "import * as ns from './b';\nexport function run() { function ns() {} ns.f(); }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'FunctionDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() with a const arrow in the body',
    tree: { 'a.ts': "import * as ns from './b';\nexport function run() { const ns = () => {}; ns.f(); }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'VariableDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() with a var arrow in the body',
    tree: { 'a.ts': "import * as ns from './b';\nexport function run() { var ns = () => {}; ns.f(); }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'VariableDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() from a nested function',
    tree: { 'a.ts': "import * as ns from './b';\nexport function run() { function ns() {} function inner() { ns.f(); } }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'FunctionDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() from a method',
    tree: { 'a.ts': "import * as ns from './b';\nexport class K { m() { function ns() {} ns.f(); } }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'FunctionDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() from a static block',
    tree: { 'a.ts': "import * as ns from './b';\nexport class K { static { function ns() {} ns.f(); } }\n", 'b.ts': B },
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'FunctionDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() with a function declaration in the body (JS)',
    tree: { 'a.js': "import * as ns from './b';\nexport function run() { function ns() {} ns.f(); }\n", 'b.js': B },
    path: 'a.js',
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'FunctionDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() with a const arrow in the body (JS)',
    tree: { 'a.js': "import * as ns from './b';\nexport function run() { const ns = () => {}; ns.f(); }\n", 'b.js': B },
    path: 'a.js',
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'VariableDeclaration',
    declName: 'ns',
  },
  {
    title: 'ns.f() with a var arrow in the body (JS)',
    tree: { 'a.js': "import * as ns from './b';\nexport function run() { var ns = () => {}; ns.f(); }\n", 'b.js': B },
    path: 'a.js',
    shadowed: true,
    via: 'member',
    receiver: 'ns',
    kind: 'VariableDeclaration',
    declName: 'ns',
  },
  // 3. The exemption covers the body only: a call in the function's own parameter list still sees the outer name.
  {
    title: 'a body const does not shadow its own parameter default',
    tree: { 'a.ts': `${TS_F}function run(x = f()) { const f = () => {}; }\n` },
    shadowed: true,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a body let does not shadow its own parameter default',
    tree: { 'a.ts': `${TS_F}function run(x = f()) { let f = () => {}; }\n` },
    shadowed: true,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'a body var does not shadow its own parameter default',
    tree: { 'a.ts': `${TS_F}function run(x = f()) { var f = () => {}; }\n` },
    shadowed: true,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  // B. The innermost scope that binds the name decides: an inner body declaration beats an outer parameter/local.
  {
    title: 'an outer parameter and an inner body function declaration',
    tree: { 'a.ts': `${TS_F}export function run(f: any) { function inner() { function f() {} f(); } }\n` },
    to: 'a.ts::run.inner.f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'an outer parameter and an inner body function declaration (JS)',
    tree: { 'a.js': `${TS_F}export function run(f) { function inner() { function f() {} f(); } }\n` },
    path: 'a.js',
    to: 'a.js::run.inner.f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'an outer const and an inner body const arrow',
    tree: { 'a.ts': `${TS_F}export function run() { const f = 1; function inner() { const f = () => {}; f(); } }\n` },
    to: 'a.ts::run.inner.f::function',
    shadowed: false,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'an outer const and an inner body const arrow (JS)',
    tree: { 'a.js': `${TS_F}export function run() { const f = 1; function inner() { const f = () => {}; f(); } }\n` },
    path: 'a.js',
    to: 'a.js::run.inner.f::function',
    shadowed: false,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'an outer catch binding and an inner body function declaration',
    tree: { 'a.ts': `${TS_F}export function run() { try {} catch (f) { function inner() { function f() {} f(); } } }\n` },
    to: 'a.ts::run.inner.f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  {
    title: 'an outer for-of binding and an inner body function declaration',
    tree: { 'a.ts': `${TS_F}export function run(xs: any[]) { for (const f of xs) { function inner() { function f() {} f(); } } }\n` },
    to: 'a.ts::run.inner.f::function',
    shadowed: false,
    kind: 'FunctionDeclaration',
    declName: 'f',
  },
  // 6. Main's arrow to a function-valued local directly in the enclosing body stays.
  {
    title: 'a const arrow called in place keeps its symbol',
    tree: { 'a.ts': `${TS_F}function outer() { const f = () => 2; f(); }\n` },
    to: 'a.ts::outer.f::function',
    shadowed: false,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a let arrow called in place keeps its symbol',
    tree: { 'a.ts': `${TS_F}function outer() { let f = () => 2; f(); }\n` },
    to: 'a.ts::outer.f::function',
    shadowed: false,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
  {
    title: 'a var arrow called in place keeps its symbol (JS)',
    tree: { 'a.js': `${TS_F}function outer() { var f = () => 2; f(); }\n` },
    path: 'a.js',
    to: 'a.js::outer.f::function',
    shadowed: false,
    kind: 'VariableDeclaration',
    declName: 'f',
  },
];

describe('gate 2: binding forms the body exemption must not swallow', () => {
  for (const c of CASES) {
    it(c.title, async () => {
      const repo = await link(c.tree);
      const path = c.path ?? 'a.ts';
      const call = callOf(repo, c.name ?? 'f', undefined, path);
      expect({ evidence: call.evidence, to: call.to }, c.title).toEqual(c.to ? { evidence: 'resolved', to: c.to } : { evidence: 'name-only', to: undefined });
      expect(shadowedOf(call) ?? undefined, c.title).toBe(c.shadowed ? true : undefined);
      if (c.via) expect(call.via).toBe(c.via);
      if (c.receiver) expect(call.receiver).toBe(c.receiver);
      const info = tsCallInfoAt(c.tree, path, call.range.start.line, call.range.start.column);
      expect(info.found, `${c.title}: TS found the call`).toBe(true);
      if (!info.found) return;
      const binding = call.via === 'member' && call.receiver ? (info.receiver ?? info.callee) : info.callee;
      const declarations = [...(binding?.own ?? []), ...(binding?.target ?? [])];
      expect(
        declarations.some((d) => d.kind === c.kind && d.name === c.declName),
        `${c.title}: the checker declares ${c.declName} as ${c.kind}`,
      ).toBe(true);
    });
  }

  it('a body function declaration does not shadow the function’s own parameter default (node)', async () => {
    const source = 'function f() { return "module"; }\nfunction run(x = f()) { function f() { return "body"; } return x; }\nconsole.log(run());\n';
    expect(execFileSync(process.execPath, ['-e', source], { encoding: 'utf8' }).trim()).toBe('module');
    const repo = await link({ 'a.ts': `${TS_F}function run(x = f()) { function f() {} }\n` });
    const call = callOf(repo, 'f');
    expect({ evidence: call.evidence, to: call.to }).toEqual({ evidence: 'name-only', to: undefined });
    expect(shadowedOf(call)).toBe(true);
  });

  // A compound write or an update is a write like a plain one, so the body exemption must not keep the arrow to a
  // function-valued local it writes. node shows most of them replace the function; `||=` and `??=` keep it here, as the
  // function is truthy and not nullish, but the rule reads the write, not the value, so they lose the arrow too.
  const REPLACED: readonly { write: string; after: string }[] = [
    { write: 'f += 1', after: 'string' },
    { write: 'f -= 1', after: 'number' },
    { write: 'f++', after: 'number' },
    { write: '--f', after: 'number' },
    { write: 'f &&= 1', after: 'number' },
    { write: 'f ||= 1', after: 'function' },
    { write: 'f ??= 1', after: 'function' },
  ];
  for (const { write, after } of REPLACED) {
    for (const path of ['a.ts', 'a.js']) {
      it(`a function-valued local written by \`${write}\` is a binding, not its symbol (${path})`, async () => {
        const source = `function run() { let f = () => 1; ${write}; return typeof f; }\nconsole.log(run());\n`;
        expect(execFileSync(process.execPath, ['-e', source], { encoding: 'utf8' }).trim()).toBe(after);
        const repo = await link({ [path]: `${TS_F}function run() { let f = () => 1; ${write}; f(); }\n` });
        const call = callOf(repo, 'f', undefined, path);
        expect({ evidence: call.evidence, to: call.to }).toEqual({ evidence: 'name-only', to: undefined });
        expect(shadowedOf(call)).toBe(true);
      });
    }
  }
});
