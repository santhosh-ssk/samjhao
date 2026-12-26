// Pure: what the translated-voice player did with the sentences of one relay connection. The offscreen document
// counts; the service worker keeps the latest counts in `chrome.storage.session` for the side view (no tab is told),
// and the relay gets them as `client_stats`, which it only logs.

/** `chrome.storage.session` key of the latest counts. */
export const VOICE_STATS_KEY = 'voiceStats';
/** How often the offscreen document looks at the counts (and sends them to the service worker if they changed). */
export const STATS_REPORT_MS = 1_000;
/** The relay gets them at most this often, and once more when the connection is closed. */
export const STATS_RELAY_MS = 10_000;

export const DROP_REASONS = ['backlog', 'held_cap', 'reset', 'late_end'] as const;
/**
 * Why a sentence was not (completely) played: more than 3 waiting, the 60 s cap on held audio, a stop or reconnect,
 * or its `audio_end` never came.
 */
export type DropReason = (typeof DROP_REASONS)[number];

export interface VoiceStats {
  /** Sentences announced (`audio_start`, or a decoded clip). */
  received: number;
  /** Sentences whose first audio was scheduled. */
  started: number;
  /** Sentences played to their end. */
  finished: number;
  /** Sentences discarded, all reasons together. */
  dropped: number;
  reasons: Record<DropReason, number>;
  /** Audio scheduled ahead and held, in ms. */
  queuedMs: number;
}

const zero = (): Record<DropReason, number> => ({ backlog: 0, held_cap: 0, reset: 0, late_end: 0 });

/** The counters of one relay connection. */
export class VoiceCounts {
  received = 0;
  started = 0;
  finished = 0;
  private reasons = zero();

  drop(reason: DropReason): void {
    this.reasons[reason]++;
  }

  snapshot(queuedMs: number): VoiceStats {
    const reasons = { ...this.reasons };
    return {
      received: this.received,
      started: this.started,
      finished: this.finished,
      dropped: DROP_REASONS.reduce((n, r) => n + reasons[r], 0),
      reasons,
      queuedMs: Math.max(0, Math.round(queuedMs)),
    };
  }

  clear(): void {
    this.received = this.started = this.finished = 0;
    this.reasons = zero();
  }
}

/**
 * Decides where the counts go on each look (every `STATS_REPORT_MS`): to the service worker whenever they changed, to
 * the relay when they changed since it last got them and `STATS_RELAY_MS` has passed.
 */
export class StatsReporter {
  private lastWorker = '';
  private lastRelay = '';
  private relayAt = -Infinity;

  due(s: VoiceStats, nowMs: number): { worker: boolean; relay: boolean } {
    const all = JSON.stringify(s);
    const worker = all !== this.lastWorker;
    if (worker) this.lastWorker = all;
    const forRelay = clientStatsMessage(s);
    const relay = forRelay !== this.lastRelay && nowMs - this.relayAt >= STATS_RELAY_MS;
    if (relay) {
      this.lastRelay = forRelay;
      this.relayAt = nowMs;
    }
    return { worker, relay };
  }

  reset(): void {
    this.lastWorker = this.lastRelay = '';
    this.relayAt = -Infinity;
  }
}

/** The relay's `client_stats` message: numbers only, without the reasons. */
export function clientStatsMessage(s: VoiceStats): string {
  const { received, started, finished, dropped, queuedMs } = s;
  return JSON.stringify({ type: 'client_stats', voice: { received, started, finished, dropped, queuedMs } });
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Counts from the offscreen document or from storage (untrusted): non-negative integers only, else null. */
export function parseVoiceStats(raw: unknown): VoiceStats | null {
  if (!isObj(raw) || !isObj(raw.reasons)) return null;
  const { received, started, finished, dropped, queuedMs } = raw;
  if (![received, started, finished, dropped, queuedMs].every(isCount)) return null;
  const reasons = zero();
  for (const r of DROP_REASONS) {
    const n = raw.reasons[r];
    if (!isCount(n)) return null;
    reasons[r] = n;
  }
  return {
    received: received as number,
    started: started as number,
    finished: finished as number,
    dropped: dropped as number,
    reasons,
    queuedMs: queuedMs as number,
  };
}

/** "Voice: 12 played · 1 dropped · 3.2 s queued". */
export function voiceStatsLine(s: VoiceStats): string {
  return `Voice: ${s.finished} played · ${s.dropped} dropped · ${(s.queuedMs / 1000).toFixed(1)} s queued`;
}

/** The reasons, for the line's tooltip: "Dropped: backlog 1 · held cap 0 · reset 0 · late end 0". */
export function voiceStatsDetail(s: VoiceStats): string {
  return `Dropped: ${DROP_REASONS.map((r) => `${r.replace('_', ' ')} ${s.reasons[r]}`).join(' · ')}`;
}
