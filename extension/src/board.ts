// The Explain chalk board: an SVG drawn from BoardPlan frames. Elements are made with createElementNS and given
// attributes with setAttribute and text with textContent only: nothing from the relay ever reaches innerHTML, an event
// attribute, href or style text (attribute values come from board-plan.ts: checked numbers, path data and fixed words).
import { BoardPlan, type ElementFrame, type PlanStep } from './board-plan.js';
import { BOARD_H, BOARD_W } from './draw.js';

const NS = 'http://www.w3.org/2000/svg';
const FONT = '"Caveat", "Segoe Print", "Comic Sans MS", cursive';

interface Drawn {
  el: SVGGeometryElement | SVGTextElement;
  length: number | null;
  text: string | null;
  shown: number;
}

export class Board {
  readonly svg: SVGSVGElement;
  private readonly layer: SVGGElement;
  private readonly plan: BoardPlan;
  private readonly drawn = new Map<number, Drawn>();
  private frameId = 0;
  private readonly reducedMotion: boolean;

  constructor(host: HTMLElement) {
    this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.plan = new BoardPlan(false);
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${BOARD_W} ${BOARD_H}`);
    svg.setAttribute('class', 'board');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Chalk board');
    const defs = document.createElementNS(NS, 'defs');
    const filter = document.createElementNS(NS, 'filter');
    filter.setAttribute('id', 'chalk');
    const turb = document.createElementNS(NS, 'feTurbulence');
    turb.setAttribute('type', 'fractalNoise');
    turb.setAttribute('baseFrequency', '0.9');
    turb.setAttribute('numOctaves', '2');
    turb.setAttribute('result', 'noise');
    const disp = document.createElementNS(NS, 'feDisplacementMap');
    disp.setAttribute('in', 'SourceGraphic');
    disp.setAttribute('in2', 'noise');
    disp.setAttribute('scale', '1.6');
    filter.append(turb, disp);
    defs.append(filter);
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('width', String(BOARD_W));
    bg.setAttribute('height', String(BOARD_H));
    bg.setAttribute('fill', '#17241d');
    this.layer = document.createElementNS(NS, 'g');
    this.layer.setAttribute('filter', 'url(#chalk)');
    this.layer.setAttribute('stroke-linecap', 'round');
    this.layer.setAttribute('stroke-linejoin', 'round');
    this.layer.setAttribute('font-family', FONT);
    svg.append(defs, bg, this.layer);
    host.replaceChildren(svg);
    this.svg = svg;
  }

  /** A new call (or turn mode): `voice` decides whether steps wait for their audio. Keeps what is drawn. */
  setVoice(voice: boolean): void {
    this.plan.setVoice(voice, performance.now());
  }

  addStep(step: PlanStep): void {
    this.plan.addStep(step);
    this.kick();
  }

  audioStart(id: number): void {
    this.plan.audioStart(id, performance.now());
    this.kick();
  }

  audioLength(id: number, ms: number): void {
    this.plan.audioLength(id, ms);
  }

  audioEnd(id: number): void {
    this.plan.audioEnd(id, performance.now());
    this.kick();
  }

  interrupt(): void {
    this.plan.interrupt(performance.now());
    this.kick();
  }

  clear(): void {
    this.plan.clearBoard();
    this.kick();
  }

  busy(): boolean {
    return this.plan.busy();
  }

  caption(): string {
    return this.plan.currentSay();
  }

  /** Called after every change; animates while something moves. */
  onChange: () => void = () => {};

  private kick(): void {
    if (this.frameId) return;
    this.frameId = requestAnimationFrame(() => this.tick());
  }

  private tick(): void {
    this.frameId = 0;
    const frames = this.plan.frame(performance.now());
    this.render(frames);
    this.onChange();
    const moving = this.plan.busy() || frames.some((f) => f.progress < 1 || f.highlight !== null || f.fade !== null);
    if (moving) this.frameId = requestAnimationFrame(() => this.tick());
  }

  private render(frames: ElementFrame[]): void {
    const live = new Set(frames.map((f) => f.key));
    for (const [key, d] of this.drawn) {
      if (live.has(key)) continue;
      d.el.remove();
      this.drawn.delete(key);
    }
    for (const fr of frames) {
      let d = this.drawn.get(fr.key);
      if (!d) {
        d = this.create(fr);
        this.drawn.set(fr.key, d);
      }
      this.update(d, fr);
    }
  }

  private create(fr: ElementFrame): Drawn {
    const el = document.createElementNS(NS, fr.spec.tag) as SVGGeometryElement | SVGTextElement;
    for (const [name, value] of Object.entries(fr.spec.attrs)) el.setAttribute(name, value);
    this.layer.append(el);
    let length = fr.spec.length;
    if (fr.spec.tag !== 'text' && length === null) {
      try {
        length = (el as SVGGeometryElement).getTotalLength();
      } catch {
        length = 0;
      }
    }
    if (fr.spec.tag !== 'text' && length !== null && length > 0) el.setAttribute('stroke-dasharray', String(length));
    return { el, length: fr.spec.tag === 'text' ? null : length, text: fr.spec.text ?? null, shown: -1 };
  }

  private update(d: Drawn, fr: ElementFrame): void {
    const p = this.reducedMotion ? 1 : fr.progress;
    if (d.text !== null) {
      const chars = Array.from(d.text);
      const n = Math.ceil(p * chars.length);
      if (n !== d.shown) {
        d.el.textContent = chars.slice(0, n).join('');
        d.shown = n;
      }
    } else if (d.length !== null && d.length > 0) {
      d.el.setAttribute('stroke-dashoffset', String(Math.round(d.length * (1 - p) * 10) / 10));
    }
    let opacity = 1;
    if (fr.fade !== null) opacity = this.reducedMotion ? 0 : fr.fade;
    else if (fr.highlight !== null) opacity = this.reducedMotion ? 1 : 0.45 + 0.55 * Math.abs(Math.cos(fr.highlight * Math.PI * 3));
    d.el.setAttribute('opacity', String(Math.round(opacity * 100) / 100));
    d.el.setAttribute('class', fr.highlight !== null ? 'hl' : '');
  }
}
