import { languageName } from './languages.js';
import type { RelayFinal } from './messages.js';
import { AUTO_LANG } from './settings.js';

export interface SubtitleView {
  /** Main line: the translation, or the source text when there is none. */
  main: string | null;
  /** The original sentence shown smaller above the main line, only when a translation exists. */
  original: string | null;
  /** The final asked for a translation and it failed. */
  notTranslated: boolean;
  /** Live text still being spoken, in the spoken language. */
  partial: string | null;
}

export interface SubtitleOptions {
  now: () => number;
  /** A line stays this long after the last speech (partial or final). */
  holdMs?: number;
  /** A final waiting for an earlier id is shown anyway after this long. */
  gapMs?: number;
  /** Longest live partial shown; longer ones show their tail. */
  partialChars?: number;
}

const EMPTY: SubtitleView = { main: null, original: null, notTranslated: false, partial: null };

/** What the subtitle box shows, given the relay's partials and finals. Pure apart from the injected clock. */
export class SubtitleState {
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly gapMs: number;
  private readonly partialChars: number;
  private nextId = 0;
  private readonly pending = new Map<number, { final: RelayFinal; at: number }>();
  private current: RelayFinal | null = null;
  private partial = '';
  private lastSpeechAt = -Infinity;

  constructor(opts: SubtitleOptions) {
    this.now = opts.now;
    this.holdMs = opts.holdMs ?? 8_000;
    this.gapMs = opts.gapMs ?? 2_000;
    this.partialChars = opts.partialChars ?? 120;
  }

  /** A new relay connection starts its ids at 0 again. */
  reset(): void {
    this.nextId = 0;
    this.pending.clear();
    this.current = null;
    this.partial = '';
    this.lastSpeechAt = -Infinity;
  }

  onPartial(text: string): void {
    this.lastSpeechAt = this.now();
    this.partial = text;
  }

  onFinal(final: RelayFinal): void {
    const now = this.now();
    this.lastSpeechAt = now;
    if (final.id < this.nextId || this.pending.has(final.id)) return;
    this.pending.set(final.id, { final, at: now });
    this.release(now);
  }

  view(): SubtitleView {
    const now = this.now();
    this.release(now);
    if (now - this.lastSpeechAt >= this.holdMs) {
      this.current = null;
      this.partial = '';
      return EMPTY;
    }
    const c = this.current;
    const partial = this.livePartial();
    if (!c) return { ...EMPTY, partial };
    if (c.translated) {
      return { main: c.translated.text, original: c.source.text, notTranslated: false, partial };
    }
    return { main: c.source.text, original: null, notTranslated: c.error === 'translate_failed', partial };
  }

  /** When the view will next change without new input, or null if never. */
  nextChangeAt(): number | null {
    const times: number[] = [];
    const expiry = this.lastSpeechAt + this.holdMs;
    if ((this.current || this.partial) && expiry > this.now()) times.push(expiry);
    for (const p of this.pending.values()) times.push(p.at + this.gapMs);
    return times.length ? Math.min(...times) : null;
  }

  /** Shows finals in id order; a gap that stays open for `gapMs` is skipped. */
  private release(now: number): void {
    for (;;) {
      const next = this.pending.get(this.nextId);
      if (next) {
        this.pending.delete(this.nextId);
        this.current = next.final;
        this.nextId++;
        continue;
      }
      if (this.pending.size === 0) return;
      const lowest = Math.min(...this.pending.keys());
      if (now - (this.pending.get(lowest) as { at: number }).at < this.gapMs) return;
      this.nextId = lowest;
    }
  }

  /** The partial without the sentence already shown as a final, cut to its tail. */
  private livePartial(): string | null {
    const shown = this.current?.source.text;
    let text = (shown ? afterWords(this.partial, shown) : this.partial).trim();
    if (!text) return null;
    if (text.length > this.partialChars) {
      const cut = text.length - this.partialChars;
      const space = text.indexOf(' ', cut);
      text = '…' + (space >= 0 && space < text.length - 1 ? text.slice(space + 1) : text.slice(cut));
    }
    return text;
  }
}

const norm = (w: string): string => w.toLowerCase().replace(/[\p{P}\p{S}]/gu, '');

/**
 * The part of `partial` after the last place the final ends. The speech service revises earlier words, so this
 * aligns by words (the final's last few, ignoring case and punctuation), not by character position. When the end of
 * the final is not found the partial is returned whole.
 */
export function afterWords(partial: string, final: string): string {
  const words = partial.split(/\s+/).filter(Boolean);
  const key = final.split(/\s+/).map(norm).filter(Boolean).slice(-3);
  if (key.length === 0) return partial;
  const p = words.map(norm);
  for (let i = p.length - key.length; i >= 0; i--) {
    if (key.every((k, j) => p[i + j] === k)) return words.slice(i + key.length).join(' ');
  }
  return partial;
}

const MESSAGES: Record<string, string> = {
  quota: 'Free minutes used up',
  budget_daily: "Samjhao has reached today's limit — try again tomorrow",
  budget_total: 'Samjhao has used up its total budget',
  busy: 'The relay is busy — try again in a minute',
  session_limit: 'Session time limit reached — press Start to continue',
  auth_unavailable: 'Sign-in is not available on this relay yet',
  stt_unavailable: 'Speech service not available right now — try again later',
  bad_target: 'The relay does not support this language',
  bad_source: "That spoken language isn't supported. Try Auto-detect.",
  not_invoked: "Click the Samjhao icon in the toolbar (or press Alt+Shift+S) on the video's tab to start.",
  cant_run: "Samjhao can't run on this page.",
  capture_failed: "Could not capture this tab's audio",
  relay_unreachable: 'Relay not reachable — is it running?',
  relay_closed: 'Lost the connection to the relay',
  relay_no_answer: 'Relay did not answer',
  bad_relay_url: 'The relay URL in Settings is not valid',
};

/** The status line while live: "Live · English (detected) → Tamil". */
export function liveStatus(sourceLang: string, targetLang: string, detected: string | null): string {
  const to = languageName(targetLang);
  if (sourceLang !== AUTO_LANG) return `Live · ${languageName(sourceLang)} → ${to}`;
  return detected ? `Live · ${languageName(detected)} (detected) → ${to}` : `Live · Auto-detect → ${to}`;
}

/** Plain message for a relay or extension error code. */
export function errorMessage(code: string | null | undefined): string {
  if (code && Object.hasOwn(MESSAGES, code)) return MESSAGES[code] as string;
  return `Something went wrong (${code || 'unknown'})`;
}
