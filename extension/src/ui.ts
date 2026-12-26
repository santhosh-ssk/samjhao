// In-page UI: the round "स" button (FAB) and the subtitles, drawn inside one closed shadow root on a fixed,
// click-through host. The host is a plain `div` (no custom element name a page could define first), every handler
// ignores events the page made up (`isTrusted` false), and all text from the relay is set with textContent.
import { DRAG_THRESHOLD, FADE_AFTER_MS, fabFaded, fabLabel, fabOffset, fabPosition, type Point, type Rect } from './fab.js';
import type { SessionState } from './messages.js';
import type { Settings, SubtitleSize } from './settings.js';
import type { SubtitleView } from './subtitles.js';
import { UI_CSS } from './ui.css.js';

export interface OverlayHandlers {
  /** The FAB was clicked (not dragged): open the side view. */
  openSidePanel(): void;
}

/** Marks the host element, so a later instance of the content script can find and remove a stale one. */
export const HOST_ATTR = 'data-samjhao-host';

const SIZE_PX: Record<SubtitleSize, number> = { small: 16, medium: 22, large: 30 };

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

export class Overlay {
  readonly host: HTMLDivElement;
  private readonly fab: HTMLButtonElement;
  private readonly dot: HTMLSpanElement;
  private readonly subs: HTMLDivElement;
  private readonly subPartial: HTMLDivElement;
  private readonly subOrig: HTMLDivElement;
  private readonly subMain: HTMLDivElement;
  private readonly subMainText: HTMLSpanElement;
  private readonly subMark: HTMLSpanElement;

  /** This tab's session state, or null when the session is elsewhere. */
  private state: SessionState | null = null;
  private settings: Settings | null = null;
  private view: SubtitleView = { main: null, original: null, notTranslated: false, partial: null };
  private anchor: Rect = { left: 0, top: 0, width: 0, height: 0 };
  /** Where the user dragged the FAB, relative to its default place; kept for the page's lifetime. */
  private offset: Point = { x: 0, y: 0 };
  private suppressClick = false;
  private lastPointer = performance.now();
  private faded = false;
  private destroyed = false;
  private fadeTimer: ReturnType<typeof setTimeout> | undefined;
  private listeningPointer = false;
  private readonly onPointer = (e: PointerEvent): void => this.pointerMoved(e);

  constructor(private readonly handlers: OverlayHandlers) {
    this.host = document.createElement('div');
    this.host.setAttribute(HOST_ATTR, '');
    this.host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'inset: 0 !important',
      'display: block !important',
      'pointer-events: none !important',
      'z-index: 2147483647 !important',
    ].join(';');
    const shadow = this.host.attachShadow({ mode: 'closed' });
    const style = el('style');
    style.textContent = UI_CSS;
    const root = el('div', { class: 'root' });
    shadow.append(style, root);

    this.subs = el('div', { class: 'subs', role: 'region', 'aria-label': 'Samjhao subtitles', 'aria-live': 'polite' });
    this.subPartial = el('div', { class: 'partial', dir: 'auto', 'aria-hidden': 'true' });
    this.subOrig = el('div', { class: 'orig', dir: 'auto' });
    this.subMain = el('div', { class: 'main', dir: 'auto' });
    this.subMainText = el('span');
    this.subMark = el('span', { class: 'mark' }, '(not translated)');
    this.subMain.append(this.subMainText, this.subMark);
    this.subs.append(this.subPartial, this.subOrig, this.subMain);
    this.subs.hidden = true;

    this.fab = el('button', { class: 'fab', type: 'button' }, 'स');
    this.dot = el('span', { class: 'dot', 'data-state': 'idle', 'aria-hidden': 'true' });
    this.fab.append(this.dot);
    root.append(this.subs, this.fab);

    this.bindFab();
    this.setSession(null);
  }

  /** Removes the UI and everything it listens to. */
  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.fadeTimer);
    this.fadeTimer = undefined;
    this.listenPointer(false);
    this.host.remove();
  }

  /** This tab's session state, or null when there is none here. */
  setSession(state: SessionState | null): void {
    const changed = state !== this.state;
    this.state = state;
    this.dot.setAttribute('data-state', state ?? 'idle');
    const label = fabLabel(state);
    this.fab.title = label;
    this.fab.setAttribute('aria-label', label);
    // a new state is shown at full opacity for the whole fade time
    if (changed) this.lastPointer = performance.now();
    this.listenPointer(state === 'live');
    this.refresh();
  }

  setSettings(s: Settings): void {
    this.settings = s;
    this.placeSubtitles();
    this.setSubtitles(this.view); // the switch may have changed
  }

  /** Draws the view; with subtitles switched off the box stays hidden (the round button is not affected). */
  setSubtitles(view: SubtitleView): void {
    this.view = view;
    this.subPartial.textContent = view.partial ?? '';
    this.subPartial.hidden = !view.partial;
    this.subOrig.textContent = view.original ?? '';
    this.subOrig.hidden = !view.original;
    this.subMainText.textContent = view.main ?? '';
    this.subMark.hidden = !view.notTranslated;
    this.subMain.hidden = !view.main;
    this.subs.hidden = this.settings?.showSubtitles === false || (!view.main && !view.partial);
  }

  /** Places everything relative to `rect`: the video, or the viewport when there is none. */
  layout(rect: Rect): void {
    this.anchor = rect;
    this.placeFab();
    this.placeSubtitles();
  }

  private root(): ShadowRoot {
    return this.fab.getRootNode() as ShadowRoot;
  }

  // ---- FAB ----

  private bindFab(): void {
    let start: { x: number; y: number; from: Point; id: number } | null = null;
    let dragging = false;
    this.fab.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted || e.button !== 0) return;
      this.suppressClick = false;
      start = { x: e.clientX, y: e.clientY, from: fabPosition(this.anchor, this.offset), id: e.pointerId };
      dragging = false;
    });
    this.fab.addEventListener('pointermove', (e) => {
      if (!e.isTrusted || !start || e.pointerId !== start.id) return;
      const mx = e.clientX - start.x;
      const my = e.clientY - start.y;
      if (!dragging && Math.hypot(mx, my) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        this.fab.setPointerCapture(e.pointerId);
        this.fab.classList.add('dragging');
      }
      // kept inside the video: the offset is taken back from the clamped position
      const pos = fabPosition(this.anchor, fabOffset(this.anchor, { x: start.from.x + mx, y: start.from.y + my }));
      this.offset = fabOffset(this.anchor, pos);
      this.placeFab();
    });
    const end = (e: PointerEvent): void => {
      if (!e.isTrusted || !start || e.pointerId !== start.id) return;
      if (dragging) {
        // the click that follows a drag does not open the side view
        this.suppressClick = true;
        this.fab.classList.remove('dragging');
        if (this.fab.hasPointerCapture(e.pointerId)) this.fab.releasePointerCapture(e.pointerId);
      }
      start = null;
      dragging = false;
    };
    this.fab.addEventListener('pointerup', end);
    this.fab.addEventListener('pointercancel', end);
    this.fab.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      this.handlers.openSidePanel();
    });
    // Enter and Space press the button; they are kept from the page (players use Space for play/pause)
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
      this.fab.addEventListener(type, (e) => {
        if (!e.isTrusted) return;
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      });
    }
    this.fab.addEventListener('focus', (e) => e.isTrusted && this.refresh());
    this.fab.addEventListener('blur', (e) => {
      if (!e.isTrusted) return;
      // the fade counts from when focus leaves, not from the last pointer movement
      this.lastPointer = performance.now();
      this.refresh();
    });
  }

  private placeFab(): void {
    const { x, y } = fabPosition(this.anchor, this.offset);
    this.fab.style.left = `${x}px`;
    this.fab.style.top = `${y}px`;
  }

  /** The pointer listener runs only while live, when it is needed for the fade. */
  private listenPointer(on: boolean): void {
    if (on === this.listeningPointer) return;
    this.listeningPointer = on;
    if (on) document.addEventListener('pointermove', this.onPointer, { capture: true, passive: true });
    else document.removeEventListener('pointermove', this.onPointer, { capture: true });
  }

  /** Applies the fade from the current state, and schedules the next check while live. */
  private refresh(): void {
    clearTimeout(this.fadeTimer);
    this.fadeTimer = undefined;
    if (this.destroyed) return;
    const live = this.state === 'live';
    const hasFocus = this.root().activeElement === this.fab;
    const elapsed = performance.now() - this.lastPointer;
    this.faded = fabFaded(live, elapsed, hasFocus);
    this.fab.classList.toggle('faded', this.faded);
    if (live && !hasFocus && !this.faded) {
      this.fadeTimer = setTimeout(() => this.refresh(), Math.max(0, FADE_AFTER_MS - elapsed) + 20);
    }
  }

  /** Pointer movement over the video or the button brings a faded button back at once. */
  private pointerMoved(e: PointerEvent): void {
    if (!e.isTrusted) return;
    const r = this.anchor;
    const over =
      (e.clientX >= r.left && e.clientX <= r.left + r.width && e.clientY >= r.top && e.clientY <= r.top + r.height) ||
      e.composedPath().includes(this.host);
    if (!over) return;
    this.lastPointer = performance.now();
    // a pending timer re-checks the time itself; only a faded button needs to change now
    if (this.faded) this.refresh();
  }

  // ---- subtitles ----

  private placeSubtitles(): void {
    const r = this.anchor;
    const size = this.settings?.subtitleSize ?? 'medium';
    const scale = Math.min(1.6, Math.max(0.75, r.height / 540));
    this.subs.style.fontSize = `${Math.round(SIZE_PX[size] * scale)}px`;
    this.subs.style.left = `${r.left + r.width / 2}px`;
    this.subs.style.bottom = `${Math.max(4, window.innerHeight - (r.top + r.height * 0.88))}px`;
    this.subs.style.maxWidth = `${Math.max(200, Math.min(r.width * 0.9, 960))}px`;
  }
}
