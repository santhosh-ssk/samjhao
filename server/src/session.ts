import type WebSocket from 'ws';
import type { Config } from './config.js';
import { ALL_LANGS, toTranslateCode } from './languages.js';
import { Segmenter } from './segmenter.js';
import * as sarvam from './sarvam.js';
import type { SttConnection, SttHandlers, SttParams, SynthesizeResult, TranslateResult } from './sarvam.js';
import { costInr, isoDay } from './usage.js';
import type { Limits } from './usage.js';

export interface SessionTimers {
  authTimeoutMs: number;
  meterIntervalMs: number;
  limitCheckIntervalMs: number;
  carryFlushMs: number;
  sttConnectTimeoutMs: number;
}

export const DEFAULT_TIMERS: SessionTimers = {
  authTimeoutMs: 5_000,
  meterIntervalMs: 30_000,
  limitCheckIntervalMs: 5_000,
  carryFlushMs: 2_500,
  sttConnectTimeoutMs: 10_000,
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
  ) => Promise<TranslateResult>;
  synthesize?: (
    text: string,
    languageCode: string,
    onAttempt?: (chars: number) => void,
  ) => Promise<SynthesizeResult>;
}

export interface SessionParams extends SttParams {
  /** The client asked for translated voice. */
  voice?: boolean;
}

interface TtsJob {
  id: number;
  text: string;
  state: 'waiting' | 'inflight' | 'done';
  msg?: Record<string, unknown>;
}

const MAX_TTS_INFLIGHT = 2;
const MAX_TTS_WAITING = 3;
const MAX_FRAME_BYTES = 16_000;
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
  private readonly segmenter = new Segmenter();
  private readonly openSttFn: NonNullable<SessionDeps['openStt']>;
  private readonly translateFn: NonNullable<SessionDeps['translate']>;
  private readonly synthesizeFn: NonNullable<SessionDeps['synthesize']>;
  /** Voice was requested and the model and target language allow it. */
  private readonly voiceOn: boolean;
  private ttsJobs: TtsJob[] = [];
  private ttsInflight = 0;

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
    this.openSttFn = deps.openStt ?? ((p, h) => sarvam.openStt(deps.config, p, h));
    this.translateFn = deps.translate ?? ((t, s, g, a) => sarvam.translate(deps.config, t, s, g, a));
    this.synthesizeFn = deps.synthesize ?? ((t, l, a) => sarvam.synthesize(deps.config, t, l, a));
    this.voiceOn =
      params.voice === true && deps.config.ttsModel !== '' && deps.config.ttsLangs.has(toTranslateCode(params.target));
    this.lang = params.source;

    ws.on('message', (data, isBinary) => this.onClientMessage(data as Buffer, isBinary));
    ws.on('close', () => void this.shutdown());
    ws.on('error', () => void this.shutdown());

    if (!ALL_LANGS.has(params.target)) {
      void this.shutdown('bad_target');
      return;
    }
    if (params.source !== 'auto' && !ALL_LANGS.has(params.source) && params.source !== 'or-IN') {
      void this.shutdown('bad_source');
      return;
    }
    this.authTimer = setTimeout(() => void this.shutdown('auth_timeout'), this.timers.authTimeoutMs);
  }

  /** Closes the session cleanly (usage is written). */
  close(): Promise<void> {
    void this.shutdown();
    return this.done;
  }

  private onClientMessage(data: Buffer, isBinary: boolean): void {
    if (this.shuttingDown) return;
    if (!this.authed) {
      if (this.authTimer === undefined) return; // auth already in progress
      if (isBinary) return void this.shutdown('bad_auth');
      void this.handleAuth(data.toString());
      return;
    }
    if (!isBinary) return;
    this.onAudio(data);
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
        this.send({ type: 'ready', userId: this.userId, remainingSeconds, voice: this.voiceOn });
        this.deps.log('session_start', { user: this.userId, target: this.params.target });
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
    this.emit(this.segmenter.onPartial(idx, text));
    this.updateCarryTimer();
  }

  private onFinal(idx: number, text: string, lang: string): void {
    if (this.shuttingDown) return;
    this.lang = lang;
    this.emit(this.segmenter.onFinal(idx, text));
    this.updateCarryTimer();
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
      if (!this.shuttingDown) this.emit(this.segmenter.flush());
    }, this.timers.carryFlushMs);
  }

  /** Starts translating each sentence now; sends finals strictly in emission order. */
  private emit(sentences: string[]): void {
    for (const text of sentences) {
      const id = this.nextId++;
      const lang = this.lang;
      const target = this.params.target;
      const pending = this.translateSentence(text, lang, target);
      this.outChain = this.outChain.then(async () => {
        const r = await pending;
        this.send({
          type: 'final',
          id,
          source: { text, lang },
          translated: r.text === null ? null : { text: r.text, lang: target },
          translateMs: r.ms,
          ...(r.failed ? { error: 'translate_failed' } : {}),
        });
        // speech is made from the text shown in the target language: the translation, or the source for en-IN
        const shown = r.text ?? (target === 'en-IN' && !r.failed ? text : null);
        if (shown !== null) this.queueSpeech(id, shown);
      });
    }
  }

  private queueSpeech(id: number, text: string): void {
    if (!this.voiceOn || this.shuttingDown || text.trim() === '') return;
    this.ttsJobs.push({ id, text, state: 'waiting' });
    this.pumpSpeech();
    // staying live matters more than completeness: drop the oldest waiting sentence beyond the backlog
    const waiting = this.ttsJobs.filter((j) => j.state === 'waiting');
    while (waiting.length > MAX_TTS_WAITING) {
      const oldest = waiting.shift()!;
      oldest.state = 'done';
      oldest.msg = { type: 'audio', id: oldest.id, error: 'skipped' };
    }
    this.flushSpeech();
  }

  private pumpSpeech(): void {
    if (this.shuttingDown) return;
    for (const job of this.ttsJobs) {
      if (this.ttsInflight >= MAX_TTS_INFLIGHT) return;
      if (job.state !== 'waiting') continue;
      job.state = 'inflight';
      this.ttsInflight++;
      void this.runSpeech(job);
    }
  }

  private async runSpeech(job: TtsJob): Promise<void> {
    const code = toTranslateCode(this.params.target);
    try {
      // metered when sent (each attempt), as for translation
      const r = await this.synthesizeFn(job.text, code, (chars) => this.meterTtsChars(chars));
      job.msg = { type: 'audio', id: job.id, mime: sarvam.ttsMime(this.deps.config), data: r.audio };
    } catch {
      this.deps.log('tts_failed', { user: this.userId, target: this.params.target });
      job.msg = { type: 'audio', id: job.id, error: 'tts_failed' };
    }
    job.state = 'done';
    this.ttsInflight--;
    this.flushSpeech();
    this.pumpSpeech();
  }

  /** Sends finished audio strictly in id order. */
  private flushSpeech(): void {
    while (this.ttsJobs[0]?.state === 'done') {
      const job = this.ttsJobs.shift()!;
      if (job.msg) this.send(job.msg);
    }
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
    const t0 = Date.now();
    try {
      // metered when sent (each attempt), so in-flight and retried calls count even if the client leaves
      const r = await this.translateFn(text, lang, target, (chars) => this.meterChars(chars));
      return { text: r.text, ms: Date.now() - t0, failed: false };
    } catch {
      this.deps.log('translate_failed', { user: this.userId, target });
      return { text: null, ms: Date.now() - t0, failed: true };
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
    try {
      if (errorCode) this.send({ type: 'error', code: errorCode, message: errorCode });
      if (this.startedAt > 0) {
        // shuttingDown only blocks new input; the last sentence is still translated if the client is open.
        if (this.ws.readyState === this.ws.OPEN) {
          this.emit(this.segmenter.flush());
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
