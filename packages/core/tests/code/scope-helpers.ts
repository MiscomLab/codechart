import { expect } from 'vitest';
import type { CallRef } from '../../src/code/model.js';
import { parseCode, type ParsedFile } from '../../src/code/parse.js';
import { linkCode } from '../../src/code/resolve/link.js';
import { createResolver } from '../../src/code/resolve/resolver.js';

/** Shared harnesses of the COD-59 scope tests: in-memory parsing and linking, and call lookup. */

export type Tree = Record<string, string>;
export type LinkedFiles = Map<string, ParsedFile>;

export interface Repo {
  tree: Tree;
  files: Map<string, ParsedFile>;
}

/** Parses and links an in-memory repo, as `calls.test.ts` does. */
export async function link(tree: Tree): Promise<Repo> {
  const parsed = (await Promise.all(Object.entries(tree).map(([path, text]) => parseCode(path, text)))).filter((f): f is ParsedFile => !!f);
  const linked = linkCode(parsed, createResolver(Object.keys(tree), (path) => tree[path]));
  return { tree, files: new Map(linked.map((f) => [f.file.path, f])) };
}

/** Parses and links an in-memory repo keyed by path: the Python tests' shape. */
export async function linkFiles(tree: Tree): Promise<LinkedFiles> {
  return (await link(tree)).files;
}

const fileOf = (repo: Repo, path = 'a.ts'): ParsedFile => repo.files.get(path)!;

export const fileOfFiles = (files: LinkedFiles, path = 'a.py'): ParsedFile => files.get(path)!;

/** The one call named `name`, optionally made from the symbol `caller` (`run`, `run.inner`, `K.m`…). */
export function callOf(repo: Repo, name: string, caller?: string, path = 'a.ts'): CallRef {
  const calls = fileOf(repo, path).calls.filter((c) => c.name === name && (!caller || c.from.startsWith(`${path}::${caller}::`)));
  expect(calls.length, `calls named ${name}${caller ? ` from ${caller}` : ''} in ${path}`).toBe(1);
  return calls[0]!;
}

/** Every call named `name` in the file, in source order. */
export const callsNamed = (files: LinkedFiles, name: string, path = 'a.py'): CallRef[] => fileOfFiles(files, path).calls.filter((c) => c.name === name);
