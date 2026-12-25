const END_MARKS = /[.?!।]$/;
const BOUNDARY = /[.?!।](?=\s+\S)/g;
/** A clause mark (`,` `;` `:` or a dash) followed by whitespace and at least one more word. */
const CLAUSE_MARK = /(?:[,;:—–]|\s-)(?=\s+[\p{L}\p{N}])/gu;
const MIN_PARTIAL_PIECE = 20;
const REPEAT_LIMIT = 25;
const CARRY_LIMIT = 40;
const MAX_TAIL = 240;
const MIN_COMMA_PIECE = 60;
const WORD = /[\p{L}\p{N}'’-]+/gu;
const MAX_ALIGN_DISTANCE = 40;
const SKIP_LEAD = /[\s,.;:?!।]/;
const HAS_WORD = /[\p{L}\p{N}]/u;
/** Words a clause cut needs at least. */
const CLAUSE_MIN_WORDS = 4;
/** Pending words the wait limit needs before it cuts, and the newest words it leaves for the service to revise. */
const WAIT_MIN_WORDS = 8;
const WAIT_KEEP_WORDS = 2;

export const DEFAULT_CLAUSE_MIN_CHARS = 45;
export const DEFAULT_MAX_WAIT_MS = 6_000;

/** `sentence`: ends at an end mark or with the utterance; `clause`: cut inside a sentence. */
export type Part = 'clause' | 'sentence';

export interface Piece {
  text: string;
  part: Part;
}

export interface SegmenterOptions {
  /** Shortest piece cut at a clause mark; 0 switches clause cutting off (round 2 behaviour). */
  clauseMinChars?: number;
  /** Un-emitted words pending longer than this are cut, leaving the newest two; 0 switches the wait limit off. */
  maxWaitMs?: number;
  /** Clock in ms (tests move it by hand). */
  now?: () => number;
}

interface Word {
  text: string;
  end: number;
}

function words(s: string): Word[] {
  return [...s.matchAll(WORD)].map((m) => ({ text: m[0].toLowerCase(), end: m.index + m[0].length }));
}

/** Words with a letter or digit (a lone ` - ` is not a word). */
const realWords = (s: string): Word[] => words(s).filter((w) => HAS_WORD.test(w.text));

/** Cuts a stream of cumulative transcripts into sentences ready to translate. Pure, no I/O. */
export class Segmenter {
  private readonly prefixes = new Map<number, string>();
  private lastEmitted = '';
  private carried = '';
  /** The latest partial has words after the last cut. */
  private partialLeft = false;
  private readonly clauseMinChars: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  /** The latest partial of the current utterance, for the wait limit's check on a timer tick. */
  private latest: { idx: number; text: string } | undefined;
  /** When the first un-emitted word of the current utterance was heard. */
  private pendingSince: number | undefined;

  constructor(opts: SegmenterOptions = {}) {
    this.clauseMinChars = opts.clauseMinChars ?? DEFAULT_CLAUSE_MIN_CHARS;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.now = opts.now ?? Date.now;
  }

  onPartial(utteranceIdx: number, text: string): string[] {
    return texts(this.partialPieces(utteranceIdx, text));
  }

  partialPieces(utteranceIdx: number, text: string): Piece[] {
    if (this.latest !== undefined && this.latest.idx !== utteranceIdx) this.pendingSince = undefined;
    this.latest = { idx: utteranceIdx, text };
    const out = this.partial(utteranceIdx, text);
    this.partialLeft = HAS_WORD.test(text.slice((this.prefixes.get(utteranceIdx) ?? '').length));
    return out;
  }

  /** The session's timer tick: applies the wait limit to the latest partial. */
  tickPieces(): Piece[] {
    if (this.maxWaitMs <= 0 || this.latest === undefined) return [];
    return this.partialPieces(this.latest.idx, this.latest.text);
  }

  /** Words were heard that are in no sentence yet (a partial's tail or a carried fragment). */
  hasPending(): boolean {
    return this.partialLeft || this.carried !== '';
  }

  private get clauseOn(): boolean {
    return this.clauseMinChars > 0;
  }

  private partial(utteranceIdx: number, text: string): Piece[] {
    const offset = this.start(utteranceIdx, text);
    const tail = text.slice(offset);
    const now = this.now();
    if (!HAS_WORD.test(tail)) this.pendingSince = undefined;
    else this.pendingSince ??= now;

    let end = -1;
    for (const m of tail.matchAll(BOUNDARY)) end = m.index + 1;
    let cut: { at: number; part: Part } | null = null;
    if (end >= 0) {
      if (this.withCarried(tail.slice(0, end).trim()).length >= MIN_PARTIAL_PIECE) cut = { at: end, part: 'sentence' };
      // too short alone: emitted with the following text at its first clause mark (or, later, sentence boundary)
      else if (this.clauseOn) cut = this.clauseCut(tail, end, 'first');
    } else {
      if (this.clauseOn) cut = this.clauseCut(tail, 0, 'last');
      cut ??= this.longTailCut(tail);
    }
    cut ??= this.waitCut(tail, now);
    if (cut === null) {
      this.prefixes.set(utteranceIdx, text.slice(0, offset));
      return [];
    }
    this.prefixes.set(utteranceIdx, text.slice(0, offset + cut.at));
    this.pendingSince = HAS_WORD.test(tail.slice(cut.at)) ? now : undefined;
    const piece = tail.slice(0, cut.at).trim();
    return piece === '' ? [] : [this.emit(this.withCarried(piece), cut.part)];
  }

  /** The first (or last) clause mark at or after `from` whose piece is long enough. */
  private clauseCut(tail: string, from: number, which: 'first' | 'last'): { at: number; part: Part } | null {
    let at = -1;
    for (const m of tail.matchAll(CLAUSE_MARK)) {
      if (m.index < from) continue;
      const end = m.index + m[0].length;
      const piece = this.withCarried(tail.slice(0, end).trim());
      if (piece.length < this.clauseMinChars || realWords(piece).length < CLAUSE_MIN_WORDS) continue;
      at = end;
      if (which === 'first') break;
    }
    return at < 0 ? null : { at, part: 'clause' };
  }

  /** Words pending longer than `maxWaitMs`: cut at a word boundary, leaving the newest two words. */
  private waitCut(tail: string, now: number): { at: number; part: Part } | null {
    if (this.maxWaitMs <= 0 || this.pendingSince === undefined || now - this.pendingSince <= this.maxWaitMs) return null;
    const ws = realWords(tail);
    if (ws.length < WAIT_MIN_WORDS) return null;
    const last = ws[ws.length - 1 - WAIT_KEEP_WORDS];
    return last === undefined ? null : { at: last.end, part: 'clause' };
  }

  onFinal(utteranceIdx: number, text: string): string[] {
    return texts(this.finalPieces(utteranceIdx, text));
  }

  finalPieces(utteranceIdx: number, text: string): Piece[] {
    const offset = this.start(utteranceIdx, text);
    this.prefixes.delete(utteranceIdx);
    this.partialLeft = false;
    if (this.latest?.idx === utteranceIdx) this.latest = undefined;
    this.pendingSince = undefined;
    const rest = text.slice(offset).trim();
    if (rest === '') return [];
    if (rest.length < REPEAT_LIMIT && this.lastEmitted.endsWith(rest)) return [];
    if (END_MARKS.test(rest)) return [this.emit(this.withCarried(rest), 'sentence')];
    if (rest.length >= CARRY_LIMIT) return [this.emit(this.withCarried(rest), 'sentence')];
    this.carried = this.withCarried(rest);
    return [];
  }

  hasCarry(): boolean {
    return this.carried !== '';
  }

  // Bounds un-emitted text without a sentence boundary: cut at a comma, else at a word boundary.
  private longTailCut(tail: string): { at: number; part: Part } | null {
    if (tail.length <= MAX_TAIL) return null;
    let cut = -1;
    for (const m of tail.slice(0, MAX_TAIL).matchAll(/,(?=\s)/g)) cut = m.index + 1;
    if (cut < MIN_COMMA_PIECE) {
      cut = -1;
      for (const m of tail.slice(0, MAX_TAIL + 1).matchAll(/\s/g)) cut = m.index;
      if (cut <= 0) cut = MAX_TAIL;
    }
    return { at: cut, part: 'clause' };
  }

  flush(): string[] {
    return texts(this.flushPieces());
  }

  flushPieces(): Piece[] {
    if (this.carried === '') return [];
    const out = this.carried;
    this.carried = '';
    this.lastEmitted = out;
    return [{ text: out, part: 'sentence' }];
  }

  // Start of the un-emitted text in `text`, following the service's revisions of the emitted prefix.
  private start(utteranceIdx: number, text: string): number {
    const prefix = this.prefixes.get(utteranceIdx) ?? '';
    let offset = this.locate(prefix, text);
    // Nothing emitted yet: keep the text as the service wrote it (a leading "..." stays).
    if (prefix === '') return offset;
    while (offset < text.length && this.skipsLead(text, offset)) offset++;
    return offset;
  }

  /** Punctuation left at the start of the un-emitted text by a cut; with clause cutting, a dash too. */
  private skipsLead(text: string, at: number): boolean {
    const ch = text.charAt(at);
    if (SKIP_LEAD.test(ch)) return true;
    if (!this.clauseOn) return false;
    return ch === '—' || ch === '–' || (ch === '-' && /\s/.test(text.charAt(at + 1)));
  }

  // Aligned by words with letters or digits only, so a revised dash or quote is no part of a key.
  private locate(prefix: string, text: string): number {
    if (text.startsWith(prefix)) return prefix.length;
    const pw = realWords(prefix);
    const tw = realWords(text);
    const near = (end: number): boolean => Math.abs(end - prefix.length) <= MAX_ALIGN_DISTANCE;
    for (const n of [4, 3, 2]) {
      if (pw.length < n) continue;
      const k = match(pw.slice(-n), tw, prefix.length);
      if (k >= 0 && near(tw[k]!.end)) return tw[k]!.end;
    }
    // The last emitted word itself was revised ("buy" to "by"): align on the words before it, then step past its
    // revision when that starts with the same letter (otherwise it may be new speech, which must not be lost).
    const last = pw[pw.length - 1];
    for (const n of [3, 2]) {
      if (last === undefined || pw.length < n + 1) continue;
      const k = match(pw.slice(-n - 1, -1), tw, pw[pw.length - 2]!.end);
      if (k < 0) continue;
      const next = tw[k + 1];
      const end = next !== undefined && next.text.charAt(0) === last.text.charAt(0) ? next.end : tw[k]!.end;
      if (near(end)) return end;
    }
    let pos = Math.min(prefix.length, text.length);
    while (pos < text.length && !/\s/.test(text.charAt(pos))) pos++;
    return pos;
  }

  private withCarried(piece: string): string {
    return this.carried === '' ? piece : `${this.carried} ${piece}`;
  }

  private emit(text: string, part: Part): Piece {
    this.carried = '';
    this.lastEmitted = text;
    return { text, part };
  }
}

const texts = (pieces: Piece[]): string[] => pieces.map((p) => p.text);

/** Index in `tw` of the last word of the occurrence of `key` ending nearest `target`, or -1. */
function match(key: Word[], tw: Word[], target: number): number {
  const n = key.length;
  let best = -1;
  for (let i = 0; i + n <= tw.length; i++) {
    if (!key.every((k, j) => tw[i + j]?.text === k.text)) continue;
    const at = i + n - 1;
    if (best < 0 || Math.abs(tw[at]!.end - target) < Math.abs(tw[best]!.end - target)) best = at;
  }
  return best;
}
