// Pure: what the Explain board shows at any moment. Checked drawing commands become element specs (an SVG tag, its
// attributes as plain numbers or fixed words, and text), and each step's commands are revealed one after another
// across the step's time: from when its audio starts (or at once without voice) over min(estMs, the audio's real
// length once known). board.ts draws the frames this returns; nothing here touches the DOM.
import { BOARD_H, BOARD_W, type Color, type DrawCommand } from './draw.js';

export const MAX_ELEMENTS = 150;
export const HIGHLIGHT_MS = 1_200;
export const FADE_MS = 400;

export const CHALK: Readonly<Record<Color, string>> = {
  white: '#f2f2ea',
  yellow: '#ffe066',
  blue: '#86c8ff',
  green: '#9be39b',
  red: '#ff8a80',
  orange: '#ffb35c',
};

export type Tag = 'line' | 'rect' | 'circle' | 'ellipse' | 'path' | 'text';

export interface ElementSpec {
  tag: Tag;
  /** Attribute values are numbers or fixed words made here; nothing from the relay but checked numbers and path data. */
  attrs: Record<string, string>;
  /** Text content (set with textContent), for `text` only. */
  text?: string;
  /** Stroke length for the dash reveal; null: measured in the page (`path`), or revealed by characters (`text`). */
  length: number | null;
  /** The command's `id`, for highlight, erase and reuse. */
  ref: string | null;
}

const idOf = (c: DrawCommand): string | null => ('id' in c && typeof c.id === 'string' ? c.id : null);
const f = (n: number): string => String(Math.round(n * 10) / 10);
const clampX = (n: number): number => Math.min(BOARD_W, Math.max(0, n));
const clampY = (n: number): number => Math.min(BOARD_H, Math.max(0, n));

function stroke(color: Color, sw: number): Record<string, string> {
  return { stroke: CHALK[color], 'stroke-width': f(sw), fill: 'none' };
}

/** The element specs of one drawing command (none for highlight, erase and clear). */
export function commandSpecs(c: DrawCommand): ElementSpec[] {
  if (c.t === 'highlight' || c.t === 'erase' || c.t === 'clear') return [];
  const ref = idOf(c);
  switch (c.t) {
    case 'line':
      return [{ tag: 'line', ref, attrs: { x1: f(c.x1), y1: f(c.y1), x2: f(c.x2), y2: f(c.y2), ...stroke(c.color, c.sw) }, length: Math.hypot(c.x2 - c.x1, c.y2 - c.y1) }];
    case 'arrow': {
      const len = Math.hypot(c.x2 - c.x1, c.y2 - c.y1);
      const head = Math.min(14, len * 0.4);
      const a = Math.atan2(c.y2 - c.y1, c.x2 - c.x1);
      const wing = (s: number): [number, number] => [c.x2 - head * Math.cos(a + s * 0.45), c.y2 - head * Math.sin(a + s * 0.45)];
      const [ax, ay] = wing(1);
      const [bx, by] = wing(-1);
      const d = `M ${f(c.x1)} ${f(c.y1)} L ${f(c.x2)} ${f(c.y2)} M ${f(ax)} ${f(ay)} L ${f(c.x2)} ${f(c.y2)} L ${f(bx)} ${f(by)}`;
      return [{ tag: 'path', ref, attrs: { d, ...stroke(c.color, c.sw) }, length: len + 2 * head }];
    }
    case 'rect':
      return [{ tag: 'rect', ref, attrs: { x: f(c.x), y: f(c.y), width: f(c.w), height: f(c.h), rx: '3', ...stroke(c.color, c.sw) }, length: 2 * (c.w + c.h) }];
    case 'circle':
      return [{ tag: 'circle', ref, attrs: { cx: f(c.cx), cy: f(c.cy), r: f(c.r), ...stroke(c.color, c.sw) }, length: 2 * Math.PI * c.r }];
    case 'ellipse': {
      const h = (c.rx - c.ry) ** 2 / Math.max(1e-9, (c.rx + c.ry) ** 2);
      const length = Math.PI * (c.rx + c.ry) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
      return [{ tag: 'ellipse', ref, attrs: { cx: f(c.cx), cy: f(c.cy), rx: f(c.rx), ry: f(c.ry), ...stroke(c.color, c.sw) }, length }];
    }
    case 'path':
      return [{ tag: 'path', ref, attrs: { d: c.d, ...stroke(c.color, c.sw) }, length: null }];
    case 'text':
      return [{ tag: 'text', ref, attrs: textAttrs(c.x, c.y, c.size, c.color, 'start'), text: c.text, length: null }];
    case 'brace': {
      const len = Math.hypot(c.x2 - c.x1, c.y2 - c.y1);
      const ux = len > 0 ? (c.x2 - c.x1) / len : 1;
      const uy = len > 0 ? (c.y2 - c.y1) / len : 0;
      // the brace opens away from the normal (−uy, ux); the tip points along it
      const nx = -uy;
      const ny = ux;
      const q = Math.min(12, Math.max(4, len * 0.08));
      const mx = (c.x1 + c.x2) / 2;
      const my = (c.y1 + c.y2) / 2;
      const p = (x: number, y: number): string => `${f(x)} ${f(y)}`;
      const d =
        `M ${p(c.x1, c.y1)} C ${p(c.x1 + nx * q, c.y1 + ny * q)} ${p(mx + nx * q, my + ny * q)} ${p(mx + nx * 2 * q, my + ny * 2 * q)} ` +
        `M ${p(mx + nx * 2 * q, my + ny * 2 * q)} C ${p(mx + nx * q, my + ny * q)} ${p(c.x2 + nx * q, c.y2 + ny * q)} ${p(c.x2, c.y2)}`;
      const specs: ElementSpec[] = [{ tag: 'path', ref, attrs: { d, ...stroke(c.color, c.sw) }, length: len * 1.15 + 4 * q }];
      if (c.label) {
        const lx = clampX(mx + nx * (2 * q + 16));
        const ly = clampY(my + ny * (2 * q + 16) + 6);
        specs.push({ tag: 'text', ref, attrs: textAttrs(lx, ly, 18, c.color, 'middle'), text: c.label, length: null });
      }
      return specs;
    }
  }
}

function textAttrs(x: number, y: number, size: number, color: Color, anchor: 'start' | 'middle'): Record<string, string> {
  return { x: f(x), y: f(y), 'font-size': f(size), fill: CHALK[color], stroke: 'none', 'text-anchor': anchor };
}

// ---- steps and their timing ----

export interface PlanStep {
  id: number;
  say: string;
  draws: DrawCommand[];
  estMs: number;
}

interface StepState extends PlanStep {
  state: 'waiting' | 'showing' | 'done';
  /** Shown on its own clock (no voice, or its speech failed) rather than with its audio. */
  clock: boolean;
  startAt: number;
  durationMs: number;
  /** Commands already applied (in order). */
  applied: number;
}

interface Element {
  key: number;
  spec: ElementSpec;
  stepId: number;
  slot: number;
  /** Fully shown regardless of time (the step was completed). */
  done: boolean;
  highlightAt: number | null;
  fadeAt: number | null;
}

/** One element as it should look at a moment. */
export interface ElementFrame {
  key: number;
  spec: ElementSpec;
  /** 0 to 1: how much of the stroke or text is shown. */
  progress: number;
  /** 0 to 1 through a highlight pulse, or null. */
  highlight: number | null;
  /** Opacity while being erased (1 to 0), or null. */
  fade: number | null;
}

export class BoardPlan {
  private steps: StepState[] = [];
  private elements: Element[] = [];
  private nextKey = 1;
  private caption = '';

  /** `voice`: steps start with their audio; otherwise each starts when the one before has had its time. */
  constructor(private voice: boolean) {}

  /** A new call: steps of the old one are finished, the picture stays. */
  setVoice(voice: boolean, now: number): void {
    this.interrupt(now);
    this.voice = voice;
  }

  addStep(step: PlanStep): void {
    if (this.steps.some((s) => s.id === step.id)) return;
    // a step with nothing to say gets no audio: it is shown on its own clock in its turn
    const clock = !this.voice || step.say === '';
    this.steps.push({ ...step, state: 'waiting', clock, startAt: 0, durationMs: step.estMs, applied: 0 });
  }

  /** The step's audio started playing: it is shown now; earlier steps not yet shown are completed at once. */
  audioStart(id: number, now: number): void {
    const s = this.steps.find((x) => x.id === id);
    if (!s || s.state !== 'waiting') return;
    for (const e of this.steps) {
      if (e === s) break;
      if (e.state !== 'done') this.complete(e, now);
    }
    this.begin(s, now);
  }

  /** The audio's real length is known: the reveal runs over the shorter of it and `estMs`. */
  audioLength(id: number, ms: number): void {
    const s = this.steps.find((x) => x.id === id);
    if (!s || s.state === 'done' || !Number.isFinite(ms) || ms < 0) return;
    s.durationMs = s.estMs > 0 ? Math.min(s.estMs, ms) : ms;
  }

  /** The audio ended (early or on time): everything of the step is completed. */
  audioEnd(id: number, now: number): void {
    const s = this.steps.find((x) => x.id === id);
    if (!s) return;
    if (s.state === 'waiting') s.clock = true; // ended without playing: shown on its own clock in its turn
    else if (s.state === 'showing') this.complete(s, now);
  }

  /** Interrupt: the step being drawn is completed at once, the later ones discarded. */
  interrupt(now: number): void {
    for (const s of this.steps) if (s.state === 'showing') this.complete(s, now);
    this.steps = this.steps.filter((s) => s.state === 'done');
  }

  /** "Clear board": wipes the elements; steps go on. */
  clearBoard(): void {
    this.elements = [];
  }

  /** A step is waiting or being shown. */
  busy(): boolean {
    return this.steps.some((s) => s.state !== 'done');
  }

  /** The `say` of the step shown last. */
  currentSay(): string {
    return this.caption;
  }

  /** Advances the clock-driven steps and applies every command whose turn has come; returns the elements to draw. */
  frame(now: number): ElementFrame[] {
    for (const s of this.steps) {
      if (s.state === 'showing') {
        this.applyDue(s, now);
        if (s.clock && now >= s.startAt + s.durationMs) this.complete(s, now);
      }
    }
    const showing = this.steps.some((s) => s.state === 'showing');
    if (!showing) {
      const next = this.steps.find((s) => s.state === 'waiting');
      if (next && next.clock) {
        this.begin(next, now);
        this.applyDue(next, now);
      }
    }
    this.elements = this.elements.filter((e) => e.fadeAt === null || now - e.fadeAt < FADE_MS);
    // finished steps are forgotten, except the last one (its caption stays)
    while (this.steps.length > 1 && this.steps[0]?.state === 'done') this.steps.shift();
    return this.elements.map((e) => this.elementFrame(e, now));
  }

  private begin(s: StepState, now: number): void {
    s.state = 'showing';
    s.startAt = now;
    this.caption = s.say;
    if (s.draws.length === 0 && s.clock && s.durationMs <= 0) this.complete(s, now);
  }

  private slotStart(s: StepState, i: number): number {
    return s.startAt + (s.durationMs * i) / Math.max(1, s.draws.length);
  }

  private applyDue(s: StepState, now: number): void {
    while (s.applied < s.draws.length && now >= this.slotStart(s, s.applied)) this.apply(s, s.applied++, now, false);
  }

  private complete(s: StepState, now: number): void {
    if (s.state === 'waiting') {
      s.startAt = now;
      this.caption = s.say;
    }
    while (s.applied < s.draws.length) this.apply(s, s.applied++, now, true);
    for (const e of this.elements) if (e.stepId === s.id) e.done = true;
    s.state = 'done';
  }

  private apply(s: StepState, slot: number, now: number, done: boolean): void {
    const c = s.draws[slot] as DrawCommand;
    if (c.t === 'clear') {
      this.elements = [];
      return;
    }
    if (c.t === 'highlight' || c.t === 'erase') {
      for (const e of this.elements) {
        if (e.spec.ref !== c.ref) continue;
        if (c.t === 'highlight') e.highlightAt = now;
        else e.fadeAt ??= now;
      }
      return;
    }
    const specs = commandSpecs(c);
    // drawing again with an id that is on the board replaces what had it
    const id = idOf(c);
    if (id !== null) this.elements = this.elements.filter((e) => e.spec.ref !== id || e.stepId === s.id);
    for (const spec of specs) {
      this.elements.push({ key: this.nextKey++, spec, stepId: s.id, slot, done, highlightAt: null, fadeAt: null });
    }
    while (this.elements.length > MAX_ELEMENTS) this.elements.shift();
  }

  private elementFrame(e: Element, now: number): ElementFrame {
    let progress = 1;
    if (!e.done) {
      const s = this.steps.find((x) => x.id === e.stepId);
      if (s && s.state === 'showing') {
        const span = s.durationMs / Math.max(1, s.draws.length);
        progress = span <= 0 ? 1 : Math.min(1, Math.max(0, (now - this.slotStart(s, e.slot)) / span));
      }
    }
    const h = e.highlightAt === null ? null : (now - e.highlightAt) / HIGHLIGHT_MS;
    const fade = e.fadeAt === null ? null : Math.max(0, 1 - (now - e.fadeAt) / FADE_MS);
    return { key: e.key, spec: e.spec, progress, highlight: h !== null && h >= 0 && h < 1 ? h : null, fade };
  }
}
