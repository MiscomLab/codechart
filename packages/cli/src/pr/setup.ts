import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { packageFile } from '../assets.js';
import { escapeJsonControls, hasHiddenChars } from '@codechart/core';
import { gitRun } from './git.js';

export type Host = 'github' | 'gitlab';

export interface Remote {
  host: Host;
  /** e.g. github.com or gitlab.example.com */
  server: string;
  /** Of an http(s) remote only; an ssh port is ssh's. */
  port?: string;
  /** owner/repo or group/sub/project */
  path: string;
}

const PATTERNS = [
  /^[\w.-]+@(?<host>[^:/]+):(?<path>.+?)(?:\.git)?\/?$/,
  /^(?:ssh|git):\/\/(?:[^@/]+@)?(?<host>[^/:]+)(?::\d+)?\/(?<path>.+?)(?:\.git)?\/?$/,
  /^https?:\/\/(?:[^@/]+@)?(?<host>[^/:]+)(?::(?<port>\d+))?\/(?<path>.+?)(?:\.git)?\/?$/,
];

// GitHub's and GitLab's official SSH-over-443 hosts are the same service as their web hosts.
const SSH_HOSTS = new Map([
  ['ssh.github.com', 'github.com'],
  ['altssh.gitlab.com', 'gitlab.com'],
]);

const SEGMENT = /^(?!\.\.?$)[\w.-]+$/;

// gh reads a three-part --repo as HOST/OWNER/REPO, so a GitHub path is exactly owner/repo.
function validPath(host: Host, path: string): boolean {
  const parts = path.split('/');
  return parts.every((p) => SEGMENT.test(p)) && (host === 'github' ? parts.length === 2 : parts.length >= 2);
}

/** The server, port and path of a remote URL; undefined when it is not one, or has hidden characters or an invalid server name. */
function splitUrl(url: string): { server: string; port?: string; path: string } | undefined {
  for (const re of PATTERNS) {
    const m = re.exec(url.trim());
    if (!m) continue;
    const { host: rawHost, port, path } = m.groups as { host: string; port?: string; path: string };
    const name = rawHost.toLowerCase();
    const server = SSH_HOSTS.get(name) ?? name;
    if (hasHiddenChars(name + path) || !/^[a-z0-9.-]+$/.test(server)) return undefined;
    return { server, ...(port ? { port } : {}), path };
  }
  return undefined;
}

const platformOf = (server: string): Host | undefined => (server.includes('github') ? 'github' : server.includes('gitlab') ? 'gitlab' : undefined);

/** The forge behind a remote URL; undefined when the host name names neither, or the path is not a repo on it. */
export function parseRemote(url: string, host?: Host): Remote | undefined {
  const parts = splitUrl(url);
  const found = parts && (host ?? platformOf(parts.server));
  return parts && found && validPath(found, parts.path) ? { host: found, ...parts } : undefined;
}

/** True when a remote URL is readable but its host name names neither platform; what's wrong is then the missing --host, not the path. */
export function hostUnrecognised(url: string): boolean {
  const parts = splitUrl(url);
  return parts !== undefined && platformOf(parts.server) === undefined;
}

/** What gh or glab gets as `--repo`: always naming the remote's own server, so the host it contacts is the one its tokens were checked for. gh's HOST/OWNER/REPO form has no documented port syntax, so GitHub gets none. */
export const repoArg = ({ host, server, port, path }: Remote): string => (host === 'github' ? `${server}/${path}` : `https://${server}${port ? `:${port}` : ''}/${path}`);

export interface Plan {
  remote: Remote;
  /** Repo-relative. */
  file: string;
  /** The whole file after setup. */
  content: string;
  /** What is added: the whole file, or the job appended to an existing GitLab CI file. */
  added: string;
  appended: boolean;
  /** Lines for the user: what runs, with which token, and what is left to do. */
  notes: string[];
}

/** The CI file from templates/, running this codechart version, so an upgrade is a change someone reviews. */
function pinnedTemplate(host: Host, version: string): string {
  const file = host === 'github' ? 'templates/github-workflow.yml' : 'templates/gitlab-ci.yml';
  return readFileSync(packageFile(file), 'utf8').replace('codechart@latest', `codechart@${version}`);
}

const GITHUB_NOTES = [
  'Runs on every push to a pull request that has a codechart map section in its description; others are left alone.',
  'Uses the built-in GITHUB_TOKEN with contents: write (to push the map image to refs/codechart/pr-<n>, never a branch) and pull-requests: write (to update the description). No secret to add.',
  'Pull requests from forks are skipped: their token is read-only.',
];

function gitlabNotes(r: Remote, branch: boolean): string[] {
  const base = `https://${r.server}${r.port ? `:${r.port}` : ''}`;
  return [
    branch
      ? 'Your CI turns merge request pipelines off, so it runs in branch pipelines of branches with an open merge request, for those whose description has a codechart map section. Opening a merge request starts no pipeline: the map is drawn on its next push.'
      : 'Runs in merge request pipelines whose description has a codechart map section; others are left alone.',
    'Needs one masked CI/CD variable, CODECHART_GITLAB_TOKEN (GitLab’s job token can’t edit merge requests or upload files):',
    `  1. Create an access token with api scope, from a user with at least the Developer role: ${base}/-/user_settings/personal_access_tokens?name=codechart&scopes=api`,
    `  2. Add it under Settings > CI/CD > Variables, masked: ${base}/${r.path}/-/settings/ci_cd`,
    'Until the variable exists the job is skipped.',
  ];
}

/**
 * What setting up PR maps adds to the repo, from the files in `read` (the work tree or a commit);
 * undefined when it is already set up.
 */
export function buildPlan(remote: Remote, version: string, read: (file: string) => string | undefined): Plan | undefined {
  const added = pinnedTemplate(remote.host, version);
  if (remote.host === 'github') {
    const file = '.github/workflows/codechart.yml';
    const existing = read(file);
    if (existing !== undefined) return existing.includes('pr-sync') ? undefined : conflict(file);
    return { remote, file, content: added, added, appended: false, notes: GITHUB_NOTES };
  }
  const yml = read('.gitlab-ci.yml');
  const yaml = read('.gitlab-ci.yaml');
  if (yml?.includes('pr-sync') || yaml?.includes('pr-sync')) return undefined;
  if (yml !== undefined && yaml !== undefined) {
    throw new Error(`.gitlab-ci.yml and .gitlab-ci.yaml both exist; set PR maps up by hand: ${BY_HAND}`);
  }
  const file = yaml !== undefined ? '.gitlab-ci.yaml' : '.gitlab-ci.yml';
  const existing = yaml ?? yml;
  if (existing !== undefined && /^codechart-map:/m.test(existing)) conflict(file);
  const stage = existing === undefined ? undefined : appendedStage(existing, file);
  const plain = stage === undefined ? added : added.replace(/^codechart-map:\n/m, `codechart-map:\n  stage: ${escapeJsonControls(JSON.stringify(stage))}\n`);
  const branch = existing !== undefined && turnsOffMrPipelines(existing);
  const job = branch ? branchRule(plain) : plain;
  const content = existing === undefined ? job : `${existing.replace(/\n*$/, '\n')}\n${job}`;
  return { remote, file, content, added: job, appended: existing !== undefined, notes: gitlabNotes(remote, branch) };
}

// The rule the template ships; setup swaps it for the branch rule when the repo turns merge request pipelines off.
const MR_RULE = '- if: $CI_PIPELINE_SOURCE == "merge_request_event" && $CODECHART_GITLAB_TOKEN';
const BRANCH_RULE =
  '- if: ($CI_PIPELINE_SOURCE == "push" || $CI_PIPELINE_SOURCE == "web") && $CI_OPEN_MERGE_REQUESTS && $CODECHART_GITLAB_TOKEN';

function branchRule(job: string): string {
  if (!job.includes(MR_RULE)) throw new Error('internal: the GitLab template lost its merge request rule');
  return job.replace(MR_RULE, BRANCH_RULE);
}

// The whole condition (or a top-level `||` part) must be this test, not a compound that contains it.
const MR_SOURCE = /^\s*\$CI_PIPELINE_SOURCE\s*==\s*["']merge_request_event["']\s*$/;
// A bare truthy test of the MR variable, not a comparison against another value and not a negation.
const MR_VARIABLE = /^\s*\$(?:CI_MERGE_REQUEST_IID|CI_MERGE_REQUEST_ID)\s*$/;

/** The index of the quote or slash that closes the literal at `at`, or -1 when none starts there. */
function literalEnd(text: string, at: number): number {
  const c = text[at]!,
    end = c === '"' || c === "'" ? c : c === '/' && /[=!]~\s*$/.test(text.slice(0, at)) ? '/' : '';
  if (!end) return -1;
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === end) return i;
  }
  // Past the end marks an unterminated literal; -1 means no literal starts here.
  return text.length;
}

/** Split at top-level `||`, skipping strings and regexes; undefined when it cannot be read safely. */
function scanCondition(text: string): { parts: string[]; wrapped: boolean } | undefined {
  const parts: string[] = [];
  let depth = 0, start = 0, openedAt = -1, wrapped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!, end = literalEnd(text, i);
    if (end === text.length) return undefined;
    if (end >= 0) { i = end; continue; }
    if (c === '(') { if (depth === 0) openedAt = i; depth += 1; }
    else if (c === ')') {
      if (--depth < 0) return undefined;
      if (depth === 0 && i === text.length - 1 && openedAt === 0) wrapped = true;
    } else if (c === '|' && text[i + 1] === '|' && depth === 0) {
      parts.push(text.slice(start, i)); i += 1; start = i + 1;
    }
  }
  if (depth !== 0) return undefined;
  parts.push(text.slice(start));
  return { parts, wrapped };
}

/** True when the condition covers every MR pipeline: the whole is the MR test, or a top-level `||` part is. */
function coversEveryMr(condition: string): boolean {
  const text = condition.trim(), scan = scanCondition(text);
  if (scan?.wrapped) return coversEveryMr(text.slice(1, -1));
  return scan && scan.parts.length > 1 ? scan.parts.some(coversEveryMr) : MR_SOURCE.test(text) || MR_VARIABLE.test(text);
}

/** True when a workflow rule can match a merge request pipeline. */
function appliesToMr(rule: unknown): boolean {
  if (typeof rule !== 'object' || rule === null) return false;
  const { if: condition } = rule as { if?: unknown };
  if (condition === undefined) return true;
  return typeof condition === 'string' && coversEveryMr(condition);
}

/** True when GitLab's first matching workflow rule turns merge request pipelines off. */
function turnsOffMrPipelines(file: string): boolean {
  let rules: unknown;
  try {
    rules = (parse(file, { logLevel: 'error' }) as { workflow?: { rules?: unknown } } | null)?.workflow?.rules;
  } catch {
    return false;
  }
  if (!Array.isArray(rules) || rules.length === 0) return false;
  for (const rule of rules) {
    if (!appliesToMr(rule)) continue;
    return (rule as { when?: unknown }).when === 'never';
  }
  // GitLab starts no pipeline when no rule matches.
  return true;
}

/** A stage from the file's own `stages:` when it lists no `test`, the stage a job without one runs in. */
function appendedStage(existing: string, file: string): string | undefined {
  let stages: unknown;
  try {
    stages = (parse(existing, { logLevel: 'error' }) as { stages?: unknown } | null)?.stages;
  } catch {
    return undefined;
  }
  if (!Array.isArray(stages) || stages.includes('test')) return undefined;
  // .pre and .post jobs alone make no pipeline
  const stage = stages.find((s): s is string => typeof s === 'string' && s !== '.pre' && s !== '.post');
  if (stage === undefined) throw new Error(`${file} lists no stage codechart's job can run in; set PR maps up by hand: ${BY_HAND}`);
  return stage;
}

const BY_HAND = 'https://github.com/MiscomLab/codechart/blob/main/docs/pr-maps.md#by-hand';

function conflict(file: string): never {
  throw new Error(`${file} already exists and is not codechart's; move it or set PR maps up by hand: ${BY_HAND}`);
}

export const SETUP_BRANCH = 'codechart/pr-maps';

const PR_TITLE = 'Set up codechart PR maps';

const prBody = (plan: Plan): string =>
  [
    `Adds \`${plan.file}\`${plan.appended ? ' (one job appended)' : ''} so codechart keeps the map in pull request descriptions current. Opened by \`codechart setup-pr-maps --pr\`.`,
    '',
    '**Merge to turn PR maps on; close to say no.** Nothing runs until this is merged.',
    '',
    ...plan.notes.map((n) => (n.startsWith('  ') ? n : `- ${n}`)),
  ].join('\n');

/** `server` is the remote's host: gh and glab run without token variables for any host but github.com and gitlab.com. */
export type Tool = (command: string, args: string[], server?: string) => string;

export interface Prepared {
  defaultBranch: string;
  base: string;
  /** Undefined when the default branch already has PR maps. */
  plan?: Plan;
}

/** Fetches the remote's default branch and plans the change against it, not against the work tree. */
export function prepareSetupReview(root: string, version: string, remote: Remote): Prepared {
  const defaultBranch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(gitRun(root, ['ls-remote', '--symref', 'origin', 'HEAD']))?.[1];
  if (!defaultBranch) throw new Error("couldn't find origin's default branch");
  gitRun(root, ['fetch', '--quiet', 'origin', `refs/heads/${defaultBranch}`]);
  const base = gitRun(root, ['rev-parse', 'FETCH_HEAD']);
  const plan = buildPlan(remote, version, (file) => {
    try {
      return gitRun(root, ['show', `${base}:${file}`]) + '\n';
    } catch {
      return undefined;
    }
  });
  return { defaultBranch, base, plan };
}

/** Undefined when origin has no setup branch yet; else the URL of the request opened from it, '' when gh/glab can't find one. */
export function existingSetupReview(root: string, remote: Remote, tool: Tool): string | undefined {
  const { host, server } = remote;
  if (!gitRun(root, ['ls-remote', 'origin', `refs/heads/${SETUP_BRANCH}`])) return undefined;
  try {
    const out =
      host === 'github'
        ? tool('gh', ['pr', 'list', '--head', SETUP_BRANCH, '--state', 'all', '--limit', '1', '--json', 'url', '--repo', repoArg(remote)], server)
        : tool('glab', ['mr', 'list', '--source-branch', SETUP_BRANCH, '--all', '--output', 'json', '--repo', repoArg(remote)], server);
    const [first] = JSON.parse(out) as { url?: unknown; web_url?: unknown }[];
    const url = first?.url ?? first?.web_url;
    return typeof url === 'string' ? url : '';
  } catch {
    return '';
  }
}

/**
 * Commits the plan on top of the default branch in a scratch index, pushes it as a new branch and opens a pull or
 * merge request with `tool` (gh or glab); returns its URL. The work tree, index and current branch are not touched.
 */
export function openSetupReview(root: string, { defaultBranch, base, plan }: Prepared & { plan: Plan }, tool: Tool): string {
  const dir = mkdtempSync(join(tmpdir(), 'codechart-setup-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    gitRun(root, ['read-tree', base], undefined, env);
    const blob = gitRun(root, ['hash-object', '-w', '--stdin'], plan.content);
    gitRun(root, ['update-index', '--add', '--cacheinfo', `100644,${blob},${plan.file}`], undefined, env);
    const tree = gitRun(root, ['write-tree'], undefined, env);
    const commit = gitRun(root, ['commit-tree', tree, '-p', base, '-m', PR_TITLE]);
    gitRun(root, ['push', 'origin', `${commit}:refs/heads/${SETUP_BRANCH}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const out =
    plan.remote.host === 'github'
      ? tool('gh', ['pr', 'create', '--base', defaultBranch, '--head', SETUP_BRANCH, '--title', PR_TITLE, '--body', prBody(plan), '--repo', repoArg(plan.remote)], plan.remote.server)
      : tool('glab', ['mr', 'create', '--source-branch', SETUP_BRANCH, '--target-branch', defaultBranch, '--title', PR_TITLE, '--description', prBody(plan), '--yes', '--repo', repoArg(plan.remote)], plan.remote.server);
  return out.trim().split('\n').pop() ?? '';
}
