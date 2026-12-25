const END_MARKS = /[.?!।]$/;
const BOUNDARY = /[.?!।](?=\s+\S)/g;
const MIN_PARTIAL_PIECE = 20;
const REPEAT_LIMIT = 25;

/** Cuts a stream of cumulative transcripts into sentences ready to translate. Pure, no I/O. */
export class Segmenter {
  private readonly offsets = new Map<number, number>();
  private lastEmitted = '';
  private carried = '';

  onPartial(utteranceIdx: number, text: string): string[] {
    const offset = this.offsets.get(utteranceIdx) ?? 0;
    if (offset > text.length) return [];
    const tail = text.slice(offset);
    let end = -1;
    for (const m of tail.matchAll(BOUNDARY)) end = m.index + 1;
    if (end < 0) return [];
    const piece = this.withCarried(tail.slice(0, end).trim());
    if (piece.length < MIN_PARTIAL_PIECE) return [];
    this.offsets.set(utteranceIdx, offset + end);
    return [this.emit(piece)];
  }

  onFinal(utteranceIdx: number, text: string): string[] {
    const offset = this.offsets.get(utteranceIdx) ?? 0;
    this.offsets.delete(utteranceIdx);
    if (offset > text.length) return [];
    const rest = text.slice(offset).trim();
    if (rest === '') return [];
    if (rest.length < REPEAT_LIMIT && this.lastEmitted.endsWith(rest)) return [];
    if (END_MARKS.test(rest)) return [this.emit(this.withCarried(rest))];
    this.carried = this.withCarried(rest);
    return [];
  }

  flush(): string[] {
    if (this.carried === '') return [];
    const out = this.carried;
    this.carried = '';
    this.lastEmitted = out;
    return [out];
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
