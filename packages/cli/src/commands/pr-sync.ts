import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import type { CommandOptions } from '../program.js';
import { replaceSection, specInDescription } from '../pr/description.js';
import { PAGE_DIR, targetsFromEnv, type Review, type Target } from '../pr/platforms.js';
import { imageHref, SPEC_OPEN, withPageLink } from '../render/pr.js';
import { renderCommand } from './render.js';

export interface SyncDeps {
  review?: Review;
  fetch?: typeof fetch;
  /** How long to wait for GitLab to catch an MR up; tests inject a no-op. */
  wait?: (ms: number) => Promise<void>;
  /** `--page`: also write the interactive page and the spec it drew, for the CI to publish. */
  page?: boolean;
  /** `--page-url`: link the page the CI uploaded into the description. */
  pageUrl?: string;
}

// render prints this to stderr when the repo's config turns map output off.
const NOT_DRAWN = 'no map drawn';

/** Renders `spec` against the review's head: the description section, with the image at `placeholder`, the SVG, and with `page` the standalone page; undefined when output is off. */
async function render(spec: unknown, review: Review, placeholder: string, opts: CommandOptions, cwd: string, page: boolean): Promise<{ block: string; svg: string; page?: string } | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'codechart-pr-'));
  const file = join(dir, 'map.svg');
  const pageFile = join(dir, 'page.html');
  let block = '';
  let errors = '';
  try {
    const cmd = renderCommand({ ...opts, cwd, stdout: (s) => (block += s), stderr: (s) => (errors += s), stdin: async () => JSON.stringify(spec) });
    // --at: the checkout may be a merge commit, but paths and anchors must match the commit the diff ends at.
    await cmd.parseAsync(['-', '--since', review.base, '--head', review.head, '--at', review.head, '--pr', '--svg', file, '--image-url', placeholder, ...(page ? ['--page', pageFile] : [])], { from: 'user' });
    if (!block && errors.includes(NOT_DRAWN)) return undefined;
    if (!block) throw new Error(errors.trim() || 'render printed nothing');
    return { block, svg: readFileSync(file, 'utf8'), ...(page && { page: readFileSync(pageFile, 'utf8') }) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A PR or MR as one read returned it. */
type Snapshot = { body: string; head: string };

/** Why the rendered map must not be saved: a newer push or an edited spec since `now`; undefined when it still fits. */
function staleIn(review: Review, spec: unknown, now: Snapshot): string | undefined {
  if (now.head !== review.head) return `${review.name} moved on to ${now.head.slice(0, 7)}; the run for it draws the map`;
  if (JSON.stringify(specInDescription(now.body)) !== JSON.stringify(spec)) return `the map spec in ${review.name} changed while drawing; the next push redraws it`;
  return undefined;
}

/** Why the rendered map must not be saved: a newer push or an edited spec since the run started; undefined when it still fits. */
async function staleReason(review: Review, spec: unknown): Promise<string | undefined> {
  return staleIn(review, spec, await review.current());
}

/** The page folder, refusing one that could send the write elsewhere; a symlinked file in it is removed before writing, never followed. */
function pageDirFor(cwd: string): string {
  const dir = join(cwd, PAGE_DIR);
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new Error(`${dir}: is a symlink; refusing to write`);
  if (entry !== undefined && !entry.isDirectory()) throw new Error(`${dir}: is not a directory; refusing to write`);
  return dir;
}

/** Re-renders and saves the map for one PR or MR; with `page`, also the page and the spec it drew for the CI to publish. */
async function syncOne(review: Review, opts: CommandOptions, cwd: string, page: boolean): Promise<void> {
  const say = (s: string) => opts.stdout(`codechart: ${s}\n`);
  // The page folder must only hold this run's page: refuse a path that points elsewhere, then drop an earlier run's files.
  const pageDir = page ? pageDirFor(cwd) : undefined;
  if (pageDir !== undefined) {
    rmSync(join(pageDir, `${review.pageName}.html`), { force: true });
    rmSync(join(pageDir, `${review.pageName}.json`), { force: true });
  }
  const spec = specInDescription((await review.current()).body);
  if (spec === undefined) return say(`${review.name} has no codechart map in its description; nothing to do`);
  // Random, so no path or note in the spec can contain it.
  const placeholder = `codechart-image-${randomUUID()}.svg`;
  const drawn = await render(spec, review, placeholder, opts, cwd, page);
  if (!drawn) return say(`map output is off in this repo's config; ${review.name} left as is`);
  const before = await staleReason(review, spec);
  if (before) return say(`skipped: ${before}`);
  const url = await review.publish(drawn.svg);
  // Read again right before saving, so edits made meanwhile outside the section survive.
  const stale = await staleReason(review, spec);
  if (stale) return say(`skipped: ${stale}`);
  const cut = drawn.block.indexOf(SPEC_OPEN);
  let block = drawn.block.slice(0, cut).split(imageHref(placeholder)).join(imageHref(url)) + drawn.block.slice(cut);
  if (page) {
    const pageUrl = review.pageUrl();
    if (pageUrl !== undefined) {
      const linked = withPageLink(block, pageUrl);
      // A fresh render always has the placeholder line; without it the section has drifted from this code.
      if (linked === undefined) throw new Error(`the map section drawn for ${review.name} has no page line`);
      block = linked;
    }
  }
  await review.setBody(replaceSection((await review.current()).body, block));
  say(`updated the map in ${review.name}`);
  // Only after the description is saved: a failed save leaves no page behind for the CI to upload.
  if (pageDir === undefined) return;
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, `${review.pageName}.html`), drawn.page!);
  // The spec as saved: the render may add defaults (kind: file) or reorder keys, and --page-url compares against it.
  writeFileSync(join(pageDir, `${review.pageName}.json`), JSON.stringify({ spec: specInDescription(block) }));
}

/** The spec the first step drew, from the sidecar `--page` saved; undefined when no page was drawn in this run. */
function readSidecar(cwd: string, review: Review): { spec: unknown } | undefined {
  const file = join(cwd, PAGE_DIR, `${review.pageName}.json`);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as { spec: unknown };
}

/** `--page-url`: puts the uploaded page's URL in the description, when it still draws the map the page was drawn from. */
async function linkPage(review: Review, opts: CommandOptions, cwd: string, url: string): Promise<void> {
  const say = (s: string) => opts.stdout(`codechart: ${s}\n`);
  const sidecar = readSidecar(cwd, review);
  if (!sidecar) return say('no page drawn in this run; nothing to do');
  // One read: the check and the edit must see the same description.
  const now = await review.current();
  const stale = staleIn(review, sidecar.spec, now);
  if (stale) return say(`skipped: ${stale}`);
  const linked = withPageLink(now.body, url);
  if (linked === undefined) return say(`nothing to do in ${review.name}: no map section, or it already links the page`);
  await review.setBody(linked);
  say(`linked the interactive map page in ${review.name}`);
}

/** In a branch pipeline, every open MR is updated; one failure doesn't stop the others, and the run ends failed. */
async function syncBranch(targets: Target[], opts: CommandOptions, cwd: string, page: boolean): Promise<void> {
  const say = (s: string) => opts.stdout(`codechart: ${s}\n`);
  if (targets.length === 0) return say('no open merge request for this branch; nothing to do');
  let failed = 0;
  for (const target of targets) {
    try {
      const resolved = await target.resolve();
      if ('done' in resolved) say(resolved.done);
      else if ('skip' in resolved) say(`skipped: ${resolved.skip}`);
      else await syncOne(resolved, opts, cwd, page);
    } catch (e) {
      failed += 1;
      opts.stderr(`codechart: ${target.name}: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${targets.length} merge requests failed`);
}

export async function syncReview(opts: CommandOptions, cwd: string, deps: SyncDeps = {}): Promise<void> {
  const one = (r: Review) => (deps.pageUrl !== undefined ? linkPage(r, opts, cwd, deps.pageUrl) : syncOne(r, opts, cwd, deps.page === true));
  if (deps.review) return one(deps.review);
  const { targets, branch } = targetsFromEnv(opts.env ?? process.env, cwd, deps.fetch, deps.wait);
  if (branch) return syncBranch(targets, opts, cwd, deps.page === true);
  const resolved = await targets[0]!.resolve();
  if ('skip' in resolved) return opts.stdout(`codechart: skipped: ${resolved.skip}\n`);
  // Fixed targets never finish early, but the shared type allows it.
  if ('done' in resolved) return opts.stdout(`codechart: ${resolved.done}\n`);
  return one(resolved);
}

interface SyncFlags {
  page?: boolean;
  pageUrl?: string;
}

export function prSyncCommand(opts: CommandOptions): Command {
  const cwd = opts.cwd ?? process.cwd();
  return new Command('pr-sync')
    .description("CI: re-render the map in this PR or MR's description against its latest commits")
    .option('--page', 'also write the interactive page and its spec for the CI job to publish as an artifact')
    .option('--page-url <url>', 'GitHub: after the artifact upload, link the page from the description')
    .action(async (o: SyncFlags, cmd: Command) => {
      const env = opts.env ?? process.env;
      const usage =
        o.pageUrl?.trim() === ''
          ? '--page-url needs a URL'
          : o.page && o.pageUrl !== undefined
          ? '--page and --page-url need separate runs'
          : o.pageUrl !== undefined && env.GITLAB_CI === 'true'
            ? '--page-url is for GitHub Actions; GitLab links its job artifact'
            : undefined;
      if (usage) cmd.error(usage, { exitCode: 2 });
      try {
        await syncReview(opts, cwd, { fetch: opts.fetch, wait: opts.wait, page: o.page === true, ...(o.pageUrl !== undefined && { pageUrl: o.pageUrl }) });
      } catch (e) {
        opts.stderr(`codechart: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 1;
      }
    });
}
