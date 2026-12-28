// Pure scheduling of streamed translated voice; offscreen.ts applies it to Web Audio. Sentences play in id order:
// chunks of the sentence being played are scheduled back to back as they arrive, chunks of later ones are held until
// their turn.
import { VoiceCounts, type DropReason, type VoiceStats } from './voice-stats.js';

/** Lead before the first chunk after silence, so the audio does not start late and click. */
export const LEAD_S = 0.12;
/** A sentence whose `audio_end` never comes ends this long after its last chunk (or its turn, if later). */
export const END_WAIT_MS = 5_000;
/**
 * Before its first chunk a sentence waits longer: the relay may take up to 8 s for a first byte, or fall back to a
 * whole clip, and always sends `audio_end` within its 20 s limit.
 */
export const FIRST_CHUNK_WAIT_MS = 25_000;
/** Sentences waiting behind the one playing; one more and the oldest waiting is discarded. */
export const MAX_WAITING = 3;
/** Audio held for later sentences, in seconds, in total; beyond it the oldest held sentence is discarded. */
export const MAX_HELD_S = 60;

/** How much may wait before the oldest is discarded; the defaults (`MAX_WAITING`, `MAX_HELD_S`) keep `/live` live. */
export interface SchedulerCaps {
  maxWaiting?: number;
  maxHeldS?: number;
}

/**
 * The Explain call: an answer has at most 12 steps (one playing, at most 11 waiting) of at most 220 characters
 * (about 16 s of speech each), so no step of an answer is ever discarded.
 */
export const EXPLAIN_SCHEDULER_CAPS: Required<SchedulerCaps> = { maxWaiting: 12, maxHeldS: 240 };
/**
 * The next sentence's turn comes only when less than this much audio is scheduled ahead, so speech made faster than
 * real time waits (and counts toward the backlog) instead of piling up ahead of the video.
 */
export const MAX_AHEAD_S = 2;
/** How often the caller should call `tick()` while not idle. */
export const TICK_MS = 100;

/** One chunk to start at `at` on the audio clock. */
export interface PlayOp {
  id: number;
  samples: Float32Array;
  sampleRate: number;
  at: number;
}

export interface SchedulerHooks {
  /** Audio clock in seconds (`AudioContext.currentTime`). */
  audioNow(): number;
  /** Wall clock in ms. */
  nowMs(): number;
  play(op: PlayOp): void;
  /** The first chunk of a sentence was scheduled: ms from its first chunk received to its playback start. */
  onPlayStart?(id: number, queueMs: number): void;
  /** A sentence was dropped without (all of) its audio being played. */
  onDiscard?(id: number): void;
}

interface Sentence {
  id: number;
  sampleRate: number;
  held: Float32Array[];
  heldSamples: number;
  ended: boolean;
  /** Wall time of the start or the latest chunk, for the missing-`audio_end` release. */
  lastAt: number;
  firstChunkAt: number | undefined;
  playing: boolean;
}

export class StreamScheduler {
  private sentences = new Map<number, Sentence>();
  private current: Sentence | null = null;
  private nextTime = 0;
  private readonly counts = new VoiceCounts();
  private readonly maxWaiting: number;
  private readonly maxHeldS: number;

  constructor(
    private readonly hooks: SchedulerHooks,
    caps: SchedulerCaps = {},
  ) {
    this.maxWaiting = caps.maxWaiting ?? MAX_WAITING;
    this.maxHeldS = caps.maxHeldS ?? MAX_HELD_S;
  }

  /**
   * `audio_start`: a sentence is coming; it plays after every lower id it knows of. Ids need not start at 0 or follow
   * each other: an id that never gets an `audio_start` (a piece without speech) holds nothing up.
   */
  start(id: number, sampleRate: number): void {
    if (this.sentences.has(id) || (this.current !== null && id < this.current.id)) return;
    if (!Number.isFinite(sampleRate) || sampleRate < 3000 || sampleRate > 96000) return;
    this.counts.received++;
    const s: Sentence = {
      id,
      sampleRate,
      held: [],
      heldSamples: 0,
      ended: false,
      lastAt: this.hooks.nowMs(),
      firstChunkAt: undefined,
      playing: false,
    };
    this.sentences.set(id, s);
    if (this.current === null) this.advance();
    // staying live matters more than completeness
    const waiting = this.waiting();
    while (waiting.length > this.maxWaiting) this.discard(waiting.shift()!, 'backlog');
  }

  /** One binary frame's PCM for sentence `id`. */
  chunk(id: number, samples: Float32Array): void {
    const s = this.sentences.get(id);
    if (!s || s.ended || samples.length === 0) return;
    const now = this.hooks.nowMs();
    s.lastAt = now;
    s.firstChunkAt ??= now;
    if (s === this.current) {
      this.schedule(s, samples);
      return;
    }
    s.held.push(samples);
    s.heldSamples += samples.length;
    while (this.heldSeconds() > this.maxHeldS) {
      const oldest = this.waiting().find((w) => w.heldSamples > 0);
      if (!oldest) break;
      this.discard(oldest, 'held_cap');
    }
  }

  /**
   * `audio_end` (with or without an error): no more audio for `id`. A waiting sentence that never had a frame is done
   * at once, so it takes no place in the backlog.
   */
  end(id: number): void {
    const s = this.sentences.get(id);
    if (!s) return;
    s.ended = true;
    if (s === this.current) this.finishCurrent();
    else if (s.firstChunkAt === undefined) this.sentences.delete(id);
  }

  /**
   * Releases a current sentence whose `audio_end` did not come within `END_WAIT_MS` of its last chunk (within
   * `FIRST_CHUNK_WAIT_MS` when it has none yet), and starts the
   * next sentence once the audio scheduled ahead has played down below `MAX_AHEAD_S`.
   */
  tick(): void {
    const s = this.current;
    const wait = s?.firstChunkAt === undefined ? FIRST_CHUNK_WAIT_MS : END_WAIT_MS;
    if (s && !s.ended && this.hooks.nowMs() - s.lastAt >= wait) {
      s.ended = true;
      this.counts.drop('late_end');
      if (!s.playing) this.hooks.onDiscard?.(s.id);
      this.finishCurrent(false);
    } else if (s === null) {
      this.advance();
    }
  }

  /**
   * Stop, error, language or audio-mode change: forget everything (the caller stops the scheduled sources). Every
   * sentence still known is counted as dropped; the counts themselves stay until `clearStats`.
   */
  reset(): void {
    for (let i = 0; i < this.sentences.size; i++) this.counts.drop('reset');
    this.sentences.clear();
    this.current = null;
    this.nextTime = 0;
  }

  /** The counts of this connection, with the audio scheduled ahead and held as the queue. */
  stats(): VoiceStats {
    return this.counts.snapshot(this.queuedSeconds() * 1000);
  }

  clearStats(): void {
    this.counts.clear();
  }

  /** Audio scheduled ahead of the audio clock plus audio held for later sentences, in seconds. */
  queuedSeconds(): number {
    return Math.max(0, this.nextTime - this.hooks.audioNow()) + this.heldSeconds();
  }

  /** Nothing playing, held or expected. */
  idle(): boolean {
    return this.sentences.size === 0;
  }

  /** The id being played (for tests and the UI), or null. */
  currentId(): number | null {
    return this.current?.id ?? null;
  }

  /** Ids waiting behind the current one, in play order. */
  waitingIds(): number[] {
    return this.waiting().map((s) => s.id);
  }

  heldSeconds(): number {
    let total = 0;
    for (const s of this.sentences.values()) total += s.heldSamples / s.sampleRate;
    return total;
  }

  private waiting(): Sentence[] {
    return [...this.sentences.values()].filter((s) => s !== this.current).sort((a, b) => a.id - b.id);
  }

  private schedule(s: Sentence, samples: Float32Array): void {
    const audioNow = this.hooks.audioNow();
    // after silence (nothing scheduled ahead) start a little later; otherwise straight after the last chunk
    const at = this.nextTime > audioNow ? this.nextTime : audioNow + LEAD_S;
    this.nextTime = at + samples.length / s.sampleRate;
    if (!s.playing) {
      s.playing = true;
      this.counts.started++;
      const waitedMs = this.hooks.nowMs() - (s.firstChunkAt ?? this.hooks.nowMs());
      this.hooks.onPlayStart?.(s.id, Math.max(0, Math.round(waitedMs + (at - audioNow) * 1000)));
    }
    this.hooks.play({ id: s.id, samples, sampleRate: s.sampleRate, at });
  }

  /** The current sentence is over; `complete` when its `audio_end` came (it counts as played if it had audio). */
  private finishCurrent(complete = true): void {
    const s = this.current;
    if (s) {
      this.sentences.delete(s.id);
      if (complete && s.playing) this.counts.finished++;
    }
    this.current = null;
    this.advance();
  }

  /**
   * Makes the lowest waiting id current and schedules what it holds, unless too much audio is already scheduled
   * ahead (then `tick` retries); repeats while that one has already ended.
   */
  private advance(): void {
    while (this.current === null) {
      const next = this.waiting()[0];
      if (!next || this.nextTime - this.hooks.audioNow() > MAX_AHEAD_S) return;
      this.current = next;
      // the wait for a missing audio_end runs from its turn, not from frames that arrived while it waited
      next.lastAt = this.hooks.nowMs();
      const held = next.held;
      next.held = [];
      next.heldSamples = 0;
      for (const samples of held) this.schedule(next, samples);
      if (next.ended) {
        this.sentences.delete(next.id);
        this.current = null;
        if (next.playing) this.counts.finished++;
      }
    }
  }

  private discard(s: Sentence, reason: DropReason): void {
    this.sentences.delete(s.id);
    this.counts.drop(reason);
    this.hooks.onDiscard?.(s.id);
  }
}

/** Little-endian 16-bit PCM to floats in [-1, 1). */
export function int16ToFloat32(pcm: DataView): Float32Array {
  const n = pcm.byteLength >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pcm.getInt16(i * 2, true) / 32768;
  return out;
}

/** A relay audio frame: 4-byte big-endian sentence id, then an even number (at least 2) of PCM bytes. */
export function parseAudioFrame(buf: ArrayBuffer): { id: number; pcm: DataView } | null {
  if (buf.byteLength < 6 || (buf.byteLength - 4) % 2 !== 0) return null;
  return { id: new DataView(buf).getUint32(0), pcm: new DataView(buf, 4) };
}
