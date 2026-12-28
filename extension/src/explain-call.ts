// The Explain call, run by the side view: its own WebSocket to the relay's /explain, the microphone (resampled to
// 16 kHz with the same worklet and resampler as the tab capture) and the agent's voice (the same streamed-speech
// scheduler as the translated voice). It sends only what the protocol lists: auth, the transcript context, begin,
// ask, stop and microphone audio; never the page's link or title.
import type { Board } from './board.js';
import { EchoGuard, words } from './echo.js';
import type { CallContext } from './explain-context.js';
import {
  askMessage,
  authMessage,
  beginMessage,
  contextMessage,
  explainUrl,
  MIC_UNAVAILABLE,
  parseExplainEvent,
  stopMessage,
  type ExplainEvent,
} from './explain-messages.js';
import { LOCAL_CODES } from './messages.js';
import { FrameQueue, Resampler } from './resample.js';
import { StepStarts } from './step-starts.js';
import {
  EXPLAIN_SCHEDULER_CAPS,
  StreamScheduler,
  TICK_MS,
  int16ToFloat32,
  parseAudioFrame,
  type PlayOp,
} from './stream-player.js';

/** A relay that opens the socket but sends no `ready` within this long ends the call. */
const READY_TIMEOUT_MS = 10_000;
const SEND_WHILE_BUFFERED_BELOW = 12_800;
const MAX_QUEUED_FRAMES = 14;

export type CallStatus = 'connecting' | 'ready' | 'muted' | 'listening' | 'thinking' | 'speaking';

export interface CallUi {
  status(s: CallStatus): void;
  /** The call is over; `code` is the relay's or a local error code, null for a normal end. */
  ended(code: string | null): void;
  remaining(seconds: number): void;
  /** An answer could not be finished (`turn_end` with `error`). */
  answerFailed(): void;
  /** The relay stopped hearing the microphone (`mic_unavailable`): questions are typed from now on. */
  micLost(): void;
}

export interface CallOptions {
  relayUrl: string;
  devUser: string;
  lang: string;
  speaker: string;
  context: CallContext;
  /** The microphone, or null when the call runs without it (questions are typed). */
  mic: MediaStream | null;
  board: Board;
  ui: CallUi;
  /** The "Interrupt by speaking" switch, read at each `heard`. */
  interruptBySpeaking: () => boolean;
}

interface StepAudio {
  /** Audio-clock time of its first scheduled chunk, and the end of its last one. */
  startAt: number | null;
  lastEnd: number;
  /** Sources playing or scheduled and not yet ended. */
  active: number;
  /** `audio_end` came. */
  ended: boolean;
  /** Chunks received, and chunks handed to the audio clock (later steps' chunks are held until their turn). */
  chunks: number;
  scheduled: number;
  lengthSent: boolean;
}

export class ExplainCall {
  private readonly ws: WebSocket;
  private readonly ctx: AudioContext;
  private readonly scheduler: StreamScheduler;
  private readonly starts: StepStarts;
  private readonly echo = new EchoGuard();
  private readonly sources = new Set<AudioBufferSourceNode>();
  private readonly audio = new Map<number, StepAudio>();
  private readonly says = new Map<number, string>();
  /** Steps of the current turn; anything of an interrupted turn still arriving is ignored. */
  private readonly live = new Set<number>();
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private worklet: AudioWorkletNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private queue = new FrameQueue(MAX_QUEUED_FRAMES);
  private ready = false;
  private voice = false;
  private over = false;
  private opened = false;
  private muted = false;
  /** The relay will not hear the microphone again: it is released and questions are typed. */
  private micLost = false;
  /** An answer was asked for and its `turn_end` has not come. */
  private awaiting = false;
  private turn = -1;
  /**
   * The relay numbers turns 1, 2, … by the `begin` / `ask` messages it receives (one answered or not), so the turn
   * wanted is the count of those sent; -1 after a stop.
   */
  private requested = 0;
  private wanted = -1;

  constructor(private readonly o: CallOptions) {
    this.ctx = new AudioContext();
    // the board starts a step when its audio really plays (op.at), not when it is scheduled up to 2 s ahead
    this.starts = new StepStarts({
      audioNow: () => this.ctx.currentTime,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      start: (id) => {
        if (this.over) return;
        o.board.audioStart(id);
        this.refresh();
      },
    });
    // an answer's steps are never discarded for being behind (the /live caps would drop all but the latest few)
    this.scheduler = new StreamScheduler(
      {
        audioNow: () => this.ctx.currentTime,
        nowMs: () => performance.now(),
        play: (op) => this.play(op),
        onPlayStart: (id) => {
          // the echo rule counts the step as the agent's from when it is scheduled
          this.echo.started(id, this.says.get(id) ?? '');
          this.refresh();
        },
        onDiscard: (id) => this.finishStep(id),
      },
      EXPLAIN_SCHEDULER_CAPS,
    );
    o.ui.status('connecting');
    this.ws = new WebSocket(explainUrl(o.relayUrl, o.lang, o.speaker));
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => {
      this.opened = true;
      this.ws.send(authMessage(o.devUser));
      this.readyTimer = setTimeout(() => {
        if (!this.ready) this.end(LOCAL_CODES.relayNoAnswer);
      }, READY_TIMEOUT_MS);
    };
    this.ws.onmessage = (e: MessageEvent) => {
      if (this.over) return;
      if (e.data instanceof ArrayBuffer) return this.onFrame(e.data);
      if (typeof e.data !== 'string') return;
      const ev = parseExplainEvent(e.data);
      if (ev) this.onEvent(ev);
    };
    this.ws.onclose = () => {
      if (!this.over) this.end(this.opened ? LOCAL_CODES.relayClosed : LOCAL_CODES.relayUnreachable);
    };
    void this.ctx.resume().catch(() => undefined);
    if (o.mic) void this.startMic(o.mic);
  }

  get hasMic(): boolean {
    return this.o.mic !== null && !this.micLost;
  }

  /** Mute the microphone: nothing is sent (or metered) while muted. */
  setMuted(muted: boolean): void {
    this.muted = muted;
    for (const t of this.o.mic?.getAudioTracks() ?? []) t.enabled = !muted;
    if (muted) this.queue.clear();
    this.refresh();
  }

  /** The Stop button: playback stops at once and the relay aborts the answer. */
  stop(): void {
    if (this.over) return;
    this.stopLocal();
    this.awaiting = false;
    this.wanted = -1;
    this.sendText(stopMessage());
    this.refresh();
  }

  /** A typed (or spoken) question; interrupts any answer first. */
  ask(text: string): void {
    const msg = askMessage(text);
    if (this.over || !this.ready || msg === null) return;
    this.stopLocal();
    this.awaiting = true;
    this.sendText(msg);
    this.wanted = ++this.requested;
    this.refresh();
  }

  speaking(): boolean {
    return !this.scheduler.idle() || this.sources.size > 0 || this.o.board.busy();
  }

  /** Ends the call: the socket, the microphone and the audio all stop. */
  end(code: string | null = null): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.readyTimer);
    clearInterval(this.tickTimer);
    this.stopLocal();
    this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
    if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN) this.ws.close(1000);
    if (this.worklet) this.worklet.port.onmessage = null;
    this.micSource?.disconnect();
    this.worklet?.disconnect();
    for (const t of this.o.mic?.getTracks() ?? []) t.stop();
    void this.ctx.close().catch(() => undefined);
    this.o.ui.ended(code);
  }

  // ---- microphone ----

  private async startMic(stream: MediaStream): Promise<void> {
    try {
      await this.ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
      if (this.over || this.micLost) return;
      const resampler = new Resampler(this.ctx.sampleRate);
      const source = this.ctx.createMediaStreamSource(stream);
      // the worklet outputs silence; connecting it keeps it processing (the microphone itself is not played)
      const worklet = new AudioWorkletNode(this.ctx, 'pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      source.connect(worklet);
      worklet.connect(this.ctx.destination);
      worklet.port.onmessage = (e: MessageEvent<Float32Array[]>) => {
        if (this.over || this.muted || !Array.isArray(e.data)) return;
        this.queue.push(resampler.push(e.data));
        this.flush();
      };
      this.micSource = source;
      this.worklet = worklet;
    } catch {
      // without the worklet the call goes on; questions can still be typed
    }
  }

  /** `mic_unavailable`: the microphone is released (nothing more is sent) and the text box takes its place. */
  private loseMic(): void {
    if (this.micLost || this.o.mic === null) return;
    this.micLost = true;
    if (this.worklet) this.worklet.port.onmessage = null;
    this.micSource?.disconnect();
    this.worklet?.disconnect();
    for (const t of this.o.mic.getTracks()) t.stop();
    this.queue.clear();
    this.o.ui.micLost();
  }

  private flush(): void {
    if (!this.ready || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.ws.bufferedAmount < SEND_WHILE_BUFFERED_BELOW) {
      const frame = this.queue.shift();
      if (!frame) break;
      this.ws.send(frame);
    }
  }

  // ---- relay events ----

  private onEvent(e: ExplainEvent): void {
    switch (e.type) {
      case 'ready':
        this.ready = true;
        this.voice = e.voice;
        clearTimeout(this.readyTimer);
        this.o.board.setVoice(e.voice);
        this.o.ui.remaining(e.remainingSeconds);
        this.sendText(contextMessage(this.o.context.videoSec, this.o.context.sentences));
        this.sendText(beginMessage());
        this.wanted = ++this.requested;
        this.awaiting = true;
        break;
      case 'heard':
        this.onHeard(e.text, e.final);
        break;
      case 'turn_start':
        // only the answer to the latest begin / ask (a stopped or replaced one may still be starting)
        if (e.turn !== this.wanted) return;
        this.turn = e.turn;
        break;
      case 'step':
        if (e.turn !== this.turn) return;
        this.says.set(e.id, e.say);
        this.live.add(e.id);
        this.o.board.addStep({ id: e.id, say: e.say, draws: e.draws, estMs: e.estMs });
        break;
      case 'audio_start':
        if (!this.voice || !this.live.has(e.id)) return;
        this.audio.set(e.id, { startAt: null, lastEnd: 0, active: 0, ended: false, chunks: 0, scheduled: 0, lengthSent: false });
        this.scheduler.start(e.id, e.sampleRate);
        this.tickTimer ??= setInterval(() => this.tick(), TICK_MS);
        break;
      case 'audio_end': {
        this.scheduler.end(e.id);
        const a = this.audio.get(e.id);
        if (!a || a.chunks === 0) {
          // no audio came for this step: it is shown on its own clock
          this.o.board.audioEnd(e.id);
          this.audio.delete(e.id);
        } else {
          // its audio may still be held behind an earlier step: it finishes once every chunk has played
          a.ended = true;
          this.afterAudio(e.id, a);
        }
        break;
      }
      case 'turn_end':
        if (e.turn !== this.turn) return;
        this.awaiting = false;
        if (e.reason === 'error') this.o.ui.answerFailed();
        if (e.reason === 'interrupted') this.stopLocal();
        break;
      case 'usage':
        this.o.ui.remaining(e.remainingSeconds);
        break;
      case 'error':
        // the one error that does not end the call
        if (e.code === MIC_UNAVAILABLE) {
          this.loseMic();
          break;
        }
        this.end(e.code);
        return;
    }
    this.refresh();
  }

  /** The echo rule decides whether a `heard` is the user; the user's speech stops the agent and asks. */
  private onHeard(text: string, final: boolean): void {
    const now = performance.now();
    const user = this.echo.isUser(text, now);
    if (!user) return;
    if (this.speaking()) {
      if (!this.o.interruptBySpeaking()) return;
      this.stop();
    }
    if (final && words(text).length >= 2) this.ask(text);
  }

  // ---- playback ----

  private onFrame(data: ArrayBuffer): void {
    if (!this.voice) return;
    const f = parseAudioFrame(data);
    const a = f ? this.audio.get(f.id) : undefined;
    if (!f || !a || a.ended) return;
    a.chunks++;
    this.scheduler.chunk(f.id, int16ToFloat32(f.pcm));
  }

  private play(op: PlayOp): void {
    const a = this.audio.get(op.id);
    if (!a) return;
    const buffer = this.ctx.createBuffer(1, op.samples.length, op.sampleRate);
    buffer.getChannelData(0).set(op.samples);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);
    if (a.startAt === null) this.starts.scheduled(op.id, op.at);
    a.startAt ??= op.at;
    a.lastEnd = op.at + buffer.duration;
    a.active++;
    a.scheduled++;
    src.onended = () => {
      this.sources.delete(src);
      src.disconnect();
      a.active--;
      this.afterAudio(op.id, a);
      this.scheduler.tick();
      this.refresh();
    };
    this.sources.add(src);
    src.start(op.at);
    this.afterAudio(op.id, a);
  }

  /**
   * Once `audio_end` came and every chunk is scheduled, the step's real length is known (the board's reveal follows
   * it); once they have all played too, the step is finished.
   */
  private afterAudio(id: number, a: StepAudio): void {
    if (!a.ended || a.startAt === null || a.scheduled < a.chunks) return;
    if (!a.lengthSent) {
      a.lengthSent = true;
      this.o.board.audioLength(id, (a.lastEnd - a.startAt) * 1000);
    }
    if (a.active === 0 && this.audio.get(id) === a) this.finishStep(id);
  }

  private finishStep(id: number): void {
    this.audio.delete(id);
    this.echo.ended(id, performance.now());
    this.starts.ended(id);
    this.o.board.audioEnd(id);
  }

  private tick(): void {
    this.scheduler.tick();
    if (this.scheduler.idle()) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    this.refresh();
  }

  /** Cuts everything playing or waiting, and completes the step being drawn. */
  private stopLocal(): void {
    const now = performance.now();
    this.live.clear();
    this.turn = -1;
    for (const id of this.audio.keys()) this.echo.ended(id, now);
    this.audio.clear();
    this.starts.clear();
    this.scheduler.reset();
    for (const src of this.sources) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // already ended
      }
      src.disconnect();
    }
    this.sources.clear();
    this.o.board.interrupt();
  }

  private sendText(msg: string): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(msg);
  }

  /** The status line follows what the call is doing. */
  refresh(): void {
    if (this.over) return;
    if (!this.ready) return this.o.ui.status('connecting');
    if (this.speaking()) return this.o.ui.status('speaking');
    if (this.awaiting) return this.o.ui.status('thinking');
    this.o.ui.status(!this.hasMic ? 'ready' : this.muted ? 'muted' : 'listening');
  }
}
