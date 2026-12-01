// Runs in the generated page; scripts/client-build.ts puts it ahead of client.ts in the one inline script.
import { modalOpen, typing } from './hunks.js';
import { load, save } from './store.js';

/** The drag handle between canvas and panel: its width is remembered, per page kind. */
export function initPanelResize(): void {
  const aside = document.querySelector('aside')!;
  const handle = document.getElementById('resize')!;
  let width = 0;
  // Two panes need the room, so their panel starts at half width and remembers its own size.
  const panes = !!document.getElementById('panes');
  const widthKey = panes ? 'codechart.panel.panes' : 'codechart.panel';
  const minWidth = panes ? 200 : 300;
  const setWidth = (w: number, remember: boolean) => {
    width = Math.round(Math.max(minWidth, Math.min(w, window.innerWidth * 0.8)));
    aside.style.width = `${width}px`;
    if (remember) save(widthKey, String(width));
  };
  const currentWidth = () => width || aside.getBoundingClientRect().width;
  const savedWidth = Number(load(widthKey));
  if (savedWidth > 0) setWidth(savedWidth, false);
  let sizing = false;
  handle.addEventListener('pointerdown', (e) => {
    sizing = true;
    handle.classList.add('drag');
    if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener('pointermove', (e) => {
    if (sizing) setWidth(window.innerWidth - e.clientX, false);
  });
  const endSize = () => {
    if (!sizing) return;
    sizing = false;
    handle.classList.remove('drag');
    setWidth(currentWidth(), true);
  };
  handle.addEventListener('pointerup', endSize);
  handle.addEventListener('pointercancel', endSize);
  handle.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowLeft' ? 40 : e.key === 'ArrowRight' ? -40 : 0;
    if (!step) return;
    e.preventDefault();
    setWidth(currentWidth() + step, true);
  });
}

let openPanel: (() => void) | null = null;

/** Opens the side panel first, for anything that shows something in it. */
export function showPanel(): void {
  openPanel?.();
}

/** The header button and the `\` key that hide the panel; the choice is remembered per page kind. `onToggle` runs after a toggle, not for the saved state on load. */
export function initPanelToggle(onToggle: () => void): void {
  const aside = document.getElementById('side')!;
  const handle = document.getElementById('resize')!;
  const btn = document.getElementById('panel-toggle')!;
  const key = document.getElementById('panes') ? 'codechart.panel.panes.collapsed' : 'codechart.panel.collapsed';
  const collapsed = () => aside.hidden !== false;
  const set = (open: boolean, remember: boolean) => {
    const leaving = !open && (aside.contains(document.activeElement) || document.activeElement === handle);
    aside.hidden = !open;
    handle.hidden = !open;
    btn.textContent = open ? 'Hide panel' : 'Show panel';
    btn.title = open ? 'Hide the side panel (\\)' : 'Show the side panel (\\)';
    btn.setAttribute('aria-expanded', String(open));
    if (leaving) btn.focus();
    if (remember) save(key, open ? '0' : '1');
  };
  const toggle = () => {
    set(collapsed(), true);
    onToggle();
  };
  set(load(key) !== '1', false);
  openPanel = () => {
    if (!collapsed()) return;
    set(true, true);
    onToggle();
  };
  btn.addEventListener('click', toggle);
  window.addEventListener('keydown', (e) => {
    if (e.key !== '\\' || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || modalOpen()) return;
    e.preventDefault();
    toggle();
  });
}
