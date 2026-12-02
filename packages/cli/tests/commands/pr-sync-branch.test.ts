import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncReview } from '../../src/commands/pr-sync.js';
import { specInDescription } from '../../src/pr/description.js';
import { gitlabBranchTargets, targetsFromEnv, type Review } from '../../src/pr/platforms.js';
import { prBlock } from '../../src/render/pr.js';
import type { Spec } from '@codechart/core';
import { git, makeSandbox, removeSandbox, type Sandbox } from '../../../../tests/helpers/sandbox.js';
import { runCli } from '../../../../tests/helpers/cli.js';

const spec = (path: string): Spec => ({
  title: 'Invoices',
  kind: 'summary',
  nodes: [{ id: 'inv', label: 'invoice service', kind: 'service', status: 'new', layer: 'backend', path }],
  edges: [],
});

interface Mr {
  description?: string | null;
  sha: string;
  diff_refs: { base_sha?: string; head_sha?: string } | null;
}

interface Call {
  method: string;
  url: string;
  token: string | null;
  body?: string;
}

interface FakeOptions {
  /** Successively returned upload URLs; the last repeats. */
  uploads?: string[];
  /** MR iid -> HTTP status for its PUT. */
  putStatus?: Record<string, number>;
  /** MR iid -> HTTP status for its GETs. */
  getStatus?: Record<string, number>;
  /** The branch's head commit, as the branches API reports it; an array answers successive reads, the last repeats. */
  branch?: string | string[];
  /** HTTP status for the branches API. */
  branchStatus?: number;
  /** MR iid -> pipelines answer (default []), or a function returning the next answer. */
  pipelines?: Record<string, unknown | (() => unknown)>;
  /** MR iid -> HTTP status for its pipelines GET. */
  pipelineStatus?: Record<string, number>;
}

/** A GitLab API fake: GET answers per MR iid (the last repeats), uploads in order, and PUT bodies recorded. */
function fakeGitlab(answers: Record<string, Mr[]>, opts: FakeOptions = {}) {
  const calls: Call[] = [];
  const reads: Record<string, number> = {};
  const puts: Record<string, string> = {};
  let upload = 0;
  let branchRead = 0;
  const f = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? init.body : undefined;
    calls.push({ method, url, token: new Headers(init.headers).get('private-token'), ...(body === undefined ? {} : { body }) });
    if (url.endsWith('/uploads')) {
      const list = opts.uploads ?? ['/uploads/x/map.svg'];
      return new Response(JSON.stringify({ url: list[Math.min(upload++, list.length - 1)] }), { status: 200 });
    }
    if (url.includes('/repository/branches/')) {
      if (opts.branchStatus !== undefined) return new Response('nope', { status: opts.branchStatus });
      const id = Array.isArray(opts.branch) ? opts.branch[Math.min(branchRead++, opts.branch.length - 1)] : opts.branch;
      return new Response(JSON.stringify({ commit: { id: id ?? '' } }), { status: 200 });
    }
    if (/\/merge_requests\/(\d+)\/pipelines/.test(url)) {
      const iid = /merge_requests\/(\d+)\/pipelines/.exec(url)![1]!;
      const status = opts.pipelineStatus?.[iid];
      if (status !== undefined) return new Response('boom', { status });
      const answer = opts.pipelines?.[iid] ?? [];
      return new Response(JSON.stringify(typeof answer === 'function' ? answer() : answer), { status: 200 });
    }
    const iid = /merge_requests\/(\d+)$/.exec(url)![1]!;
    if (method === 'PUT') {
      const status = opts.putStatus?.[iid];
      if (status !== undefined) return new Response('{"message":"403 Forbidden"}', { status });
      puts[iid] = (JSON.parse(body ?? '{}') as { description?: string }).description ?? '';
      return new Response('{}', { status: 200 });
    }
    const status = opts.getStatus?.[iid];
    if (status !== undefined) return new Response('boom', { status });
    const list = answers[iid]!;
    const at = Math.min(reads[iid] ?? 0, list.length - 1);
    reads[iid] = (reads[iid] ?? 0) + 1;
    return new Response(JSON.stringify({ description: mapSection, ...list[at] }), { status: 200 });
  }) as typeof fetch;
  return { f, calls, puts };
}

const created = '2026-12-02T11:25:00.000Z';

const envFor = (sha: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  GITLAB_CI: 'true',
  CI_PIPELINE_SOURCE: 'push',
  CI_API_V4_URL: 'https://gl.example/api/v4',
  CI_PROJECT_ID: '42',
  CI_PROJECT_PATH: 'g/r',
  CODECHART_GITLAB_TOKEN: 'tok',
  CI_COMMIT_SHA: sha,
  CI_COMMIT_REF_NAME: 'main',
  CI_PIPELINE_CREATED_AT: created,
  ...extra,
});

const noWait = async (): Promise<void> => {};

const ready = (sha: string, base = 'b'): Mr => ({ sha, diff_refs: { base_sha: base, head_sha: sha } });

/** MR answers default to a description with a codechart map; pass `description` to test a map-free MR. */
const mapSection = prBlock(spec('src/inv.ts'), undefined, 'old.svg');

const mrGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.url.includes('/merge_requests/') && !c.url.includes('/pipelines'));
const branchGets = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.url.includes('/repository/branches/'));
const pipelineGets = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.url.includes('/pipelines'));

// A failed assertion must not leave exit code 1 for the tests after it.
afterEach(() => {
  process.exitCode = undefined;
});

describe('gitlabBranchTargets', () => {
  let sb: Sandbox;
  let c0: string;
  let c1: string;
  let c2: string;
  beforeEach(() => {
    sb = makeSandbox('pr-sync-branch', { git: 'init' });
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'c0');
    c0 = git(sb.repo, 'rev-parse', 'HEAD').trim();
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'c1');
    c1 = git(sb.repo, 'rev-parse', 'HEAD').trim();
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'c2');
    c2 = git(sb.repo, 'rev-parse', 'HEAD').trim();
  });
  afterEach(() => removeSandbox(sb.tmp));

  it('resolves an MR whose diff refs end at this pipeline commit', async () => {
    const { f, calls } = fakeGitlab({ 7: [{ sha: c1, diff_refs: { base_sha: 'b7', head_sha: c1 } }] });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, noWait);
    expect(target!.name).toBe('MR !7');
    const review = (await target!.resolve()) as Review;
    expect('skip' in review).toBe(false);
    expect([review.name, review.base, review.head]).toEqual(['MR !7', 'b7', c1]);
    expect(`${pipelineGets(calls)[0]!.method} ${pipelineGets(calls)[0]!.url} ${pipelineGets(calls)[0]!.token}`).toBe(
      'GET https://gl.example/api/v4/projects/42/merge_requests/7/pipelines?per_page=100 tok',
    );
    expect(`${mrGets(calls)[0]!.method} ${mrGets(calls)[0]!.url} ${mrGets(calls)[0]!.token}`).toBe(
      'GET https://gl.example/api/v4/projects/42/merge_requests/7 tok',
    );
  });

  it('keeps every open MR, in the order GitLab lists them', async () => {
    const { f } = fakeGitlab({ 7: [ready(c1, 'b7')], 9: [ready(c1, 'b9')] });
    const targets = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' }), sb.repo, f, noWait);
    expect(targets.map((t) => t.name)).toEqual(['MR !7', 'MR !9']);
    const reviews = await Promise.all(targets.map((t) => t.resolve()));
    expect(reviews.map((r) => [(r as Review).name, (r as Review).base])).toEqual([
      ['MR !7', 'b7'],
      ['MR !9', 'b9'],
    ]);
  });

  it('keeps only MRs whose target project is this one', async () => {
    const { f, calls } = fakeGitlab({ 7: [ready(c1)] });
    const targets = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'other/r!3,g/r!7,g/r2!5,x/g/r!6' }), sb.repo, f, noWait);
    expect(targets.map((t) => t.name)).toEqual(['MR !7']);
    await targets[0]!.resolve();
    expect(calls.filter((c) => /\/merge_requests\/(3|5|6)$/.test(c.url))).toEqual([]);
  });

  it('matches a nested project path exactly', async () => {
    const { f } = fakeGitlab({ 12: [ready(c1)] });
    const targets = gitlabBranchTargets(envFor(c1, { CI_PROJECT_PATH: 'a/b/c', CI_OPEN_MERGE_REQUESTS: 'a/b/c!12' }), sb.repo, f, noWait);
    expect(targets.map((t) => t.name)).toEqual(['MR !12']);
  });

  it('lists an MR once even when GitLab lists it twice', async () => {
    const { f } = fakeGitlab({ 7: [ready(c1)] });
    const targets = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7, g/r!7' }), sb.repo, f, noWait);
    expect(targets.map((t) => t.name)).toEqual(['MR !7']);
  });

  it('trims the spaces GitLab puts around entries and iids', () => {
    const { f } = fakeGitlab({ 7: [ready(c1)], 9: [ready(c1)] });
    const targets = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7 , g/r!9' }), sb.repo, f, noWait);
    expect(targets.map((t) => t.name)).toEqual(['MR !7', 'MR !9']);
  });

  it('compares the project path case-sensitively', () => {
    const { f } = fakeGitlab({});
    expect(gitlabBranchTargets(envFor(c1, { CI_PROJECT_PATH: 'G/R', CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, noWait)).toEqual([]);
  });

  it('ignores malformed entries', () => {
    const { f } = fakeGitlab({});
    expect(gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!,g/r!x,g/r,!7' }), sb.repo, f, noWait)).toEqual([]);
  });

  it('does nothing without the variable, and checks no other variable or fetch', () => {
    const f = (async () => {
      throw new Error('must not fetch');
    }) as typeof fetch;
    expect(gitlabBranchTargets({}, sb.repo, f)).toEqual([]);
    expect(gitlabBranchTargets({ CI_OPEN_MERGE_REQUESTS: '' }, sb.repo, f)).toEqual([]);
    expect(gitlabBranchTargets({ CI_OPEN_MERGE_REQUESTS: '   ' }, sb.repo, f)).toEqual([]);
  });

  it('is a branch pipeline with nothing to do when GitLab lists no open MR', () => {
    const result = targetsFromEnv({ GITLAB_CI: 'true' }, sb.repo);
    expect(result.branch).toBe(true);
    expect(result.targets).toEqual([]);
  });

  it('needs no token for an MR that targets another project', () => {
    const { f } = fakeGitlab({});
    expect(gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'other/r!3', CODECHART_GITLAB_TOKEN: '' }), sb.repo, f)).toEqual([]);
  });

  it.each([
    'CI_API_V4_URL',
    'CI_PROJECT_ID',
    'CODECHART_GITLAB_TOKEN',
    'CI_COMMIT_SHA',
    'CI_COMMIT_REF_NAME',
    'CI_PIPELINE_CREATED_AT',
  ])('needs %s to resolve an open MR', (name) => {
    const env = { ...envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), [name]: undefined };
    expect(() => gitlabBranchTargets(env, sb.repo)).toThrow(`${name} is not set`);
  });

  it('needs CI_PROJECT_PATH before deciding which listed MR is ours', () => {
    const env = { ...envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'other/r!3' }), CI_PROJECT_PATH: undefined };
    expect(() => gitlabBranchTargets(env, sb.repo)).toThrow('CI_PROJECT_PATH is not set');
  });

  it('a merge request pipeline uses its own MR even when CI_OPEN_MERGE_REQUESTS is set', async () => {
    const { f, calls } = fakeGitlab({ 7: [ready(c1)], 9: [ready(c1)] });
    const result = targetsFromEnv(
      envFor(c1, { CI_MERGE_REQUEST_IID: '7', CI_MERGE_REQUEST_DIFF_BASE_SHA: 'b1', CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' }),
      sb.repo,
      f,
      noWait,
    );
    expect(result.branch).toBe(false);
    expect(result.targets.map((t) => t.name)).toEqual(['MR !7']);
    const review = (await result.targets[0]!.resolve()) as Review;
    expect([review.base, review.head]).toEqual(['b1', c1]);
    expect(calls).toEqual([]);
  });

  it('a merge request pipeline checks no MR pipelines', async () => {
    const { f, calls } = fakeGitlab({ 7: [ready(c1)] });
    const result = targetsFromEnv(envFor(c1, { CI_MERGE_REQUEST_IID: '7', CI_MERGE_REQUEST_DIFF_BASE_SHA: 'b1' }), sb.repo, f, noWait);
    await result.targets[0]!.resolve();
    expect(pipelineGets(calls)).toEqual([]);
  });

  it('an MR behind this commit is read again until GitLab catches up', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab(
      {
        7: [
          { sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } },
          { sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } },
          { sha: c1, diff_refs: { base_sha: 'bNew', head_sha: c1 } },
        ],
      },
      { branch: c1 },
    );
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    const review = (await target!.resolve()) as Review;
    expect([review.base, review.head]).toEqual(['bNew', c1]);
    expect(waits).toEqual([5000, 5000]);
    expect(mrGets(calls)).toHaveLength(3);
    expect(branchGets(calls)).toHaveLength(2);
  });

  it('gives up after six reads when the MR never catches up', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } }] }, { branch: c1 });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    await expect(target!.resolve()).rejects.toThrow(
      `MR !7 still shows ${c0.slice(0, 7)} and not this pipeline's commit ${c1.slice(0, 7)} after 30s; run the pipeline again`,
    );
    expect(mrGets(calls)).toHaveLength(6);
    expect(branchGets(calls)).toHaveLength(6);
    expect(waits).toHaveLength(5);
  });

  it('gives up when GitLab reports no diff, and resolves once one appears', async () => {
    const { f, calls } = fakeGitlab({ 7: [{ sha: c1, diff_refs: null }] }, { branch: c1 });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, noWait);
    await expect(target!.resolve()).rejects.toThrow('MR !7 has no diff yet after 30s; run the pipeline again');
    expect(mrGets(calls)).toHaveLength(6);

    const later = fakeGitlab(
      { 7: [{ sha: c1, diff_refs: null }, { sha: c1, diff_refs: { base_sha: 'b1', head_sha: c1 } }] },
      { branch: c1 },
    );
    const [again] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, later.f, noWait);
    expect(((await again!.resolve()) as Review).base).toBe('b1');
  });

  it('waits for a rebased MR instead of skipping it', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab(
      {
        7: [
          { sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } },
          { sha: c1, diff_refs: { base_sha: 'bNew', head_sha: c1 } },
        ],
      },
      { branch: c1 },
    );
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    const review = (await target!.resolve()) as Review;
    expect([review.base, review.head]).toEqual(['bNew', c1]);
    expect(waits).toEqual([5000]);
    expect(mrGets(calls)).toHaveLength(2);
    expect(branchGets(calls)).toHaveLength(1);
    expect(branchGets(calls).map((c) => c.token)).toEqual(['tok']);
  });

  it('skips when a newer push lands while it waits', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ sha: c0, diff_refs: { base_sha: 'b', head_sha: c0 } }] }, { branch: [c1, c2] });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    expect(await target!.resolve()).toEqual({ skip: `MR !7 moved on to ${c2.slice(0, 7)}; the run for it draws the map` });
    expect(waits).toEqual([5000]);
    expect(mrGets(calls)).toHaveLength(2);
    expect(branchGets(calls)).toHaveLength(2);
  });

  it('skips when the branch moved on to a newer commit', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } }] }, { branch: c2 });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    expect(await target!.resolve()).toEqual({ skip: `MR !7 moved on to ${c2.slice(0, 7)}; the run for it draws the map` });
    expect(waits).toEqual([]);
    expect(mrGets(calls)).toHaveLength(1);
    expect(branchGets(calls)).toHaveLength(1);
  });

  it('an HTTP error reading the MR fails at once', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [ready(c1)] }, { getStatus: { 7: 500 } });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    await expect(target!.resolve()).rejects.toThrow('reading the MR failed: HTTP 500 boom');
    expect(pipelineGets(calls)).toHaveLength(1);
    expect(mrGets(calls)).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('an HTTP error reading the branch fails at once', async () => {
    const { f, calls } = fakeGitlab({ 7: [{ sha: c0, diff_refs: { base_sha: 'bOld', head_sha: c0 } }] }, { branchStatus: 404 });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, noWait);
    await expect(target!.resolve()).rejects.toThrow('reading the branch failed: HTTP 404 nope');
    expect(mrGets(calls)).toHaveLength(1);
    expect(branchGets(calls)).toHaveLength(1);
  });

  it('URL-encodes a branch name with a slash', async () => {
    const { f, calls } = fakeGitlab(
      { 7: [{ sha: c1, diff_refs: null }, { sha: c1, diff_refs: { base_sha: 'b1', head_sha: c1 } }] },
      { branch: c1 },
    );
    const [target] = gitlabBranchTargets(
      envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7', CI_COMMIT_REF_NAME: 'feat/x' }),
      sb.repo,
      f,
      noWait,
    );
    expect(((await target!.resolve()) as Review).base).toBe('b1');
    expect(branchGets(calls)[0]!.url).toBe('https://gl.example/api/v4/projects/42/repository/branches/feat%2Fx');
  });

  it('never resolves with a missing diff base', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ sha: c1, diff_refs: { head_sha: c1 } }] }, { branch: c1 });
    const [target] = gitlabBranchTargets(envFor(c1, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), sb.repo, f, async (ms) => void waits.push(ms));
    await expect(target!.resolve()).rejects.toThrow('MR !7 has no diff yet after 30s; run the pipeline again');
    expect(mrGets(calls)).toHaveLength(6);
    expect(branchGets(calls)).toHaveLength(6);
    expect(waits).toHaveLength(5);
  });
});

describe('syncReview in a GitLab branch pipeline', () => {
  let sb: Sandbox;
  let early: string;
  let late: string;
  let head: string;
  let ahead: string;
  beforeEach(() => {
    sb = makeSandbox('pr-sync-branch-run', { git: 'init' });
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'first');
    early = git(sb.repo, 'rev-parse', 'HEAD').trim();
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'second');
    late = git(sb.repo, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(sb.repo, 'src'));
    writeFileSync(join(sb.repo, 'src', 'inv.ts'), 'export {};\n');
    writeFileSync(join(sb.repo, 'src', 'later.ts'), 'export {};\n');
    git(sb.repo, 'add', '.');
    git(sb.repo, 'commit', '-q', '-m', 'work');
    head = git(sb.repo, 'rev-parse', 'HEAD').trim();
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'later push');
    ahead = git(sb.repo, 'rev-parse', 'HEAD').trim();
  });
  afterEach(() => removeSandbox(sb.tmp));

  const specA = spec('src/inv.ts');
  const specB = spec('src/later.ts');
  const bodyA = `Seven text.\n\n${prBlock(specA, undefined, 'old7.svg')}\nSeven end.`;
  const bodyB = `Nine text.\n\n${prBlock(specB, undefined, 'old9.svg')}\nNine end.`;
  const mrs = () => ({
    7: [{ description: bodyA, sha: head, diff_refs: { base_sha: early, head_sha: head } }],
    9: [{ description: bodyB, sha: head, diff_refs: { base_sha: late, head_sha: head } }],
  });

  async function sync(f: typeof fetch, extra: NodeJS.ProcessEnv = {}): Promise<string> {
    let out = '';
    await syncReview(
      { stdout: (s) => (out += s), stderr: () => {}, home: sb.home, env: envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9', ...extra }) },
      sb.repo,
      { fetch: f, wait: noWait },
    );
    return out;
  }

  const cli = (f: typeof fetch, env: NodeJS.ProcessEnv, wait: (ms: number) => Promise<void> = noWait) =>
    runCli({ cwd: sb.repo, home: sb.home, env, fetch: f, wait }, ['pr-sync']);

  it('updates every open MR with its own text, spec and image', async () => {
    const both = fakeGitlab(mrs(), { uploads: ['/uploads/a/map.svg', '/uploads/b/map.svg'] });
    expect(await sync(both.f)).toBe('codechart: updated the map in MR !7\ncodechart: updated the map in MR !9\n');
    expect(both.calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual([
      'https://gl.example/api/v4/projects/42/merge_requests/7',
      'https://gl.example/api/v4/projects/42/merge_requests/9',
    ]);
    const put7 = both.puts['7']!;
    const put9 = both.puts['9']!;
    expect(put7).toContain('Seven text.');
    expect(put7).toContain('Seven end.');
    expect(put7).not.toContain('Nine text.');
    expect(specInDescription(put7)).toEqual(specA);
    expect(put7).toContain('/uploads/a/map.svg');
    expect(put7).not.toContain('/uploads/b/map.svg');
    expect(put9).toContain('Nine text.');
    expect(put9).toContain('Nine end.');
    expect(put9).not.toContain('Seven text.');
    expect(specInDescription(put9)).toEqual(specB);
    expect(put9).toContain('/uploads/b/map.svg');
    expect(put9).not.toContain('/uploads/a/map.svg');
    // MR !9's result does not depend on MR !7 having run first.
    const solo = fakeGitlab({ 9: mrs()[9] }, { uploads: ['/uploads/b/map.svg'] });
    expect(await sync(solo.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!9' })).toBe('codechart: updated the map in MR !9\n');
    expect(solo.puts['9']).toBe(put9);
  });

  it('reports a failed MR, updates the other, and exits 1', async () => {
    const { f, puts } = fakeGitlab(mrs(), { uploads: ['/uploads/a/map.svg', '/uploads/b/map.svg'], putStatus: { 7: 403 } });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' }));
    expect(r.err).toBe('codechart: MR !7: updating the MR failed: HTTP 403 {"message":"403 Forbidden"}\ncodechart: 1 of 2 merge requests failed\n');
    expect(r.code).toBe(1);
    expect(specInDescription(puts['9']!)).toEqual(specB);
    expect(puts['9']).toContain('/uploads/b/map.svg');
    expect(puts['9']).not.toContain('/uploads/a/map.svg');
    const solo = fakeGitlab({ 9: mrs()[9] }, { uploads: ['/uploads/b/map.svg'] });
    await sync(solo.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!9' });
    expect(puts['9']).toBe(solo.puts['9']);
  });

  it('reports a failed lookup, keeps the MR updated before it, and exits 1', async () => {
    const { f, puts } = fakeGitlab(mrs(), { uploads: ['/uploads/a/map.svg', '/uploads/b/map.svg'], getStatus: { 9: 500 } });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' }));
    expect(r.err).toBe('codechart: MR !9: reading the MR failed: HTTP 500 boom\ncodechart: 1 of 2 merge requests failed\n');
    expect(r.code).toBe(1);
    expect(specInDescription(puts['7']!)).toEqual(specA);
    expect(puts['9']).toBeUndefined();
  });

  it('runs a mixed set: one lookup fails, one has no map, one updates', async () => {
    const bodyC = `Eleven text.\n\n${prBlock(specA, undefined, 'old11.svg')}\nEleven end.`;
    const { f, calls, puts } = fakeGitlab(
      {
        9: [{ description: 'Nine text.', sha: head, diff_refs: { base_sha: late, head_sha: head } }],
        11: [{ description: bodyC, sha: head, diff_refs: { base_sha: early, head_sha: head } }],
      },
      { uploads: ['/uploads/c/map.svg'], getStatus: { 7: 500 } },
    );
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9,g/r!11' }));
    expect(r.out).toBe('codechart: MR !9 has no codechart map in its description; nothing to do\ncodechart: updated the map in MR !11\n');
    expect(r.err).toBe('codechart: MR !7: reading the MR failed: HTTP 500 boom\ncodechart: 1 of 3 merge requests failed\n');
    expect(r.code).toBe(1);
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual(['https://gl.example/api/v4/projects/42/merge_requests/11']);
    expect(calls.filter((c) => c.url.endsWith('/uploads'))).toHaveLength(1);
    expect(mrGets(calls).filter((c) => c.url.endsWith('/merge_requests/9'))).toHaveLength(1);
    expect(puts['9']).toBeUndefined();
  });

  // GitLab sends `description: null` for an MR with no description.
  it.each([['text without a map', 'Just text.'], ['no description', null]])('a map-free MR (%s) stops before waiting for diff refs', async (_name, description) => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ description, sha: head, diff_refs: null }] });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), async (ms) => void waits.push(ms));
    expect(r.out).toBe('codechart: MR !7 has no codechart map in its description; nothing to do\n');
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(pipelineGets(calls)).toHaveLength(1);
    expect(mrGets(calls)).toHaveLength(1);
    expect(branchGets(calls)).toEqual([]);
    expect(waits).toEqual([]);
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(false);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a map-free MR behind this commit also stops before waiting', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab({ 7: [{ description: 'Just text.', sha: early, diff_refs: { base_sha: 'b', head_sha: early } }] });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), async (ms) => void waits.push(ms));
    expect(r.out).toBe('codechart: MR !7 has no codechart map in its description; nothing to do\n');
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(mrGets(calls)).toHaveLength(1);
    expect(branchGets(calls)).toEqual([]);
    expect(waits).toEqual([]);
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(false);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('fails when the only MR has no diff yet, without uploading', async () => {
    const { f, puts } = fakeGitlab({ 7: [{ description: bodyA, sha: head, diff_refs: null }] }, { branch: head });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }));
    expect(r.err).toBe('codechart: MR !7: MR !7 has no diff yet after 30s; run the pipeline again\ncodechart: 1 of 1 merge requests failed\n');
    expect(r.code).toBe(1);
    expect(puts).toEqual({});
  });

  it('skips every MR and keeps going when the branch moved on', async () => {
    const stale = (base: string) => [{ sha: early, diff_refs: { base_sha: base, head_sha: early } }];
    const { f, calls, puts } = fakeGitlab({ 7: stale('b7'), 9: stale('b9') }, { branch: ahead });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' }));
    expect(r.out).toBe(
      `codechart: skipped: MR !7 moved on to ${ahead.slice(0, 7)}; the run for it draws the map\n` +
        `codechart: skipped: MR !9 moved on to ${ahead.slice(0, 7)}; the run for it draws the map\n`,
    );
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(false);
    expect(puts).toEqual({});
  });

  it('skips an MR that moved on, with no upload and exit 0', async () => {
    const { f, calls, puts } = fakeGitlab({ 7: [{ description: bodyA, sha: ahead, diff_refs: { base_sha: 'b', head_sha: ahead } }] }, { branch: ahead });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }));
    expect(r.out).toBe(`codechart: skipped: MR !7 moved on to ${ahead.slice(0, 7)}; the run for it draws the map\n`);
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(false);
    expect(puts).toEqual({});
  });

  it('leaves an MR that gets an MR pipeline for this push to it', async () => {
    const waits: number[] = [];
    const { f, calls } = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: 'refs/merge-requests/7/head', sha: head, created_at: created }] } },
    );
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), async (ms) => void waits.push(ms));
    expect(r.out).toBe('codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n');
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(pipelineGets(calls)).toHaveLength(1);
    expect(mrGets(calls)).toEqual([]);
    expect(branchGets(calls)).toEqual([]);
    expect(waits).toEqual([]);
    expect(calls.some((c) => c.url.endsWith('/uploads') || c.method === 'PUT')).toBe(false);
  });

  it.each(['merge', 'train'])('a /%s pipeline created just after this one counts', async (kind) => {
    const at = new Date(Date.parse(created) + 1000).toISOString();
    const { f, calls } = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: `refs/merge-requests/7/${kind}`, sha: 'other', created_at: at }] } },
    );
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }));
    expect(r.out).toBe('codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n');
    expect(mrGets(calls)).toEqual([]);
  });

  it('a merge pipeline needs to be within two minutes of this pipeline', async () => {
    const at = (ms: number) => new Date(Date.parse(created) + ms).toISOString();
    const near = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: 'refs/merge-requests/7/merge', sha: 'x', created_at: at(-60_000) }] } },
    );
    expect(await sync(near.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe(
      'codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n',
    );
    const old = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: 'refs/merge-requests/7/merge', sha: 'x', created_at: at(-600_000) }] } },
    );
    expect(await sync(old.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
  });

  it.each(['feature/merge', 'release/train'])('a branch named %s is not an MR pipeline', async (ref) => {
    const { f, calls } = fakeGitlab({ 7: mrs()[7] }, { pipelines: { 7: [{ ref, sha: head, created_at: created }] } });
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it.each([
    [120_000, 'codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n'],
    [119_000, 'codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n'],
    [121_000, 'codechart: updated the map in MR !7\n'],
  ])('a /merge pipeline %i ms before this pipeline', async (ms, expected) => {
    const at = new Date(Date.parse(created) - ms).toISOString();
    const { f } = fakeGitlab({ 7: mrs()[7] }, { pipelines: { 7: [{ ref: 'refs/merge-requests/7/merge', sha: 'x', created_at: at }] } });
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe(expected);
  });

  it('an MR pipeline for an earlier sha does not count', async () => {
    const { f } = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: 'refs/merge-requests/7/head', sha: early, created_at: created }] } },
    );
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
  });

  it('branch pipelines for this push do not count as MR pipelines', async () => {
    const { f, calls } = fakeGitlab(
      { 7: mrs()[7] },
      {
        pipelines: {
          7: [
            { ref: 'feat/discounts', sha: head, created_at: created },
            { ref: 'feat/discounts', sha: early, created_at: created },
          ],
        },
      },
    );
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('another MR number in the ref does not count', async () => {
    const { f } = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [{ ref: 'refs/merge-requests/70/head', sha: head, created_at: created }] } },
    );
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
  });

  it('updates the MRs that get no MR pipeline and leaves the others', async () => {
    const { f, puts } = fakeGitlab(mrs(), {
      pipelines: { 7: [{ ref: 'refs/merge-requests/7/head', sha: head, created_at: created }] },
      uploads: ['/uploads/b/map.svg'],
    });
    expect(await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9' })).toBe(
      'codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\ncodechart: updated the map in MR !9\n',
    );
    expect(Object.keys(puts)).toEqual(['9']);
  });

  it('a failed pipelines read is a per-MR failure', async () => {
    const { f } = fakeGitlab({ 7: mrs()[7] }, { pipelineStatus: { 7: 403 } });
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }));
    expect(r.err).toBe('codechart: MR !7: reading the MR pipelines failed: HTTP 403 boom\ncodechart: 1 of 1 merge requests failed\n');
    expect(r.code).toBe(1);
  });

  it('fails on a non-array pipelines answer and ignores partial items', async () => {
    const bad = fakeGitlab({ 7: mrs()[7] }, { pipelines: { 7: {} } });
    const failed = await cli(bad.f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }));
    expect(failed.err).toBe(
      'codechart: MR !7: reading the MR pipelines failed: unexpected answer\ncodechart: 1 of 1 merge requests failed\n',
    );
    const partial = fakeGitlab(
      { 7: mrs()[7] },
      { pipelines: { 7: [null, 'x', { ref: 'refs/merge-requests/7/head' }, { sha: head }, { ref: 3, sha: head, created_at: created }, { ref: 'refs/merge-requests/7/head', sha: head }] } },
    );
    expect(await sync(partial.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
    const empty = fakeGitlab({ 7: mrs()[7] }, { pipelines: { 7: [] } });
    expect(await sync(empty.f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' })).toBe('codechart: updated the map in MR !7\n');
  });

  it('asks for the MR pipelines with the token', async () => {
    const { f, calls } = fakeGitlab({ 7: mrs()[7] });
    await sync(f, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' });
    expect(pipelineGets(calls).map((c) => `${c.url} ${c.token}`)).toEqual([
      'https://gl.example/api/v4/projects/42/merge_requests/7/pipelines?per_page=100 tok',
    ]);
  });

  it('checks the pipelines again after waiting', async () => {
    const waits: number[] = [];
    let reads = 0;
    const headPipeline = { ref: 'refs/merge-requests/7/head', sha: head, created_at: created };
    const { f, calls } = fakeGitlab(
      { 7: [{ description: bodyA, sha: early, diff_refs: { base_sha: 'b', head_sha: early } }] },
      { branch: head, pipelines: { 7: () => (reads++ === 0 ? [] : [headPipeline]) } },
    );
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'g/r!7' }), async (ms) => void waits.push(ms));
    expect(r.out).toBe('codechart: MR !7 gets a merge request pipeline for this push, which draws its map; nothing to do\n');
    expect(waits).toEqual([5000]);
    expect(pipelineGets(calls)).toHaveLength(2);
    expect(mrGets(calls)).toHaveLength(1);
  });

  it('says there is nothing to do when no open MR is ours', async () => {
    const { f, calls } = fakeGitlab({});
    const r = await cli(f, envFor(head, { CI_OPEN_MERGE_REQUESTS: 'other/r!3' }));
    expect(r.out).toBe('codechart: no open merge request for this branch; nothing to do\n');
    expect(r.err).toBe('');
    expect(r.code).toBeUndefined();
    expect(calls).toEqual([]);
  });
});
