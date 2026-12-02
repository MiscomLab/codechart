import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, makeSandbox, removeSandbox, type Sandbox } from '../../../../tests/helpers/sandbox.js';
import { runCli } from '../../../../tests/helpers/cli.js';

describe('codechart render --pr --page', () => {
  let sb: Sandbox;
  let base: string;
  const svgFile = () => join(sb.tmp, 'map.svg');
  const pageFile = () => join(sb.tmp, 'page.html');
  const specFileHere = () => join(sb.tmp, 'prspec.json');

  const map = () => ({
    title: 'Orders',
    kind: 'summary',
    nodes: [{ id: 'order', label: 'Order', kind: 'model', status: 'changed', layer: 'backend', path: 'app/orders.py' }],
    edges: [],
  });

  beforeEach(() => {
    sb = makeSandbox('render-pr-page', { repo: 'shop', git: 'init' });
    mkdirSync(join(sb.repo, 'app'));
    writeFileSync(join(sb.repo, 'app', 'orders.py'), 'class Order:\n    pass\n');
    git(sb.repo, 'add', '.');
    git(sb.repo, 'commit', '-q', '-m', 'base');
    base = git(sb.repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(sb.repo, '.codechart.yaml'), '');
    mkdirSync(join(sb.home, '.config', 'codechart'), { recursive: true });
    writeFileSync(join(sb.home, '.config', 'codechart', 'config.yaml'), `web:\n  outDir: ${join(sb.tmp, 'out')}\n`);
    writeFileSync(specFileHere(), JSON.stringify(map()));
  });
  afterEach(() => removeSandbox(sb.tmp));

  const renderPage = (env: NodeJS.ProcessEnv, extra: string[] = []) =>
    runCli({ cwd: sb.repo, home: sb.home, env, now: () => new Date('2026-12-02T10:00:00Z'), isTTY: false, open: () => {} }, [
      'render',
      specFileHere(),
      '--pr',
      '--svg',
      svgFile(),
      '--page',
      pageFile(),
      ...extra,
    ]);

  it('writes a self-contained page with the map and no review-notes UI', async () => {
    const r = await renderPage({ GITHUB_REPOSITORY: 'o/shop' });
    expect(r.code).toBeUndefined();
    expect(readFileSync(svgFile(), 'utf8')).toMatch(/^<svg /);
    const page = readFileSync(pageFile(), 'utf8');
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).toContain('data-theme="auto"');
    expect(page).toContain('<title>Orders</title>');
    expect(page).not.toMatch(/\s(?:src|href)=/);
    expect(page).not.toContain('vscode://');
    expect(page).not.toContain('file://');
    expect(page).not.toContain(sb.tmp);
    expect(page).not.toContain(sb.repo);
    expect(page).not.toContain('c: add a note to the selected node');
  });

  it('has the diff previews when given a diff range', async () => {
    writeFileSync(join(sb.repo, 'app', 'orders.py'), 'class Order:\n    coupon = 1\n');
    git(sb.repo, 'add', '.');
    git(sb.repo, 'commit', '-q', '-m', 'change');
    const r = await renderPage({ GITHUB_REPOSITORY: 'o/shop' }, ['--since', base]);
    expect(r.code).toBeUndefined();
    const page = readFileSync(pageFile(), 'utf8');
    expect(page).toContain('class="ch-head"');
    expect(page).toContain('data-rev="');
  });

  it('draws the omission box for a changed file no node covers', async () => {
    mkdirSync(join(sb.repo, 'reports'));
    writeFileSync(join(sb.repo, 'reports', 'daily.py'), 'print(1)\n');
    git(sb.repo, 'add', '.');
    git(sb.repo, 'commit', '-q', '-m', 'report');
    writeFileSync(specFileHere(), JSON.stringify({ ...map(), omitted: ['daily reports left out of the map: reports/'] }));
    const r = await renderPage({ GITHUB_REPOSITORY: 'o/shop' }, ['--since', base]);
    expect(r.code).toBeUndefined();
    const page = readFileSync(pageFile(), 'utf8');
    expect(page).toContain('<g class="node gap" data-id="omitted-0"');
    expect(page).toContain('daily reports left out of the map');
    expect(page).toMatch(/<text class="badge"[^>]*>1 changed<\/text>/);
  });

  it('draws the Now and After panes for a plan', async () => {
    const plan = {
      title: 'Orders plan',
      kind: 'plan',
      nodes: [
        { id: 'order', label: 'Order', kind: 'model', status: 'changed', layer: 'backend', path: 'app/orders.py' },
        { id: 'coupon', label: 'Coupon', kind: 'model', status: 'new', layer: 'backend', path: 'app/coupon.py' },
      ],
      edges: [{ from: 'order', to: 'coupon' }],
    };
    writeFileSync(specFileHere(), JSON.stringify(plan));
    const r = await renderPage({ GITHUB_REPOSITORY: 'o/shop' });
    expect(r.code).toBeUndefined();
    const page = readFileSync(pageFile(), 'utf8');
    expect(page).toContain('<div id="panes">');
    expect(page).toContain('<div class="pane-title">Now');
    expect(page).toContain('<div class="pane-title">After plan');
  });

  it.each([
    [{ CI_PROJECT_PATH: 'g/shop', GITHUB_REPOSITORY: 'o/shop' }, 'g/shop'],
    [{ GITHUB_REPOSITORY: 'o/shop' }, 'o/shop'],
    [{}, 'shop'],
  ])('the header names the repo from the CI environment (%j)', async (env, repo) => {
    await renderPage(env);
    expect(readFileSync(pageFile(), 'utf8')).toContain(`<span class="meta">${repo} · <time`);
  });

  it('--page needs --pr', async () => {
    const r = await runCli({ cwd: sb.repo, home: sb.home, env: {} }, ['render', specFileHere(), '--page', pageFile()]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--page needs --pr');
    expect(existsSync(pageFile())).toBe(false);
  });

  it('output off writes neither the SVG nor the page', async () => {
    writeFileSync(join(sb.repo, '.codechart.yaml'), 'defaults:\n  output: none\n');
    const r = await renderPage({});
    expect(r.err).toContain('no map drawn');
    expect(existsSync(svgFile())).toBe(false);
    expect(existsSync(pageFile())).toBe(false);
  });
});
