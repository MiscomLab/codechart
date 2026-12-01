// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutSpec, PANE_CANVASES } from '@codechart/core';
import { renderHtml } from '../../src/render/web/html.js';
import { edgeChange, edgeOn, fieldsOn, hasNowAfter, nodeOn } from '../../src/render/web/states.js';
import { validateSpec, type Spec } from '@codechart/core';

const raw = {
  title: 'Users join teams',
  kind: 'plan',
  nodes: [
    {
      id: 'users', label: 'users', kind: 'table', status: 'changed', layer: 'database', fieldsComplete: false,
      fields: [
        { name: 'id', type: 'uuid PK' },
        { name: 'legacy_role_id', type: 'int', change: 'removed' },
        { name: 'role', type: 'enum', was: 'text', change: 'modified' },
        { name: 'team_id', type: 'uuid FK teams', change: 'added' },
      ],
    },
    { id: 'legacy', label: 'legacy_roles', kind: 'table', status: 'removed', layer: 'database' },
    { id: 'teams', label: 'teams', kind: 'table', status: 'new', layer: 'database' },
    { id: 'api', label: 'GET /users', kind: 'endpoint', status: 'changed', layer: 'backend' },
    { id: 'svc', label: 'RoleService', kind: 'service', status: 'context', layer: 'backend' },
  ],
  edges: [
    { from: 'users', to: 'legacy', label: 'legacy_role_id', kind: 'fk' },
    { from: 'users', to: 'teams', label: 'team_id', kind: 'fk' },
    { from: 'api', to: 'svc', label: 'roles()', kind: 'calls', change: 'removed' },
    { from: 'api', to: 'users', label: 'reads', kind: 'reads', change: 'added' },
  ],
};

function load(input: unknown = raw): Spec {
  const r = validateSpec(structuredClone(input));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  if (r.spec.diagram === 'flow') throw new Error('expected map spec');
  return r.spec;
}

const spec = load();
const meta = { generatedAt: new Date('2026-11-03T12:00:00Z'), repo: 'demo' };
const page = renderHtml(spec, await layoutSpec(spec, PANE_CANVASES), meta);

const statusOf = new Map(spec.nodes.map((n) => [n.id, n.status]));
const edgesOn = (side: 'now' | 'after') =>
  spec.edges.filter((e) => edgeOn(side, edgeChange(e, statusOf))).map((e) => `${e.from}>${e.to}`);
const node = (id: string) => spec.nodes.find((n) => n.id === id)!;

describe('now and after states', () => {
  it('Now leaves out new nodes, After leaves out removed ones', () => {
    expect(spec.nodes.filter((n) => nodeOn('now', n.status)).map((n) => n.id)).toEqual(['users', 'legacy', 'api', 'svc']);
    expect(spec.nodes.filter((n) => nodeOn('after', n.status)).map((n) => n.id)).toEqual(['users', 'teams', 'api', 'svc']);
  });

  it('edges to new or removed nodes fall on their side without a change; rewires use change', () => {
    expect(edgesOn('now')).toEqual(['users>legacy', 'api>svc']);
    expect(edgesOn('after')).toEqual(['users>teams', 'api>users']);
  });

  it('Now drops added fields and shows the old type; After drops removed fields', () => {
    const text = (fs: { name: string; type?: string }[]) => fs.map((f) => `${f.name}:${f.type}`);
    expect(text(fieldsOn('now', node('users')))).toEqual(['id:uuid PK', 'legacy_role_id:int', 'role:text']);
    expect(text(fieldsOn('after', node('users')))).toEqual(['id:uuid PK', 'role:enum', 'team_id:uuid FK teams']);
  });

  it('two panes only for a plan that touches existing code', () => {
    expect(hasNowAfter(spec)).toBe(true);
    const additive = load({
      ...raw,
      nodes: [raw.nodes[2], raw.nodes[4]],
      edges: [{ from: 'teams', to: 'svc' }],
    });
    expect(hasNowAfter(additive)).toBe(false);
    const rewire = load({ ...raw, nodes: [raw.nodes[3], raw.nodes[4]], edges: [{ from: 'api', to: 'svc', change: 'added' }] });
    expect(hasNowAfter(rewire)).toBe(true);
    expect(hasNowAfter({ ...spec, kind: 'summary', edges: [] })).toBe(false);
  });

  it('one map when both panes would match: only changed nodes, or a modified field without was', () => {
    const changedOnly = load({ ...raw, nodes: [raw.nodes[3], raw.nodes[4]], edges: [{ from: 'api', to: 'svc' }] });
    expect(hasNowAfter(changedOnly)).toBe(false);
    const modified = load({
      ...raw,
      nodes: [{ ...raw.nodes[0], fields: [{ name: 'role', type: 'enum', change: 'modified' }] }],
      edges: [],
    });
    expect(hasNowAfter(modified)).toBe(false);
    expect(hasNowAfter(load({ ...raw, nodes: [raw.nodes[3], raw.nodes[2]], edges: [] }))).toBe(true);
  });
});

describe('Now and After HTML', () => {
  const panes = () => [...document.querySelectorAll<HTMLElement>('.pane')];
  const ids = (pane: Element) => [...pane.querySelectorAll('.node')].map((g) => g.getAttribute('data-id'));
  const transforms = () => [...document.querySelectorAll('.viewport')].map((v) => v.getAttribute('transform'));

  beforeEach(() => {
    if (!('escape' in CSS)) {
      (CSS as { escape?: (s: string) => string }).escape = (s) => s.replace(/([^\w-])/g, '\\$1');
    }
    document.documentElement.innerHTML = page.replace(/^[\s\S]*?<html[^>]*>/i, '').replace(/<\/html>\s*$/i, '');
    for (const s of document.querySelectorAll('script')) if (s.type !== 'application/json') new Function(s.textContent ?? '')();
  });

  it('draws a Now and an After pane with their own nodes', () => {
    expect(panes().map((p) => p.querySelector('.pane-title')?.firstChild?.textContent)).toEqual(['Now', 'After plan']);
    expect(ids(panes()[0]!)).toEqual(['users', 'legacy', 'api', 'svc']);
    expect(ids(panes()[1]!)).toEqual(['users', 'teams', 'api', 'svc']);
  });

  it('a node sits at the same place in both panes', () => {
    const rect = (pane: Element) => pane.querySelector('.node[data-id="users"] .card')!.outerHTML;
    expect(rect(panes()[0]!)).toBe(rect(panes()[1]!));
  });

  it('each pane title says what its colour means', () => {
    expect(panes().map((p) => p.querySelector('.pane-key')?.textContent)).toEqual([' · red: removed by the plan', ' · green: added by the plan']);
  });

  it('changed edges end in an arrow of their colour', () => {
    expect(panes()[0]!.querySelector('.edge-removed path')!.getAttribute('marker-end')).toBe('url(#arrow-removed)');
    expect(panes()[1]!.querySelector('.edge-added path')!.getAttribute('marker-end')).toBe('url(#arrow-added)');
    expect(document.querySelectorAll('marker#arrow-added, marker#arrow-removed')).toHaveLength(2);
  });

  it('tints the edges each side loses or gains', () => {
    expect(panes()[0]!.querySelectorAll('.edge-removed')).toHaveLength(2);
    expect(panes()[0]!.querySelectorAll('.edge-added')).toHaveLength(0);
    expect(panes()[1]!.querySelectorAll('.edge-added')).toHaveLength(2);
    expect(panes()[1]!.querySelectorAll('.edge-removed')).toHaveLength(0);
  });

  it('panning one pane moves both', () => {
    const before = transforms()[0];
    const canvas = panes()[1]!.querySelector('.canvas')!;
    canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 60, clientY: 40 }));
    window.dispatchEvent(new PointerEvent('pointerup'));
    const [a, b] = transforms();
    expect(a).not.toBe(before);
    expect(a).toBe(b);
  });

  it('separate panes move alone, are remembered, and relinking aligns them to the last one moved', () => {
    const toggle = document.querySelector<HTMLElement>('#link-toggle')!;
    expect(toggle.textContent).toBe('Panes: linked');
    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(toggle.textContent).toBe('Panes: separate');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('codechart.panes.linked')).toBe('0');
    const canvas = panes()[1]!.querySelector('.canvas')!;
    canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 60, clientY: 40 }));
    window.dispatchEvent(new PointerEvent('pointerup'));
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    const [a, b] = transforms();
    expect(a).not.toBe(b);
    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(transforms()).toEqual([b, b]);
    expect(localStorage.getItem('codechart.panes.linked')).toBe('1');
    localStorage.removeItem('codechart.panes.linked');
  });

  it('selecting a node selects it in both panes and lists fields now and after', () => {
    panes()[0]!.querySelector('.node[data-id="users"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(document.querySelectorAll('.node.selected')).toHaveLength(2);
    const heads = [...document.querySelectorAll('#panel h3')].map((h) => h.textContent);
    expect(heads).toEqual(['Fields now', 'Fields after']);
    expect(document.querySelector('#panel-rel h3')!.textContent).toBe('Relations');
    expect(document.querySelector('#panel')!.textContent).toContain('role: text');
  });

  it('the panel starts at half width, goes down to 200px and keeps its own saved size', () => {
    expect(page).toMatch(/#panes~aside\{width:clamp\(200px,17\.5vw,300px\);min-width:200px\}/);
    const handle = document.querySelector<HTMLElement>('#resize')!;
    handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }));
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: window.innerWidth - 50 }));
    expect(document.querySelector<HTMLElement>('aside')!.style.width).toBe('200px');
    handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    expect(localStorage.getItem('codechart.panel.panes')).toBe('200');
    expect(localStorage.getItem('codechart.panel')).toBeNull();
    localStorage.removeItem('codechart.panel.panes');
  });

  it('a summary keeps one canvas, with explicit edge colours only', async () => {
    const summary = load({ ...raw, kind: 'summary', edges: raw.edges.slice(0, 2) });
    const out = renderHtml(summary, await layoutSpec(summary), meta);
    expect(out).not.toContain('class="pane"');
    expect(out).toContain('id="canvas"');
    expect(out).not.toContain('class="edge edge-');
    expect(out).toContain('role: text → enum');
  });
});

describe('the side panel of a Now / After page', () => {
  const open = () => {
    if (!('escape' in CSS)) {
      (CSS as { escape?: (s: string) => string }).escape = (s) => s.replace(/([^\w-])/g, '\\$1');
    }
    document.documentElement.innerHTML = page.replace(/^[\s\S]*?<html[^>]*>/i, '').replace(/<\/html>\s*$/i, '');
    for (const s of document.querySelectorAll('script')) if (s.type !== 'application/json') new Function(s.textContent ?? '')();
  };
  const toggle = () => document.querySelector<HTMLElement>('#panel-toggle')!;
  // happy-dom does no layout: a canvas is 1200 wide with the panel hidden and 800 with it shown.
  const stubWidth = () =>
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, document.querySelector<HTMLElement>('#side')!.hidden ? 1200 : 800, 600));
  const transforms = () => [...document.querySelectorAll('.viewport')].map((v) => v.getAttribute('transform'));
  // happy-dom's WheelEvent drops clientX/clientY from its init, which would zoom around NaN.
  const wheelOn = (canvas: Element) => {
    const e = new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clientX', { value: 300 });
    Object.defineProperty(e, 'clientY', { value: 250 });
    canvas.dispatchEvent(e);
  };
  const drag = (canvas: Element, ...moves: { x: number; y: number }[]) => {
    canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true }));
    for (const m of moves) window.dispatchEvent(new PointerEvent('pointermove', { clientX: m.x, clientY: m.y }));
    window.dispatchEvent(new PointerEvent('pointerup'));
  };
  const link = () => document.querySelector<HTMLElement>('#link-toggle')!;
  const parse = (el: Element) => {
    const m = /^translate\(([-\d.e+]+),([-\d.e+]+)\) scale\(([-\d.e+]+)\)$/.exec(el.getAttribute('transform') ?? '');
    if (!m) throw new Error(`unexpected transform: ${el.getAttribute('transform')}`);
    return { x: Number(m[1]), y: Number(m[2]), k: Number(m[3]) };
  };
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

  afterEach(() => {
    localStorage.removeItem('codechart.panel.collapsed');
    localStorage.removeItem('codechart.panel.panes.collapsed');
    localStorage.removeItem('codechart.panes.linked');
    vi.restoreAllMocks();
  });

  it('collapsing keeps its own key, and leaves the single-map key alone', () => {
    open();
    toggle().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(localStorage.getItem('codechart.panel.panes.collapsed')).toBe('1');
    expect(localStorage.getItem('codechart.panel.collapsed')).toBeNull();
  });

  it('the single-map key does not collapse it', () => {
    localStorage.setItem('codechart.panel.collapsed', '1');
    open();
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(false);
    expect(toggle().textContent).toBe('Hide panel');
  });

  it('a link switch with nothing moved refits the panes to the new width', () => {
    stubWidth();
    localStorage.clear();
    open();
    const link = () => document.querySelector<HTMLElement>('#link-toggle')!;
    link().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    link().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\' }));
    const collapsed = transforms();
    localStorage.clear();
    localStorage.setItem('codechart.panel.panes.collapsed', '1');
    open();
    expect(transforms()).toEqual(collapsed);
  });

  it('a pane dragged out and back to its fit, then relinked, collapses as one unit', () => {
    stubWidth();
    localStorage.clear();
    open();
    const canvases = [...document.querySelectorAll<HTMLElement>('.canvas')];
    link().dispatchEvent(new MouseEvent('click', { bubbles: true })); // separate panes
    const fitted = transforms()[1];
    drag(canvases[1]!, { x: 70, y: 40 }, { x: 10, y: 10 }); // +60/+30, then back to exactly its fitted transform
    expect(transforms()).toEqual([fitted, fitted]);
    link().dispatchEvent(new MouseEvent('click', { bubbles: true })); // relinked: the round trip left the pane moved since its fit
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\' }));
    const [left, right] = transforms();
    expect(right).toBe(left);
    // The linked pair is one moved unit, so neither pane refits: both keep the fitted transform they had before the toggle.
    expect([left, right]).toEqual([fitted, fitted]);
    localStorage.clear();
    open(); // a fresh mount with the panel shown fits to the same transform
    expect(transforms()).toEqual([fitted, fitted]);
  });

  it('panes panned apart and relinked keep one moved transform through a collapse', () => {
    stubWidth();
    localStorage.clear();
    open();
    const canvases = [...document.querySelectorAll<HTMLElement>('.canvas')];
    link().dispatchEvent(new MouseEvent('click', { bubbles: true })); // separate panes
    drag(canvases[1]!, { x: 70, y: 40 }); // a real move, no drag back
    const [, panned] = transforms();
    expect(panned).not.toBe(transforms()[0]);
    link().dispatchEvent(new MouseEvent('click', { bubbles: true })); // relinked: both take the panned transform
    expect(transforms()).toEqual([panned, panned]);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\' }));
    expect(transforms()).toEqual([panned, panned]);
  });

  it('with separate panes, a collapse refits the unmoved left pane and keeps the zoomed right one', () => {
    stubWidth();
    localStorage.clear();
    open();
    document.querySelector<HTMLElement>('#link-toggle')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const [leftBefore, rightBefore] = transforms();
    wheelOn(document.querySelectorAll('.canvas')[1]!);
    const [leftAfterWheel, rightZoomed] = transforms();
    expect(leftAfterWheel).toBe(leftBefore);
    expect(rightZoomed).not.toBe(rightBefore);
    expect(rightZoomed).not.toContain('NaN');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\' }));
    const [left, right] = transforms();
    expect(right).toBe(rightZoomed);
    localStorage.clear();
    localStorage.setItem('codechart.panel.panes.collapsed', '1');
    open();
    expect(left).toBe(transforms()[0]);
  });

  it('a glide on one separate pane reaches its target through a refit of the other', () => {
    stubWidth();
    localStorage.clear();
    const frames: FrameRequestCallback[] = [];
    let now = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(((cb: FrameRequestCallback) => { frames.push(cb); return frames.length; }) as typeof requestAnimationFrame);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const flush = (ms: number) => {
      now += ms;
      for (const cb of frames.splice(0)) cb(now);
    };
    open();
    document.querySelector<HTMLElement>('#link-toggle')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); // separate panes
    // A node drawn in one pane only (a new or removed one), so the glide runs on that pane alone.
    const g = document.querySelector<SVGGraphicsElement>('.node[data-id="teams"], .node[data-id="legacy"]')!;
    const canvases = [...document.querySelectorAll<HTMLElement>('.canvas')];
    const glidePane = canvases.findIndex((c) => c.contains(g));
    expect(glidePane).toBeGreaterThanOrEqual(0);
    const other = 1 - glidePane;
    g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const startWidth = 800;
    const b = g.getBBox();
    const k = Math.min(1.5, (startWidth * 0.35) / (b.width || 1), (600 * 0.35) / (b.height || 1));
    const target = { k, x: startWidth / 2 - (b.x + b.width / 2) * k, y: 600 / 2 - (b.y + b.height / 2) * k };
    document.querySelector<HTMLElement>('#nav-focus')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flush(50);
    const mid = parse(document.querySelectorAll('.viewport')[glidePane]!);
    expect(mid).not.toEqual(target);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\' }));
    // The other pane is unmoved, so it is refitted to the collapsed width.
    const otherNow = parse(document.querySelectorAll('.viewport')[other]!);
    expect(r6(otherNow.k)).toBe(r6(Math.min((800 + 400) / 200, 600 / 100, 1)));
    for (let i = 0; i < 100 && frames.length; i++) flush(50);
    const end = parse(document.querySelectorAll('.viewport')[glidePane]!);
    expect({ end: { x: r6(end.x), y: r6(end.y), k: r6(end.k) } }).toEqual({ end: { x: r6(target.x), y: r6(target.y), k: r6(target.k) } });
  });
});
