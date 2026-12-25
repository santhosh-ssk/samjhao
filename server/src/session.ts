import type WebSocket from 'ws';
import type { Config } from './config.js';
import { ALL_LANGS, toTranslateCode } from './languages.js';
import { Segmenter, type Piece } from './segmenter.js';
import * as sarvam from './sarvam.js';
import type {
  StreamOptions,
  StreamResult,
  SttConnection,
  SttHandlers,
  SttParams,
  SynthesizeOptions,
  SynthesizeResult,
  TimerApi,
  TranslateResult,
} from './sarvam.js';
import { costInr, isoDay } from './usage.js';
import type { Limits } from './usage.js';

export interface SessionTimers {
  authTimeoutMs: number;
  meterIntervalMs: number;
  limitCheckIntervalMs: number;
  carryFlushMs: number;
  sttConnectTimeoutMs: number;
  /** Streamed speech: whole request, and without any byte. */
  ttsTotalTimeoutMs: number;
  ttsIdleTimeoutMs: number;
}

export const DEFAULT_TIMERS: SessionTimers = {
  authTimeoutMs: 5_000,
  meterIntervalMs: 30_000,
  limitCheckIntervalMs: 5_000,
  carryFlushMs: 2_500,
  sttConnectTimeoutMs: 10_000,
  ttsTotalTimeoutMs: 20_000,
  ttsIdleTimeoutMs: 8_000,
};

export type LogFn = (event: string, fields?: Record<string, string | number | boolean>) => void;

export interface SessionDeps {
  config: Config;
  limits: Limits;
  log: LogFn;
  timers?: Partial<SessionTimers>;
  now?: () => Date;
  openStt?: (params: SttParams, handlers: SttHandlers) => SttConnection;
  translate?: (
    text: string,
    source: string,
    target: string,
    onAttempt?: (chars: number) => void,
    onStatus?: (status: number) => void,
  ) => Promise<TranslateResult>;
  synthesize?: (
    text: string,
    languageCode: string,
    onAttempt?: (chars: number) => void,
    opts?: SynthesizeOptions,
  ) => Promise<SynthesizeResult>;
  synthesizeStream?: (text: string, languageCode: string, opts: StreamOptions) => Promise<StreamResult>;
  /** Timers of the streamed-speech timeouts (tests move this clock by hand). */
  ttsTimers?: TimerApi;
}

export interface SessionParams extends SttParams {
  /** The client asked for translated voice. */
  voice?: boolean;
  /** The persona the client asked for; absent means the default. */
  speaker?: string;
}

/** Per-sentence delays in ms on the relay's clock; the tts fields only when speech was requested. */
interface Timing {
  id: number;
  heardMs: number;
  translateMs: number;
  ttsFirstMs?: number;
  ttsTotalMs?: number;
  /** The pace the speech was requested at. */
  pace?: number;
  /** Length of the streamed speech forwarded; absent for whole clips (their length is not known). */
  audioMs?: number;
}

interface TtsJob {
  id: number;
  text: string;
  state: 'waiting' | 'inflight' | 'done';
  timing: Timing;
  msg?: Record<string, unknown>;
}

/** The player's counters a client reports (`client_stats`); logged at session end only, never acted on. */
export interface ClientStats {
  received: number;
  started: number;
  finished: number;
  dropped: number;
  queuedMs: number;
}

const MAX_TTS_INFLIGHT = 2;
const MAX_TTS_WAITING = 3;
/** Speech audio queued for the client but not yet written; beyond it the sentence is cut off as `tts_failed`. */
const MAX_CLIENT_AUDIO_BUFFER = 2_000_000;
/** Samples kept per stage for the session-end percentiles. */
const MAX_STAGE_SAMPLES = 2_000;
const MAX_FRAME_BYTES = 16_000;
/** Longest text message read from a client after auth (`client_stats`). */
const MAX_CLIENT_TEXT = 2_048;
const BYTES_PER_SECOND = 32_000;
const AUDIO_BURST_SECONDS = 3;
const MAX_STT_BUFFER_BYTES = 1_000_000;
const DEV_USER = /^[A-Za-z0-9_-]{1,40}$/;

export class Session {
  /** Resolves once the session has fully shut down and usage was written. */
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  private readonly timers: SessionTimers;
  private readonly now: () => Date;
  private readonly segmenter: Segmenter;
  private readonly openSttFn: NonNullable<SessionDeps['openStt']>;
  private readonly translateFn: NonNullable<SessionDeps['translate']>;
  private readonly synthesizeFn: NonNullable<SessionDeps['synthesize']>;
  private readonly synthesizeStreamFn: NonNullable<SessionDeps['synthesizeStream']>;
  /** Voice was requested and the model and target language allow it. */
  private readonly voiceOn: boolean;
  /** Voice is streamed (`audio_start`, binary frames, `audio_end`) rather than sent as whole clips. */
  private readonly voiceStream: boolean;
  private ttsJobs: TtsJob[] = [];
  private ttsInflight = 0;
  /** In-flight speech requests, aborted when the session ends. */
  private readonly ttsAborts = new Set<AbortController>();
  /** When the first word not yet in any sentence was heard. */
  private heardSince: number | undefined;
  private readonly stages = { heard: [] as number[], translate: [] as number[], ttsFirst: [] as number[], ttsTotal: [] as number[] };
  private skipped = 0;
  private ttsFailed = 0;
  private upstream429 = 0;
  /** Speech characters per second at pace 1.0, learned from this session's streamed audio. */
  private charsPerSec: number;
  private clientStats: ClientStats | undefined;
  /** Position of the persona in use in `TTS_SPEAKERS`. */
  private speakerIndex = 0;

  private userId = '';
  private stt: SttConnection | undefined;
  private sttOpen = false;
  private authed = false;
  private holdsSlot = false;
  private shuttingDown = false;
  private startedAt = 0;
  private usageClosed = false;
  private readyAt = 0;
  private quotaEndBytes = Infinity;

  private authTimer: NodeJS.Timeout | undefined;
  private meterTimer: NodeJS.Timeout | undefined;
  private limitTimer: NodeJS.Timeout | undefined;
  private carryTimer: NodeJS.Timeout | undefined;
  private connectTimer: NodeJS.Timeout | undefined;

  private forwardedBytes = 0;
  private droppedFrames = 0;
  private translatedChars = 0;
  private writtenSeconds = 0;
  private writtenChars = 0;
  private ttsChars = 0;
  private writtenTtsChars = 0;
  private sessionInr = 0;
  private lang = '';
  private nextId = 0;
  private outChain: Promise<void> = Promise.resolve();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly ws: WebSocket,
    private readonly params: SessionParams,
    private readonly deps: SessionDeps,
  ) {
    this.done = new Promise((r) => (this.resolveDone = r));
    this.timers = { ...DEFAULT_TIMERS, ...deps.timers };
    this.now = deps.now ?? (() => new Date());
    this.segmenter = new Segmenter({
      clauseMinChars: deps.config.segmentClauseMinChars,
      maxWaitMs: deps.config.segmentMaxWaitMs,
      now: () => this.nowMs(),
    });
    this.charsPerSec = deps.config.ttsCharsPerSec;
    this.openSttFn = deps.openStt ?? ((p, h) => sarvam.openStt(deps.config, p, h));
    this.translateFn = deps.translate ?? ((t, s, g, a, st) => sarvam.translate(deps.config, t, s, g, a, st));
    this.synthesizeFn = deps.synthesize ?? ((t, l, a, o) => sarvam.synthesize(deps.config, t, l, a, o));
    this.synthesizeStreamFn = deps.synthesizeStream ?? ((t, l, o) => sarvam.synthesizeStream(deps.config, t, l, o));
    this.voiceOn =
      params.voice === true && deps.config.ttsModel !== '' && deps.config.ttsLangs.has(toTranslateCode(params.target));
    this.voiceStream = this.voiceOn && deps.config.ttsStreaming;
    this.lang = params.source;
    this.speakerIndex = Math.max(0, deps.config.ttsSpeakers.findIndex((s) => s.id === this.speakerId()));

    ws.on('message', (data, isBinary) => this.onClientMessage(data as Buffer, isBinary));
    ws.on('close', () => void this.shutdown());
    ws.on('error', () => void this.shutdown());

    if (!ALL_LANGS.has(params.target)) {
      void this.shutdown('bad_target');
      return;
    }
    if (params.speaker !== undefined && !deps.config.ttsSpeakers.some((s) => s.id === params.speaker)) {
      void this.shutdown('bad_speaker');
      return;
    }
    if (params.source !== 'auto' && !ALL_LANGS.has(params.source) && params.source !== 'or-IN') {
      void this.shutdown('bad_source');
      return;
    }
    this.authTimer = setTimeout(() => void this.shutdown('auth_timeout'), this.timers.authTimeoutMs);
  }

  /** The persona used for every synthesis of this session: the client's choice, else the default. */
  private speakerId(): string {
    return this.params.speaker ?? this.deps.config.ttsSpeaker;
  }

  /** Closes the session cleanly (usage is written). */
  close(): Promise<void> {
    void this.shutdown();
    return this.done;
  }

  private onClientMessage(data: Buffer, isBinary: boolean): void {
    // the player's counters are kept for the session_end line, even while that is being written
    if (this.authed && !isBinary) return this.onClientText(data);
    if (this.shuttingDown) return;
    if (!this.authed) {
      if (this.authTimer === undefined) return; // auth already in progress
      if (isBinary) return void this.shutdown('bad_auth');
      void this.handleAuth(data.toString());
      return;
    }
    this.onAudio(data);
  }

  /** Text after auth: only `client_stats` is read; anything else, or a malformed one, is ignored. */
  private onClientText(data: Buffer): void {
    if (data.length > MAX_CLIENT_TEXT) return;
    let msg: unknown;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    const stats = parseClientStats(msg);
    if (stats) this.clientStats = stats;
  }

  private onAudio(frame: Buffer): void {
    if (!this.sttOpen || !this.stt) return;
    if (frame.length === 0) return;
    if (frame.length > MAX_FRAME_BYTES) {
      this.droppedFrames++;
      return;
    }
    const elapsed = (this.now().getTime() - this.readyAt) / 1000;
    if (this.forwardedBytes + frame.length > (elapsed + AUDIO_BURST_SECONDS) * BYTES_PER_SECOND) {
      this.droppedFrames++;
      return;
    }
    if (this.forwardedBytes + frame.length > this.quotaEndBytes) {
      void this.shutdown('quota');
      return;
    }
    if (this.stt.bufferedAmount() > MAX_STT_BUFFER_BYTES) {
      void this.shutdown('stt_unavailable');
      return;
    }
    this.forwardedBytes += frame.length;
    this.stt.send(frame);
  }

  private async handleAuth(raw: string): Promise<void> {
    clearTimeout(this.authTimer);
    this.authTimer = undefined;
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return void this.shutdown('bad_auth');
    }
    if (typeof msg !== 'object' || msg === null || (msg as { type?: unknown }).type !== 'auth') {
      return void this.shutdown('bad_auth');
    }
    if (!this.deps.config.authDisabled) return void this.shutdown('auth_unavailable');
    const devUser = (msg as { devUser?: unknown }).devUser ?? 'anonymous';
    if (typeof devUser !== 'string' || !DEV_USER.test(devUser)) return void this.shutdown('bad_auth');
    this.userId = `dev:${devUser}`;
    this.authed = true;

    let check;
    try {
      check = await this.deps.limits.checkStart(this.userId);
    } catch {
      return void this.shutdown('internal');
    }
    if (!check.ok) return void this.shutdown(check.code);
    this.holdsSlot = true;
    if (this.shuttingDown) {
      this.releaseSlot();
      return;
    }
    const remainingSeconds = check.remainingSeconds;
    this.connectTimer = setTimeout(
      () => void this.shutdown('stt_unavailable'),
      this.timers.sttConnectTimeoutMs,
    );
    this.stt = this.openSttFn({ target: this.params.target, source: this.params.source }, {
      onOpen: () => {
        clearTimeout(this.connectTimer);
        if (this.shuttingDown) return;
        this.sttOpen = true;
        this.startedAt = this.now().getTime();
        this.readyAt = this.startedAt;
        this.quotaEndBytes = this.forwardedBytes + remainingSeconds * BYTES_PER_SECOND;
        this.startTimers();
        this.send({
          type: 'ready',
          userId: this.userId,
          remainingSeconds,
          voice: this.voiceOn,
          voiceStream: this.voiceStream,
          ...(this.voiceOn
            ? { voices: this.deps.config.ttsSpeakers.map(({ id, label }) => ({ id, label })), voiceId: this.speakerId() }
            : {}),
        });
        this.deps.log('session_start', {
          user: this.userId,
          target: this.params.target,
          ...(this.voiceOn ? { speakerIndex: this.speakerIndex } : {}),
        });
      },
      onPartial: (idx, text, lang) => this.onPartial(idx, text, lang),
      onFinal: (idx, text, lang) => this.onFinal(idx, text, lang),
      onSpeechEnd: () => {},
      onError: (code, fatal) => {
        this.deps.log('stt_error', {
          user: this.userId,
          code: /^[a-z_.]{1,40}$/.test(code) ? code : 'unknown',
          fatal,
        });
        if (fatal) void this.shutdown('stt_unavailable');
      },
      onClose: () => void this.shutdown(),
    });
  }

  private startTimers(): void {
    this.meterTimer = setInterval(() => void this.meterTick(), this.timers.meterIntervalMs);
    this.limitTimer = setInterval(() => void this.limitTick(), this.timers.limitCheckIntervalMs);
  }

  private currentSeconds(): number {
    return this.forwardedBytes / BYTES_PER_SECOND;
  }

  private async limitTick(): Promise<void> {
    if (this.shuttingDown) return;
    // words pending too long are cut even when no new partial comes
    this.cut(() => this.segmenter.tickPieces());
    this.updateCarryTimer();
    const elapsed = (this.now().getTime() - this.startedAt) / 1000;
    if (elapsed >= this.deps.config.maxSessionMinutes * 60) {
      return void this.shutdown('session_limit');
    }
    try {
      const forwardedNow = this.forwardedBytes;
      const unwritten = this.currentSeconds() - this.writtenSeconds;
      const remaining = (await this.deps.limits.remainingSeconds(this.userId)) - unwritten;
      this.quotaEndBytes = forwardedNow + remaining * BYTES_PER_SECOND;
      if (remaining <= 0) void this.shutdown('quota');
    } catch {
      /* transient store failure: re-check on the next tick */
    }
  }

  private async meterTick(): Promise<void> {
    if (this.shuttingDown) return;
    await this.writeUsage(true);
    if (this.shuttingDown) return;
    try {
      const budget = await this.deps.limits.checkBudgets();
      if (!budget.ok) void this.shutdown(budget.code);
    } catch {
      /* re-check at the next write */
    }
  }

  /** Writes usage since the last write; serialised so every delta is added once. */
  private writeUsage(notify: boolean): Promise<void> {
    const seconds = this.currentSeconds();
    const chars = this.translatedChars;
    const speechChars = this.ttsChars;
    const delta = {
      sttSeconds: seconds - this.writtenSeconds,
      translateChars: chars - this.writtenChars,
      ttsChars: speechChars - this.writtenTtsChars,
      inr: 0,
    };
    delta.inr = costInr(delta.sttSeconds, delta.translateChars, delta.ttsChars, this.deps.config);
    this.writtenSeconds = seconds;
    this.writtenChars = chars;
    this.writtenTtsChars = speechChars;
    this.sessionInr += delta.inr;
    const day = isoDay(this.now());
    this.writeChain = this.writeChain.then(async () => {
      try {
        await this.deps.limits.store.add(this.userId, day, delta);
        if (!notify) return;
        const used = (await this.deps.limits.store.getUser(this.userId)).sttSeconds;
        const remainingSeconds = Math.max(0, this.deps.config.userFreeMinutes * 60 - used);
        this.send({ type: 'usage', usedSeconds: used, remainingSeconds, sessionInr: round(this.sessionInr) });
        this.deps.log('usage', {
          user: this.userId,
          target: this.params.target,
          seconds: round(this.currentSeconds()),
          ttsChars: this.ttsChars,
          inr: round(this.sessionInr),
        });
      } catch {
        this.deps.log('usage_write_failed', { user: this.userId });
      }
    });
    return this.writeChain;
  }

  private onPartial(idx: number, text: string, lang: string): void {
    if (this.shuttingDown) return;
    this.lang = lang;
    this.send({ type: 'partial', text, lang });
    this.cut(() => this.segmenter.partialPieces(idx, text));
    this.updateCarryTimer();
  }

  private onFinal(idx: number, text: string, lang: string): void {
    if (this.shuttingDown) return;
    this.lang = lang;
    this.cut(() => this.segmenter.finalPieces(idx, text));
    this.updateCarryTimer();
  }

  /** Runs the segmenter and emits what it cut, with `heardMs`: first heard word of the sentence until the cut. */
  private cut(segment: () => Piece[]): void {
    const t = this.nowMs();
    this.heardSince ??= t;
    const sentences = segment();
    const heardMs = Math.max(0, t - this.heardSince);
    if (!this.segmenter.hasPending()) this.heardSince = undefined;
    else if (sentences.length > 0) this.heardSince = t; // the words after the cut were heard by now at the latest
    this.emit(sentences, heardMs);
  }

  private nowMs(): number {
    return this.now().getTime();
  }

  /** The carried fragment has its own clock: new speech never restarts a running timer. */
  private updateCarryTimer(): void {
    if (!this.segmenter.hasCarry()) {
      clearTimeout(this.carryTimer);
      this.carryTimer = undefined;
      return;
    }
    if (this.carryTimer !== undefined) return;
    this.carryTimer = setTimeout(() => {
      this.carryTimer = undefined;
      if (!this.shuttingDown) this.cut(() => this.segmenter.flushPieces());
    }, this.timers.carryFlushMs);
  }

  /** Starts translating each sentence now; sends finals strictly in emission order. */
  private emit(pieces: Piece[], heardMs: number): void {
    for (const { text, part } of pieces) {
      const id = this.nextId++;
      const lang = this.lang;
      const target = this.params.target;
      const pending = this.translateSentence(text, lang, target);
      this.outChain = this.outChain.then(async () => {
        const r = await pending;
        this.send({
          type: 'final',
          id,
          part,
          source: { text, lang },
          translated: r.text === null ? null : { text: r.text, lang: target },
          translateMs: r.ms,
          ...(r.failed ? { error: 'translate_failed' } : {}),
        });
        // speech is made from the text shown in the target language: the translation, or the source for en-IN
        const shown = r.text ?? (target === 'en-IN' && !r.failed ? text : null);
        const timing: Timing = { id, heardMs, translateMs: r.ms };
        // a sentence with speech gets its timing after the speech; one without, after its final
        if (shown === null || !this.queueSpeech(id, shown, timing)) {
          // a streaming player learns at once that this id gets no speech, so nothing waits for it
          if (this.voiceStream) this.send({ type: 'audio_end', id, error: 'none' });
          this.sendTiming(timing);
        }
      });
    }
  }

  /** True when the sentence was queued for speech. */
  private queueSpeech(id: number, text: string, timing: Timing): boolean {
    if (!this.voiceOn || this.shuttingDown || text.trim() === '') return false;
    this.ttsJobs.push({ id, text, state: 'waiting', timing });
    this.pumpSpeech();
    // staying live matters more than completeness: drop the oldest waiting sentence beyond the backlog
    const waiting = this.ttsJobs.filter((j) => j.state === 'waiting');
    while (waiting.length > MAX_TTS_WAITING) {
      const oldest = waiting.shift()!;
      oldest.state = 'done';
      this.skipped++;
      if (this.voiceStream) {
        this.send({ type: 'audio_end', id: oldest.id, error: 'skipped' });
        this.sendTiming(oldest.timing);
      } else {
        oldest.msg = { type: 'audio', id: oldest.id, error: 'skipped' };
      }
    }
    this.flushSpeech();
    return true;
  }

  private pumpSpeech(): void {
    if (this.shuttingDown) return;
    for (const job of this.ttsJobs) {
      if (this.ttsInflight >= MAX_TTS_INFLIGHT) return;
      if (job.state !== 'waiting') continue;
      job.state = 'inflight';
      this.ttsInflight++;
      // the pace fits the speech to the speaker's time, then follows the backlog left behind when it is sent
      const cfg = this.deps.config;
      const pace = speechPace({
        base: cfg.ttsPace,
        max: cfg.ttsPaceMax,
        chars: this.ttsText(job).length,
        sourceMs: job.timing.heardMs,
        charsPerSec: this.charsPerSec,
        waiting: this.ttsJobs.filter((j) => j.state === 'waiting').length,
      });
      job.timing = { ...job.timing, pace };
      void (this.voiceStream ? this.runStream(job, pace) : this.runClip(job, pace));
    }
  }

  /** The text a speech request is made of (cut to the model's limit, as the request itself does). */
  private ttsText(job: TtsJob): string {
    return sarvam.cutAtWhitespace(job.text, this.deps.config.ttsMaxChars);
  }

  /** Round 1: one whole clip per sentence, sent as one `audio` message in id order. */
  private async runClip(job: TtsJob, pace: number): Promise<void> {
    const code = toTranslateCode(this.params.target);
    const ctl = new AbortController();
    this.ttsAborts.add(ctl);
    const sentAt = this.nowMs();
    try {
      // metered when sent (each attempt), as for translation
      const r = await this.synthesizeFn(job.text, code, (chars) => this.meterTtsChars(chars), {
        pace,
        speaker: this.speakerId(),
        signal: ctl.signal,
        onStatus: (s) => this.countStatus(s),
      });
      job.msg = { type: 'audio', id: job.id, mime: sarvam.ttsMime(this.deps.config), data: r.audio };
    } catch {
      if (this.shuttingDown) return;
      this.ttsFailed++;
      this.deps.log('tts_failed', { user: this.userId, target: this.params.target });
      job.msg = { type: 'audio', id: job.id, error: 'tts_failed' };
    } finally {
      this.ttsAborts.delete(ctl);
    }
    if (this.shuttingDown) return;
    const ms = Math.max(0, this.nowMs() - sentAt);
    job.timing = { ...job.timing, ttsFirstMs: ms, ttsTotalMs: ms }; // a whole clip arrives at once
    job.state = 'done';
    this.ttsInflight--;
    this.flushSpeech();
    this.pumpSpeech();
  }

  /** Streamed: `audio_start`, binary frames as the audio arrives, then `audio_end`; sentences may interleave. */
  private async runStream(job: TtsJob, pace: number): Promise<void> {
    const code = toTranslateCode(this.params.target);
    const id = job.id;
    const ctl = new AbortController();
    this.ttsAborts.add(ctl);
    const sentAt = this.nowMs();
    let firstAt: number | undefined;
    let odd: number | undefined; // a trailing odd byte, carried to this sentence's next frame
    let failed = false;
    let cutOff = false;
    let pcmBytes = 0;
    this.send({ type: 'audio_start', id, sampleRate: this.deps.config.ttsStreamSampleRate });
    try {
      await this.synthesizeStreamFn(job.text, code, {
        pace,
        speaker: this.speakerId(),
        signal: ctl.signal,
        // metered when sent (each attempt, fallback included)
        onAttempt: (chars) => this.meterTtsChars(chars),
        onStatus: (s) => this.countStatus(s),
        onAudio: (pcm) => {
          firstAt ??= this.nowMs();
          if (cutOff) return;
          // a client that does not keep up has the sentence cut off
          if (this.ws.bufferedAmount > MAX_CLIENT_AUDIO_BUFFER) {
            cutOff = true;
            ctl.abort();
            return;
          }
          pcmBytes += pcm.length;
          odd = this.sendPcm(id, pcm, odd);
        },
        totalTimeoutMs: this.timers.ttsTotalTimeoutMs,
        idleTimeoutMs: this.timers.ttsIdleTimeoutMs,
        ...(this.deps.ttsTimers ? { timers: this.deps.ttsTimers } : {}),
      });
    } catch {
      failed = true;
    } finally {
      this.ttsAborts.delete(ctl);
    }
    if (this.shuttingDown) return;
    failed ||= cutOff; // the whole-clip fallback delivers in one piece, so its cut does not throw
    if (failed) {
      this.ttsFailed++;
      this.deps.log('tts_failed', { user: this.userId, target: this.params.target });
    }
    this.send(failed ? { type: 'audio_end', id, error: 'tts_failed' } : { type: 'audio_end', id });
    const rate = this.deps.config.ttsStreamSampleRate;
    // only a complete synthesis shows how long the text really takes to say
    if (!failed) this.charsPerSec = learnCharsPerSec(this.charsPerSec, this.ttsText(job).length, pcmBytes, rate, pace);
    const end = this.nowMs();
    this.sendTiming({
      ...job.timing,
      audioMs: Math.round((Math.floor(pcmBytes / 2) / rate) * 1000),
      ...(firstAt === undefined ? {} : { ttsFirstMs: Math.max(0, firstAt - sentAt) }),
      ttsTotalMs: Math.max(0, end - sentAt),
    });
    job.state = 'done';
    this.ttsInflight--;
    this.flushSpeech();
    this.pumpSpeech();
  }

  /**
   * Sends PCM as one binary frame: 4-byte big-endian sentence id, then an even number of bytes. Returns the odd
   * trailing byte, if any, for the next frame.
   */
  private sendPcm(id: number, pcm: Uint8Array, odd: number | undefined): number | undefined {
    if (pcm.length === 0) return odd;
    const len = pcm.length + (odd === undefined ? 0 : 1);
    const even = len & ~1;
    const next = even < len ? pcm[pcm.length - 1] : undefined;
    if (even === 0 || this.ws.readyState !== this.ws.OPEN) return next;
    const frame = Buffer.allocUnsafe(4 + even);
    frame.writeUInt32BE(id, 0);
    if (odd === undefined) frame.set(pcm.subarray(0, even), 4);
    else {
      frame[4] = odd;
      frame.set(pcm.subarray(0, even - 1), 5);
    }
    this.ws.send(frame, { binary: true });
    return next;
  }

  /** Sends finished audio strictly in id order (whole clips); streamed sentences need no ordering here. */
  private flushSpeech(): void {
    if (this.voiceStream) {
      this.ttsJobs = this.ttsJobs.filter((j) => j.state !== 'done');
      return;
    }
    while (this.ttsJobs[0]?.state === 'done') {
      const job = this.ttsJobs.shift()!;
      if (!job.msg) continue;
      this.send(job.msg);
      this.sendTiming(job.timing);
    }
  }

  private sendTiming(t: Timing): void {
    const keep = (list: number[], v: number | undefined): void => {
      if (v === undefined) return;
      list.push(v);
      if (list.length > MAX_STAGE_SAMPLES) list.shift();
    };
    keep(this.stages.heard, t.heardMs);
    keep(this.stages.translate, t.translateMs);
    keep(this.stages.ttsFirst, t.ttsFirstMs);
    keep(this.stages.ttsTotal, t.ttsTotalMs);
    this.send({ type: 'timing', ...t });
  }

  private countStatus(status: number): void {
    if (status === 429) this.upstream429++;
  }

  private meterTtsChars(chars: number): void {
    this.ttsChars += chars;
    if (this.usageClosed) void this.writeUsage(false);
  }

  private async translateSentence(
    text: string,
    lang: string,
    target: string,
  ): Promise<{ text: string | null; ms: number; failed: boolean }> {
    if (target === 'en-IN' || toTranslateCode(target) === toTranslateCode(lang)) return { text: null, ms: 0, failed: false };
    const t0 = this.nowMs();
    try {
      // metered when sent (each attempt), so in-flight and retried calls count even if the client leaves
      const r = await this.translateFn(
        text,
        lang,
        target,
        (chars) => this.meterChars(chars),
        (s) => this.countStatus(s),
      );
      return { text: r.text, ms: Math.max(0, this.nowMs() - t0), failed: false };
    } catch {
      this.deps.log('translate_failed', { user: this.userId, target });
      return { text: null, ms: Math.max(0, this.nowMs() - t0), failed: true };
    }
  }

  private meterChars(chars: number): void {
    this.translatedChars += chars;
    if (this.usageClosed) void this.writeUsage(false);
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private releaseSlot(): void {
    if (!this.holdsSlot) return;
    this.holdsSlot = false;
    this.deps.limits.release();
  }

  private async shutdown(errorCode?: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    clearTimeout(this.authTimer);
    clearTimeout(this.carryTimer);
    clearTimeout(this.connectTimer);
    clearInterval(this.meterTimer);
    clearInterval(this.limitTimer);
    this.stt?.close();
    this.sttOpen = false;
    this.ttsJobs = []; // sentences still waiting for speech are abandoned; requests already sent are metered
    for (const ctl of this.ttsAborts) ctl.abort();
    this.ttsAborts.clear();
    try {
      if (errorCode) this.send({ type: 'error', code: errorCode, message: errorCode });
      if (this.startedAt > 0) {
        // shuttingDown only blocks new input; the last sentence is still translated if the client is open.
        if (this.ws.readyState === this.ws.OPEN) {
          this.cut(() => this.segmenter.flushPieces());
          await this.outChain; // client gone: nobody to send to, so do not wait on translations
        }
        const finalWrite = this.writeUsage(true);
        this.usageClosed = true; // a retry sent after this point writes its own delta
        await finalWrite;
        this.deps.log('session_end', {
          user: this.userId,
          target: this.params.target,
          seconds: round(this.currentSeconds()),
          ttsChars: this.ttsChars,
          inr: round(this.sessionInr),
          droppedFrames: this.droppedFrames,
          ...percentiles('heard', this.stages.heard),
          ...percentiles('translate', this.stages.translate),
          ...percentiles('ttsFirst', this.stages.ttsFirst),
          ...percentiles('ttsTotal', this.stages.ttsTotal),
          skipped: this.skipped,
          ttsFailed: this.ttsFailed,
          upstream429: this.upstream429,
          ...(this.clientStats
            ? {
                clientReceived: this.clientStats.received,
                clientStarted: this.clientStats.started,
                clientFinished: this.clientStats.finished,
                clientDropped: this.clientStats.dropped,
                clientQueuedMs: this.clientStats.queuedMs,
              }
            : {}),
          reason: errorCode ?? 'closed',
        });
      }
    } finally {
      this.releaseSlot();
      if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
        this.ws.close(1000);
      }
      this.resolveDone();
    }
  }
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Faster speech instead of pitch-shifted playback: `base` (`TTS_PACE`) with nothing waiting, ×1.1 with one sentence
 * waiting, ×1.2 with two or more, at most 2.0.
 */
export function paceFor(base: number, waiting: number): number {
  const factor = waiting <= 0 ? 1 : waiting === 1 ? 1.1 : 1.2;
  return Math.min(2, Math.round(base * factor * 100) / 100);
}

/** Shortest speaker time a piece's voice is fitted to, so a piece cut quickly is not rushed. */
const MIN_SOURCE_MS = 1_500;
/** Weight of the newest sample in the learned characters per second, and the range it is kept in. */
const CPS_WEIGHT = 0.3;
const MIN_CPS = 5;
const MAX_CPS = 40;

/**
 * Fits the voice to the speaker's time: the estimated length (`chars / charsPerSec`) over the time the piece took to
 * say (at least 1.5 s), kept within `base`-`max`; then the backlog factor of `paceFor` on top, still at most `max`.
 */
export function speechPace(o: {
  base: number;
  max: number;
  chars: number;
  sourceMs: number;
  charsPerSec: number;
  waiting: number;
}): number {
  const estimateMs = (o.chars / o.charsPerSec) * 1000;
  const fit = Math.min(o.max, Math.max(o.base, estimateMs / Math.max(o.sourceMs, MIN_SOURCE_MS)));
  return Math.min(o.max, paceFor(fit, o.waiting));
}

/**
 * Moving average (weight 0.3) of characters per second at pace 1.0 after a finished synthesis of `chars` characters:
 * 16-bit mono PCM bytes at `sampleRate`, made at `pace`. Kept within 5-40; no audio leaves it unchanged.
 */
export function learnCharsPerSec(cps: number, chars: number, pcmBytes: number, sampleRate: number, pace: number): number {
  const seconds = Math.floor(pcmBytes / 2) / sampleRate;
  if (seconds <= 0 || chars <= 0 || pace <= 0) return cps;
  const sample = chars / (seconds * pace);
  return Math.min(MAX_CPS, Math.max(MIN_CPS, (1 - CPS_WEIGHT) * cps + CPS_WEIGHT * sample));
}

const MAX_STAT = 1e9;

/** A client's `client_stats`: five finite, non-negative numbers under `voice`; anything else gives null. */
export function parseClientStats(msg: unknown): ClientStats | null {
  if (typeof msg !== 'object' || msg === null || (msg as { type?: unknown }).type !== 'client_stats') return null;
  const v = (msg as { voice?: unknown }).voice;
  if (typeof v !== 'object' || v === null) return null;
  const out: Partial<ClientStats> = {};
  for (const k of ['received', 'started', 'finished', 'dropped', 'queuedMs'] as const) {
    const n = (v as Record<string, unknown>)[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_STAT) return null;
    out[k] = Math.round(n);
  }
  return out as ClientStats;
}

/** Nearest-rank p50 and p95 in ms, as `<name>P50Ms` and `<name>P95Ms`; nothing when there are no samples. */
export function percentiles(name: string, samples: readonly number[]): Record<string, number> {
  if (samples.length === 0) return {};
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
  return { [`${name}P50Ms`]: Math.round(at(0.5)), [`${name}P95Ms`]: Math.round(at(0.95)) };
}
