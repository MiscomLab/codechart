import { checkMapNodes, type MapCheck } from '@codechart/core';
import { checkExplain, layOutFlows, type ExplainCheck } from '../render/explain-flows.js';
import { repoPathResolver } from '@codechart/core';
import { compareMaps } from '../render/map-drift.js';
import { EXPLAIN_KEY, fullMapLine, KEY, renderTerminalDetailed } from '../render/terminal/render.js';
import { alertLine, webAlert } from '../render/terminal/check-lines.js';
import { flat } from '../render/terminal/wrap.js';
import { driftBlock } from '../render/terminal/drift-lines.js';
import { selectTerminalNodes } from '../render/terminal/select.js';
import { markdownBlock } from '../render/markdown.js';
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { prBlock, renderSvg } from '../render/pr.js';
import { nodePreviews } from '../render/preview.js';
import { ghostsFor } from '../render/web/drift-html.js';
import { gapBoxes, withGaps } from '../render/web/gaps.js';
import { renderHtml, withGhosts } from '../render/web/html.js';
import { DESCRIPTION_CANVASES, layoutSpec, PANE_CANVASES } from '@codechart/core';
import { hasNowAfter } from '../render/web/states.js';
import { mapSnapshot, rangeOf } from '../review/snapshot.js';
import { diffRange } from '@codechart/core';
import type { Spec } from '@codechart/core';
import { chooseOutput, type RenderContext, type Rendered } from './choose-output.js';

function markdown(spec: Spec, map: string | undefined, htmlPath: string | undefined, alert: string): string {
  const body = map !== undefined && htmlPath ? map.split('\n').filter((l) => l !== fullMapLine(htmlPath)).join('\n') : map;
  return markdownBlock(`**Map** _(${spec.kind === 'explain' ? EXPLAIN_KEY : KEY})_`, body ?? (alert || undefined), htmlPath, spec.kind === 'explain' ? 'text' : 'diff');
}

// Now and After side by side, and an explain map's flows, exist only in the HTML.
const needsWeb = (spec: Spec, hidden: number, minNodes: number): boolean => hidden > 0 || spec.nodes.length >= minNodes || hasNowAfter(spec) || Boolean(spec.flows?.length);

/** What stdout says of the Flows tab, which has no terminal drawing; nothing when no page was written. */
function withFlowsLine(text: string, spec: Spec, html: unknown, md: boolean): string {
  if (!spec.flows?.length || !html) return text;
  return `${text}${md ? '\n' : ''}Flows on the page: ${spec.flows.map((f) => flat(f.title)).join(' · ')}\n`;
}

const laidOut = (check: MapCheck | ExplainCheck) => ('views' in check ? layOutFlows(check) : check);

const checkOf = (spec: Spec, ctx: RenderContext): MapCheck | ExplainCheck => {
  const opts = { at: ctx.at, cwd: ctx.cwd, diff: ctx.diff, ignored: ctx.unmapped };
  return spec.flows?.length ? checkExplain(spec, ctx.root, opts) : checkMapNodes(spec, ctx.root, opts);
};

/** The page a PR or MR section links to: the map with its panels, omission boxes and, with a diff, code previews; no review notes. */
async function writePrPage(spec: Spec, ctx: RenderContext, check: MapCheck | ExplainCheck, file: string): Promise<void> {
  const gaps = 'views' in check ? [] : gapBoxes(spec, check, []);
  const previews = ctx.diff ? nodePreviews(spec, ctx.root, ctx.diff, diffRange(ctx.root, ctx.selection), check.found, ctx.cwd) : undefined;
  const repo = ctx.env.CI_PROJECT_PATH ?? ctx.env.GITHUB_REPOSITORY ?? basename(ctx.root);
  const html = renderHtml(spec, await layoutSpec(withGaps(spec, gaps), hasNowAfter(spec) ? PANE_CANVASES : undefined), { generatedAt: ctx.now, repo, theme: 'auto' }, await laidOut(check), { previews, gaps });
  writeFileSync(file, html, { mode: 0o600 });
}

export async function renderMap(spec: Spec, ctx: RenderContext): Promise<Rendered> {
  const { root, diff } = ctx;
  const check = { ...checkOf(spec, ctx), ...(ctx.diffUnchecked && { diffUnchecked: true }) };
  if (ctx.pr) {
    writeFileSync(ctx.pr.svg, renderSvg(spec, await layoutSpec(spec, DESCRIPTION_CANVASES), check), { mode: 0o600 });
    if (ctx.pr.page) await writePrPage(spec, ctx, check, ctx.pr.page);
    return { text: prBlock(spec, check, ctx.pr.imageUrl), check };
  }
  const { hidden } = selectTerminalNodes(spec, ctx.maxNodes);
  const drift = ctx.plan?.diagram === 'map' ? compareMaps(ctx.plan, spec, repoPathResolver(ctx.root, ctx.at, ctx.cwd)) : undefined;
  const view = drift && { drift, now: ctx.now };
  const ghosts = drift && ctx.plan?.diagram === 'map' ? ghostsFor(drift, new Set(spec.nodes.map((n) => n.id)), ctx.plan.spec.edges) : undefined;
  const termOpts = { maxNodes: ctx.maxNodes, keyLine: !ctx.md, color: ctx.color, width: ctx.width, check, drift: view };
  let cached: ReturnType<typeof nodePreviews> | undefined;
  const previews = () => (diff ? (cached ??= nodePreviews(spec, root, diff, diffRange(root, ctx.selection), check.found, ctx.cwd)) : undefined);
  const snapshot = () => mapSnapshot(spec, previews(), rangeOf(root, ctx.selection), drift?.items, ghosts?.links, 'views' in check ? check.views : undefined);
  const canvases = hasNowAfter(spec) ? PANE_CANVASES : undefined;
  const gaps = 'views' in check ? [] : gapBoxes(spec, check, ghosts?.nodes.map((g) => g.id) ?? []);
  const chosen = await chooseOutput(
    ctx.output,
    needsWeb(spec, hidden, ctx.minNodes),
    (htmlPath) => renderTerminalDetailed(spec, { ...termOpts, htmlPath }),
    () => ctx.write(async (meta) => renderHtml(spec, await layoutSpec(withGaps(withGhosts(spec, ghosts), gaps), canvases), meta, await laidOut(check), { previews: previews(), ghosts, gaps }), snapshot),
  );
  if (!chosen.html) ctx.saveReview(snapshot);
  if (chosen.kind === 'web') {
    const alert = [webAlert(check, ctx.width), driftBlock(view, { ...ctx, htmlPath: chosen.html.file })].filter(Boolean).join('\n\n');
    const text = ctx.md ? markdown(spec, undefined, chosen.html.file, alert) : `${alert ? `${alert}\n` : ''}${fullMapLine(chosen.html.file)}\n`;
    return { text: withFlowsLine(text, spec, chosen.html, ctx.md), check, html: chosen.html, drift };
  }
  const text = ctx.md ? markdown(spec, chosen.text, chosen.html?.file, alertLine(check, ctx.width)) : chosen.text;
  return { text: withFlowsLine(text, spec, chosen.html, ctx.md), check, html: chosen.html, drift };
}
