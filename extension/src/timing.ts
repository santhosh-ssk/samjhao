// Pure: per-sentence delays. The offscreen document joins the relay's `timing` with its own queue time; the service
// worker keeps the last few in `chrome.storage.session` (extension pages only) and the side view shows their median.

/** `chrome.storage.session` key of the recent sentence timings. */
export const TIMING_KEY = 'timing';
/** Sentences the side view's delay line is the median of. */
export const TIMING_WINDOW = 10;
/** Relay timings kept waiting for their playback start, and queue times kept waiting for their relay timing. */
const MAX_PENDING = 20;

export interface SentenceTiming {
  id: number;
  heardMs: number;
  translateMs: number;
  ttsFirstMs?: number;
  ttsTotalMs?: number;
  /** First chunk received to playback start, measured in the extension. */
  queueMs?: number;
}

/**
 * Joins a relay timing with the sentence's queue time. A timing without speech is ready at once; one with speech waits
 * for its playback start, or until the sentence is dropped.
 */
export class TimingJoin {
  private waiting = new Map<number, SentenceTiming>();
  private queued = new Map<number, number>();
  private dropped = new Set<number>();

  constructor(private readonly emit: (t: SentenceTiming) => void) {}

  onRelay(t: SentenceTiming): void {
    const q = this.queued.get(t.id);
    if (q !== undefined) {
      this.queued.delete(t.id);
      this.emit({ ...t, queueMs: q });
    } else if (t.ttsFirstMs === undefined || this.dropped.delete(t.id)) {
      this.emit(t);
    } else {
      this.waiting.set(t.id, t);
      this.trim();
    }
  }

  onPlayStart(id: number, queueMs: number): void {
    const t = this.waiting.get(id);
    if (t) {
      this.waiting.delete(id);
      this.emit({ ...t, queueMs });
      return;
    }
    this.queued.set(id, queueMs);
    this.trim();
  }

  onDropped(id: number): void {
    const t = this.waiting.get(id);
    if (t) {
      this.waiting.delete(id);
      this.emit(t);
      return;
    }
    this.dropped.add(id);
    this.trim();
  }

  clear(): void {
    this.waiting.clear();
    this.queued.clear();
    this.dropped.clear();
  }

  private trim(): void {
    while (this.waiting.size > MAX_PENDING) {
      const [id, t] = this.waiting.entries().next().value as [number, SentenceTiming];
      this.waiting.delete(id);
      this.emit(t);
    }
    for (const m of [this.queued, this.dropped] as Array<Map<number, number> | Set<number>>) {
      while (m.size > MAX_PENDING) m.delete(m.keys().next().value as number);
    }
  }
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** A timing from the relay or from storage (untrusted): numbers only, anything else gives null. */
export function parseTiming(raw: unknown): SentenceTiming | null {
  if (!isObj(raw) || !Number.isInteger(raw.id) || !isNum(raw.heardMs) || !isNum(raw.translateMs)) return null;
  const t: SentenceTiming = { id: raw.id as number, heardMs: raw.heardMs, translateMs: raw.translateMs };
  if (isNum(raw.ttsFirstMs)) t.ttsFirstMs = raw.ttsFirstMs;
  if (isNum(raw.ttsTotalMs)) t.ttsTotalMs = raw.ttsTotalMs;
  if (isNum(raw.queueMs)) t.queueMs = raw.queueMs;
  return t;
}

/** The stored list, newest last, at most `TIMING_WINDOW`. */
export function parseTimings(raw: unknown): SentenceTiming[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(parseTiming).filter((t): t is SentenceTiming => t !== null).slice(-TIMING_WINDOW);
}

export function addTiming(list: readonly SentenceTiming[], t: SentenceTiming): SentenceTiming[] {
  return [...list, t].slice(-TIMING_WINDOW);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/**
 * "Delay: listen 1.2 s · translate 0.4 s · voice 0.6 s", medians of the last `TIMING_WINDOW` sentences; voice is
 * `ttsFirstMs + queueMs` and left out when no sentence has both. Null without any timing.
 */
export function delayLine(list: readonly SentenceTiming[]): string | null {
  const recent = list.slice(-TIMING_WINDOW);
  const listen = median(recent.map((t) => t.heardMs));
  const translate = median(recent.map((t) => t.translateMs));
  if (listen === null || translate === null) return null;
  const voice = median(
    recent.flatMap((t) => (t.ttsFirstMs !== undefined && t.queueMs !== undefined ? [t.ttsFirstMs + t.queueMs] : [])),
  );
  const parts = [`listen ${seconds(listen)}`, `translate ${seconds(translate)}`];
  if (voice !== null) parts.push(`voice ${seconds(voice)}`);
  return `Delay: ${parts.join(' · ')}`;
}
