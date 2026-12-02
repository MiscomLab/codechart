import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncReview, type SyncDeps } from '../../src/commands/pr-sync.js';
import { replaceSection, specInDescription } from '../../src/pr/description.js';
import { githubReview, gitlabReview, PAGE_DIR, type Review } from '../../src/pr/platforms.js';
import { PAGE_PLACEHOLDER, prBlock, withPageLink } from '../../src/render/pr.js';
import type { Spec } from '@codechart/core';
import { git, makeSandbox, removeSandbox, type Sandbox } from '../../../../tests/helpers/sandbox.js';
import { runCli } from '../../../../tests/helpers/cli.js';

// A failed assertion must not leave exit code 1 or 2 for the tests after it.
afterEach(() => {
  process.exitCode = undefined;
});

const spec = (path: string): Spec => ({
  title: 'Invoices',
  kind: 'summary',
  nodes: [{ id: 'inv', label: 'invoice service', kind: 'service', status: 'new', layer: 'backend', path }],
  edges: [],
});

describe('specInDescription / replaceSection', () => {
  const body = `Intro text.\n\n${prBlock(spec('src/inv.ts'), undefined, 'old.svg')}\nOutro.`;

  it('reads the hidden spec back', () => {
    expect(specInDescription(body)).toEqual(spec('src/inv.ts'));
    expect(specInDescription('no map here')).toBeUndefined();
  });

  it('replaces only the codechart section', () => {
    const out = replaceSection(body, '<!-- codechart:start -->\nNEW\n<!-- codechart:end -->\n');
    expect(out).toBe('Intro text.\n\n<!-- codechart:start -->\nNEW\n<!-- codechart:end -->\n\nOutro.');
  });
});

describe('syncReview', () => {
  let sb: Sandbox;
  let base: string;
  beforeEach(() => {
    sb = makeSandbox('pr-sync', { git: 'init' });
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    base = git(sb.repo, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(sb.repo, 'src'));
    writeFileSync(join(sb.repo, 'src', 'inv.ts'), 'export {};\n');
    writeFileSync(join(sb.repo, 'src', 'later.ts'), 'export {};\n');
    git(sb.repo, 'add', '.');
    git(sb.repo, 'commit', '-q', '-m', 'work');
  });
  afterEach(() => removeSandbox(sb.tmp));

  type Fake = Review & { saved?: string; svg?: string; reads: number };

  /** `states`: what each read of the PR returns, in turn; the last one repeats. */
  function fakeReview(...states: (string | { body: string; head: string })[]): Fake {
    const r: Fake = {
      name: 'PR #1',
      base,
      head: 'HEAD',
      pageName: 'pr-1',
      pageUrl: () => undefined,
      reads: 0,
      current: async () => {
        const st = states[Math.min(r.reads++, states.length - 1)]!;
        return typeof st === 'string' ? { body: st, head: 'HEAD' } : st;
      },
      setBody: async (b) => void (r.saved = b),
      publish: async (svg) => ((r.svg = svg), 'https://example.com/raw/abc/map.svg'),
    };
    return r;
  }

  async function sync(review: Review, deps: Partial<SyncDeps> = {}): Promise<string> {
    let out = '';
    await syncReview({ stdout: (s) => (out += s), stderr: () => {}, home: sb.home, env: {} }, sb.repo, { review, ...deps });
    return out;
  }

  const section = (path = 'src/inv.ts', extra: Partial<Spec> = {}) => prBlock({ ...spec(path), ...extra }, undefined, 'old.svg');

  const pageDir = () => join(sb.repo, PAGE_DIR);
  const pageHtml = (name = 'pr-1') => readFileSync(join(pageDir(), `${name}.html`), 'utf8');
  const sidecar = (drawn: Spec, name = 'pr-1') => {
    mkdirSync(pageDir(), { recursive: true });
    writeFileSync(join(pageDir(), `${name}.json`), JSON.stringify({ spec: drawn }));
  };
  const pageUrl = 'https://github.com/o/r/actions/runs/1/artifacts/2';

  it('re-renders against the latest commits, publishes the SVG and swaps the section', async () => {
    const review = fakeReview(`Text.\n\n${section()}`);
    expect(await sync(review)).toBe('codechart: updated the map in PR #1\n');
    expect(review.svg).toMatch(/^<svg /);
    expect(review.saved).toMatch(/^Text\.\n\n<!-- codechart:start -->/);
    expect(review.saved).toContain('(https://example.com/raw/abc/map.svg)');
    expect(review.saved).not.toContain('old.svg');
    expect(review.saved).toContain('✓ 1 node checked against the code');
    expect(review.saved).toContain('Changed, not on map** (1): `src/later.ts`');
  });

  it('keeps description edits made while it was drawing', async () => {
    const review = fakeReview(`Text.\n\n${section()}`, `Text.\n\n${section()}`, `Text.\n\n${section()}`, `Edited text.\n\n${section()}\nAdded later.`);
    await sync(review);
    expect(review.saved).toMatch(/^Edited text\.\n\n<!-- codechart:start -->/);
    expect(review.saved).toMatch(/codechart:end -->\n\nAdded later\.$/);
  });

  it('saves nothing when a newer push arrived while drawing', async () => {
    const review = fakeReview(`Text.\n\n${section()}`, { body: `Text.\n\n${section()}`, head: 'abcdef123' });
    expect(await sync(review)).toBe('codechart: skipped: PR #1 moved on to abcdef1; the run for it draws the map\n');
    expect(review.svg).toBeUndefined();
    expect(review.saved).toBeUndefined();
  });

  it('saves nothing when the spec was edited while drawing', async () => {
    const review = fakeReview(`Text.\n\n${section()}`, `Text.\n\n${section()}`, `Text.\n\n${section('src/later.ts')}`);
    expect(await sync(review)).toContain('skipped: the map spec in PR #1 changed while drawing');
    expect(review.saved).toBeUndefined();
  });

  it('checks paths and anchors at the head commit, not the checked-out tree', async () => {
    writeFileSync(join(sb.repo, 'src', 'inv.ts'), 'export const invoice = 1;\n');
    git(sb.repo, 'commit', '-q', '-am', 'anchor');
    // A merge checkout can hold a different version of the file than the PR head.
    writeFileSync(join(sb.repo, 'src', 'inv.ts'), 'changed on the base branch\n');
    const anchored = { ...spec('src/inv.ts'), nodes: [{ ...spec('src/inv.ts').nodes[0]!, match: 'export const invoice' }] };
    const review = fakeReview(`Text.\n\n${prBlock(anchored, undefined, 'old.svg')}`);
    await sync(review);
    expect(review.saved).toContain('✓ 1 node checked against the code');
  });

  it('only the image link gets the published URL, never the saved spec', async () => {
    const review = fakeReview(`${section('src/inv.ts', { omitted: ['codechart-image-x.svg'] })}`);
    await sync(review);
    expect(specInDescription(review.saved!)).toEqual({ ...spec('src/inv.ts'), omitted: ['codechart-image-x.svg'] });
  });

  it('leaves the section alone when the repo turns map output off', async () => {
    writeFileSync(join(sb.repo, '.codechart.yaml'), 'defaults:\n  output: none\n');
    const review = fakeReview(`Text.\n\n${section()}`);
    expect(await sync(review)).toContain("map output is off in this repo's config");
    expect(review.saved).toBeUndefined();
  });

  it('leaves a description without a map alone', async () => {
    const review = fakeReview('Just text.');
    expect(await sync(review)).toContain('has no codechart map in its description');
    expect(review.saved).toBeUndefined();
  });

  describe('--page', () => {
    it('writes the page and the spec it drew after saving the description', async () => {
      const review = fakeReview(`Text.\n\n${section()}`);
      expect(await sync(review, { page: true })).toBe('codechart: updated the map in PR #1\n');
      expect(pageHtml()).toMatch(/^<!doctype html>/);
      expect(pageHtml()).toContain('<title>Invoices</title>');
      expect(pageHtml()).toContain('data-rev="');
      expect(JSON.parse(readFileSync(join(pageDir(), 'pr-1.json'), 'utf8'))).toEqual({ spec: spec('src/inv.ts') });
      expect(readdirSync(pageDir()).sort()).toEqual(['pr-1.html', 'pr-1.json']);
      expect(review.saved).toContain(PAGE_PLACEHOLDER);
    });

    it('writes nothing when saving the description fails', async () => {
      const review = fakeReview(`Text.\n\n${section()}`);
      review.setBody = async () => {
        throw new Error('updating the PR failed: HTTP 403');
      };
      await expect(sync(review, { page: true })).rejects.toThrow('updating the PR failed');
      expect(existsSync(pageDir())).toBe(false);
    });

    it('writes nothing when a newer push arrived while drawing', async () => {
      const review = fakeReview(`Text.\n\n${section()}`, { body: `Text.\n\n${section()}`, head: 'abcdef123' });
      expect(await sync(review, { page: true })).toBe('codechart: skipped: PR #1 moved on to abcdef1; the run for it draws the map\n');
      expect(existsSync(pageDir())).toBe(false);
    });

    it('writes nothing when the spec was edited while drawing', async () => {
      const review = fakeReview(`Text.\n\n${section()}`, `Text.\n\n${section()}`, `Text.\n\n${section('src/later.ts')}`);
      expect(await sync(review, { page: true })).toContain('skipped: the map spec in PR #1 changed while drawing');
      expect(existsSync(pageDir())).toBe(false);
    });

    it('writes nothing when output is off', async () => {
      writeFileSync(join(sb.repo, '.codechart.yaml'), 'defaults:\n  output: none\n');
      const review = fakeReview(`Text.\n\n${section()}`);
      expect(await sync(review, { page: true })).toContain("map output is off in this repo's config");
      expect(existsSync(pageDir())).toBe(false);
    });

    it('writes nothing for a description without a map', async () => {
      const review = fakeReview('Just text.');
      expect(await sync(review, { page: true })).toContain('has no codechart map in its description');
      expect(existsSync(pageDir())).toBe(false);
    });

    it('on GitLab, links the job artifact under the image', async () => {
      const review = fakeReview(`Text.\n\n${section()}`);
      review.name = 'MR !7';
      review.pageName = 'mr-7';
      review.pageUrl = () => 'https://gl.example/g/r/-/jobs/312/artifacts/file/codechart-map/mr-7.html';
      expect(await sync(review, { page: true })).toBe('codechart: updated the map in MR !7\n');
      expect(review.saved).toContain('[Open the interactive map](https://gl.example/g/r/-/jobs/312/artifacts/file/codechart-map/mr-7.html) with code previews');
      expect(review.saved).not.toContain(PAGE_PLACEHOLDER);
      expect(pageHtml('mr-7')).toContain('<title>Invoices</title>');
      expect(existsSync(join(pageDir(), 'mr-7.json'))).toBe(true);
    });

    it('without --page writes no page and no folder', async () => {
      const review = fakeReview(`Text.\n\n${section()}`);
      await sync(review);
      expect(existsSync(pageDir())).toBe(false);
      expect(review.saved).toContain(PAGE_PLACEHOLDER);
      expect(review.saved).not.toContain('[Open the interactive map]');
    });

    it.runIf(process.platform !== 'win32')('refuses a symlinked page folder without saving the description', async () => {
      const outside = join(sb.tmp, 'outside');
      mkdirSync(outside);
      symlinkSync(outside, pageDir());
      const review = fakeReview(`Text.\n\n${section()}`);
      await expect(sync(review, { page: true })).rejects.toThrow('is a symlink; refusing to write');
      expect(review.saved).toBeUndefined();
      expect(readdirSync(outside)).toEqual([]);
    });

    it('refuses a file where the page folder would go without saving the description', async () => {
      writeFileSync(pageDir(), 'mine');
      const review = fakeReview(`Text.\n\n${section()}`);
      await expect(sync(review, { page: true })).rejects.toThrow('is not a directory; refusing to write');
      expect(review.saved).toBeUndefined();
      expect(readFileSync(pageDir(), 'utf8')).toBe('mine');
    });

    it.runIf(process.platform !== 'win32')('never writes through a symlinked page file or sidecar', async () => {
      mkdirSync(pageDir(), { recursive: true });
      const html = join(sb.tmp, 'elsewhere.html');
      const json = join(sb.tmp, 'elsewhere.json');
      writeFileSync(html, 'x');
      writeFileSync(json, '{}');
      symlinkSync(html, join(pageDir(), 'pr-1.html'));
      symlinkSync(json, join(pageDir(), 'pr-1.json'));
      const review = fakeReview(`Text.\n\n${section()}`);
      await sync(review, { page: true });
      expect(readFileSync(html, 'utf8')).toBe('x');
      expect(readFileSync(json, 'utf8')).toBe('{}');
      expect(lstatSync(join(pageDir(), 'pr-1.html')).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(pageDir(), 'pr-1.json')).isSymbolicLink()).toBe(false);
    });

    it('removes a stale page from an earlier run when this run skips', async () => {
      mkdirSync(pageDir(), { recursive: true });
      writeFileSync(join(pageDir(), 'pr-1.html'), 'old');
      writeFileSync(join(pageDir(), 'pr-1.json'), '{}');
      const review = fakeReview(`Text.\n\n${section()}`, { body: `Text.\n\n${section()}`, head: 'abcdef123' });
      expect(await sync(review, { page: true })).toContain('skipped: PR #1 moved on');
      expect(existsSync(join(pageDir(), 'pr-1.html'))).toBe(false);
      expect(existsSync(join(pageDir(), 'pr-1.json'))).toBe(false);
    });
  });

  describe('--page in a GitLab branch pipeline', () => {
    /** A GitLab API fake for two ready MRs: their pipelines are empty, uploads succeed, PUTs are recorded or refused. */
    function fakeBranch(head: string, fail?: string) {
      const puts: Record<string, string> = {};
      const bodies: Record<string, string> = { 7: `Seven.\n\n${section('src/inv.ts')}`, 9: `Nine.\n\n${section('src/later.ts')}` };
      const f = (async (url: string, init: RequestInit = {}) => {
        if (url.includes('/pipelines')) return new Response('[]', { status: 200 });
        if (url.endsWith('/uploads')) return new Response(JSON.stringify({ url: '/uploads/x/map.svg' }), { status: 200 });
        const iid = /merge_requests\/(\d+)$/.exec(url)![1]!;
        if (init.method === 'PUT') {
          if (fail === iid) return new Response('{"message":"403 Forbidden"}', { status: 403 });
          puts[iid] = (JSON.parse(String(init.body)) as { description: string }).description;
          return new Response('{}', { status: 200 });
        }
        return new Response(JSON.stringify({ description: bodies[iid], sha: head, diff_refs: { base_sha: base, head_sha: head } }), { status: 200 });
      }) as typeof fetch;
      return { f, puts };
    }

    const branchEnv = (head: string): NodeJS.ProcessEnv => ({
      GITLAB_CI: 'true',
      CI_API_V4_URL: 'https://gl.example/api/v4',
      CI_PROJECT_ID: '42',
      CI_PROJECT_PATH: 'g/r',
      CODECHART_GITLAB_TOKEN: 'tok',
      CI_COMMIT_SHA: head,
      CI_COMMIT_REF_NAME: 'main',
      CI_PIPELINE_CREATED_AT: '2026-12-02T11:25:00.000Z',
      CI_OPEN_MERGE_REQUESTS: 'g/r!7,g/r!9',
      CI_PROJECT_URL: 'https://gl.example/g/r',
      CI_JOB_ID: '312',
    });

    async function syncBranch(f: typeof fetch, head: string): Promise<string> {
      let out = '';
      await syncReview({ stdout: (s) => (out += s), stderr: () => {}, home: sb.home, env: branchEnv(head) }, sb.repo, { fetch: f, wait: async () => {}, page: true });
      return out;
    }

    const link = (iid: string) => `[Open the interactive map](https://gl.example/g/r/-/jobs/312/artifacts/file/codechart-map/${iid}.html) with code previews`;

    it('writes a page per MR, each description linking its own job artifact', async () => {
      const head = git(sb.repo, 'rev-parse', 'HEAD').trim();
      const { f, puts } = fakeBranch(head);
      expect(await syncBranch(f, head)).toBe('codechart: updated the map in MR !7\ncodechart: updated the map in MR !9\n');
      expect(readdirSync(pageDir()).sort()).toEqual(['mr-7.html', 'mr-7.json', 'mr-9.html', 'mr-9.json']);
      expect(puts['7']).toContain(link('mr-7'));
      expect(puts['9']).toContain(link('mr-9'));
      expect(puts['7']).not.toContain('mr-9.html');
      expect(puts['7']).not.toContain(PAGE_PLACEHOLDER);
      expect(JSON.parse(readFileSync(join(pageDir(), 'mr-9.json'), 'utf8'))).toEqual({ spec: spec('src/later.ts') });
    });

    it('keeps the other MR’s page when one fails, and the run ends failed', async () => {
      const head = git(sb.repo, 'rev-parse', 'HEAD').trim();
      const { f } = fakeBranch(head, '7');
      await expect(syncBranch(f, head)).rejects.toThrow('1 of 2 merge requests failed');
      expect(readdirSync(pageDir()).sort()).toEqual(['mr-9.html', 'mr-9.json']);
    });
  });

  describe('--page-url', () => {
    it('links the uploaded page when the map and commit still match', async () => {
      sidecar(spec('src/inv.ts'));
      const review = fakeReview(`Text.\n\n${section()}`);
      expect(await sync(review, { pageUrl })).toBe('codechart: linked the interactive map page in PR #1\n');
      expect(review.saved).toContain(`[Open the interactive map](${pageUrl}) with code previews`);
      expect(review.saved).not.toContain(PAGE_PLACEHOLDER);
    });

    it('skips when the PR moved on since the page was drawn', async () => {
      sidecar(spec('src/inv.ts'));
      const review = fakeReview({ body: `Text.\n\n${section()}`, head: 'abcdef123' });
      expect(await sync(review, { pageUrl })).toBe('codechart: skipped: PR #1 moved on to abcdef1; the run for it draws the map\n');
      expect(review.saved).toBeUndefined();
    });

    it('skips when the description’s spec changed after the page was drawn', async () => {
      sidecar(spec('src/inv.ts'));
      const review = fakeReview(`Text.\n\n${section('src/later.ts')}`);
      expect(await sync(review, { pageUrl })).toContain('skipped: the map spec in PR #1 changed while drawing');
      expect(review.saved).toBeUndefined();
    });

    it('says nothing to do when no page was drawn in this run', async () => {
      const review = fakeReview(`Text.\n\n${section()}`);
      expect(await sync(review, { pageUrl })).toBe('codechart: no page drawn in this run; nothing to do\n');
      expect(review.saved).toBeUndefined();
      expect(existsSync(pageDir())).toBe(false);
    });

    it('says nothing to do when the section already links the page', async () => {
      sidecar(spec('src/inv.ts'));
      const review = fakeReview(`Text.\n\n${withPageLink(section(), pageUrl)}`);
      expect(await sync(review, { pageUrl })).toContain('nothing to do');
      expect(review.saved).toBeUndefined();
    });

    it('a second run of both steps keeps exactly one link line', async () => {
      let body = `Text.\n\n${section()}`;
      const review = fakeReview(body);
      review.current = async () => ({ body, head: 'HEAD' });
      review.setBody = async (b) => {
        body = b;
      };
      await sync(review, { page: true });
      await sync(review, { pageUrl });
      await sync(review, { page: true });
      await sync(review, { pageUrl });
      expect(body.match(/\[Open the interactive map\]/g)).toHaveLength(1);
      expect(body).not.toContain(PAGE_PLACEHOLDER);
    });

    it('links when the render normalises the spec it was given', async () => {
      // The render validates the spec: a node without kind gets kind: 'file', and the keys follow the schema.
      const raw = {
        title: 'Invoices',
        kind: 'summary',
        nodes: [{ id: 'inv', label: 'invoice service', status: 'new', layer: 'backend', path: 'src/inv.ts' }],
        edges: [],
      };
      let body = `Text.\n\n${prBlock(raw as unknown as Spec, undefined, 'old.svg')}`;
      const review = fakeReview(body);
      review.current = async () => ({ body, head: 'HEAD' });
      review.setBody = async (b) => {
        body = b;
      };
      await sync(review, { page: true });
      expect(body).toContain(PAGE_PLACEHOLDER);
      expect(await sync(review, { pageUrl })).toBe('codechart: linked the interactive map page in PR #1\n');
      expect(body).toContain(`[Open the interactive map](${pageUrl}) with code previews`);
      expect(body).not.toContain(PAGE_PLACEHOLDER);
    });

    it('links from the snapshot it checked, not a second read', async () => {
      sidecar(spec('src/inv.ts'));
      const first = `Text.\n\n${section()}`;
      const edited = `Text.\n\n${section('src/later.ts')}`;
      let reads = 0;
      let saved: string | undefined;
      const review = fakeReview(first, edited);
      review.current = async () => ({ body: reads++ === 0 ? first : edited, head: 'HEAD' });
      review.setBody = async (b) => {
        saved = b;
      };
      expect(await sync(review, { pageUrl })).toBe('codechart: linked the interactive map page in PR #1\n');
      expect(reads).toBe(1);
      expect(saved).toBe(first.replace(PAGE_PLACEHOLDER, `[Open the interactive map](${pageUrl}) with code previews`));
    });
  });
});

describe('githubReview', () => {
  let sb: Sandbox;
  afterEach(() => removeSandbox(sb.tmp));

  it('reads the PR from the event, edits its body, and pushes the image to refs/codechart/pr-<n>, not a branch', async () => {
    sb = makeSandbox('gh-review', { git: 'init' });
    git(sb.repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    const remote = join(sb.tmp, 'remote.git');
    git(sb.tmp, 'init', '-q', '--bare', remote);
    git(sb.repo, 'remote', 'add', 'origin', remote);
    const event = join(sb.tmp, 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { number: 5, base: { sha: 'b1' }, head: { sha: 'h1' } } }));
    const calls: string[] = [];
    const fake = (async (url: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${url} ${new Headers(init.headers).get('authorization')}`);
      return new Response(JSON.stringify({ body: 'old', head: { sha: 'h2' } }), { status: 200 });
    }) as typeof fetch;
    const review = githubReview({ GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't' }, sb.repo, fake);
    expect([review.name, review.base, review.head, review.pageName, review.pageUrl()]).toEqual(['PR #5', 'b1', 'h1', 'pr-5', undefined]);
    expect(await review.current()).toEqual({ body: 'old', head: 'h2' });
    await review.setBody('new');
    const url = await review.publish('<svg/>');
    const sha = git(remote, 'rev-parse', 'refs/codechart/pr-5').trim();
    expect(url).toBe(`https://github.com/o/r/raw/${sha}/map.svg`);
    expect(git(remote, 'show', `${sha}:map.svg`)).toBe('<svg/>');
    expect(git(remote, 'branch', '--list')).toBe('');
    expect(calls).toEqual(['GET https://api.github.com/repos/o/r/pulls/5 Bearer t', 'PATCH https://api.github.com/repos/o/r/pulls/5 Bearer t']);
  });
});

describe('gitlabReview', () => {
  const env = {
    CI_MERGE_REQUEST_IID: '7',
    CI_API_V4_URL: 'https://gl.example/api/v4',
    CI_PROJECT_ID: '42',
    CODECHART_GITLAB_TOKEN: 'tok',
    CI_MERGE_REQUEST_DIFF_BASE_SHA: 'b1',
    CI_COMMIT_SHA: 'h1',
  };

  it('reads and writes the MR description and uploads the image with the token', async () => {
    const calls: { url: string; method: string; token: string | null }[] = [];
    const fake = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', token: new Headers(init.headers).get('private-token') });
      const json = url.endsWith('/uploads') ? { url: '/uploads/x/map.svg' } : { description: 'body', sha: 'h2' };
      return new Response(JSON.stringify(json), { status: 200 });
    }) as typeof fetch;
    const review = gitlabReview(env, fake);
    expect([review.base, review.head, review.name, review.pageName]).toEqual(['b1', 'h1', 'MR !7', 'mr-7']);
    expect(await review.current()).toEqual({ body: 'body', head: 'h2' });
    expect(await review.publish('<svg/>')).toBe('/uploads/x/map.svg');
    await review.setBody('new');
    expect(calls.map((c) => `${c.method} ${c.url} ${c.token}`)).toEqual([
      'GET https://gl.example/api/v4/projects/42/merge_requests/7 tok',
      'POST https://gl.example/api/v4/projects/42/uploads tok',
      'PUT https://gl.example/api/v4/projects/42/merge_requests/7 tok',
    ]);
  });

  it('the page URL is the job artifact, read only when asked', () => {
    const none = (async () => new Response('{}')) as typeof fetch;
    const review = gitlabReview({ ...env, CI_PROJECT_URL: 'https://gl.example/g/r', CI_JOB_ID: '312' }, none);
    expect(review.pageUrl()).toBe('https://gl.example/g/r/-/jobs/312/artifacts/file/codechart-map/mr-7.html');
    expect(() => gitlabReview(env, none).pageUrl()).toThrow('CI_PROJECT_URL is not set');
  });

  it('in a merged-results pipeline, the MR head is the source branch commit, not the temporary merge commit', () => {
    expect(gitlabReview({ ...env, CI_COMMIT_SHA: 'merge1', CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: 'src1' }).head).toBe('src1');
  });

  it('says which variable is missing', () => {
    expect(() => gitlabReview({ ...env, CODECHART_GITLAB_TOKEN: '' })).toThrow('CODECHART_GITLAB_TOKEN is not set');
  });
});

describe('prSyncCommand flags', () => {
  let sb: Sandbox;
  beforeEach(() => {
    sb = makeSandbox('pr-sync-flags', { git: 'init' });
  });
  afterEach(() => removeSandbox(sb.tmp));

  const cli = (env: NodeJS.ProcessEnv, args: string[]) => {
    const fetchFn = (async () => {
      throw new Error('must not fetch');
    }) as typeof fetch;
    return runCli({ cwd: sb.repo, home: sb.home, env, fetch: fetchFn }, args);
  };

  it('--page and --page-url need separate runs', async () => {
    const r = await cli({}, ['pr-sync', '--page', '--page-url', 'https://x']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--page and --page-url need separate runs');
  });

  it.each(['', '   '])('--page-url needs a URL (%j)', async (value) => {
    const r = await cli({}, ['pr-sync', '--page-url', value]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--page-url needs a URL');
  });

  it('GitLab refuses --page-url before any fetch', async () => {
    const r = await cli({ GITLAB_CI: 'true', CI_OPEN_MERGE_REQUESTS: 'g/r!7' }, ['pr-sync', '--page-url', 'https://x']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--page-url is for GitHub Actions');
  });
});
