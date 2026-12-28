// Sarvam's chat completions, streamed as server-sent events, for the Explain call.
import type { Config } from './config.js';
import { realTimers, type TimerApi } from './sarvam.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResult {
  usage: ChatUsage | null;
  /** The answer's last `finish_reason` (`length`: cut at `max_tokens`), null when none came. */
  finishReason: string | null;
}

export interface ChatOptions {
  /** Aborted by the caller (interrupt, client gone): the promise rejects with code `aborted`. */
  signal: AbortSignal;
  /** Answer text as it arrives. */
  onContent: (text: string) => void;
  /** Characters of reasoning text as they arrive: metered, never passed on. */
  onReasoning?: (chars: number) => void;
  /** Each attempt, when it is sent, with its input characters (for metering). */
  onAttempt?: (inputChars: number) => void;
  /** The usage chunk of the attempt that answered. */
  onUsage?: (usage: ChatUsage) => void;
  /** Status of every response that is not OK. */
  onStatus?: (status: number) => void;
  timers?: TimerApi;
  /** From sending until the first byte of the answer (default 20 s), per attempt. */
  firstByteTimeoutMs?: number;
  /** The whole call, retry included (default 45 s). */
  totalTimeoutMs?: number;
}

/** `upstream`: an `error` object inside a 200 stream. */
export type ChatErrorCode = 'aborted' | 'timeout' | 'network' | 'http' | 'malformed' | 'upstream';

export class ChatError extends Error {
  constructor(
    readonly code: ChatErrorCode,
    readonly status?: number,
  ) {
    super(status === undefined ? `chat: ${code}` : `chat: ${code} ${status}`);
  }
}

/** Longest undecoded text held while waiting for a line end. */
const MAX_PENDING_TEXT = 1_000_000;

/** Characters of all message contents: the basis of the input estimate. */
export const inputChars = (messages: readonly ChatMessage[]): number =>
  messages.reduce((n, m) => n + m.content.length, 0);

export function chatBody(config: Config, messages: readonly ChatMessage[]): Record<string, unknown> {
  return {
    model: config.explainModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: config.explainMaxTokens,
    temperature: config.explainTemperature,
    ...(config.explainReasoningEffort !== '' ? { reasoning_effort: config.explainReasoningEffort } : {}),
  };
}

/**
 * One streamed answer. A network error or a 5xx before any answer text was handed on is retried once at once; a 429,
 * any other status, a timeout or a failure after answer text is not.
 */
export async function chatStream(
  config: Config,
  messages: readonly ChatMessage[],
  opts: ChatOptions,
): Promise<ChatResult> {
  const timers = opts.timers ?? realTimers;
  if (opts.signal.aborted) throw new ChatError('aborted');
  const body = JSON.stringify(chatBody(config, messages));
  const chars = inputChars(messages);
  let timedOut = false;
  let ctl = new AbortController();
  const onAbort = (): void => ctl.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  const total = timers.set(() => {
    timedOut = true;
    ctl.abort();
  }, opts.totalTimeoutMs ?? 45_000);
  let contentSeen = false;
  try {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) ctl = new AbortController();
      try {
        return await attemptOnce(config, body, chars, ctl, opts, timers, () => (timedOut = true), () => (contentSeen = true));
      } catch (err) {
        if (opts.signal.aborted) throw new ChatError('aborted');
        if (timedOut) throw new ChatError('timeout');
        const e = err instanceof ChatError ? err : new ChatError('network');
        const retryable = e.code === 'network' || (e.code === 'http' && (e.status ?? 0) >= 500);
        if (!retryable || contentSeen || attempt > 0) throw e;
      }
    }
  } finally {
    timers.clear(total);
    opts.signal.removeEventListener('abort', onAbort);
  }
}

async function attemptOnce(
  config: Config,
  body: string,
  chars: number,
  ctl: AbortController,
  opts: ChatOptions,
  timers: TimerApi,
  markTimeout: () => void,
  markContent: () => void,
): Promise<ChatResult> {
  let firstByte: unknown = timers.set(() => {
    markTimeout();
    ctl.abort();
  }, opts.firstByteTimeoutMs ?? 20_000);
  const clearFirst = (): void => {
    if (firstByte === undefined) return;
    timers.clear(firstByte);
    firstByte = undefined;
  };
  try {
    opts.onAttempt?.(chars);
    let res: Response;
    try {
      res = await fetch(config.explainChatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-subscription-key': config.sarvamApiKey },
        body,
        signal: ctl.signal,
      });
    } catch {
      throw new ChatError('network');
    }
    if (!res.ok || !res.body) {
      opts.onStatus?.(res.status);
      await res.body?.cancel().catch(() => undefined);
      throw new ChatError('http', res.status);
    }
    const decoder = new TextDecoder();
    let pending = '';
    let usage: ChatUsage | null = null;
    let finishReason: string | null = null;
    let done = false;
    const onLine = (raw: string): void => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        done = true;
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof msg !== 'object' || msg === null) return;
      const m = msg as { choices?: unknown; usage?: unknown; error?: unknown };
      // the service failed mid-answer although the status was 200: the answer is not complete (its text is not kept)
      if (m.error !== undefined && m.error !== null) throw new ChatError('upstream');
      const choice = Array.isArray(m.choices)
        ? (m.choices[0] as { delta?: unknown; finish_reason?: unknown } | undefined)
        : undefined;
      const delta = choice && typeof choice.delta === 'object' && choice.delta !== null ? (choice.delta as Record<string, unknown>) : null;
      if (choice && typeof choice.finish_reason === 'string' && /^[a-z_]{1,40}$/.test(choice.finish_reason)) {
        finishReason = choice.finish_reason;
      }
      if (delta) {
        if (typeof delta['reasoning_content'] === 'string' && delta['reasoning_content'] !== '') {
          opts.onReasoning?.(delta['reasoning_content'].length);
        }
        if (typeof delta['content'] === 'string' && delta['content'] !== '') {
          markContent();
          opts.onContent(delta['content']);
        }
      }
      const u = m.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null | undefined;
      if (u && typeof u === 'object') {
        const p = u.prompt_tokens;
        const c = u.completion_tokens;
        if (typeof p === 'number' && Number.isFinite(p) && p >= 0 && typeof c === 'number' && Number.isFinite(c) && c >= 0) {
          usage = { promptTokens: p, completionTokens: c };
          opts.onUsage?.(usage);
        }
      }
    };
    try {
      for await (const chunk of res.body) {
        clearFirst();
        pending += decoder.decode(chunk as Uint8Array, { stream: true });
        let at: number;
        while (!done && (at = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, at);
          pending = pending.slice(at + 1);
          onLine(line);
        }
        if (done) break;
        if (pending.length > MAX_PENDING_TEXT) throw new ChatError('malformed');
      }
      if (!done) {
        pending += decoder.decode();
        if (pending !== '') onLine(pending);
      }
    } catch (err) {
      if (err instanceof ChatError) throw err;
      throw new ChatError('network');
    }
    if (done) await res.body.cancel().catch(() => undefined);
    return { usage, finishReason };
  } finally {
    clearFirst();
  }
}
