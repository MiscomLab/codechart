import type { Output } from '@codechart/core';
import type { CheckSummary } from '../render/terminal/check-lines.js';
import type { Diff } from '@codechart/core';
import type { Drift } from '../render/drift.js';
import type { StoredPlan } from '../render/plan-store.js';
import type { WrittenHtml, WriteHtml } from '../render/web/write.js';
import type { ReviewSnapshot } from '@codechart/core';
import type { GitSelection } from '@codechart/core';

/** What a render command needs besides the spec; the same for maps and flows. */
export interface RenderContext {
  output: Exclude<Output, 'none'>;
  minNodes: number;
  maxNodes: number;
  width: number;
  color: boolean;
  md: boolean;
  /** `--pr`: write the map as an SVG to `svg` (`--svg`, else the cache folder) and print the PR or MR description section that shows it from `imageUrl`; with `page`, also write the standalone interactive page there. */
  pr?: { svg: string; imageUrl: string; page?: string };
  root: string;
  cwd: string;
  at?: string;
  diff?: Diff;
  /** Changed files a summary map need not show. */
  unmapped?: (file: string) => boolean;
  /** A summary rendered in a repo without a diff flag. */
  diffUnchecked?: boolean;
  selection: GitSelection;
  now: Date;
  /** The environment the render was started with; CI names the repo in a `--page` header. */
  env: NodeJS.ProcessEnv;
  /** The saved plan a summary is compared to. */
  plan?: StoredPlan;
  write: WriteHtml;
  /** A render that wrote no page still saves its review file. */
  saveReview: (snapshot: () => ReviewSnapshot) => void;
}

export interface Rendered {
  /** What goes to stdout. */
  text: string;
  check: CheckSummary;
  html?: WrittenHtml;
  /** How a summary differs from its saved plan; none without one. */
  drift?: Drift<unknown>;
}

type Terminal = { text: string; truncated: boolean };

export type Chosen = { kind: 'web'; html: WrittenHtml } | { kind: 'terminal'; text: string; html?: WrittenHtml };

/**
 * `web`: HTML only. Otherwise the terminal text, with the HTML written too for `both`, when
 * `auto` needs the web (`needsWeb`), or when the `auto` terminal text was cut short.
 * `terminal` gets the path of the page written, if any, to link it.
 */
export async function chooseOutput(
  output: RenderContext['output'],
  needsWeb: boolean,
  terminal: (htmlPath?: string) => Terminal,
  write: () => Promise<WrittenHtml>,
): Promise<Chosen> {
  if (output === 'web') return { kind: 'web', html: await write() };
  if (output === 'both' || (output === 'auto' && needsWeb)) {
    const html = await write();
    return { kind: 'terminal', text: terminal(html.file).text, html };
  }
  const plain = terminal();
  if (output !== 'auto' || !plain.truncated) return { kind: 'terminal', text: plain.text };
  const html = await write();
  return { kind: 'terminal', text: terminal(html.file).text, html };
}
