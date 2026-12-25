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
import { base64ToBytes, originalGain, queueRule } from './voice.js';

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
  readyTimer?: ReturnType<typeof setTimeout>;
}

interface Clip {
  id: number;
  buffer: AudioBuffer;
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
  const data = event.data;
  const gen = voiceGeneration;
  const ctx = c.ctx;
  // decoded one after another, so clips reach the queue in the order the relay sent them
  decodeChain = decodeChain.then(async () => {
    if (gen !== voiceGeneration) return;
    try {
      const buffer = await ctx.decodeAudioData(base64ToBytes(data).buffer as ArrayBuffer);
      if (gen !== voiceGeneration) return;
      let at = clips.length;
      while (at > 0 && (clips[at - 1] as Clip).id > event.id) at--;
      clips.splice(at, 0, { id: event.id, buffer });
      clips.splice(0, queueRule(clips.length).drop); // staying live: the oldest waiting clip goes first
      playNext();
    } catch {
      // undecodable audio: that sentence stays silent
    }
  });
}

/** Starts the next clip when none is playing: at a faster rate when several wait, dropping the oldest beyond three. */
function playNext(): void {
  const c = capture;
  if (!c || playing || clips.length === 0) return;
  const { drop, rate } = queueRule(clips.length);
  clips.splice(0, drop);
  const clip = clips.shift();
  if (!clip) return;
  const src = c.ctx.createBufferSource();
  src.buffer = clip.buffer;
  src.playbackRate.value = rate;
  src.connect(c.ctx.destination);
  playing = src;
  src.onended = () => {
    if (playing !== src) return;
    playing = null;
    playNext();
  };
  src.start();
}

/** Clears the queue and cuts the current clip (stop, error, language or mode change). */
function stopVoice(): void {
  voiceGeneration++;
  clips = [];
  const src = playing;
  playing = null;
  if (!src) return;
  src.onended = null;
  try {
    src.stop();
  } catch {
    // already ended
  }
  src.disconnect();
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
    ws = new WebSocket(buildRelayUrl(s.relayUrl, s.targetLang, s.sourceLang, s.audioMode === 'translated'));
  } catch {
    return fail(LOCAL_CODES.badRelayUrl);
  }
  ws.binaryType = 'arraybuffer';
  const r: Relay = { ws, opened: false, ready: false, voice: false };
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
    if (relay !== r || typeof e.data !== 'string') return;
    const event = parseRelayEvent(e.data);
    if (!event) return;
    if (event.type === 'audio') {
      onSpeech(r, event); // played here, never forwarded
      return;
    }
    forward(event);
    if (event.type === 'ready') {
      r.ready = true;
      r.voice = event.voice;
      clearTimeout(r.readyTimer);
      applyGain();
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
