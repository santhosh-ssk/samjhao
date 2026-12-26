// The Explain model writes one JSON object per line: {"say": "...", "draw": [...]}. Lines are parsed as soon as their
// newline arrives, so the first step can be spoken while the rest is still being written. Text that looks like JSON but
// is not a whole step is never spoken as it is: its `say` is recovered when that string is complete, else it is dropped.
import { validateDraws, type DrawCommand } from './draw.js';
import { cutAtWhitespace } from './sarvam.js';

export const MAX_STEPS = 12;
export const MAX_SAY = 220;
/** A line longer than this without a newline is taken as it is (the model's answer is capped anyway). */
const MAX_LINE = 4_000;
/** The lines of a pretty-printed object are joined while its braces are open, up to this many characters. */
export const MAX_JOINED = 2_000;

export interface Step {
  say: string;
  draws: DrawCommand[];
}

const FENCE = /^```[a-zA-Z]*$/;
/** A line of only a bracket, a brace or a comma (what is left around one-object-per-line steps in an array). */
const LONE = /^(?:[[\]{}],?|,)$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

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

/**
 * Text meant as JSON: it starts with `{`, `[` or a `"key":`, or names a `say` or `draw` key. Such text is never
 * spoken verbatim.
 */
export function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return /^(?:[{[]|"[^"]{0,40}"\s*:)/.test(t) || t.includes('"say"') || t.includes('"draw"');
}

/** The parsed value, also with one trailing comma removed (a step written as an array element); undefined if neither. */
function parseJson(text: string): unknown {
  for (const t of text.endsWith(',') ? [text, text.slice(0, -1)] : [text]) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      // try the next form
    }
  }
  return undefined;
}

/** Open braces and brackets minus closed ones, outside strings. */
function depth(text: string): number {
  let d = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') d++;
    else if (c === '}' || c === ']') d--;
  }
  return d;
}

function stepOf(o: Record<string, unknown>): Step | null {
  const say = typeof o.say === 'string' ? sayText(o.say) : '';
  const draws = validateDraws(o.draw);
  return say === '' && draws.length === 0 ? null : { say, draws };
}

const isStepObject = (v: unknown): v is Record<string, unknown> => isObj(v) && ('say' in v || 'draw' in v);

/** An object is one step, an array its step objects in order; anything else is not a step form (null). */
function stepsOf(v: unknown): Step[] | null {
  if (isObj(v)) {
    const s = stepOf(v);
    return s ? [s] : [];
  }
  if (!Array.isArray(v)) return null;
  const out: Step[] = [];
  for (const item of v) {
    const s = isObj(item) ? stepOf(item) : null;
    if (s) out.push(s);
  }
  return out;
}

/** The value of the first `"say": "…"` whose string is closed, or null. */
export function salvageSay(text: string): string | null {
  const m = /"say"\s*:\s*"/.exec(text);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '"') {
      try {
        const v = JSON.parse(text.slice(open, i + 1)) as unknown;
        return typeof v === 'string' ? v : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** JSON-looking text that did not parse: its complete `say` without any drawing, or nothing. */
function salvage(text: string): Step[] {
  const raw = salvageSay(text);
  const say = raw === null ? '' : sayText(raw);
  return say === '' ? [] : [{ say, draws: [] }];
}

function plain(text: string): Step[] {
  const say = sayText(stripMarkup(text));
  return say === '' ? [] : [{ say, draws: [] }];
}

/**
 * One line (or joined lines) as steps: an object is a step, an array its steps in order. Text that looks like JSON
 * but does not parse gives only its recovered `say`; only text that does not look like JSON at all is spoken as it is.
 */
export function parseLine(raw: string): Step[] {
  const line = raw.trim();
  if (line === '' || FENCE.test(line) || LONE.test(line)) return [];
  const v = parseJson(line);
  if (v === undefined) return looksLikeJson(line) ? salvage(line) : plain(line);
  const steps = stepsOf(v);
  if (steps) return steps;
  if (typeof v === 'string') return looksLikeJson(v) ? salvage(v) : plain(v);
  // a bare number, true, false or null
  return looksLikeJson(line) ? [] : plain(line);
}

/** A line that is a whole step (or an array of them) by itself. */
function wholeStep(line: string): boolean {
  const v = parseJson(line);
  return isStepObject(v) || (Array.isArray(v) && v.some(isStepObject));
}

/** Collects streamed text into steps, line by line; at most 12 steps per answer. */
export class StepParser {
  private buf = '';
  private steps = 0;
  /** Lines of an object whose braces are still open (pretty-printed output), joined. */
  private joined: string | null = null;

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

  /**
   * The last line, which may have no newline. `truncated`: the answer was cut at its token limit, so an unfinished
   * last line that does not look like JSON is dropped rather than spoken.
   */
  end(truncated = false): Step[] {
    const out: Step[] = [];
    const line = this.buf;
    this.buf = '';
    if (!truncated || this.joined !== null || looksLikeJson(line)) this.take(line, out);
    this.flushJoined(out);
    return out;
  }

  private take(raw: string, out: Step[]): void {
    if (this.full) return;
    const line = raw.trim();
    if (this.joined !== null) {
      // a whole step on its own line means the open object never closed
      if (wholeStep(line)) {
        this.flushJoined(out);
        this.emit(parseLine(line), out);
        return;
      }
      this.joined += `\n${line}`;
      if (depth(this.joined) <= 0 || this.joined.length > MAX_JOINED) this.flushJoined(out);
      return;
    }
    if (line !== '[' && looksLikeJson(line) && parseJson(line) === undefined && depth(line) > 0) {
      this.joined = line;
      return;
    }
    this.emit(parseLine(line), out);
  }

  private flushJoined(out: Step[]): void {
    if (this.joined === null) return;
    const text = this.joined;
    this.joined = null;
    this.emit(parseLine(text), out);
  }

  private emit(steps: Step[], out: Step[]): void {
    for (const step of steps) {
      if (this.full) return;
      this.steps++;
      out.push(step);
    }
  }
}
