// In-page UI, drawn inside one closed shadow root on a fixed, click-through host. All text from the relay is set
// with textContent.
import { LANGUAGES, languageLabel } from './languages.js';
import type { Session } from './messages.js';
import { AUTO_LANG, SAME_LANGUAGE_HINT, sameLanguage, type Settings, type SubtitleSize } from './settings.js';
import { errorMessage, liveStatus, type SubtitleView } from './subtitles.js';
import { UI_CSS } from './ui.css.js';

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface OverlayHandlers {
  start(): void;
  stop(): void;
  saveSettings(patch: Partial<Settings>): void;
  openSidePanel(): void;
  /** Pauses the video the UI is placed over, if any. */
  pauseVideo(): void;
}

const LAUNCHER = 40;
const GAP = 8;
const DRAG_THRESHOLD = 4;
const SIZE_PX: Record<SubtitleSize, number> = { small: 16, medium: 22, large: 30 };
/** Keys the UI's own controls act on; they are kept from the page while focus is inside the UI. */
const HANDLED_KEYS = new Set([
  'Escape', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
]);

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
  readonly host: HTMLElement;
  private readonly launcher: HTMLButtonElement;
  private readonly dot: HTMLSpanElement;
  private readonly popover: HTMLDivElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly sourceSelect: HTMLSelectElement;
  private readonly langSelect: HTMLSelectElement;
  private readonly sameHint: HTMLParagraphElement;
  private readonly sizeBtns = new Map<SubtitleSize, HTMLButtonElement>();
  private readonly volume: HTMLInputElement;
  private readonly volumeOut: HTMLOutputElement;
  private readonly status: HTMLParagraphElement;
  private readonly remaining: HTMLParagraphElement;
  private readonly subs: HTMLDivElement;
  private readonly subPartial: HTMLDivElement;
  private readonly subOrig: HTMLDivElement;
  private readonly subMain: HTMLDivElement;
  private readonly subMainText: HTMLSpanElement;
  private readonly subMark: HTMLSpanElement;
  private readonly sketch: HTMLDivElement;
  private readonly sketchClose: HTMLButtonElement;

  private detected: string | null = null;
  private session: Session | null = null;
  private thisTab = false;
  private settings: Settings | null = null;
  private anchor: Rect = { left: 0, top: 0, width: 0, height: 0 };
  private drag = { x: 0, y: 0 };
  private suppressClick = false;

  constructor(private readonly handlers: OverlayHandlers) {
    this.host = document.createElement('samjhao-ui');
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

    // sketch placeholder (first, so the launcher and popover stay above it)
    this.sketch = el('div', { class: 'sketch', role: 'dialog', 'aria-label': 'Sketch board (coming soon)' });
    this.sketch.hidden = true;
    const note = el('div', { class: 'sketch-note' });
    note.append(
      el('p', {}, 'Sketch board — coming soon. Draw on the paused video and ask Samjhao to explain.'),
    );
    this.sketchClose = el('button', { class: 'btn', type: 'button', 'aria-label': 'Close sketch board' }, 'Close');
    note.append(this.sketchClose);
    this.sketch.append(note);

    // subtitles
    this.subs = el('div', { class: 'subs', role: 'region', 'aria-label': 'Samjhao subtitles', 'aria-live': 'polite' });
    this.subPartial = el('div', { class: 'partial', dir: 'auto', 'aria-hidden': 'true' });
    this.subOrig = el('div', { class: 'orig', dir: 'auto' });
    this.subMain = el('div', { class: 'main', dir: 'auto' });
    this.subMainText = el('span');
    this.subMark = el('span', { class: 'mark' }, '(not translated)');
    this.subMain.append(this.subMainText, this.subMark);
    this.subs.append(this.subPartial, this.subOrig, this.subMain);
    this.subs.hidden = true;

    // popover
    this.popover = el('div', { class: 'popover', role: 'dialog', 'aria-label': 'Samjhao', id: 'samjhao-popover' });
    this.popover.hidden = true;
    const title = el('p', { class: 'title' }, 'Samjhao');
    this.startBtn = el('button', { class: 'btn primary', type: 'button' }, 'Start');

    const sourceField = el('label', { class: 'field' });
    this.sourceSelect = el('select', { 'aria-label': 'Spoken language' });
    this.sourceSelect.append(el('option', { value: AUTO_LANG }, 'Auto-detect'));
    for (const l of LANGUAGES) this.sourceSelect.append(el('option', { value: l.code }, languageLabel(l)));
    sourceField.append(el('span', { class: 'label' }, 'Spoken language'), this.sourceSelect);

    const langField = el('label', { class: 'field' });
    this.langSelect = el('select', { 'aria-label': 'Subtitles in' });
    for (const l of LANGUAGES) this.langSelect.append(el('option', { value: l.code }, languageLabel(l)));
    langField.append(el('span', { class: 'label' }, 'Subtitles in'), this.langSelect);

    this.sameHint = el('p', { class: 'remaining' }, SAME_LANGUAGE_HINT);
    this.sameHint.hidden = true;

    const sizeField = el('div', { class: 'field' });
    const sizeRow = el('div', { class: 'row', role: 'group', 'aria-label': 'Subtitle size' });
    for (const [size, label] of [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']] as const) {
      const b = el('button', { class: 'btn', type: 'button', 'aria-pressed': 'false', 'aria-label': `${label} subtitles` }, label);
      b.addEventListener('click', () => this.handlers.saveSettings({ subtitleSize: size }));
      this.sizeBtns.set(size, b);
      sizeRow.append(b);
    }
    sizeField.append(el('span', { class: 'label' }, 'Subtitle size'), sizeRow);

    const volField = el('label', { class: 'field' });
    this.volume = el('input', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Original volume' });
    this.volumeOut = el('output', {}, '100%');
    const volLabel = el('span', { class: 'label' }, 'Original volume ');
    volLabel.append(this.volumeOut);
    volField.append(volLabel, this.volume);

    const extras = el('div', { class: 'row' });
    const sketchBtn = el('button', { class: 'btn', type: 'button', 'aria-label': 'Sketch board, coming soon' }, 'Sketch');
    sketchBtn.append(el('span', { class: 'soon' }, 'coming soon'));
    const sideBtn = el('button', { class: 'btn', type: 'button', 'aria-label': 'Side view, coming soon' }, 'Side view');
    sideBtn.append(el('span', { class: 'soon' }, 'coming soon'));
    extras.append(sketchBtn, sideBtn);

    this.status = el('p', { class: 'status', role: 'status' });
    this.remaining = el('p', { class: 'remaining' });
    this.remaining.hidden = true;
    this.popover.append(title, this.startBtn, sourceField, langField, this.sameHint, sizeField, volField, extras, this.status, this.remaining);

    // launcher
    this.launcher = el('button', {
      class: 'launcher',
      type: 'button',
      'aria-label': 'Samjhao subtitles',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      'aria-controls': 'samjhao-popover',
    }, 'स');
    this.dot = el('span', { class: 'dot', 'data-state': 'idle', 'aria-hidden': 'true' });
    this.launcher.append(this.dot);

    root.append(this.sketch, this.subs, this.popover, this.launcher);

    // events
    this.startBtn.addEventListener('click', () => (this.isRunningHere() ? this.handlers.stop() : this.handlers.start()));
    this.sourceSelect.addEventListener('change', () => this.handlers.saveSettings({ sourceLang: this.sourceSelect.value }));
    this.langSelect.addEventListener('change', () => this.handlers.saveSettings({ targetLang: this.langSelect.value }));
    this.volume.addEventListener('input', () => {
      const v = Number(this.volume.value) / 100;
      this.volumeOut.textContent = `${this.volume.value}%`;
      this.handlers.saveSettings({ originalVolume: v });
    });
    sketchBtn.addEventListener('click', () => (this.sketch.hidden ? this.openSketch() : this.closeSketch()));
    sideBtn.addEventListener('click', () => this.handlers.openSidePanel());
    this.sketchClose.addEventListener('click', () => this.closeSketch());
    this.bindLauncher();
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
      for (const part of [this.launcher, this.popover, this.sketch]) {
        part.addEventListener(type, (e) => this.onKey(e as KeyboardEvent));
      }
    }
    document.addEventListener('pointerdown', (e) => {
      if (!this.popover.hidden && !e.composedPath().includes(this.host)) this.closePopover(false);
    }, { capture: true, passive: true });
  }

  setSession(session: Session, thisTab: boolean): void {
    this.session = session;
    this.thisTab = thisTab;
    const state = thisTab ? session.state : 'idle';
    this.dot.setAttribute('data-state', state);
    const running = this.isRunningHere();
    this.startBtn.textContent = running ? 'Stop' : 'Start';
    this.startBtn.classList.toggle('stop', running);
    this.startBtn.setAttribute('aria-label', running ? 'Stop subtitles' : 'Start subtitles');
    this.status.textContent = this.statusText();
    this.launcher.setAttribute('aria-label', `Samjhao subtitles: ${this.statusText()}`);
    if (!running) this.setRemaining(null);
  }

  setSettings(s: Settings): void {
    this.settings = s;
    this.sourceSelect.value = s.sourceLang;
    this.langSelect.value = s.targetLang;
    this.sameHint.hidden = !sameLanguage(s.sourceLang, s.targetLang);
    for (const [size, b] of this.sizeBtns) b.setAttribute('aria-pressed', String(size === s.subtitleSize));
    const pct = String(Math.round(s.originalVolume * 100));
    // do not move the slider under the user's pointer while it is being dragged
    if (this.root().activeElement !== this.volume) this.volume.value = pct;
    this.volumeOut.textContent = `${pct}%`;
    this.status.textContent = this.statusText();
    this.placeSubtitles();
  }

  /** The language the relay reports for the latest speech; null clears it. */
  setDetected(lang: string | null): void {
    if (lang === this.detected) return;
    this.detected = lang;
    this.status.textContent = this.statusText();
    this.launcher.setAttribute('aria-label', `Samjhao subtitles: ${this.statusText()}`);
  }

  setRemaining(seconds: number | null): void {
    if (seconds === null) {
      this.remaining.hidden = true;
      return;
    }
    const min = Math.floor(Math.max(0, seconds) / 60);
    this.remaining.textContent = min >= 1 ? `${min} free minute${min === 1 ? '' : 's'} left` : 'Less than a minute left';
    this.remaining.hidden = false;
  }

  setSubtitles(view: SubtitleView): void {
    this.subPartial.textContent = view.partial ?? '';
    this.subPartial.hidden = !view.partial;
    this.subOrig.textContent = view.original ?? '';
    this.subOrig.hidden = !view.original;
    this.subMainText.textContent = view.main ?? '';
    this.subMark.hidden = !view.notTranslated;
    this.subMain.hidden = !view.main;
    this.subs.hidden = !view.main && !view.partial;
  }

  /** Places everything relative to `rect` (the video, or the viewport when there is none). */
  layout(rect: Rect): void {
    this.anchor = rect;
    this.placeLauncher();
    if (!this.popover.hidden) this.placePopover();
    this.placeSubtitles();
    if (!this.sketch.hidden) this.placeSketch();
  }

  private root(): ShadowRoot {
    return this.launcher.getRootNode() as ShadowRoot;
  }

  private isRunningHere(): boolean {
    return this.thisTab && !!this.session && (this.session.state === 'starting' || this.session.state === 'live');
  }

  private statusText(): string {
    const s = this.session;
    if (!s) return 'Off';
    if (!this.thisTab) return s.state === 'starting' || s.state === 'live' ? 'Running on another tab' : 'Off';
    switch (s.state) {
      case 'idle':
        return 'Off';
      case 'starting':
        return 'Starting…';
      case 'live':
        return liveStatus(s.sourceLang, s.targetLang, this.detected);
      case 'error':
        return errorMessage(s.code);
    }
  }

  // ---- launcher ----

  private bindLauncher(): void {
    let start: { x: number; y: number; dx: number; dy: number; id: number } | null = null;
    let dragging = false;
    this.launcher.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { x: e.clientX, y: e.clientY, dx: this.drag.x, dy: this.drag.y, id: e.pointerId };
      dragging = false;
    });
    this.launcher.addEventListener('pointermove', (e) => {
      if (!start || e.pointerId !== start.id) return;
      const mx = e.clientX - start.x;
      const my = e.clientY - start.y;
      if (!dragging && Math.hypot(mx, my) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        this.launcher.setPointerCapture(e.pointerId);
        this.launcher.classList.add('dragging');
      }
      this.drag = { x: start.dx + mx, y: start.dy + my };
      this.placeLauncher();
      if (!this.popover.hidden) this.placePopover();
    });
    const end = (e: PointerEvent): void => {
      if (!start || e.pointerId !== start.id) return;
      if (dragging) {
        this.suppressClick = true;
        this.launcher.classList.remove('dragging');
        if (this.launcher.hasPointerCapture(e.pointerId)) this.launcher.releasePointerCapture(e.pointerId);
      }
      start = null;
      dragging = false;
    };
    this.launcher.addEventListener('pointerup', end);
    this.launcher.addEventListener('pointercancel', end);
    this.launcher.addEventListener('click', () => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      if (this.popover.hidden) this.openPopover();
      else this.closePopover(true);
    });
  }

  private launcherPos(): { x: number; y: number } {
    const r = this.anchor;
    const baseX = r.left + r.width - LAUNCHER - 12;
    // above typical player controls, but inside a short video
    const baseY = r.top + r.height - LAUNCHER - Math.min(64, Math.max(8, r.height / 4));
    const x = Math.min(Math.max(4, baseX + this.drag.x), window.innerWidth - LAUNCHER - 4);
    const y = Math.min(Math.max(4, baseY + this.drag.y), window.innerHeight - LAUNCHER - 4);
    return { x, y };
  }

  private placeLauncher(): void {
    const { x, y } = this.launcherPos();
    this.launcher.style.left = `${x}px`;
    this.launcher.style.top = `${y}px`;
  }

  // ---- popover ----

  private openPopover(): void {
    this.popover.hidden = false;
    this.launcher.setAttribute('aria-expanded', 'true');
    this.placePopover();
    this.startBtn.focus();
  }

  private closePopover(refocus: boolean): void {
    if (this.popover.hidden) return;
    const hadFocus = this.root().activeElement !== null && this.popover.contains(this.root().activeElement);
    this.popover.hidden = true;
    this.launcher.setAttribute('aria-expanded', 'false');
    if (refocus || hadFocus) this.launcher.focus();
  }

  /** Next to the launcher, on the first side that keeps the centre of the video clear. */
  private placePopover(): void {
    const w = this.popover.offsetWidth;
    const h = this.popover.offsetHeight;
    const { x, y } = this.launcherPos();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const clamp = (px: number, py: number): { px: number; py: number } => ({
      px: Math.min(Math.max(GAP, px), Math.max(GAP, vw - w - GAP)),
      py: Math.min(Math.max(GAP, py), Math.max(GAP, vh - h - GAP)),
    });
    const candidates = [
      clamp(x + LAUNCHER - w, y - GAP - h), // above
      clamp(x - GAP - w, y + LAUNCHER - h), // left
      clamp(x + LAUNCHER - w, y + LAUNCHER + GAP), // below
      clamp(x + LAUNCHER + GAP, y + LAUNCHER - h), // right
    ];
    const cx = this.anchor.left + this.anchor.width / 2;
    const cy = this.anchor.top + this.anchor.height / 2;
    const distance = (c: { px: number; py: number }): number => {
      const dx = Math.max(c.px - cx, 0, cx - (c.px + w));
      const dy = Math.max(c.py - cy, 0, cy - (c.py + h));
      return Math.hypot(dx, dy);
    };
    const best = candidates.find((c) => distance(c) > 0) ?? candidates.reduce((a, b) => (distance(b) > distance(a) ? b : a));
    this.popover.style.left = `${best.px}px`;
    this.popover.style.top = `${best.py}px`;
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

  // ---- sketch placeholder ----

  private openSketch(): void {
    this.handlers.pauseVideo();
    this.sketch.hidden = false;
    this.placeSketch();
    this.closePopover(false);
    this.sketchClose.focus();
  }

  /** Closing leaves the video paused. */
  private closeSketch(): void {
    this.sketch.hidden = true;
    this.launcher.focus();
  }

  private placeSketch(): void {
    const r = this.anchor;
    Object.assign(this.sketch.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    });
  }

  // ---- keys ----

  /**
   * Only keys the UI handles, and only while focus is in it, are kept from the page: on the closed launcher just the
   * keys that press it; in the open popover or the sketch board the controls' keys, plus letters and digits while
   * the language list or the slider has focus (type-ahead).
   */
  private onKey(e: KeyboardEvent): void {
    const focused = this.root().activeElement;
    const typeAhead = e.key.length === 1 && (focused === this.sourceSelect || focused === this.langSelect || focused === this.volume);
    const handled =
      e.currentTarget === this.launcher && this.popover.hidden
        ? e.key === 'Enter' || e.key === ' '
        : HANDLED_KEYS.has(e.key) || typeAhead;
    if (!handled) return;
    e.stopPropagation();
    if (e.type !== 'keydown' || e.key !== 'Escape') return;
    e.preventDefault();
    if (!this.sketch.hidden && e.currentTarget === this.sketch) this.closeSketch();
    else if (!this.popover.hidden) this.closePopover(true);
  }
}
