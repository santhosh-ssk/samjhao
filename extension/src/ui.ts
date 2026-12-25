// In-page UI, drawn inside one closed shadow root on a fixed, click-through host. All text from the relay is set
// with textContent.
import { FADE_AFTER_MS, barMode, barVisibility } from './bar.js';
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

/** Marks the host element, so a later instance of the content script can find and remove a stale one. */
export const HOST_ATTR = 'data-samjhao-host';

const GAP = 8;
/** Widest bar when there is no video to sit on. */
const BAR_MAX_NO_VIDEO = 960;
const NOT_INVOKED = 'not_invoked';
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
  private readonly bar: HTMLDivElement;
  private readonly chip: HTMLButtonElement;
  private readonly dot: HTMLSpanElement;
  private readonly controls: HTMLDivElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly sourceSelect: HTMLSelectElement;
  private readonly langSelect: HTMLSelectElement;
  private readonly sizeBtns = new Map<SubtitleSize, HTMLButtonElement>();
  private readonly volume: HTMLInputElement;
  private readonly sketchBtn: HTMLButtonElement;
  private readonly statusArea: HTMLDivElement;
  private readonly status: HTMLSpanElement;
  private readonly sameHint: HTMLSpanElement;
  private readonly remaining: HTMLSpanElement;
  private readonly hint: HTMLDivElement;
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
  private collapsed = false;
  private anchor: Rect = { left: 0, top: 0, width: 0, height: 0 };
  private onVideo = false;
  private lastPointer = performance.now();
  private faded = false;
  private destroyed = false;
  private fadeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onPointer = (e: PointerEvent): void => this.pointerMoved(e);

  constructor(private readonly handlers: OverlayHandlers) {
    this.host = document.createElement('samjhao-ui');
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

    // sketch placeholder (first, so the bar stays above it)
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

    // top bar: chip, controls, status, and a second row for a long hint
    this.bar = el('div', { class: 'bar', role: 'region', 'aria-label': 'Samjhao', 'data-mode': 'full' });
    this.chip = el('button', {
      class: 'chip',
      type: 'button',
      'aria-expanded': 'true',
      'aria-controls': 'samjhao-controls',
    }, 'स');
    this.dot = el('span', { class: 'dot', 'data-state': 'idle', 'aria-hidden': 'true' });
    this.chip.append(this.dot);

    this.controls = el('div', { class: 'controls', id: 'samjhao-controls' });
    this.startBtn = el('button', { class: 'btn primary', type: 'button' }, 'Start');

    this.sourceSelect = el('select', { 'aria-label': 'Spoken language', title: 'Spoken language' });
    this.sourceSelect.append(el('option', { value: AUTO_LANG }, 'Auto-detect'));
    for (const l of LANGUAGES) this.sourceSelect.append(el('option', { value: l.code }, languageLabel(l)));

    this.langSelect = el('select', { 'aria-label': 'Subtitles in', title: 'Subtitles in' });
    for (const l of LANGUAGES) this.langSelect.append(el('option', { value: l.code }, languageLabel(l)));

    const sizeGroup = el('div', { class: 'group wide-only', role: 'group', 'aria-label': 'Subtitle size' });
    for (const [size, label] of [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']] as const) {
      const b = el('button', {
        class: `btn size size-${size}`,
        type: 'button',
        'aria-pressed': 'false',
        'aria-label': `${label} subtitles`,
        title: `${label} subtitles`,
      }, 'A');
      b.addEventListener('click', () => this.handlers.saveSettings({ subtitleSize: size }));
      this.sizeBtns.set(size, b);
      sizeGroup.append(b);
    }

    const volGroup = el('label', { class: 'group volume wide-only', title: 'Original volume' });
    this.volume = el('input', { type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Original volume' });
    volGroup.append(el('span', { class: 'icon', 'aria-hidden': 'true' }, '🔈'), this.volume);

    this.sketchBtn = el('button', { class: 'btn', type: 'button', title: 'Coming soon', 'aria-label': 'Sketch board, coming soon' }, 'Sketch');
    const sideBtn = el('button', { class: 'btn', type: 'button', title: 'Coming soon', 'aria-label': 'Side view, coming soon' }, 'Side view');

    this.controls.append(
      this.startBtn,
      this.sourceSelect,
      el('span', { class: 'sep', 'aria-hidden': 'true' }, '→'),
      this.langSelect,
      sizeGroup,
      volGroup,
      this.sketchBtn,
      sideBtn,
    );

    this.statusArea = el('div', { class: 'status-area' });
    this.status = el('span', { class: 'status', role: 'status' });
    this.sameHint = el('span', { class: 'extra' }, SAME_LANGUAGE_HINT);
    this.sameHint.hidden = true;
    this.remaining = el('span', { class: 'extra' });
    this.remaining.hidden = true;
    this.statusArea.append(this.status, this.sameHint, this.remaining);

    this.hint = el('div', { class: 'hint' }, errorMessage(NOT_INVOKED));
    this.hint.hidden = true;

    const row = el('div', { class: 'row' });
    row.append(this.chip, this.controls, this.statusArea);
    this.bar.append(row, this.hint);
    root.append(this.sketch, this.subs, this.bar);

    // events
    this.chip.addEventListener('click', () => this.setCollapsed(!this.collapsed));
    this.startBtn.addEventListener('click', () => (this.isRunningHere() ? this.handlers.stop() : this.handlers.start()));
    this.sourceSelect.addEventListener('change', () => this.handlers.saveSettings({ sourceLang: this.sourceSelect.value }));
    this.langSelect.addEventListener('change', () => this.handlers.saveSettings({ targetLang: this.langSelect.value }));
    this.volume.addEventListener('input', () => {
      const v = Number(this.volume.value) / 100;
      this.volume.title = `Original volume ${this.volume.value}%`;
      this.handlers.saveSettings({ originalVolume: v });
    });
    this.sketchBtn.addEventListener('click', () => (this.sketch.hidden ? this.openSketch() : this.closeSketch()));
    sideBtn.addEventListener('click', () => this.handlers.openSidePanel());
    this.sketchClose.addEventListener('click', () => this.closeSketch());
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
      for (const part of [this.bar, this.sketch]) {
        part.addEventListener(type, (e) => this.onKey(e as KeyboardEvent));
      }
    }
    this.bar.addEventListener('focusin', () => this.refresh());
    this.bar.addEventListener('focusout', () => {
      // the fade counts from when focus leaves, not from the last pointer movement
      this.lastPointer = performance.now();
      this.refresh();
    });
    document.addEventListener('pointermove', this.onPointer, { capture: true, passive: true });
    this.refresh();
  }

  /** Removes the UI and everything it listens to. */
  destroy(): void {
    this.destroyed = true;
    clearTimeout(this.fadeTimer);
    this.fadeTimer = undefined;
    document.removeEventListener('pointermove', this.onPointer, { capture: true });
    this.host.remove();
  }

  setSession(session: Session, thisTab: boolean): void {
    const prevState = this.thisTab ? this.session?.state : undefined;
    this.session = session;
    this.thisTab = thisTab;
    const state = thisTab ? session.state : 'idle';
    this.dot.setAttribute('data-state', state);
    const running = this.isRunningHere();
    this.startBtn.textContent = running ? 'Stop' : 'Start';
    this.startBtn.classList.toggle('stop', running);
    this.startBtn.setAttribute('aria-label', running ? 'Stop subtitles' : 'Start subtitles');
    if (!running) this.setRemaining(null);
    if (running && state !== prevState) {
      // a new state is shown for the full fade time, even if the pointer has not moved for a while
      this.lastPointer = performance.now();
      // a session that starts shows the full bar (one already live when the page loads does not)
      if (state === 'starting' && this.collapsed) this.setCollapsed(false);
    }
    this.showStatus();
    this.refresh();
  }

  setSettings(s: Settings): void {
    this.settings = s;
    this.collapsed = s.barCollapsed;
    this.sourceSelect.value = s.sourceLang;
    this.langSelect.value = s.targetLang;
    this.sameHint.hidden = !sameLanguage(s.sourceLang, s.targetLang);
    for (const [size, b] of this.sizeBtns) b.setAttribute('aria-pressed', String(size === s.subtitleSize));
    const pct = String(Math.round(s.originalVolume * 100));
    // do not move the slider under the user's pointer while it is being moved
    if (this.root().activeElement !== this.volume) this.volume.value = pct;
    this.volume.title = `Original volume ${pct}%`;
    this.showStatus();
    this.refresh();
  }

  /** The language the relay reports for the latest speech; null clears it. */
  setDetected(lang: string | null): void {
    if (lang === this.detected) return;
    this.detected = lang;
    this.showStatus();
  }

  setRemaining(seconds: number | null): void {
    if (seconds === null) {
      this.remaining.hidden = true;
    } else {
      const min = Math.floor(Math.max(0, seconds) / 60);
      this.remaining.textContent = min >= 1 ? `${min} free minute${min === 1 ? '' : 's'} left` : 'Less than a minute left';
      this.remaining.hidden = false;
    }
    this.statusArea.title = this.statusAreaText();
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

  /**
   * Places everything relative to `rect`: the video when `onVideo`, otherwise the viewport (the bar then sits
   * centred at the top of it).
   */
  layout(rect: Rect, onVideo: boolean): void {
    this.anchor = rect;
    this.onVideo = onVideo;
    this.placeBar();
    this.placeSubtitles();
    if (!this.sketch.hidden) this.placeSketch();
  }

  private root(): ShadowRoot {
    return this.bar.getRootNode() as ShadowRoot;
  }

  private isRunningHere(): boolean {
    return this.thisTab && !!this.session && (this.session.state === 'starting' || this.session.state === 'live');
  }

  private isLiveHere(): boolean {
    return this.thisTab && this.session?.state === 'live';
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

  private statusAreaText(): string {
    return [this.status, this.sameHint, this.remaining]
      .filter((e) => !e.hidden)
      .map((e) => e.textContent)
      .join(' · ');
  }

  private showStatus(): void {
    const text = this.statusText();
    this.status.textContent = text;
    this.statusArea.title = this.statusAreaText();
    this.chip.setAttribute('aria-label', `Samjhao: ${text}. ${this.collapsed ? 'Show' : 'Hide'} controls`);
    // the long "click the toolbar icon" hint also gets its own row, until the next state change
    const s = this.session;
    this.hint.hidden = this.collapsed || !(this.thisTab && s?.state === 'error' && s.code === NOT_INVOKED);
  }

  // ---- bar ----

  private setCollapsed(collapsed: boolean): void {
    if (collapsed === this.collapsed) return;
    this.collapsed = collapsed;
    this.handlers.saveSettings({ barCollapsed: collapsed });
    this.showStatus();
    this.refresh();
  }

  /** Applies collapsed/faded from the current state, and schedules the next fade check while live. */
  private refresh(): void {
    clearTimeout(this.fadeTimer);
    this.fadeTimer = undefined;
    if (this.destroyed) return;
    const live = this.isLiveHere();
    const hasFocus = this.barHasFocus();
    const elapsed = performance.now() - this.lastPointer;
    const v = barVisibility({ live, msSincePointer: elapsed, hasFocus, collapsed: this.collapsed });
    this.faded = v.faded;
    this.bar.classList.toggle('collapsed', !v.expanded);
    this.bar.classList.toggle('faded', v.faded);
    this.controls.hidden = !v.expanded;
    this.statusArea.hidden = !v.expanded;
    this.chip.setAttribute('aria-expanded', String(v.expanded));
    this.showStatus();
    if (live && !hasFocus && !v.faded) {
      this.fadeTimer = setTimeout(() => this.refresh(), Math.max(0, FADE_AFTER_MS - elapsed) + 20);
    }
    this.placeBar();
    this.placeSubtitles();
  }

  private barHasFocus(): boolean {
    const focused = this.root().activeElement;
    return focused !== null && this.bar.contains(focused);
  }

  /** Pointer movement over the video or the bar brings a faded bar back at once. */
  private pointerMoved(e: PointerEvent): void {
    const r = this.anchor;
    const over =
      (e.clientX >= r.left && e.clientX <= r.left + r.width && e.clientY >= r.top && e.clientY <= r.top + r.height) ||
      e.composedPath().includes(this.host);
    if (!over) return;
    this.lastPointer = performance.now();
    // a pending timer re-checks the time itself; only a faded bar needs to change now
    if (this.faded) this.refresh();
  }

  private placeBar(): void {
    const r = this.anchor;
    const vw = window.innerWidth;
    const width = this.onVideo ? r.width : Math.min(BAR_MAX_NO_VIDEO, vw);
    const left = this.onVideo ? r.left : Math.max(0, (vw - width) / 2);
    const top = this.onVideo ? r.top : 0;
    this.bar.setAttribute('data-mode', barMode(width));
    this.bar.style.left = `${left}px`;
    this.bar.style.top = `${top}px`;
    this.bar.style.maxWidth = `${width}px`;
    this.bar.style.width = this.collapsed ? '' : `${width}px`;
  }

  // ---- subtitles ----

  private placeSubtitles(): void {
    const r = this.anchor;
    const size = this.settings?.subtitleSize ?? 'medium';
    const scale = Math.min(1.6, Math.max(0.75, r.height / 540));
    const bottom = Math.max(4, window.innerHeight - (r.top + r.height * 0.88));
    this.subs.style.fontSize = `${Math.round(SIZE_PX[size] * scale)}px`;
    this.subs.style.left = `${r.left + r.width / 2}px`;
    this.subs.style.bottom = `${bottom}px`;
    this.subs.style.maxWidth = `${Math.max(200, Math.min(r.width * 0.9, 960))}px`;
    // never over the bar: the box may only grow up to just below it
    const barBottom = this.bar.getBoundingClientRect().bottom;
    this.subs.style.maxHeight = `${Math.max(0, window.innerHeight - bottom - barBottom - GAP)}px`;
  }

  // ---- sketch placeholder ----

  private openSketch(): void {
    this.handlers.pauseVideo();
    this.sketch.hidden = false;
    this.placeSketch();
    this.sketchClose.focus();
  }

  /** Closing leaves the video paused. */
  private closeSketch(): void {
    this.sketch.hidden = true;
    (this.collapsed ? this.chip : this.sketchBtn).focus();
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
   * Only keys the UI handles, and only while focus is in it, are kept from the page: on the chip just the keys that
   * press it (and Escape); elsewhere in the bar or in the sketch board the controls' keys, plus letters and digits
   * while a language list or the slider has focus (type-ahead). Escape closes the sketch board, or collapses the bar.
   */
  private onKey(e: KeyboardEvent): void {
    const focused = this.root().activeElement;
    const typeAhead = e.key.length === 1 && (focused === this.sourceSelect || focused === this.langSelect || focused === this.volume);
    // Escape is only kept from the page when it does something here
    const escapeActs = e.currentTarget === this.sketch || !this.collapsed;
    const handled =
      e.key === 'Escape'
        ? escapeActs
        : focused === this.chip
          ? e.key === 'Enter' || e.key === ' '
          : HANDLED_KEYS.has(e.key) || typeAhead;
    if (!handled) return;
    e.stopPropagation();
    if (e.type !== 'keydown' || e.key !== 'Escape') return;
    e.preventDefault();
    if (e.currentTarget === this.sketch) {
      this.closeSketch();
    } else if (!this.collapsed) {
      this.setCollapsed(true);
      this.chip.focus();
    }
  }
}
