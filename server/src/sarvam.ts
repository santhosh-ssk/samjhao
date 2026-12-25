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
  return new URLSearchParams({
    language_code: source,
    model: config.sttModel,
    mode: target === 'en-IN' ? 'translate' : 'transcribe',
    sample_rate: '16000',
    encoding: 'linear16',
    stream_type: config.sttStreamType,
  });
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

export async function synthesize(
  config: Config,
  input: string,
  languageCode: string,
  onAttempt?: (chars: number) => void,
): Promise<SynthesizeResult> {
  const text = cutAtWhitespace(input, config.ttsMaxChars);
  const body = JSON.stringify({
    text,
    language_code: languageCode,
    model: config.ttsModel,
    speaker: config.ttsSpeaker,
    pace: config.ttsPace,
    speech_sample_rate: config.ttsSampleRate,
    output_audio_codec: config.ttsCodec,
  });

  for (let attempt = 0; ; attempt++) {
    onAttempt?.(text.length);
    const res = await fetch(config.ttsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-subscription-key': config.sarvamApiKey },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { audios?: unknown };
      const first = Array.isArray(json.audios) ? (json.audios[0] as unknown) : undefined;
      if (typeof first !== 'string' || first === '') throw new Error('tts: malformed response');
      return { audio: first, chars: text.length };
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt === 0) {
      await res.body?.cancel();
      await sleep(300);
      continue;
    }
    const raw = (await res.text()).split(config.sarvamApiKey).join('[redacted]');
    throw new Error(`tts failed: HTTP ${res.status}: ${raw.slice(0, 200)}`);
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
