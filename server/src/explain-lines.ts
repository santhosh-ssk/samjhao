// The Explain model writes one JSON object per line: {"say": "...", "draw": [...]}. Lines are parsed as soon as their
// newline arrives, so the first step can be spoken while the rest is still being written.
import { validateDraws, type DrawCommand } from './draw.js';
import { cutAtWhitespace } from './sarvam.js';

export const MAX_STEPS = 12;
export const MAX_SAY = 220;
/** A line longer than this without a newline is taken as it is (the model's answer is capped anyway). */
const MAX_LINE = 4_000;

export interface Step {
  say: string;
  draws: DrawCommand[];
}

/** Removes code fences, HTML-like tags and markdown marks from text the model wrote outside the JSON format. */
export function stripMarkup(line: string): string {
  return line
    .replace(/```[a-zA-Z]*/g, ' ')
    .replace(/<[^>]{0,200}>/g, ' ')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/^\s*(?:[-•]|\d+[.)])\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sayText(v: string): string {
  return cutAtWhitespace(v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), MAX_SAY);
}

/** One line as a step, or null when there is nothing to say or draw. */
export function parseLine(raw: string): Step | null {
  const line = raw.trim();
  if (line === '' || /^```[a-zA-Z]*$/.test(line)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const o = parsed as { say?: unknown; draw?: unknown };
    const say = typeof o.say === 'string' ? sayText(o.say) : '';
    const draws = validateDraws(o.draw);
    return say === '' && draws.length === 0 ? null : { say, draws };
  }
  // not the format: whatever it says is spoken, without drawing
  const say = sayText(stripMarkup(typeof parsed === 'string' ? parsed : line));
  return say === '' ? null : { say, draws: [] };
}

/** Collects streamed text into steps, line by line; at most 12 steps per answer. */
export class StepParser {
  private buf = '';
  private steps = 0;

  /** True once 12 steps were given out: everything after is ignored. */
  get full(): boolean {
    return this.steps >= MAX_STEPS;
  }

  push(text: string): Step[] {
    this.buf += text;
    const out: Step[] = [];
    let at: number;
    while ((at = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, at);
      this.buf = this.buf.slice(at + 1);
      this.take(line, out);
    }
    if (this.buf.length > MAX_LINE) {
      const line = this.buf;
      this.buf = '';
      this.take(line, out);
    }
    return out;
  }

  /** The last line, which may have no newline. */
  end(): Step[] {
    const out: Step[] = [];
    const line = this.buf;
    this.buf = '';
    this.take(line, out);
    return out;
  }

  private take(line: string, out: Step[]): void {
    if (this.full) return;
    const step = parseLine(line);
    if (!step) return;
    this.steps++;
    out.push(step);
  }
}
