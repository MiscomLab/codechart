import { readFileSync } from 'node:fs';
import { specInDescription } from './description.js';
import { gitRun as run } from './git.js';

/** One PR or MR, as CI sees it: its diff range, its description, and where the map image goes. */
export interface Review {
  name: string;
  base: string;
  /** The commit this run checks; a later push makes it stale. */
  head: string;
  /** The page's file name in PAGE_DIR, per PR or MR. */
  pageName: string;
  /** The description and head commit as they are now, not as the run started. */
  current(): Promise<{ body: string; head: string }>;
  setBody(body: string): Promise<void>;
  /** Stores the SVG where the description can load it, for readers with access to the repo; returns its URL. */
  publish(svg: string): Promise<string>;
  /** Where the CI publishes the page as an artifact the description can link; undefined on GitHub, whose URL exists only after the upload. */
  pageUrl(): string | undefined;
}

/** The folder `--page` writes the page and its spec to, for the CI job to publish as one artifact. */
export const PAGE_DIR = 'codechart-map';

type Env = NodeJS.ProcessEnv;
type Fetch = typeof fetch;
type Wait = (ms: number) => Promise<void>;

const sleep: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

async function call(fetchFn: Fetch, url: string, init: RequestInit, what: string): Promise<Response> {
  const res = await fetchFn(url, init);
  if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

/** GitHub Actions on a pull_request event. The image is a commit on refs/codechart/pr-<n>, not a branch. */
export function githubReview(env: Env, cwd: string, fetchFn: Fetch = fetch): Review {
  const event = JSON.parse(readFileSync(need(env, 'GITHUB_EVENT_PATH'), 'utf8')) as { pull_request?: { number: number; base: { sha: string }; head: { sha: string } } };
  const pr = event.pull_request;
  if (!pr) throw new Error('not a pull_request event');
  const repo = need(env, 'GITHUB_REPOSITORY');
  const api = `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${repo}/pulls/${pr.number}`;
  const headers = { authorization: `Bearer ${need(env, 'GITHUB_TOKEN')}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' };
  return {
    name: `PR #${pr.number}`,
    base: pr.base.sha,
    head: pr.head.sha,
    pageName: `pr-${pr.number}`,
    current: async () => {
      const now = (await (await call(fetchFn, api, { headers }, 'reading the PR')).json()) as { body: string | null; head: { sha: string } };
      return { body: now.body ?? '', head: now.head.sha };
    },
    setBody: async (body) => {
      await call(fetchFn, api, { method: 'PATCH', headers, body: JSON.stringify({ body }) }, 'updating the PR');
    },
    publish: async (svg) => {
      const blob = run(cwd, ['hash-object', '-w', '--stdin'], svg);
      const tree = run(cwd, ['mktree'], `100644 blob ${blob}\tmap.svg\n`);
      const commit = run(cwd, ['-c', 'user.name=codechart', '-c', 'user.email=codechart@users.noreply.github.com', 'commit-tree', tree, '-m', `codechart map for PR #${pr.number}`]);
      run(cwd, ['push', '--force', 'origin', `${commit}:refs/codechart/pr-${pr.number}`]);
      return `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${repo}/raw/${commit}/map.svg`;
    },
    // actions/upload-artifact names its URL only after the upload; `--page-url` gets the URL from the workflow step.
    pageUrl: () => undefined,
  };
}

/** One GitLab MR with a known diff range. CI_JOB_TOKEN can't edit an MR, so it needs CODECHART_GITLAB_TOKEN (api scope). */
function mrReview(env: Env, iid: string, base: string, head: string, fetchFn: Fetch): Review {
  const project = `${need(env, 'CI_API_V4_URL')}/projects/${need(env, 'CI_PROJECT_ID')}`;
  const headers = { 'private-token': need(env, 'CODECHART_GITLAB_TOKEN') };
  const mr = `${project}/merge_requests/${iid}`;
  const pageName = `mr-${iid}`;
  return {
    name: `MR !${iid}`,
    base,
    head,
    pageName,
    current: async () => {
      const now = (await (await call(fetchFn, mr, { headers }, 'reading the MR')).json()) as { description: string | null; sha: string };
      return { body: now.description ?? '', head: now.sha };
    },
    setBody: async (description) => {
      await call(fetchFn, mr, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ description }) }, 'updating the MR');
    },
    publish: async (svg) => {
      const form = new FormData();
      form.append('file', new Blob([svg], { type: 'image/svg+xml' }), 'map.svg');
      const res = await call(fetchFn, `${project}/uploads`, { method: 'POST', headers, body: form }, 'uploading the map');
      // A project-relative /uploads/... path: GitLab serves it to readers with access to the project.
      return ((await res.json()) as { url: string }).url;
    },
    // Known before the upload; read lazily so a run without --page needs neither variable.
    pageUrl: () => `${need(env, 'CI_PROJECT_URL')}/-/jobs/${need(env, 'CI_JOB_ID')}/artifacts/file/${PAGE_DIR}/${pageName}.html`,
  };
}

/** GitLab CI in a merge request pipeline. */
export function gitlabReview(env: Env, fetchFn: Fetch = fetch): Review {
  const iid = need(env, 'CI_MERGE_REQUEST_IID');
  const base = need(env, 'CI_MERGE_REQUEST_DIFF_BASE_SHA');
  // Merged-results and merge-train pipelines run on a temporary merge commit; this is the MR's own head there.
  return mrReview(env, iid, base, env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || need(env, 'CI_COMMIT_SHA'), fetchFn);
}

/** One MR a branch pipeline should update; resolving it reads the MR to find its diff base. */
export interface Target {
  name: string;
  resolve(): Promise<Review | { skip: string } | { done: string }>;
}

interface MrState {
  description: string | null;
  sha: string;
  diff_refs?: { base_sha?: string; head_sha?: string } | null;
}

const ATTEMPTS = 6;
const RETRY_MS = 5000;
// Merge-result and merge-train pipelines start within seconds of the branch pipeline that causes them.
const MR_PIPELINE_MARGIN_MS = 120_000;

/** True when one of the MR's pipelines ran for this MR and this push. */
function hasMrPipelineForThisPush(items: unknown[], iid: string, ours: string, createdAt: string): boolean {
  const prefix = `refs/merge-requests/${iid}/`;
  const head = `${prefix}head`;
  const since = Date.parse(createdAt) - MR_PIPELINE_MARGIN_MS;
  return items.some((item) => {
    if (typeof item !== 'object' || item === null) return false;
    const { ref, sha, created_at: at } = item as { ref?: unknown; sha?: unknown; created_at?: unknown };
    if (typeof ref !== 'string' || typeof sha !== 'string' || typeof at !== 'string' || !ref.startsWith(prefix)) return false;
    if (ref === head) return sha === ours;
    return (ref.endsWith('/merge') || ref.endsWith('/train')) && Date.parse(at) >= since;
  });
}

/**
 * The MRs a GitLab branch pipeline updates: the ones `CI_OPEN_MERGE_REQUESTS` lists for this project.
 * GitLab catches a branch's MRs up asynchronously, so resolving one waits for its diff to reach this push.
 */
export function gitlabBranchTargets(env: Env, cwd: string, fetchFn: Fetch = fetch, wait: Wait = sleep): Target[] {
  const listed = env.CI_OPEN_MERGE_REQUESTS?.trim();
  if (!listed) return [];
  const projectPath = need(env, 'CI_PROJECT_PATH');
  const iids: string[] = [];
  for (const entry of listed.split(',')) {
    const at = entry.lastIndexOf('!');
    if (at < 0) continue;
    const path = entry.slice(0, at).trim();
    const iid = entry.slice(at + 1).trim();
    if (path === projectPath && /^\d+$/.test(iid) && !iids.includes(iid)) iids.push(iid);
  }
  if (!iids.length) return [];
  const project = `${need(env, 'CI_API_V4_URL')}/projects/${need(env, 'CI_PROJECT_ID')}`;
  const headers = { 'private-token': need(env, 'CODECHART_GITLAB_TOKEN') };
  const ours = need(env, 'CI_COMMIT_SHA');
  const createdAt = need(env, 'CI_PIPELINE_CREATED_AT');
  const branch = `${project}/repository/branches/${encodeURIComponent(need(env, 'CI_COMMIT_REF_NAME'))}`;
  return iids.map((iid) => {
    const pipelines = `${project}/merge_requests/${iid}/pipelines?per_page=100`;
    return {
      name: `MR !${iid}`,
      resolve: async () => {
        let state: MrState | undefined;
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          if (attempt > 0) await wait(RETRY_MS);
          // The MR's own pipeline, when it runs, draws this push's map; a branch pipeline leaves it alone.
          const body = (await (await call(fetchFn, pipelines, { headers }, 'reading the MR pipelines')).json()) as unknown;
          if (!Array.isArray(body)) throw new Error('reading the MR pipelines failed: unexpected answer');
          if (hasMrPipelineForThisPush(body, iid, ours, createdAt)) {
            return { done: `MR !${iid} gets a merge request pipeline for this push, which draws its map; nothing to do` };
          }
          state = (await (await call(fetchFn, `${project}/merge_requests/${iid}`, { headers }, 'reading the MR')).json()) as MrState;
          // Nothing to draw or wait for; an invalid spec throws here like it does in syncOne.
          if (specInDescription(state.description ?? '') === undefined) {
            return { done: `MR !${iid} has no codechart map in its description; nothing to do` };
          }
          const base = state.diff_refs?.base_sha;
          if (state.diff_refs?.head_sha === ours && base) return mrReview(env, iid, base, ours, fetchFn);
          // GitLab catches an MR up asynchronously; the branch head says whether a newer push owns the map.
          const head = (await (await call(fetchFn, branch, { headers }, 'reading the branch')).json()) as { commit?: { id?: string } };
          const id = head.commit?.id ?? '';
          if (id !== ours) return { skip: `MR !${iid} moved on to ${id.slice(0, 7)}; the run for it draws the map` };
        }
        if (!state?.diff_refs?.base_sha) throw new Error(`MR !${iid} has no diff yet after 30s; run the pipeline again`);
        throw new Error(
          `MR !${iid} still shows ${state.sha.slice(0, 7)} and not this pipeline's commit ${ours.slice(0, 7)} after 30s; run the pipeline again`,
        );
      },
    };
  });
}

export interface Targets {
  targets: Target[];
  /** True when the run updates the open MRs of a branch pipeline rather than the one PR/MR it was started for. */
  branch: boolean;
}

const fixed = (review: Review): Target => ({ name: review.name, resolve: async () => review });

export function targetsFromEnv(env: Env, cwd: string, fetchFn: Fetch = fetch, wait: Wait = sleep): Targets {
  if (env.GITHUB_ACTIONS === 'true') return { targets: [fixed(githubReview(env, cwd, fetchFn))], branch: false };
  // GitLab sets CI_OPEN_MERGE_REQUESTS in merge request pipelines too; the pipeline's own MR wins there.
  if (env.GITLAB_CI === 'true' && env.CI_MERGE_REQUEST_IID) return { targets: [fixed(gitlabReview(env, fetchFn))], branch: false };
  if (env.GITLAB_CI === 'true') return { targets: gitlabBranchTargets(env, cwd, fetchFn, wait), branch: true };
  throw new Error('run this in GitHub Actions (pull_request event) or a GitLab merge request or branch pipeline');
}
