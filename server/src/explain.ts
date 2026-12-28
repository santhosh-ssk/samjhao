// WS /explain: a voice call that explains the paused video. Microphone audio goes to Sarvam speech-to-text (the relay
// only forwards what it hears; the client decides when to ask or stop), each question goes to the Sarvam chat model
// (streamed), and every line of the answer is sent as a `step` and spoken with the streamed speech call. Every Sarvam
// call is metered when it is sent. Logs carry counts and timings only.
import type WebSocket from 'ws';
import { parseAuth } from './auth.js';
import { ChatError, chatStream, type ChatMessage, type ChatOptions, type ChatUsage } from './chat.js';
import type { Config } from './config.js';
import { StepParser, type Step } from './explain-lines.js';
import { beginMessage, buildConversation, type CallContext, type ContextSentence, type Turn } from './explain-prompt.js';
import * as sarvam from './sarvam.js';
import type { StreamOptions, StreamResult, SttConnection, SttHandlers, SttParams, TimerApi } from './sarvam.js';
import { percentiles, type LogFn } from './session.js';
import { UsageWriter, type Limits } from './usage.js';

export interface ExplainTimers {
  authTimeoutMs: number;
  meterIntervalMs: number;
  limitCheckIntervalMs: number;
  sttConnectTimeoutMs: number;
  /** Chat: without the first byte of the answer, and in total. */
  chatFirstByteMs: number;
  chatTotalMs: number;
  /** Streamed speech: whole request, and without any byte. */
  ttsTotalTimeoutMs: number;
  ttsIdleTimeoutMs: number;
}

export const DEFAULT_EXPLAIN_TIMERS: ExplainTimers = {
  authTimeoutMs: 5_000,
  meterIntervalMs: 30_000,
  limitCheckIntervalMs: 5_000,
  sttConnectTimeoutMs: 10_000,
  chatFirstByteMs: 20_000,
  chatTotalMs: 45_000,
  ttsTotalTimeoutMs: 20_000,
  ttsIdleTimeoutMs: 8_000,
};

export type ChatFn = (
  messages: readonly ChatMessage[],
  opts: ChatOptions,
) => Promise<{ usage: ChatUsage | null; finishReason?: string | null }>;

export interface ExplainDeps {
  config: Config;
  limits: Limits;
  log: LogFn;
  timers?: Partial<ExplainTimers>;
  now?: () => Date;
  openStt?: (params: SttParams, handlers: SttHandlers) => SttConnection;
  chat?: ChatFn;
  synthesizeStream?: (text: string, languageCode: string, opts: StreamOptions) => Promise<StreamResult>;
  /** Timers of the chat and speech timeouts (tests move this clock by hand). */
  callTimers?: TimerApi;
}

export interface ExplainParams {
  /** The language the agent speaks. */
  lang: string;
  /** The persona the client asked for; absent means the default. */
  speaker?: string;
}

export type ClientMessage =
  | { type: 'context'; context: CallContext }
  | { type: 'begin' }
  | { type: 'ask'; text: string }
  | { type: 'stop' };

const BYTES_PER_SECOND = 32_000;
const AUDIO_BURST_SECONDS = 3;
const MAX_FRAME_BYTES = 16_000;
const MAX_STT_BUFFER_BYTES = 1_000_000;
/** Frames held while the speech-to-text socket opens. */
const MAX_PENDING_FRAMES = 10;
/** Speech-to-text sockets one call may open (it is opened on the first audio and again after a close). */
const MAX_STT_OPENS = 5;
/** Longest text message read from a client (a `context`); every other message must be under `MAX_SMALL_TEXT`. */
const MAX_CLIENT_TEXT = 60_000;
const MAX_SMALL_TEXT = 4_096;
export const MAX_ASK_CHARS = 500;
export const MAX_CONTEXT_SENTENCES = 200;
const MAX_VIDEO_SEC = 1_000_000;
const MAX_HEARD_CHARS = 1_000;
const MAX_SPEECH_INFLIGHT = 2;
const MAX_CLIENT_AUDIO_BUFFER = 2_000_000;
const MAX_STAGE_SAMPLES = 2_000;
const LIMIT_CODES: ReadonlySet<string> = new Set(['limit', 'quota', 'budget_daily', 'budget_total']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isSec = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_VIDEO_SEC;

/**
 * A client text message after auth, type-checked and capped; anything else is null (and ignored). A `context` keeps
 * its latest 200 sentences and then its latest sentences within `contextChars` characters in total.
 */
export function parseClientMessage(raw: string, contextChars: number): ClientMessage | null {
  if (raw.length > MAX_CLIENT_TEXT) return null;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(m)) return null;
  if (m.type !== 'context' && raw.length > MAX_SMALL_TEXT) return null;
  switch (m.type) {
    case 'begin':
      return { type: 'begin' };
    case 'stop':
      return { type: 'stop' };
    case 'ask': {
      if (typeof m.text !== 'string') return null;
      const text = m.text.trim();
      return text === '' || text.length > MAX_ASK_CHARS ? null : { type: 'ask', text };
    }
    case 'context': {
      if (m.videoSec !== undefined && m.videoSec !== null && !isSec(m.videoSec)) return null;
      if (!Array.isArray(m.sentences)) return null;
      const all: ContextSentence[] = [];
      for (const s of m.sentences as unknown[]) {
        if (!isObj(s) || typeof s.text !== 'string') continue;
        if (s.sec !== undefined && s.sec !== null && !isSec(s.sec)) continue;
        const text = s.text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (text !== '') all.push({ sec: isSec(s.sec) ? s.sec : null, text });
      }
      const kept: ContextSentence[] = [];
      let chars = 0;
      for (const s of all.slice(-MAX_CONTEXT_SENTENCES).reverse()) {
        if (chars + s.text.length > contextChars) {
          // the newest sentence alone over the cap is cut, so a long last sentence still gives context
          if (kept.length === 0) kept.push({ sec: s.sec, text: s.text.slice(-contextChars) });
          break;
        }
        chars += s.text.length;
        kept.push(s);
      }
      return { type: 'context', context: { videoSec: isSec(m.videoSec) ? m.videoSec : null, sentences: kept.reverse() } };
    }
    default:
      return null;
  }
}

interface SpeechJob {
  id: number;
  say: string;
}

interface TurnState {
  n: number;
  user: string;
  ctl: AbortController;
  /** `turn_start` was sent. */
  started: boolean;
  cancelled: boolean;
  finished: boolean;
  /** Twelve steps arrived: the chat request was aborted on purpose. */
  capped: boolean;
  chatDone: boolean;
  reason: 'done' | 'error';
  lines: string[];
  queue: SpeechJob[];
  inflight: number;
  speechAborts: Set<AbortController>;
  sentAt: number;
  steps: number;
  /** Metering of the current chat attempt: its input estimate and the output characters and tokens counted. */
  attemptIn: number;
  outChars: number;
  outTokens: number;
}

export class ExplainCall {
  /** Resolves once the call has fully shut down and usage was written. */
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  private readonly timers: ExplainTimers;
  private readonly now: () => Date;
  private readonly openSttFn: NonNullable<ExplainDeps['openStt']>;
  private readonly chatFn: ChatFn;
  private readonly synthesizeStreamFn: NonNullable<ExplainDeps['synthesizeStream']>;
  private readonly usage: UsageWriter;
  /** Speech can be made: `TTS_MODEL` is set and `lang` is in `TTS_LANGS`. */
  private readonly voiceOn: boolean;

  private userId = '';
  private authed = false;
  private ready = false;
  private holdsSlot = false;
  private shuttingDown = false;
  private usageClosed = false;
  private readyAt = 0;
  private quotaEndBytes = Infinity;

  private authTimer: NodeJS.Timeout | undefined;
  private meterTimer: NodeJS.Timeout | undefined;
  private limitTimer: NodeJS.Timeout | undefined;
  private connectTimer: NodeJS.Timeout | undefined;

  private stt: SttConnection | undefined;
  private sttOpen = false;
  private sttOpens = 0;
  /** `mic_unavailable` was sent: speech-to-text will not be opened again in this call. */
  private micUnavailableSent = false;
  private pendingFrames: Buffer[] = [];

  private forwardedBytes = 0;
  private droppedFrames = 0;
  private writtenSeconds = 0;
  private ttsChars = 0;
  private llmInTokens = 0;
  private llmOutTokens = 0;

  private context: CallContext | null = null;
  private history: Turn[] = [];
  private current: TurnState | null = null;
  private turnNo = 0;
  private turnsStarted = 0;
  private nextStepId = 0;
  private stepsSent = 0;
  private readonly firstStep: number[] = [];
  private chatErrors = 0;
  private ttsFailed = 0;
  private upstream429 = 0;
  private speakerIndex = 0;

  constructor(
    private readonly ws: WebSocket,
    private readonly params: ExplainParams,
    private readonly deps: ExplainDeps,
  ) {
    this.done = new Promise((r) => (this.resolveDone = r));
    const { config } = deps;
    this.timers = { ...DEFAULT_EXPLAIN_TIMERS, ...deps.timers };
    this.now = deps.now ?? (() => new Date());
    this.usage = new UsageWriter(deps.limits.store, config, this.now);
    this.openSttFn = deps.openStt ?? ((p, h) => sarvam.openStt(config, p, h));
    this.chatFn = deps.chat ?? ((m, o) => chatStream(config, m, o));
    this.synthesizeStreamFn = deps.synthesizeStream ?? ((t, l, o) => sarvam.synthesizeStream(config, t, l, o));
    this.voiceOn = config.ttsModel !== '' && config.ttsLangs.has(params.lang);
    this.speakerIndex = Math.max(0, config.ttsSpeakers.findIndex((s) => s.id === this.speakerId()));

    ws.on('message', (data, isBinary) => this.onClientMessage(data as Buffer, isBinary));
    ws.on('close', () => void this.shutdown());
    ws.on('error', () => void this.shutdown());

    if (config.explainModel === '') {
      void this.shutdown('explain_unavailable');
      return;
    }
    if (!config.ttsLangs.has(params.lang) && !config.translateLangs.has(params.lang)) {
      void this.shutdown('bad_lang');
      return;
    }
    if (params.speaker !== undefined && !config.ttsSpeakers.some((s) => s.id === params.speaker)) {
      void this.shutdown('bad_speaker');
      return;
    }
    this.authTimer = setTimeout(() => void this.shutdown('auth_timeout'), this.timers.authTimeoutMs);
  }

  /** Closes the call cleanly (usage is written). */
  close(): Promise<void> {
    void this.shutdown();
    return this.done;
  }

  private speakerId(): string {
    return this.params.speaker ?? this.deps.config.ttsSpeaker;
  }

  private nowMs(): number {
    return this.now().getTime();
  }

  // ---- client input ----

  private onClientMessage(data: Buffer, isBinary: boolean): void {
    if (this.shuttingDown) return;
    if (!this.authed) {
      if (this.authTimer === undefined) return; // auth already in progress
      if (isBinary) return void this.shutdown('bad_auth');
      void this.handleAuth(data.toString());
      return;
    }
    if (!this.ready) return;
    if (isBinary) return this.onAudio(data);
    if (data.length > MAX_CLIENT_TEXT) return;
    const msg = parseClientMessage(data.toString(), this.deps.config.explainContextChars);
    if (!msg) return;
    switch (msg.type) {
      case 'context':
        this.context = msg.context;
        return;
      case 'begin':
        return this.startTurn(beginMessage(this.context));
      case 'ask':
        return this.startTurn(msg.text);
      case 'stop':
        return this.interrupt();
    }
  }

  private async handleAuth(raw: string): Promise<void> {
    clearTimeout(this.authTimer);
    this.authTimer = undefined;
    const auth = parseAuth(raw, this.deps.config);
    if (!auth.ok) return void this.shutdown(auth.code);
    this.userId = auth.userId;
    this.authed = true;
    let check;
    try {
      check = await this.deps.limits.checkStart(this.userId);
    } catch {
      return void this.shutdown('internal');
    }
    if (!check.ok) return void this.shutdown(check.code);
    this.holdsSlot = true; // a call holds one concurrency slot
    if (this.shuttingDown) return this.releaseSlot();
    this.ready = true;
    this.readyAt = this.nowMs();
    this.quotaEndBytes = check.remainingSeconds * BYTES_PER_SECOND;
    this.meterTimer = setInterval(() => void this.meterTick(), this.timers.meterIntervalMs);
    this.limitTimer = setInterval(() => void this.limitTick(), this.timers.limitCheckIntervalMs);
    this.send({
      type: 'ready',
      userId: this.userId,
      remainingSeconds: check.remainingSeconds,
      voice: this.voiceOn,
      maxMinutes: this.deps.config.explainMaxMinutes,
    });
    this.deps.log('explain_start', {
      user: this.userId,
      lang: this.params.lang,
      voice: this.voiceOn,
      ...(this.voiceOn ? { speakerIndex: this.speakerIndex } : {}),
    });
  }

  // ---- microphone → speech-to-text → `heard` ----

  private onAudio(frame: Buffer): void {
    if (frame.length === 0) return;
    if (frame.length > MAX_FRAME_BYTES) {
      this.droppedFrames++;
      return;
    }
    const pending = this.pendingFrames.reduce((n, f) => n + f.length, 0);
    const elapsed = (this.nowMs() - this.readyAt) / 1000;
    if (this.forwardedBytes + pending + frame.length > (elapsed + AUDIO_BURST_SECONDS) * BYTES_PER_SECOND) {
      this.droppedFrames++;
      return;
    }
    this.ensureStt();
    if (!this.sttOpen) {
      if (!this.stt && this.sttOpens >= MAX_STT_OPENS) this.micUnavailable();
      if (!this.stt || this.pendingFrames.length >= MAX_PENDING_FRAMES) this.droppedFrames++;
      else this.pendingFrames.push(frame);
      return;
    }
    this.forward(frame);
  }

  /** Sends one frame upstream; metered as audio seconds when sent, like `/live`. */
  private forward(frame: Buffer): void {
    if (!this.stt || !this.sttOpen) return;
    if (this.forwardedBytes + frame.length > this.quotaEndBytes) return void this.shutdown('quota');
    if (this.stt.bufferedAmount() > MAX_STT_BUFFER_BYTES) {
      this.droppedFrames++;
      return;
    }
    this.forwardedBytes += frame.length;
    this.stt.send(frame);
  }

  private ensureStt(): void {
    if (this.stt || this.shuttingDown || this.sttOpens >= MAX_STT_OPENS) return;
    this.sttOpens++;
    // the handlers run only after `openSttFn` has returned (they are socket events)
    const drop = (): void => {
      if (this.stt !== conn) return;
      clearTimeout(this.connectTimer);
      this.stt = undefined;
      this.sttOpen = false;
      this.pendingFrames = [];
      conn.close();
    };
    const conn: SttConnection = this.openSttFn({ target: this.params.lang, source: 'auto' }, {
      onOpen: () => {
        if (this.stt !== conn || this.shuttingDown) return;
        clearTimeout(this.connectTimer);
        this.sttOpen = true;
        const frames = this.pendingFrames;
        this.pendingFrames = [];
        for (const f of frames) this.forward(f);
      },
      onPartial: (_idx, text) => this.heard(text, false),
      onFinal: (_idx, text) => this.heard(text, true),
      onSpeechEnd: () => {},
      onError: (code, fatal) => {
        this.deps.log('stt_error', { user: this.userId, code: /^[a-z_.]{1,40}$/.test(code) ? code : 'unknown', fatal });
        if (fatal) drop();
      },
      onClose: () => drop(),
    });
    this.stt = conn;
    this.connectTimer = setTimeout(drop, this.timers.sttConnectTimeoutMs);
  }

  /** The open cap is reached: the client is told once and switches to typed questions; the call goes on. */
  private micUnavailable(): void {
    if (this.micUnavailableSent) return;
    this.micUnavailableSent = true;
    this.send({ type: 'error', code: 'mic_unavailable' });
    this.deps.log('stt_unavailable', { user: this.userId, opens: this.sttOpens });
  }

  private heard(text: string, final: boolean): void {
    if (this.shuttingDown) return;
    const t = text.trim().slice(0, MAX_HEARD_CHARS);
    if (t === '') return;
    this.send({ type: 'heard', text: t, final });
  }

  // ---- turns ----

  private startTurn(user: string): void {
    if (this.current) this.interrupt();
    const elapsedMin = (this.nowMs() - this.readyAt) / 60_000;
    if (this.turnsStarted >= this.deps.config.explainMaxTurns || elapsedMin >= this.deps.config.explainMaxMinutes) {
      return void this.shutdown('limit');
    }
    const turn: TurnState = {
      // turns are numbered by the begin / ask messages received, so the client knows which request a turn answers
      n: ++this.turnNo,
      user,
      ctl: new AbortController(),
      started: false,
      cancelled: false,
      finished: false,
      capped: false,
      chatDone: false,
      reason: 'done',
      lines: [],
      queue: [],
      inflight: 0,
      speechAborts: new Set(),
      sentAt: 0,
      steps: 0,
      attemptIn: 0,
      outChars: 0,
      outTokens: 0,
    };
    this.current = turn;
    void this.runTurn(turn);
  }

  /** The allowance and budgets, with this call's usage so far written first. */
  private async turnRefusal(): Promise<string | null> {
    await this.writeUsage(false);
    const check = await this.deps.limits.checkBudgets(this.userId);
    return check.ok ? null : check.code;
  }

  private async runTurn(turn: TurnState): Promise<void> {
    let refusal: string | null;
    try {
      refusal = await this.turnRefusal();
    } catch {
      refusal = 'internal';
    }
    if (turn.cancelled || this.shuttingDown) return;
    if (refusal !== null) {
      this.send({ type: 'turn_end', turn: turn.n, reason: LIMIT_CODES.has(refusal) ? 'limit' : 'error' });
      this.current = null;
      return void this.shutdown(refusal);
    }
    this.turnsStarted++;
    turn.started = true;
    this.send({ type: 'turn_start', turn: turn.n });
    const messages = buildConversation(this.params.lang, this.context, this.history, turn.user);
    const parser = new StepParser();
    turn.sentAt = this.nowMs();
    /** The answer was cut at `max_tokens`: its unfinished last line is never spoken as plain text. */
    let truncated = false;
    try {
      const res = await this.chatFn(messages, {
        signal: turn.ctl.signal,
        onAttempt: (chars) => {
          // input metered when the request is sent, as an estimate; topped up from the usage chunk
          const est = Math.ceil(chars / 3);
          turn.attemptIn = est;
          turn.outChars = 0;
          turn.outTokens = 0;
          this.meterLlm(est, 0);
        },
        onReasoning: (chars) => this.meterOutput(turn, chars),
        onContent: (text) => {
          this.meterOutput(turn, text.length);
          if (turn.cancelled) return;
          for (const step of parser.push(text)) this.emitStep(turn, step);
          if (parser.full && !turn.capped) {
            turn.capped = true; // nothing after the 12th step is used: stop paying for it
            turn.ctl.abort();
          }
        },
        onUsage: (u) => {
          // only what goes above the estimate is added, never subtracted
          const extraIn = Math.max(0, u.promptTokens - turn.attemptIn);
          const extraOut = Math.max(0, u.completionTokens - turn.outTokens);
          turn.attemptIn += extraIn;
          turn.outTokens += extraOut;
          this.meterLlm(extraIn, extraOut);
        },
        onStatus: (s) => {
          if (s === 429) this.upstream429++;
        },
        timers: this.deps.callTimers,
        firstByteTimeoutMs: this.timers.chatFirstByteMs,
        totalTimeoutMs: this.timers.chatTotalMs,
      });
      truncated = res.finishReason === 'length';
    } catch (err) {
      if (turn.cancelled || this.shuttingDown) return;
      if (!turn.capped) {
        turn.reason = 'error';
        this.chatErrors++;
        const e = err instanceof ChatError ? err : new ChatError('network');
        this.deps.log('chat_failed', { user: this.userId, code: e.code, ...(e.status !== undefined ? { status: e.status } : {}) });
      }
    }
    if (turn.cancelled || this.shuttingDown) return;
    if (turn.reason === 'done') for (const step of parser.end(truncated)) this.emitStep(turn, step);
    turn.chatDone = true;
    this.maybeFinish(turn);
  }

  private meterOutput(turn: TurnState, chars: number): void {
    turn.outChars += chars;
    const tokens = Math.ceil(turn.outChars / 3);
    const add = tokens - turn.outTokens;
    if (add <= 0) return;
    turn.outTokens = tokens;
    this.meterLlm(0, add);
  }

  private meterLlm(inTokens: number, outTokens: number): void {
    this.llmInTokens += inTokens;
    this.llmOutTokens += outTokens;
    if (this.usageClosed) void this.writeUsage(false);
  }

  private emitStep(turn: TurnState, step: Step): void {
    if (turn.cancelled || this.shuttingDown) return;
    const id = ++this.nextStepId;
    if (turn.steps === 0) keep(this.firstStep, Math.max(0, this.nowMs() - turn.sentAt));
    turn.steps++;
    this.stepsSent++;
    turn.lines.push(JSON.stringify({ say: step.say, draw: step.draws }));
    const estMs = Math.round((step.say.length / this.deps.config.ttsCharsPerSec) * 1000);
    this.send({ type: 'step', turn: turn.n, id, say: step.say, draws: step.draws, estMs });
    if (this.voiceOn && step.say !== '') {
      turn.queue.push({ id, say: step.say });
      this.pumpSpeech(turn);
    }
  }

  private pumpSpeech(turn: TurnState): void {
    while (!turn.cancelled && !this.shuttingDown && turn.inflight < MAX_SPEECH_INFLIGHT && turn.queue.length > 0) {
      const job = turn.queue.shift() as SpeechJob;
      turn.inflight++;
      void this.speak(turn, job);
    }
  }

  /** `audio_start`, binary frames as the audio arrives, then `audio_end`; nothing once the turn is interrupted. */
  private async speak(turn: TurnState, job: SpeechJob): Promise<void> {
    const ctl = new AbortController();
    turn.speechAborts.add(ctl);
    let odd: number | undefined;
    let cutOff = false;
    let failed = false;
    this.send({ type: 'audio_start', id: job.id, sampleRate: this.deps.config.ttsStreamSampleRate });
    try {
      await this.synthesizeStreamFn(job.say, this.params.lang, {
        pace: this.deps.config.ttsPace,
        speaker: this.speakerId(),
        signal: ctl.signal,
        // metered when sent (each attempt, fallback included)
        onAttempt: (chars) => this.meterTts(chars),
        onStatus: (s) => {
          if (s === 429) this.upstream429++;
        },
        onAudio: (pcm) => {
          if (turn.cancelled || this.shuttingDown || cutOff) return;
          if (this.ws.bufferedAmount > MAX_CLIENT_AUDIO_BUFFER) {
            cutOff = true;
            ctl.abort();
            return;
          }
          odd = this.sendPcm(job.id, pcm, odd);
        },
        totalTimeoutMs: this.timers.ttsTotalTimeoutMs,
        idleTimeoutMs: this.timers.ttsIdleTimeoutMs,
        ...(this.deps.callTimers ? { timers: this.deps.callTimers } : {}),
      });
    } catch {
      failed = true;
    } finally {
      turn.speechAborts.delete(ctl);
    }
    if (turn.cancelled || this.shuttingDown) return;
    failed ||= cutOff;
    if (failed) {
      this.ttsFailed++;
      this.deps.log('tts_failed', { user: this.userId, lang: this.params.lang });
    }
    this.send(failed ? { type: 'audio_end', id: job.id, error: 'tts_failed' } : { type: 'audio_end', id: job.id });
    turn.inflight--;
    this.pumpSpeech(turn);
    this.maybeFinish(turn);
  }

  /** 4-byte big-endian step id, then an even number of PCM bytes; returns the odd trailing byte for the next frame. */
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

  private meterTts(chars: number): void {
    this.ttsChars += chars;
    if (this.usageClosed) void this.writeUsage(false);
  }

  /** The answer is complete once the chat ended and every speech request of the turn is over. */
  private maybeFinish(turn: TurnState): void {
    if (turn.finished || turn.cancelled || !turn.chatDone || turn.inflight > 0 || turn.queue.length > 0) return;
    turn.finished = true;
    if (this.current === turn) this.current = null;
    this.remember(turn);
    // an answer that ended without a single step gave the user nothing: it is reported as failed
    const reason = turn.reason === 'done' && turn.steps === 0 ? 'error' : turn.reason;
    this.send({ type: 'turn_end', turn: turn.n, reason });
    this.logTurn(turn, reason);
  }

  /** `stop`, or a new `begin` / `ask`: the chat and every speech request of the turn are aborted at once. */
  private interrupt(): void {
    const turn = this.current;
    if (!turn) return;
    this.current = null;
    this.cancel(turn);
    if (!turn.started) return;
    this.remember(turn);
    this.send({ type: 'turn_end', turn: turn.n, reason: 'interrupted' });
    this.logTurn(turn, 'interrupted');
  }

  private cancel(turn: TurnState): void {
    turn.cancelled = true;
    turn.queue = [];
    turn.ctl.abort();
    for (const c of turn.speechAborts) c.abort();
    turn.speechAborts.clear();
  }

  /** The turn goes into the conversation with the lines that were sent, so later answers know what is drawn. */
  private remember(turn: TurnState): void {
    this.history.push({ user: turn.user, assistant: turn.lines.join('\n') });
  }

  private logTurn(turn: TurnState, reason: string): void {
    this.deps.log('explain_turn', { user: this.userId, turn: turn.n, steps: turn.steps, reason });
  }

  // ---- limits and usage ----

  private async limitTick(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.nowMs() - this.readyAt >= this.deps.config.explainMaxMinutes * 60_000) return void this.shutdown('limit');
    try {
      const forwardedNow = this.forwardedBytes;
      const unwritten = this.forwardedBytes / BYTES_PER_SECOND - this.writtenSeconds;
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

  private writeUsage(notify: boolean): Promise<void> {
    this.writtenSeconds = this.forwardedBytes / BYTES_PER_SECOND;
    const totals = {
      sttSeconds: this.writtenSeconds,
      translateChars: 0,
      ttsChars: this.ttsChars,
      llmInTokens: this.llmInTokens,
      llmOutTokens: this.llmOutTokens,
    };
    const after = async (): Promise<void> => {
      if (!notify) return;
      const used = (await this.deps.limits.store.getUser(this.userId)).sttSeconds;
      const remainingSeconds = Math.max(0, this.deps.config.userFreeMinutes * 60 - used);
      this.send({ type: 'usage', usedSeconds: used, remainingSeconds, sessionInr: round(this.usage.inr) });
    };
    return this.usage.write(this.userId, totals, after, () => this.deps.log('usage_write_failed', { user: this.userId }));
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
    clearTimeout(this.connectTimer);
    clearInterval(this.meterTimer);
    clearInterval(this.limitTimer);
    this.stt?.close();
    this.stt = undefined;
    this.sttOpen = false;
    this.pendingFrames = [];
    const turn = this.current;
    this.current = null;
    try {
      if (turn) {
        this.cancel(turn);
        if (turn.started && errorCode) {
          const reason = LIMIT_CODES.has(errorCode) ? 'limit' : 'error';
          this.send({ type: 'turn_end', turn: turn.n, reason });
          this.logTurn(turn, reason);
        }
      }
      if (errorCode) this.send({ type: 'error', code: errorCode });
      if (this.readyAt > 0) {
        const finalWrite = this.writeUsage(true);
        this.usageClosed = true; // anything metered after this point writes its own delta
        await finalWrite;
        this.deps.log('explain_end', {
          user: this.userId,
          lang: this.params.lang,
          turns: this.turnsStarted,
          steps: this.stepsSent,
          seconds: round(this.forwardedBytes / BYTES_PER_SECOND),
          ttsChars: this.ttsChars,
          llmInTokens: this.llmInTokens,
          llmOutTokens: this.llmOutTokens,
          inr: round(this.usage.inr),
          ...percentiles('firstStep', this.firstStep),
          droppedFrames: this.droppedFrames,
          chatErrors: this.chatErrors,
          ttsFailed: this.ttsFailed,
          upstream429: this.upstream429,
          reason: errorCode ?? 'closed',
        });
      }
    } finally {
      this.releaseSlot();
      if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) this.ws.close(1000);
      this.resolveDone();
    }
  }
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

function keep(list: number[], v: number): void {
  list.push(v);
  if (list.length > MAX_STAGE_SAMPLES) list.shift();
}
