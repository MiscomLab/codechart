// Runs in the generated page; scripts/client-build.ts puts it ahead of client.ts in the one inline script.
import type { View } from './glide.js';
import type { Views } from './views.js';

/** A page's canvas transforms, one per canvas, and the fitting that keeps them in view. */
export interface Viewport {
  /** The transform of canvas `i`. */
  at(i: number): View;
  /** Moves canvas `i` to `t`, with its section while linked; linked canvases count as moved together. */
  move(i: number, t: View): void;
  /** Moves the last canvas again, aligning the linked panes to it. */
  relink(): void;
  /** Fits the views showing (the only canvas without views) to their canvases; with `all` false, just those not fitted yet; `skip` leaves canvases alone. Returns the canvases it fitted. */
  fit(all?: boolean, skip?: Set<number>): Set<number>;
  /** Fits every view again, after a resize. */
  refit(): void;
  /** Fits again the canvases nothing moved since their last fit; a moved canvas keeps its transform. */
  refitUnmoved(): void;
}

/** The transform that fits a view's dimensions in its canvas. */
function fittedView(r: DOMRect, dims: { width: number; height: number }): View {
  const k = Math.min(r.width / dims.width, r.height / dims.height, 1) || 1;
  return { k, x: (r.width - dims.width * k) / 2, y: (r.height - dims.height * k) / 2 };
}

const sameView = (a: View, b: View) => a.x === b.x && a.y === b.y && a.k === b.k;
/** The views showing; a page without views has its one unnamed canvas. */
const showingIds = (v: Views | null): (string | undefined)[] => (v ? v.showing() : [undefined]);
const sectionOf = (v: Views | null, id: string | undefined) => (id === undefined ? null : v!.section(id));
/** Canvas `j` follows a move of canvas `i`: it is `i`, or shares its section while linked. */
const follows = (sections: (Element | null)[], linked: boolean, i: number, j: number) => j === i || (linked && sections[j] === sections[i]);
/** A move of canvas `i` to `t` counts as a move of every canvas following it, when one of them has moved already or the move changes one of them. */
const movesGroup = (ts: View[], moved: Set<number>, sections: (Element | null)[], linked: boolean, i: number, t: View): boolean =>
  ts.some((old, j) => follows(sections, linked, i, j) && (moved.has(j) || !sameView(old, t)));

/**
 * `canvases` and the `.view` sections they sit in (none on a page without views); while linked, a move in one canvas is
 * copied to the canvases of its section, so Now and After stay aligned. `dims` is the size a view is drawn at; `views`
 * and `linked` are read when fitting or moving, and `stopGlide` cancels a glide before a fit, of the canvases it names or
 * of every canvas.
 */
export function initViewport(
  canvases: HTMLElement[],
  dims: (id: string | undefined) => { width: number; height: number },
  views: () => Views | null,
  linked: () => boolean,
  stopGlide: (only?: Iterable<number>) => void,
): Viewport {
  const vps = canvases.map((c) => c.querySelector<SVGGElement>('.viewport')!);
  const sections = canvases.map((c) => c.closest('.view'));
  /** The canvases panned or zoomed since they were last fitted. */
  const moved = new Set<number>();
  const fitted = new Set<string>();
  let ts: View[] = canvases.map(() => ({ x: 0, y: 0, k: 1 }));
  let last = 0;
  const apply = () => vps.forEach((vp, i) => vp.setAttribute('transform', `translate(${ts[i]!.x},${ts[i]!.y}) scale(${ts[i]!.k})`));

  function move(i: number, t: View): void {
    last = i;
    const on = linked();
    const group = movesGroup(ts, moved, sections, on, i, t);
    ts = ts.map((old, j) => {
      if (!follows(sections, on, i, j)) return old;
      if (group) moved.add(j);
      return { x: t.x, y: t.y, k: t.k };
    });
    apply();
  }

  /** Fits each view showing (the only canvas without views) to its canvas, each on its own; `skip` leaves a canvas alone. Returns the canvases it fitted. */
  function fit(all = true, skip = new Set<number>()): Set<number> {
    const v = views();
    const did = new Set<number>();
    for (const id of showingIds(v)) {
      if (id !== undefined && !all && fitted.has(id)) continue;
      const section = sectionOf(v, id);
      const r = canvases[sections.indexOf(section)]!.querySelector('svg')!.getBoundingClientRect();
      const t = fittedView(r, dims(id));
      ts = ts.map((old, j) => {
        if (sections[j] !== section || skip.has(j)) return old;
        moved.delete(j);
        did.add(j);
        return { x: t.x, y: t.y, k: t.k };
      });
      if (id !== undefined) fitted.add(id);
    }
    if (did.size) apply();
    return did;
  }

  /** A view's canvas has no size while hidden, so it is fitted when first shown; a resize refits those showing. */
  function refit(): void {
    stopGlide();
    fitted.clear();
    fit();
  }

  /** Fits again the canvases nothing moved since a fit; a moved canvas keeps its transform, and so does a hidden view that moved. */
  function refitUnmoved(): void {
    const v = views();
    const showing = showingIds(v);
    const movedIn = (id: string) => [...moved].some((j) => sections[j] === sectionOf(v, id));
    for (const id of fitted) if (!showing.includes(id) && !movedIn(id)) fitted.delete(id);
    const refitted = fit(true, moved);
    if (refitted.size) stopGlide(refitted);
  }

  return { at: (i) => ts[i]!, move, relink: () => move(last, ts[last]!), fit, refit, refitUnmoved };
}
