const END_MARKS = /[.?!।]$/;
const BOUNDARY = /[.?!।](?=\s+\S)/g;
const MIN_PARTIAL_PIECE = 20;
const REPEAT_LIMIT = 25;
const CARRY_LIMIT = 40;
const MAX_TAIL = 240;
const MIN_COMMA_PIECE = 60;
const WORD = /[\p{L}\p{N}'’-]+/gu;
const MAX_ALIGN_DISTANCE = 40;
const SKIP_LEAD = /[\s,.;:?!।]/;
const HAS_WORD = /[\p{L}\p{N}]/u;

interface Word {
  text: string;
  end: number;
}

function words(s: string): Word[] {
  return [...s.matchAll(WORD)].map((m) => ({ text: m[0].toLowerCase(), end: m.index + m[0].length }));
}

/** Cuts a stream of cumulative transcripts into sentences ready to translate. Pure, no I/O. */
export class Segmenter {
  private readonly prefixes = new Map<number, string>();
  private lastEmitted = '';
  private carried = '';
  /** The latest partial has words after the last cut. */
  private partialLeft = false;

  onPartial(utteranceIdx: number, text: string): string[] {
    const out = this.partial(utteranceIdx, text);
    this.partialLeft = HAS_WORD.test(text.slice((this.prefixes.get(utteranceIdx) ?? '').length));
    return out;
  }

  /** Words were heard that are in no sentence yet (a partial's tail or a carried fragment). */
  hasPending(): boolean {
    return this.partialLeft || this.carried !== '';
  }

  private partial(utteranceIdx: number, text: string): string[] {
    const offset = this.start(utteranceIdx, text);
    const tail = text.slice(offset);
    let end = -1;
    for (const m of tail.matchAll(BOUNDARY)) end = m.index + 1;
    if (end < 0) return this.cutLongTail(utteranceIdx, text, offset, tail);
    const piece = this.withCarried(tail.slice(0, end).trim());
    if (piece.length < MIN_PARTIAL_PIECE) {
      this.prefixes.set(utteranceIdx, text.slice(0, offset));
      return [];
    }
    this.prefixes.set(utteranceIdx, text.slice(0, offset + end));
    return [this.emit(piece)];
  }

  onFinal(utteranceIdx: number, text: string): string[] {
    const offset = this.start(utteranceIdx, text);
    this.prefixes.delete(utteranceIdx);
    this.partialLeft = false;
    const rest = text.slice(offset).trim();
    if (rest === '') return [];
    if (rest.length < REPEAT_LIMIT && this.lastEmitted.endsWith(rest)) return [];
    if (END_MARKS.test(rest)) return [this.emit(this.withCarried(rest))];
    if (rest.length >= CARRY_LIMIT) return [this.emit(this.withCarried(rest))];
    this.carried = this.withCarried(rest);
    return [];
  }

  hasCarry(): boolean {
    return this.carried !== '';
  }

  // Bounds un-emitted text without a sentence boundary: cut at a comma, else at a word boundary.
  private cutLongTail(utteranceIdx: number, text: string, offset: number, tail: string): string[] {
    if (tail.length <= MAX_TAIL) {
      this.prefixes.set(utteranceIdx, text.slice(0, offset));
      return [];
    }
    let cut = -1;
    for (const m of tail.slice(0, MAX_TAIL).matchAll(/,(?=\s)/g)) cut = m.index + 1;
    if (cut < MIN_COMMA_PIECE) {
      cut = -1;
      for (const m of tail.slice(0, MAX_TAIL + 1).matchAll(/\s/g)) cut = m.index;
      if (cut <= 0) cut = MAX_TAIL;
    }
    const piece = tail.slice(0, cut).trim();
    this.prefixes.set(utteranceIdx, text.slice(0, offset + cut));
    return piece === '' ? [] : [this.emit(this.withCarried(piece))];
  }

  flush(): string[] {
    if (this.carried === '') return [];
    const out = this.carried;
    this.carried = '';
    this.lastEmitted = out;
    return [out];
  }

  // Start of the un-emitted text in `text`, following the service's revisions of the emitted prefix.
  private start(utteranceIdx: number, text: string): number {
    const prefix = this.prefixes.get(utteranceIdx) ?? '';
    let offset = this.locate(prefix, text);
    // Nothing emitted yet: keep the text as the service wrote it (a leading "..." stays).
    if (prefix === '') return offset;
    while (offset < text.length && SKIP_LEAD.test(text.charAt(offset))) offset++;
    return offset;
  }

  private locate(prefix: string, text: string): number {
    if (text.startsWith(prefix)) return prefix.length;
    const pw = words(prefix);
    const tw = words(text);
    for (const n of [4, 3, 2]) {
      if (pw.length < n) continue;
      const key = pw.slice(-n).map((w) => w.text);
      let best = -1;
      for (let i = 0; i + n <= tw.length; i++) {
        if (!key.every((k, j) => tw[i + j]?.text === k)) continue;
        const end = tw[i + n - 1]?.end ?? 0;
        if (best < 0 || Math.abs(end - prefix.length) < Math.abs(best - prefix.length)) best = end;
      }
      if (best >= 0 && Math.abs(best - prefix.length) <= MAX_ALIGN_DISTANCE) return best;
    }
    let pos = Math.min(prefix.length, text.length);
    while (pos < text.length && !/\s/.test(text.charAt(pos))) pos++;
    return pos;
  }

  private withCarried(piece: string): string {
    return this.carried === '' ? piece : `${this.carried} ${piece}`;
  }

  private emit(piece: string): string {
    this.carried = '';
    this.lastEmitted = piece;
    return piece;
  }
}
