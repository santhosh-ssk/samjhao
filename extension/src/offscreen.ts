// Offscreen document: owns the tab audio and the relay WebSocket. Offscreen documents can use only
// `chrome.runtime`, so everything else (storage, tabs) stays in the service worker.
import {
  LOCAL_CODES,
  isMessageTo,
  parseRelayEvent,
  type ForwardedRelayEvent,
  type RelayAudio,
  type ToBackground,
  type ToOffscreen,
} from './messages.js';
import { FrameQueue, Resampler } from './resample.js';
import { buildRelayUrl, isRelayUrl, type Settings } from './settings.js';
import { StreamScheduler, TICK_MS, int16ToFloat32, parseAudioFrame, type PlayOp } from './stream-player.js';
import { TimingJoin, parseTiming, type SentenceTiming } from './timing.js';
import { base64ToBytes, clipsToDrop, originalGain } from './voice.js';
import {
  STATS_REPORT_MS,
  StatsReporter,
  VoiceCounts,
  clientStatsMessage,
  type VoiceStats,
} from './voice-stats.js';

const RECONNECT_MS = 1_000;
/**
 * Unsent audio stays under 2 s: at most 0.5 s handed to the socket but not yet on the wire, 1.4 s of whole frames
 * queued, and the frame still filling.
 */
const SEND_WHILE_BUFFERED_BELOW = 12_800;
const MAX_QUEUED_FRAMES = 14;
/** A relay that opens the socket but sends no `ready` within this long ends the session. */
const READY_TIMEOUT_MS = 10_000;

interface Capture {
  stream: MediaStream;
  ctx: AudioContext;
  gain: GainNode;
  source: MediaStreamAudioSourceNode;
  worklet: AudioWorkletNode;
  resampler: Resampler;
  queue: FrameQueue;
}

interface Relay {
  ws: WebSocket;
  opened: boolean;
  ready: boolean;
  /** The relay said it will send speech (`ready.voice`). */
  voice: boolean;
  /** Speech comes as `audio_start`, binary frames and `audio_end` (`ready.voiceStream`). */
  voiceStream: boolean;
  readyTimer?: ReturnType<typeof setTimeout>;
}

interface Clip {
  id: number;
  buffer: AudioBuffer;
  /** When the clip's message arrived (ms), for its queue time. */
  receivedAt: number;
}

let capture: Capture | null = null;
let relay: Relay | null = null;
let settings: Settings | null = null;
/** The service worker's id for the current session, echoed in every message so it can drop late ones. */
let sessionId = '';
let reconnectUsed = false;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
/** Bumped by every start and teardown so an older, still-running start gives up. */
let generation = 0;

// Translated voice: decoded clips wait here and play one at a time, in id order.
let clips: Clip[] = [];
let playing: AudioBufferSourceNode | null = null;
let decodeChain: Promise<void> = Promise.resolve();
/** Bumped whenever the queue is cleared, so a clip still decoding is thrown away. */
let voiceGeneration = 0;

// Streamed voice: the scheduler decides, these sources play; every one is stopped on a reset.
const streamSources = new Set<AudioBufferSourceNode>();
let streamTick: ReturnType<typeof setInterval> | undefined;
const timing = new TimingJoin((t) => reportTiming(t));
const scheduler = new StreamScheduler({
  audioNow: () => capture?.ctx.currentTime ?? 0,
  nowMs: () => performance.now(),
  play: (op) => playChunk(op),
  onPlayStart: (id, queueMs) => timing.onPlayStart(id, queueMs),
  onDiscard: (id) => timing.onDropped(id),
});

// What the player did, per relay connection: looked at every second while the connection has voice.
const clipCounts = new VoiceCounts();
const statsReporter = new StatsReporter();
let statsTimer: ReturnType<typeof setInterval> | undefined;

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  // only the service worker: content scripts (sender.tab set) and other extensions are ignored
  if (sender.id !== chrome.runtime.id || sender.tab) return;
  if (!isMessageTo(msg, 'offscreen')) return;
  handle(msg);
  sendResponse({ ok: true });
});

function handle(msg: ToOffscreen): void {
  switch (msg.type) {
    case 'start':
      void start(msg.sessionId, msg.streamId, msg.settings);
      break;
    case 'stop':
      teardown();
      break;
    case 'setVolume':
      if (settings) settings.originalVolume = msg.volume;
      applyGain();
      break;
    case 'setLanguages':
      if (settings) {
        settings.sourceLang = msg.sourceLang;
        settings.targetLang = msg.targetLang;
      }
      restartRelay();
      break;
    case 'setAudioMode':
      if (settings) settings.audioMode = msg.audioMode;
      restartRelay();
      break;
    case 'setVoiceSpeaker': {
      const changed = settings !== null && settings.voiceSpeaker !== msg.voiceSpeaker;
      if (settings) settings.voiceSpeaker = msg.voiceSpeaker;
      // the new persona is used by the next relay connection; the playback queue goes with the old one
      if (changed && settings?.audioMode === 'translated') restartRelay();
      break;
    }
  }
}

/** A new relay connection without a new capture (language or audio mode changed). */
function restartRelay(): void {
  if (!capture) return;
  clearTimeout(reconnectTimer);
  closeRelay();
  reconnectUsed = false;
  status('starting');
  connect();
}

/** The original audio is turned down only while the relay really sends the translated voice. */
function applyGain(): void {
  if (!capture || !settings) return;
  const voiceOn = relay !== null && relay.ready && relay.voice;
  capture.gain.gain.value = originalGain(settings.audioMode, voiceOn, settings.originalVolume);
}

// ---- translated voice ----

function onSpeech(r: Relay, event: RelayAudio): void {
  const c = capture;
  if (!c || !settings || settings.audioMode !== 'translated' || !r.ready || !r.voice) return;
  if (event.data === undefined) return; // skipped or failed: nothing to play
  resumeAudio(c);
  const data = event.data;
  const gen = voiceGeneration;
  const ctx = c.ctx;
  const receivedAt = performance.now();
  // decoded one after another, so clips reach the queue in the order the relay sent them
  decodeChain = decodeChain.then(async () => {
    if (gen !== voiceGeneration) return;
    try {
      const buffer = await ctx.decodeAudioData(base64ToBytes(data).buffer as ArrayBuffer);
      if (gen !== voiceGeneration) return;
      let at = clips.length;
      while (at > 0 && (clips[at - 1] as Clip).id > event.id) at--;
      clips.splice(at, 0, { id: event.id, buffer, receivedAt });
      clipCounts.received++;
      dropClips(clipsToDrop(clips.length)); // staying live: the oldest waiting clip goes first
      playNext();
    } catch {
      // undecodable audio: that sentence stays silent
    }
  });
}

function dropClips(n: number): void {
  for (const clip of clips.splice(0, n)) {
    clipCounts.drop('backlog');
    timing.onDropped(clip.id);
  }
}

/** End of the clip playing on the audio clock, for the queue length. */
let playingUntil = 0;

/** Starts the next clip when none is playing, at normal speed, dropping the oldest beyond three. */
function playNext(): void {
  const c = capture;
  if (!c || playing || clips.length === 0) return;
  dropClips(clipsToDrop(clips.length));
  const clip = clips.shift();
  if (!clip) return;
  const src = c.ctx.createBufferSource();
  src.buffer = clip.buffer;
  src.connect(c.ctx.destination);
  timing.onPlayStart(clip.id, Math.max(0, Math.round(performance.now() - clip.receivedAt)));
  playing = src;
  playingUntil = c.ctx.currentTime + clip.buffer.duration;
  clipCounts.started++;
  src.onended = () => {
    if (playing !== src) return;
    playing = null;
    clipCounts.finished++;
    playNext();
  };
  src.start();
}

/** A context that is not running plays nothing and its clock stands still: ask it to run again. */
function resumeAudio(c: Capture): void {
  if (c.ctx.state === 'suspended') void c.ctx.resume().catch(() => undefined);
}

/** Clears the queues and cuts everything playing or scheduled (stop, error, language or mode change). */
function stopVoice(): void {
  voiceGeneration++;
  for (let n = clips.length + (playing ? 1 : 0); n > 0; n--) clipCounts.drop('reset');
  clips = [];
  scheduler.reset();
  timing.clear();
  clearInterval(streamTick);
  streamTick = undefined;
  const sources = [...streamSources];
  streamSources.clear();
  if (playing) sources.push(playing);
  playing = null;
  for (const src of sources) {
    src.onended = null;
    try {
      src.stop();
    } catch {
      // already ended
    }
    src.disconnect();
  }
}

/** Streamed speech is played only in translated mode, after `ready` with `voice` and `voiceStream`. */
function streamOn(r: Relay): boolean {
  return capture !== null && settings?.audioMode === 'translated' && r.ready && r.voice && r.voiceStream;
}

function onAudioFrame(r: Relay, data: ArrayBuffer): void {
  if (!streamOn(r)) return;
  const frame = parseAudioFrame(data);
  if (!frame) return;
  scheduler.chunk(frame.id, int16ToFloat32(frame.pcm));
}

function onStreamStart(r: Relay, id: number, sampleRate: number): void {
  if (!streamOn(r) || !capture) return;
  resumeAudio(capture);
  scheduler.start(id, sampleRate);
  // starts the next sentence as audio plays down and releases one whose audio_end never comes; runs only while there
  // is something to play
  streamTick ??= setInterval(tickStream, TICK_MS);
}

function tickStream(): void {
  scheduler.tick();
  if (scheduler.idle()) {
    clearInterval(streamTick);
    streamTick = undefined;
  }
}

function playChunk(op: PlayOp): void {
  const c = capture;
  if (!c) return;
  const buffer = c.ctx.createBuffer(1, op.samples.length, op.sampleRate);
  buffer.getChannelData(0).set(op.samples);
  const src = c.ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(c.ctx.destination);
  src.onended = () => {
    streamSources.delete(src);
    src.disconnect();
    scheduler.tick(); // a chunk played out: the next sentence may start (timers may be throttled)
  };
  streamSources.add(src);
  src.start(op.at);
}

function reportTiming(t: SentenceTiming): void {
  report({ to: 'background', type: 'offscreenTiming', sessionId, timing: t });
}

// ---- what the player did (side view line and the relay's session_end log) ----

function voiceStats(r: Relay): VoiceStats {
  if (r.voiceStream) return scheduler.stats();
  const now = capture?.ctx.currentTime ?? 0;
  const queued = clips.reduce((s, c) => s + c.buffer.duration, playing ? Math.max(0, playingUntil - now) : 0);
  return clipCounts.snapshot(queued * 1000);
}

/** Runs from the relay's `ready` with voice until the connection closes. */
function startStats(r: Relay): void {
  clearInterval(statsTimer);
  statsReporter.reset();
  scheduler.clearStats();
  clipCounts.clear();
  statsTimer = setInterval(() => sendStats(r, false), STATS_REPORT_MS);
}

/** To the service worker when the counts changed; to the relay at most every 10 s; both when `last`. */
function sendStats(r: Relay, last: boolean): void {
  const s = voiceStats(r);
  const due = statsReporter.due(s, performance.now());
  if (due.worker || last) report({ to: 'background', type: 'offscreenVoiceStats', sessionId, stats: s });
  if ((due.relay || last) && r.ws.readyState === WebSocket.OPEN) r.ws.send(clientStatsMessage(s));
}

/** The connection ends: the last counts go out (after `stopVoice` counted what it cut), then they start again. */
function finishStats(r: Relay): void {
  if (statsTimer === undefined) return;
  clearInterval(statsTimer);
  statsTimer = undefined;
  sendStats(r, true);
  scheduler.clearStats();
  clipCounts.clear();
  statsReporter.reset();
}

async function start(id: string, streamId: string, s: Settings): Promise<void> {
  teardown();
  const gen = ++generation;
  sessionId = id;
  settings = { ...s };
  reconnectUsed = false;
  if (!isRelayUrl(s.relayUrl)) return fail(LOCAL_CODES.badRelayUrl);

  let stream: MediaStream;
  try {
    // `mandatory` is Chrome's tab-capture constraint; the DOM types do not know it.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    } as unknown as MediaStreamConstraints);
  } catch {
    if (gen === generation) fail(LOCAL_CODES.captureFailed);
    return;
  }
  if (gen !== generation) return release(stream, null);
  // Any throw while the audio graph is built releases the stream and ends the session with an error.
  let ctx: AudioContext | null = null;
  let c: Capture;
  try {
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
    if (gen !== generation) return release(stream, ctx);
    const resampler = new Resampler(ctx.sampleRate);
    // Capturing mutes the tab; play it back through a gain node so it stays audible (the "Original volume").
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = s.originalVolume;
    source.connect(gain).connect(ctx.destination);
    // The worklet outputs silence; connecting it keeps it processing.
    const worklet = new AudioWorkletNode(ctx, 'pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    source.connect(worklet);
    worklet.connect(ctx.destination);
    c = { stream, ctx, gain, source, worklet, resampler, queue: new FrameQueue(MAX_QUEUED_FRAMES) };
  } catch {
    release(stream, ctx);
    if (gen === generation) fail(LOCAL_CODES.captureFailed);
    return;
  }

  c.worklet.port.onmessage = (e: MessageEvent<Float32Array[]>) => onAudio(c, e.data);
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (capture !== c) return;
      teardown();
      status('ended');
    });
  }
  capture = c;
  void c.ctx.resume().catch(() => undefined);
  connect();
}

function onAudio(c: Capture, channels: Float32Array[]): void {
  if (capture !== c || !Array.isArray(channels)) return;
  c.queue.push(c.resampler.push(channels));
  flush();
}

/** Sends queued frames once the relay is ready; until then the queue drops the oldest beyond its cap. */
function flush(): void {
  const r = relay;
  if (!capture || !r || !r.ready || r.ws.readyState !== WebSocket.OPEN) return;
  while (r.ws.bufferedAmount < SEND_WHILE_BUFFERED_BELOW) {
    const frame = capture.queue.shift();
    if (!frame) break;
    r.ws.send(frame);
  }
}

function connect(): void {
  const s = settings;
  if (!s || !capture) return;
  let ws: WebSocket;
  try {
    ws = new WebSocket(buildRelayUrl(s.relayUrl, s.targetLang, s.sourceLang, s.audioMode === 'translated', s.voiceSpeaker));
  } catch {
    return fail(LOCAL_CODES.badRelayUrl);
  }
  ws.binaryType = 'arraybuffer';
  const r: Relay = { ws, opened: false, ready: false, voice: false, voiceStream: false };
  relay = r;
  ws.onopen = () => {
    if (relay !== r) return;
    r.opened = true;
    ws.send(JSON.stringify({ type: 'auth', devUser: s.devUser }));
    r.readyTimer = setTimeout(() => {
      if (relay === r && !r.ready) fail(LOCAL_CODES.relayNoAnswer);
    }, READY_TIMEOUT_MS);
  };
  ws.onmessage = (e: MessageEvent) => {
    if (relay !== r) return;
    if (e.data instanceof ArrayBuffer) {
      onAudioFrame(r, e.data); // speech frames are played here, never forwarded
      return;
    }
    if (typeof e.data !== 'string') return;
    const event = parseRelayEvent(e.data);
    if (!event) return;
    // speech is played here and timing goes to the service worker only: neither is forwarded to the tab
    switch (event.type) {
      case 'error':
        if (event.code === 'bad_speaker' && s.voiceSpeaker !== '') {
          // the saved persona is not in the relay's list any more: once more with the default (the service worker
          // resets the setting when the new `ready` brings the list)
          s.voiceSpeaker = '';
          restartRelay();
          return;
        }
        break;
      case 'audio':
        return onSpeech(r, event);
      case 'audio_start':
        return onStreamStart(r, event.id, event.sampleRate);
      case 'audio_end':
        return scheduler.end(event.id);
      case 'timing': {
        const t = parseTiming(event); // numbers only, without the message type
        return t ? timing.onRelay(t) : undefined;
      }
    }
    forward(event);
    if (event.type === 'ready') {
      r.ready = true;
      r.voice = event.voice;
      r.voiceStream = event.voiceStream;
      clearTimeout(r.readyTimer);
      applyGain();
      if (r.voice) startStats(r);
      status('live');
      flush();
    } else if (event.type === 'error') {
      fail(event.code);
    }
  };
  ws.onclose = () => {
    if (relay !== r) return;
    relay = null;
    stopVoice();
    finishStats(r);
    applyGain();
    clearTimeout(r.readyTimer);
    onUnexpectedClose(r);
  };
}

/** One reconnect after 1 s for a close without an error code; a second one ends the session. */
function onUnexpectedClose(r: Relay): void {
  if (!capture) return;
  if (!reconnectUsed) {
    reconnectUsed = true;
    status('starting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, RECONNECT_MS);
    return;
  }
  fail(r.opened ? LOCAL_CODES.relayClosed : LOCAL_CODES.relayUnreachable);
}

function fail(code: string): void {
  teardown();
  status('error', code);
}

function closeRelay(): void {
  const r = relay;
  relay = null;
  stopVoice();
  applyGain(); // no voice without a connection: the original is back at the user's volume
  if (!r) return;
  finishStats(r); // before the close, so the relay still gets the last counts
  clearTimeout(r.readyTimer);
  r.ws.onopen = r.ws.onmessage = r.ws.onclose = null;
  if (r.ws.readyState === WebSocket.CONNECTING || r.ws.readyState === WebSocket.OPEN) r.ws.close(1000);
}

/** Stops everything: socket (code 1000), every track, the AudioContext. Safe to call at any time. */
function teardown(): void {
  generation++;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  closeRelay();
  const c = capture;
  capture = null;
  if (!c) return;
  c.worklet.port.onmessage = null;
  c.queue.clear();
  c.source.disconnect();
  c.worklet.disconnect();
  c.gain.disconnect();
  release(c.stream, c.ctx);
}

function release(stream: MediaStream, ctx: AudioContext | null): void {
  for (const t of stream.getTracks()) t.stop();
  void ctx?.close().catch(() => undefined);
}

function forward(event: ForwardedRelayEvent): void {
  report({ to: 'background', type: 'offscreenRelay', sessionId, event });
}

function status(state: 'starting' | 'live' | 'error' | 'ended', code?: string): void {
  report({ to: 'background', type: 'offscreenStatus', sessionId, state, ...(code === undefined ? {} : { code }) });
}

function report(msg: ToBackground): void {
  chrome.runtime.sendMessage(msg).catch(() => undefined);
}
