import WebSocket from 'ws';
import type { Config } from './config.js';
import { pickTranslateModel, toTranslateCode } from './languages.js';

export interface SttParams {
  target: string;
  source: string;
}

export interface SttHandlers {
  onOpen(): void;
  onPartial(utteranceIdx: number, text: string, lang: string): void;
  onFinal(utteranceIdx: number, text: string, lang: string): void;
  onSpeechEnd(): void;
  onError(code: string, fatal: boolean): void;
  onClose(): void;
}

export interface SttConnection {
  send(audio: Buffer): void;
  /** Bytes queued for the upstream socket but not yet written out. */
  bufferedAmount(): number;
  close(): void;
}

export function sttQuery(config: Config, { target, source }: SttParams): URLSearchParams {
  const q = new URLSearchParams({
    language_code: source,
    model: config.sttModel,
    mode: target === 'en-IN' ? 'translate' : 'transcribe',
    sample_rate: '16000',
    encoding: 'linear16',
    stream_type: config.sttStreamType,
  });
  if (config.sttSilenceMs !== undefined) q.set('silence_duration_ms', String(config.sttSilenceMs));
  return q;
}

export function openStt(config: Config, params: SttParams, handlers: SttHandlers): SttConnection {
  const url = new URL(config.sttUrl);
  for (const [k, v] of sttQuery(config, params)) url.searchParams.set(k, v);
  const ws = new WebSocket(url, { headers: { 'Api-Subscription-Key': config.sarvamApiKey } });
  let closed = false;

  ws.on('open', () => handlers.onOpen());
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    const idx = typeof msg['utterance_idx'] === 'number' ? msg['utterance_idx'] : 0;
    const text = typeof msg['text'] === 'string' ? msg['text'] : '';
    const lang = typeof msg['language'] === 'string' ? msg['language'] : params.source;
    switch (msg['event']) {
      case 'transcript.partial':
        handlers.onPartial(idx, text, lang);
        break;
      case 'transcript.final':
        handlers.onFinal(idx, text, lang);
        break;
      case 'vad.speech_end':
        handlers.onSpeechEnd();
        break;
      case 'error':
        handlers.onError(
          typeof msg['code'] === 'string' ? msg['code'] : 'unknown',
          msg['is_fatal'] === true,
        );
        break;
    }
  });
  ws.on('error', () => {
    // Error details can include the upgrade response; report only a fixed code.
    handlers.onError('stt_connection', true);
  });
  ws.on('unexpected-response', () => {
    handlers.onError('stt_rejected', true);
  });
  ws.on('close', () => {
    if (closed) return;
    closed = true;
    handlers.onClose();
  });

  return {
    send(audio) {
      if (ws.readyState === WebSocket.OPEN) ws.send(audio, { binary: true });
    },
    bufferedAmount: () => ws.bufferedAmount,
    close() {
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.close(1000);
    },
  };
}

export interface SynthesizeResult {
  /** Base64 audio in the configured codec. */
  audio: string;
  /** Characters sent to the service (for metering). */
  chars: number;
}

/** Cuts `text` to at most `max` characters, at the last whitespace before the limit when there is one. */
export function cutAtWhitespace(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  if (/\s/.test(text.charAt(max))) return head.trimEnd(); // the limit falls on a word boundary
  const at = head.search(/\s\S*$/);
  return (at > 0 ? head.slice(0, at) : head).trimEnd();
}

export function ttsMime(config: Config): string {
  return config.ttsCodec === 'wav' ? 'audio/wav' : 'audio/mpeg';
}

export interface SynthesizeOptions {
  /** Defaults to `TTS_PACE`. */
  pace?: number;
  /** Persona id; defaults to `TTS_SPEAKER`. */
  speaker?: string;
  /** Override `TTS_CODEC` and `TTS_SAMPLE_RATE` (the stream fallback asks for PCM). */
  codec?: string;
  sampleRate?: number;
  /** A single attempt, no retry. */
  once?: boolean;
  signal?: AbortSignal;
  /** Called with the status of every response that is not OK. */
  onStatus?: (status: number) => void;
}

export async function synthesize(
  config: Config,
  input: string,
  languageCode: string,
  onAttempt?: (chars: number) => void,
  opts: SynthesizeOptions = {},
): Promise<SynthesizeResult> {
  const text = cutAtWhitespace(input, config.ttsMaxChars);
  const body = JSON.stringify({
    text,
    language_code: languageCode,
    model: config.ttsModel,
    speaker: opts.speaker ?? config.ttsSpeaker,
    pace: opts.pace ?? config.ttsPace,
    speech_sample_rate: opts.sampleRate ?? config.ttsSampleRate,
    output_audio_codec: opts.codec ?? config.ttsCodec,
  });

  for (let attempt = 0; ; attempt++) {
    onAttempt?.(text.length);
    const timeout = AbortSignal.timeout(20_000);
    const res = await fetch(config.ttsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-subscription-key': config.sarvamApiKey },
      body,
      signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
    if (res.ok) {
      const json = (await res.json()) as { audios?: unknown };
      const first = Array.isArray(json.audios) ? (json.audios[0] as unknown) : undefined;
      if (typeof first !== 'string' || first === '') throw new Error('tts: malformed response');
      return { audio: first, chars: text.length };
    }
    opts.onStatus?.(res.status);
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt === 0 && opts.once !== true) {
      await res.body?.cancel();
      await sleep(300);
      continue;
    }
    const raw = (await res.text()).split(config.sarvamApiKey).join('[redacted]');
    throw new Error(`tts failed: HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
}

/** Timers the stream timeouts use; injectable so tests move the clock by hand. */
export interface TimerApi {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: TimerApi = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface StreamOptions {
  pace: number;
  /** Persona id; defaults to `TTS_SPEAKER`. */
  speaker?: string;
  /** Aborted by the caller (client gone): no fallback, the promise rejects. */
  signal: AbortSignal;
  onAttempt?: (chars: number) => void;
  onStatus?: (status: number) => void;
  /** PCM bytes as they arrive, any length, a WAV header already removed. */
  onAudio: (pcm: Uint8Array) => void;
  /** Whole request (default 20 s) and without any byte (default 8 s). */
  totalTimeoutMs?: number;
  idleTimeoutMs?: number;
  timers?: TimerApi;
}

export interface StreamResult {
  /** Characters sent per attempt (for metering, already reported through `onAttempt`). */
  chars: number;
  /** The whole-clip call made the audio because the stream failed before its first byte. */
  fallback: boolean;
}

const EMPTY = new Uint8Array(0);
/** Starts with the ASCII bytes `RIFF`. */
const isRiff = (b: Uint8Array): boolean => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46;
const WAV_HEADER_BYTES = 44;

/** Removes a leading 44-byte WAV header from a byte stream when one is present; other bytes pass unchanged. */
export class WavHeaderStrip {
  private head: Uint8Array | null = EMPTY;

  push(chunk: Uint8Array): Uint8Array {
    if (this.head === null) return chunk;
    const buf = concat(this.head, chunk);
    if (buf.length < 4) {
      this.head = buf;
      return EMPTY;
    }
    if (!isRiff(buf)) {
      this.head = null;
      return buf;
    }
    if (buf.length < WAV_HEADER_BYTES) {
      this.head = buf;
      return EMPTY;
    }
    this.head = null;
    return buf.subarray(WAV_HEADER_BYTES);
  }

  /** Bytes still held at the end of the stream (fewer than 4, never a header). */
  end(): Uint8Array {
    const h = this.head;
    this.head = null;
    return h !== null && h.length < 4 ? h : EMPTY;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Strips a WAV header (when present) from a whole clip. */
export function stripWavHeader(bytes: Uint8Array): Uint8Array {
  const s = new WavHeaderStrip();
  return concat(s.push(bytes), s.end());
}

/**
 * Speech through the HTTP stream endpoint as raw 16-bit PCM, handed to `onAudio` as it arrives. A failure before any
 * byte was handed on (other than a timeout or the caller's abort) falls back once to the whole-clip call, asking for
 * PCM too; a failure after that has no retry. Each attempt is reported to `onAttempt` when it is sent.
 */
export async function synthesizeStream(
  config: Config,
  input: string,
  languageCode: string,
  opts: StreamOptions,
): Promise<StreamResult> {
  const text = cutAtWhitespace(input, config.ttsMaxChars);
  const timers = opts.timers ?? realTimers;
  const totalMs = opts.totalTimeoutMs ?? 20_000;
  const idleMs = opts.idleTimeoutMs ?? 8_000;
  if (opts.signal.aborted) throw new Error('tts: aborted');

  const ctl = new AbortController();
  const abort = (): void => ctl.abort();
  let timedOut = false;
  const timeout = (): void => {
    timedOut = true;
    ctl.abort();
  };
  opts.signal.addEventListener('abort', abort, { once: true });
  const total = timers.set(timeout, totalMs);
  let idle = timers.set(timeout, idleMs);
  let forwarded = false;
  const forward = (pcm: Uint8Array): void => {
    if (pcm.length === 0) return;
    forwarded = true;
    opts.onAudio(pcm);
  };
  try {
    opts.onAttempt?.(text.length);
    const res = await fetch(config.ttsStreamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-subscription-key': config.sarvamApiKey },
      body: JSON.stringify({
        text,
        language_code: languageCode,
        model: config.ttsModel,
        speaker: opts.speaker ?? config.ttsSpeaker,
        pace: opts.pace,
        speech_sample_rate: config.ttsStreamSampleRate,
        output_audio_codec: 'linear16',
      }),
      signal: ctl.signal,
    });
    if (!res.ok || !res.body) {
      opts.onStatus?.(res.status);
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`tts stream failed: HTTP ${res.status}`);
    }
    const header = new WavHeaderStrip();
    for await (const chunk of res.body) {
      timers.clear(idle);
      idle = timers.set(timeout, idleMs);
      forward(header.push(chunk));
    }
    forward(header.end());
    if (!forwarded) throw new Error('tts stream: no audio');
    return { chars: text.length, fallback: false };
  } catch (err) {
    if (opts.signal.aborted || timedOut || forwarded) throw err;
  } finally {
    timers.clear(total);
    timers.clear(idle);
    opts.signal.removeEventListener('abort', abort);
  }
  return streamFallback(config, text, languageCode, opts, timers, totalMs);
}

/** The whole-clip call for a failed stream: one attempt, PCM at the stream's rate, delivered in one piece. */
async function streamFallback(
  config: Config,
  text: string,
  languageCode: string,
  opts: StreamOptions,
  timers: TimerApi,
  totalMs: number,
): Promise<StreamResult> {
  const ctl = new AbortController();
  const abort = (): void => ctl.abort();
  opts.signal.addEventListener('abort', abort, { once: true });
  const total = timers.set(abort, totalMs);
  try {
    // `text` is already cut, so the characters reported match those sent
    const r = await synthesize(config, text, languageCode, opts.onAttempt, {
      pace: opts.pace,
      ...(opts.speaker ? { speaker: opts.speaker } : {}),
      codec: 'linear16',
      sampleRate: config.ttsStreamSampleRate,
      once: true,
      signal: ctl.signal,
      ...(opts.onStatus ? { onStatus: opts.onStatus } : {}),
    });
    const pcm = stripWavHeader(Buffer.from(r.audio, 'base64'));
    if (pcm.length === 0) throw new Error('tts fallback: no audio');
    opts.onAudio(pcm);
    return { chars: r.chars, fallback: true };
  } finally {
    timers.clear(total);
    opts.signal.removeEventListener('abort', abort);
  }
}

export function translateInputLimit(config: Config, model: string): number {
  return model === config.translateModel ? config.translateMaxChars : config.translateFallbackMaxChars;
}

export interface TranslateResult {
  text: string;
  /** Characters actually sent to the service (for metering). */
  chars: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function translate(
  config: Config,
  input: string,
  source: string,
  target: string,
  onAttempt?: (chars: number) => void,
  onStatus?: (status: number) => void,
): Promise<TranslateResult> {
  const src = toTranslateCode(source);
  const tgt = toTranslateCode(target);
  const model = pickTranslateModel(src, tgt, config.translateModel, config.translateFallbackModel, config.translateLangs);
  const text = input.slice(0, translateInputLimit(config, model));
  const body: Record<string, string> = {
    input: text,
    source_language_code: src,
    target_language_code: tgt,
    model,
  };
  if (model === config.translateModel && config.translateMode !== '') body['mode'] = config.translateMode;

  for (let attempt = 0; ; attempt++) {
    onAttempt?.(text.length);
    const res = await fetch(config.translateUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-subscription-key': config.sarvamApiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { translated_text?: unknown };
      if (typeof json.translated_text !== 'string') throw new Error('translate: malformed response');
      return { text: json.translated_text, chars: text.length };
    }
    onStatus?.(res.status);
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt === 0) {
      await res.body?.cancel();
      await sleep(300);
      continue;
    }
    const raw = (await res.text()).split(config.sarvamApiKey).join('[redacted]');
    throw new Error(`translate failed: HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
}
