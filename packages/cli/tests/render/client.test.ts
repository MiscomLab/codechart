// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutSpec } from '@codechart/core';
import { renderHtml } from '../../src/render/web/html.js';
import { validateSpec } from '@codechart/core';

const raw = JSON.parse(readFileSync('tests/fixtures/shop.spec.json', 'utf8'));
const validated = validateSpec(raw);
if (!validated.ok) throw new Error(validated.errors.join('\n'));
if (validated.spec.diagram === 'flow') throw new Error('expected map spec');
const spec = validated.spec;
const layout = await layoutSpec(spec);
const meta = { generatedAt: new Date('2026-10-27T12:00:00Z'), repo: 'demo' };
const page = await renderHtml(spec, layout, meta);
const flagged = await renderHtml(spec, layout, meta, {
  checked: 1,
  unit: 'node',
  mismatches: [{ id: 'tbl.orders', label: 'orders', short: 'file missing', detail: 'db/orders.sql does not exist' }],
  matches: new Map(),
  blocks: new Map(),
  found: new Map(),
});

const q = <T extends Element>(sel: string) => document.querySelector(sel) as T;
const node = (id: string) => q<SVGGElement>(`.node[data-id="${id}"]`);
const panel = () => q<HTMLElement>('#panel');
const info = () => q<HTMLElement>('#page-info');
const toggle = () => q<HTMLElement>('#info-toggle');

function mount(html: string): void {
  document.documentElement.innerHTML = html.replace(/^[\s\S]*?<html[^>]*>/i, '').replace(/<\/html>\s*$/i, '');
  const scripts = [...document.querySelectorAll('script')].filter((s) => s.type !== 'application/json');
  expect(scripts.length).toBeGreaterThan(0);
  for (const s of scripts) new Function(s.textContent ?? '')();
}

beforeEach(() => {
  if (!('escape' in CSS)) {
    (CSS as { escape?: (s: string) => string }).escape = (s) => s.replace(/([^\w-])/g, '\\$1');
  }
  mount(page);
});

describe('client panel switching', () => {
  it('a single map has no pane link toggle', () => {
    expect(q('#link-toggle')).toBeNull();
  });

  it('starts on page-info', () => {
    expect(info().hidden).toBe(false);
    expect(panel().hidden).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('click on a node shows its panel', () => {
    node('tbl.orders').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(panel().hidden).toBe(false);
    expect(info().hidden).toBe(true);
    expect(node('tbl.orders').classList.contains('selected')).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(panel().querySelector('h2')?.textContent).toContain('orders');
    const items = [...panel().querySelectorAll('li')].filter((li) => !li.closest('.relations')).map((li) => li.textContent);
    expect(items).toHaveLength(3);
    expect(items.some((t) => t?.includes('coupon_code') && t.includes('+'))).toBe(true);
    expect(items.some((t) => t?.includes('status') && t.includes('~'))).toBe(true);
    expect(panel().querySelector('.fields-note')?.textContent).toContain('defaults.context: full');
  });

  it('Enter on a node shows its panel', () => {
    node('tbl.orders').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(panel().hidden).toBe(false);
    expect(info().hidden).toBe(true);
    expect(node('tbl.orders').classList.contains('selected')).toBe(true);
  });

  it('info toggle returns to page-info and clears selection', () => {
    node('tbl.orders').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    toggle().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(info().hidden).toBe(false);
    expect(panel().hidden).toBe(true);
    expect(document.querySelectorAll('.node.selected')).toHaveLength(0);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('a flagged map: the header check line returns to the explanation; the node panel says what the mismatch means', () => {
    mount(flagged);
    expect(info().textContent).toContain("the path is wrong, or the file was renamed or deleted");
    node('tbl.orders').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(panel().querySelector('.mismatch-note')?.textContent).toBe('✗ db/orders.sql does not exist');
    expect(panel().querySelector('.mismatch-why')?.textContent).toContain('Treat the box as unverified');
    q<HTMLElement>('header .check.bad').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(info().hidden).toBe(false);
    expect(document.querySelectorAll('.node.selected')).toHaveLength(0);
  });

  it('dragging the handle resizes the panel within 300px and 80% of the window, and remembers it', () => {
    const handle = q<HTMLElement>('#resize');
    const aside = () => q<HTMLElement>('aside');
    const max = Math.round(window.innerWidth * 0.8);
    handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }));
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: window.innerWidth - 450 }));
    expect(aside().style.width).toBe('450px');
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: window.innerWidth - 50 }));
    expect(aside().style.width).toBe('300px');
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 0 }));
    expect(aside().style.width).toBe(`${max}px`);
    handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    expect(localStorage.getItem('codechart.panel')).toBe(String(max));
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(aside().style.width).toBe(`${max - 40}px`);
    localStorage.removeItem('codechart.panel');
  });

  it('fieldsComplete node shows no note', () => {
    node('tbl.invoices').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(panel().hidden).toBe(false);
    expect(panel().querySelector('h2')?.textContent).toContain('invoices');
    expect(panel().querySelectorAll('li').length).toBeGreaterThan(0);
    expect(panel().querySelector('.fields-note')).toBeNull();
  });
});

describe('the side panel', () => {
  const aside = () => q<HTMLElement>('aside');
  const toggleBtn = () => q<HTMLButtonElement>('#panel-toggle');
  const resizeBar = () => q<HTMLElement>('#resize');
  const press = (k: string, init: KeyboardEventInit = {}, target: EventTarget = window) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };
  const clickToggle = () => toggleBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));

  let raf: { mockRestore: () => void } | undefined;

  afterEach(() => {
    raf?.mockRestore();
    raf = undefined;
    for (const k of ['codechart.panel.collapsed', 'codechart.panel.panes.collapsed', 'codechart.panel', 'codechart.panel.panes']) localStorage.removeItem(k);
    vi.restoreAllMocks();
  });

  it('starts shown, with the button before the theme toggle', () => {
    expect(toggleBtn().textContent).toBe('Hide panel');
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('true');
    expect(toggleBtn().getAttribute('aria-controls')).toBe('side');
    expect(toggleBtn().title).toBe('Hide the side panel (\\)');
    expect(q<HTMLElement>('#side')).toBe(aside());
    expect(aside().hidden).toBe(false);
    expect(resizeBar().hidden).toBe(false);
    expect([...document.querySelectorAll<HTMLElement>('header button')].map((b) => b.id)).toEqual(['info-toggle', 'panel-toggle', 'theme-toggle']);
  });

  it('opening the page saves no panel state; only a toggle does', () => {
    expect(localStorage.getItem('codechart.panel.collapsed')).toBeNull();
  });

  it('the page as served, before its script runs, already titles the button with the key', () => {
    expect(page).toContain('<button id="panel-toggle" type="button" aria-controls="side" aria-expanded="true" title="Hide the side panel (\\)">Hide panel</button>');
  });

  it('a click hides the panel and its handle and is remembered; again brings them back', () => {
    clickToggle();
    expect(aside().hidden).toBe(true);
    expect(resizeBar().hidden).toBe(true);
    expect(toggleBtn().textContent).toBe('Show panel');
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn().title).toBe('Show the side panel (\\)');
    expect(localStorage.getItem('codechart.panel.collapsed')).toBe('1');
    clickToggle();
    expect(aside().hidden).toBe(false);
    expect(resizeBar().hidden).toBe(false);
    expect(toggleBtn().textContent).toBe('Hide panel');
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem('codechart.panel.collapsed')).toBe('0');
  });

  it('keeps the width across a collapse, and adds none when none was set', () => {
    const handle = resizeBar();
    handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1 }));
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: window.innerWidth - 450 }));
    handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    expect(aside().style.width).toBe('450px');
    clickToggle();
    clickToggle();
    expect(aside().style.width).toBe('450px');
    localStorage.removeItem('codechart.panel');
    mount(page);
    expect(aside().style.width).toBe('');
    clickToggle();
    clickToggle();
    expect(aside().style.width).toBe('');
  });

  it('starts collapsed only when saved as 1; any other saved value starts shown', () => {
    localStorage.setItem('codechart.panel.collapsed', '1');
    mount(page);
    expect(aside().hidden).toBe(true);
    expect(resizeBar().hidden).toBe(true);
    expect(toggleBtn().textContent).toBe('Show panel');
    expect(toggleBtn().getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn().title).toBe('Show the side panel (\\)');
    for (const v of ['0', 'true', 'x']) {
      localStorage.setItem('codechart.panel.collapsed', v);
      mount(page);
      expect(aside().hidden).toBe(false);
      expect(toggleBtn().textContent).toBe('Hide panel');
    }
  });

  it('the two-pane key does not collapse a single map', () => {
    localStorage.setItem('codechart.panel.panes.collapsed', '1');
    mount(page);
    expect(aside().hidden).toBe(false);
    expect(toggleBtn().textContent).toBe('Hide panel');
  });

  // happy-dom does no layout: the map's svg is 1200 wide with the panel hidden and 800 with it shown.
  const stubCanvasWidth = () =>
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, q<HTMLElement>('#side').hidden ? 1200 : 800, 600));
  const transform = () => q('.viewport').getAttribute('transform');

  it('refits the map when the button brings the panel back', () => {
    stubCanvasWidth();
    localStorage.setItem('codechart.panel.collapsed', '1');
    mount(page);
    const collapsed = transform();
    clickToggle();
    const expanded = transform();
    expect(expanded).not.toBe(collapsed);
    localStorage.removeItem('codechart.panel.collapsed');
    mount(page);
    expect(transform()).toBe(expanded);
  });

  it('refits the map when the \\ key hides the panel', () => {
    stubCanvasWidth();
    mount(page);
    press('\\');
    expect(aside().hidden).toBe(true);
    const collapsed = transform();
    localStorage.setItem('codechart.panel.collapsed', '1');
    mount(page);
    expect(transform()).toBe(collapsed);
  });

  it('keeps a moved view through a collapse and a show', () => {
    stubCanvasWidth();
    mount(page);
    const fitted = transform();
    // happy-dom's WheelEvent drops clientX/clientY from its init, which would zoom around NaN.
    const wheel = new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true });
    Object.defineProperty(wheel, 'clientX', { value: 300 });
    Object.defineProperty(wheel, 'clientY', { value: 250 });
    q<HTMLElement>('.canvas').dispatchEvent(wheel);
    const moved = transform();
    expect(moved).not.toBe(fitted);
    expect(moved).not.toContain('NaN');
    press('\\');
    expect(transform()).toBe(moved);
    press('\\');
    expect(transform()).toBe(moved);
  });

  it('the info toggle with the panel already open leaves a moved map where it is', () => {
    stubCanvasWidth();
    mount(page);
    q<HTMLElement>('.canvas').dispatchEvent(new PointerEvent('pointerdown', { clientX: 100, clientY: 100, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 160, clientY: 130 }));
    window.dispatchEvent(new PointerEvent('pointerup'));
    const moved = transform();
    expect(moved).not.toContain('NaN');
    expect(aside().hidden).toBe(false);
    q<HTMLElement>('#info-toggle').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(transform()).toBe(moved);
  });

  it('refits the map when showPanel brings the panel back for page info', () => {
    stubCanvasWidth();
    localStorage.setItem('codechart.panel.collapsed', '1');
    mount(page);
    q<HTMLElement>('#info-toggle').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const expanded = transform();
    localStorage.removeItem('codechart.panel.collapsed');
    mount(page);
    expect(transform()).toBe(expanded);
  });

  it('a storage that throws still shows the panel and still collapses it', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    mount(page);
    expect(aside().hidden).toBe(false);
    clickToggle();
    expect(aside().hidden).toBe(true);
    expect(toggleBtn().textContent).toBe('Show panel');
  });

  it('the \\ key toggles, and is ignored with a modifier, while typing or behind a popup', () => {
    const first = press('\\');
    expect(first.defaultPrevented).toBe(true);
    expect(aside().hidden).toBe(true);
    expect(toggleBtn().textContent).toBe('Show panel');
    expect(localStorage.getItem('codechart.panel.collapsed')).toBe('1');

    const second = press('\\');
    expect(second.defaultPrevented).toBe(true);
    expect(aside().hidden).toBe(false);
    expect(toggleBtn().textContent).toBe('Hide panel');
    expect(localStorage.getItem('codechart.panel.collapsed')).toBe('0');

    for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
      const e = press('\\', { [mod]: true });
      expect(e.defaultPrevented).toBe(false);
      expect(aside().hidden).toBe(false);
    }

    const input = document.createElement('input');
    input.type = 'text';
    const area = document.createElement('textarea');
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    document.body.append(input, area, editable);
    for (const el of [input, area, editable]) {
      const e = press('\\', {}, el);
      expect(e.defaultPrevented).toBe(false);
      expect(aside().hidden).toBe(false);
    }

    const box = document.createElement('input');
    box.type = 'checkbox';
    document.body.appendChild(box);
    box.focus();
    press('\\', {}, box);
    expect(aside().hidden).toBe(true);
    press('\\');
    expect(aside().hidden).toBe(false);

    const modal = document.createElement('div');
    modal.className = 'cm-modal';
    document.body.appendChild(modal);
    const behind = press('\\');
    expect(behind.defaultPrevented).toBe(false);
    expect(aside().hidden).toBe(false);
  });

  it('a hidden panel and its handle take no room', () => {
    expect(getComputedStyle(aside()).display).toBe('flex');
    clickToggle();
    expect(getComputedStyle(aside()).display).toBe('none');
    expect(getComputedStyle(resizeBar()).display).toBe('none');
    clickToggle();
    expect(getComputedStyle(aside()).display).toBe('flex');
    expect(page).toContain('aside[hidden],#resize[hidden]{display:none}');
  });

  it('the key help lists the panel key just before the help line', () => {
    expect([...document.querySelectorAll('#key-help > div')].map((d) => d.textContent)).toEqual([
      'n / p: next / previous hunk (opens it, folds the others)',
      '] / [: next / previous unreviewed node',
      'r: toggle reviewed',
      'o / O: fold this hunk / toggle all hunks',
      'f: zoom to the selected node',
      '\\: hide / show the side panel',
      '?: this help',
    ]);
  });

  it('collapsing from inside the panel moves focus to the button; focus elsewhere stays', () => {
    resizeBar().focus();
    press('\\');
    expect(document.activeElement).toBe(toggleBtn());
    press('\\');

    const back = q<HTMLButtonElement>('#nav-back');
    back.disabled = false;
    back.focus();
    expect(document.activeElement).toBe(back);
    press('\\');
    expect(document.activeElement).toBe(toggleBtn());
    press('\\');

    node('tbl.orders').focus();
    press('\\');
    expect(aside().hidden).toBe(true);
    expect(document.activeElement).toBe(node('tbl.orders'));
    press('\\');
    expect(aside().hidden).toBe(false);
    expect(document.activeElement).toBe(node('tbl.orders'));
  });

  it('actions that show something in the panel open it first; a node click does not', () => {
    clickToggle();
    q<HTMLElement>('#info-toggle').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(aside().hidden).toBe(false);
    expect(localStorage.getItem('codechart.panel.collapsed')).toBe('0');

    mount(flagged);
    clickToggle();
    q<HTMLElement>('header button.check').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(aside().hidden).toBe(false);

    mount(page);
    clickToggle();
    node('tbl.orders').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(aside().hidden).toBe(true);
  });

  it('a single map: zoom, window resize, then \\ refits', () => {
    stubCanvasWidth();
    mount(page);
    // happy-dom's WheelEvent drops clientX/clientY from its init, which would zoom around NaN.
    const wheel = new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true });
    Object.defineProperty(wheel, 'clientX', { value: 300 });
    Object.defineProperty(wheel, 'clientY', { value: 250 });
    q<HTMLElement>('.canvas').dispatchEvent(wheel);
    window.dispatchEvent(new Event('resize'));
    press('\\');
    const got = transform();
    localStorage.setItem('codechart.panel.collapsed', '1');
    mount(page);
    expect(got).toBe(transform());
  });

  it('a pending zoom-to-node glide is stopped by the refit', () => {
    stubCanvasWidth();
    const frames: FrameRequestCallback[] = [];
    raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => (frames.push(cb), frames.length));
    mount(page);
    q<HTMLElement>('.node').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    q<HTMLElement>('#nav-focus').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    press('\\');
    const refit = transform();
    for (let i = 0; i < 50 && frames.length; i++) frames.shift()!(performance.now() + 10_000);
    expect(transform()).toBe(refit);
  });

  it('a running glide on the (only, moved) map reaches its target through a toggle', () => {
    stubCanvasWidth();
    const frames: FrameRequestCallback[] = [];
    raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => (frames.push(cb), frames.length));
    mount(page);
    q<HTMLElement>('.node').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    q<HTMLElement>('#nav-focus').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    frames.shift()!(performance.now() + 1);
    const mid = transform();
    press('\\');
    expect(transform()).toBe(mid);
    for (let i = 0; i < 50 && frames.length; i++) frames.shift()!(performance.now() + 10_000);
    expect(transform()).not.toBe(mid);
  });
});
