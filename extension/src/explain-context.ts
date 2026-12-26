// Pure: the transcript sent as the call's `context`: the stored sentences of the video from 120 s before to 5 s
// after the pause (source-language text), else the current session's transcript lines; the latest kept within the
// caps. Never the video's link or title.
import type { SentenceRow } from './history.js';
import type { TranscriptEntry } from './transcript.js';
import type { ContextSentence } from './explain-messages.js';

export const CONTEXT_BEFORE_SEC = 120;
export const CONTEXT_AFTER_SEC = 5;
export const CONTEXT_MAX_SENTENCES = 200;
export const CONTEXT_MAX_CHARS = 6_000;

export interface CallContext {
  videoSec: number | null;
  sentences: ContextSentence[];
  source: 'stored' | 'session';
}

/** The latest sentences within 200 and `maxChars` characters, oldest first. */
export function capLatest(sentences: readonly ContextSentence[], maxChars = CONTEXT_MAX_CHARS): ContextSentence[] {
  const out: ContextSentence[] = [];
  let chars = 0;
  for (const s of sentences.slice(-CONTEXT_MAX_SENTENCES).reverse()) {
    if (chars + s.text.length > maxChars) break;
    chars += s.text.length;
    out.push(s);
  }
  return out.reverse();
}

const clean = (t: string): string => t.replace(/\s+/g, ' ').trim();

/**
 * `stored`: the video's stored sentences (null in an incognito tab or without a known video); `session`: the live
 * transcript list. With a known `videoSec` the stored window is [videoSec − 120, videoSec + 5] by the sentence's start;
 * without it, the latest stored sentences. Null when neither gives a sentence.
 */
export function buildContext(
  videoSec: number | null,
  stored: readonly SentenceRow[] | null,
  session: readonly TranscriptEntry[],
  maxChars = CONTEXT_MAX_CHARS,
): CallContext | null {
  if (stored && stored.length > 0) {
    const rows = stored
      .filter((r) => r.videoSec !== null && clean(r.source) !== '')
      .filter((r) => videoSec === null || ((r.videoSec as number) >= videoSec - CONTEXT_BEFORE_SEC && (r.videoSec as number) <= videoSec + CONTEXT_AFTER_SEC))
      .sort((a, b) => (a.videoSec as number) - (b.videoSec as number) || a.seq - b.seq);
    // a sentence stored once per subtitle language: the same spoken text at the same time is sent once
    const seen = new Set<string>();
    const sentences: ContextSentence[] = [];
    for (const r of rows) {
      const text = clean(r.source);
      const key = `${Math.round(r.videoSec as number)}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sentences.push({ sec: r.videoSec, text });
    }
    const kept = capLatest(sentences, maxChars);
    if (kept.length > 0) return { videoSec, sentences: kept, source: 'stored' };
  }
  const lines = capLatest(
    session.map((e) => ({ sec: null, text: clean(e.source) })).filter((s) => s.text !== ''),
    maxChars,
  );
  return lines.length > 0 ? { videoSec, sentences: lines, source: 'session' } : null;
}

export const NO_CONTEXT_TEXT = 'Play the video with Samjhao on first, then pause and ask.';
