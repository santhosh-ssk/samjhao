// Pure: what the extension remembers about each video (transcript with video times, key frames) and the rules for
// writing it. The records live only in the extension's own IndexedDB (`history-idb.ts`); this module sees them through
// `HistoryBackend`, so the rules are tested against an in-memory fake. Nothing here is ever sent anywhere.

/** At most this many videos; adding one more deletes the one seen least recently, with its rows. */
export const MAX_VIDEOS = 50;
/** At most this many sentences per video; the oldest are dropped. */
export const MAX_SENTENCES = 5_000;
/** At most this many key frames per video; when full, no new ones are kept. */
export const MAX_FRAMES = 300;
export const MAX_TITLE_CHARS = 200;
/** Longest sentence text kept (the relay cuts far shorter pieces). */
export const MAX_TEXT_CHARS = 2_000;
/** Same source text this close (seconds) to a stored sentence is the same sentence heard again. */
export const DUPLICATE_SEC = 2;
/** A reported video time older than this (ms) is not used: the page has no usable video any more. */
export const STALE_TIME_MS = 5_000;

export interface VideoRecord {
  key: string;
  /** The link as first seen. */
  url: string;
  title: string;
  site: string;
  firstSeen: number;
  lastSeen: number;
  durationSec: number | null;
  /** Subtitle languages used. */
  targets: string[];
  /** Number of stored sentences and frames. */
  sentences: number;
  frames: number;
  /** The page's video could not be read (protected or cross-origin): no frames are kept for it. */
  framesUnavailable: boolean;
  /** Next sequence number of this video's sentences and frames. */
  nextSeq: number;
}

export type Part = 'sentence' | 'clause';

export interface SentenceRow {
  videoKey: string;
  seq: number;
  /** The video's own time when the sentence began; null on a page without a usable video. */
  videoSec: number | null;
  /** The video's time when the sentence was cut. */
  videoEndSec: number | null;
  wallTime: number;
  sourceLang: string;
  source: string;
  targetLang: string;
  translated: string | null;
  part?: Part;
}

export interface FrameRow {
  videoKey: string;
  seq: number;
  videoSec: number;
  wallTime: number;
  width: number;
  height: number;
  blob: Blob;
}

/** What the service worker knows about the page when it writes. */
export interface VideoInfo {
  key: string;
  url: string;
  site: string;
  title: string;
  durationSec: number | null;
  framesUnavailable: boolean;
}

export type NewSentence = Omit<SentenceRow, 'videoKey' | 'seq'>;
export type NewFrame = Omit<FrameRow, 'videoKey' | 'seq'>;

export type WriteOp =
  | { op: 'putVideo'; video: VideoRecord }
  | { op: 'putSentence'; row: SentenceRow }
  | { op: 'deleteSentence'; videoKey: string; seq: number }
  | { op: 'putFrame'; row: FrameRow }
  /** The video record and all its sentences and frames. */
  | { op: 'deleteVideo'; key: string };

/** The storage the rules run on: IndexedDB in the extension, a fake in tests. */
export interface HistoryBackend {
  getVideo(key: string): Promise<VideoRecord | undefined>;
  listVideos(): Promise<VideoRecord[]>;
  /** A video's sentences in sequence order. */
  sentences(key: string): Promise<SentenceRow[]>;
  /** A video's frames in sequence order. */
  frames(key: string): Promise<FrameRow[]>;
  /** Applies all operations in one transaction: all or none. */
  write(ops: readonly WriteOp[]): Promise<void>;
}

const near = (a: number | null, b: number | null): boolean => a !== null && b !== null && Math.abs(a - b) <= DUPLICATE_SEC;

/**
 * Re-watching a part must not store it twice: the same source text with a start time within 2 s. A start is first
 * written as the cut time and corrected once the relay's listening wait is known, so cut times within 2 s count too.
 */
export function isDuplicate(
  a: Pick<SentenceRow, 'source' | 'videoSec' | 'videoEndSec'>,
  b: Pick<SentenceRow, 'source' | 'videoSec' | 'videoEndSec'>,
): boolean {
  if (a.source.trim() !== b.source.trim()) return false;
  return near(a.videoSec, b.videoSec) || near(a.videoEndSec, b.videoEndSec);
}

/** The latest video time the content script reported. */
export interface ReportedTime {
  sec: number;
  durationSec: number | null;
  paused: boolean;
  /** Wall-clock ms when it arrived. */
  at: number;
}

/** The video time a sentence is stamped with when it arrives: the latest report, or null without a recent one. */
export function cutTime(t: ReportedTime | null, now: number): number | null {
  if (t === null || now - t.at > STALE_TIME_MS || now < t.at - STALE_TIME_MS) return null;
  return t.sec;
}

/** The start of a sentence: its cut time minus the relay's listening wait (`timing.heardMs`), never below 0. */
export function startFromHeard(videoEndSec: number | null, heardMs: number): number | null {
  if (videoEndSec === null || !Number.isFinite(heardMs) || heardMs < 0) return videoEndSec;
  return Math.max(0, Math.round((videoEndSec - heardMs / 1000) * 1000) / 1000);
}

/** `m:ss` (minutes not wrapped at an hour); `-:--` without a time. */
export function formatTime(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec < 0) return '-:--';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);

export const cleanTitle = (title: unknown): string =>
  typeof title === 'string' ? clip(title.replace(/\s+/g, ' ').trim(), MAX_TITLE_CHARS) : '';

/** Rows in video-time order (rows without a time last), then in the order they were stored. */
export function byVideoTime<T extends { videoSec: number | null; seq: number }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => (a.videoSec ?? Infinity) - (b.videoSec ?? Infinity) || a.seq - b.seq);
}

export type TimelineItem = { kind: 'sentence'; row: SentenceRow } | { kind: 'frame'; row: FrameRow };

/** Sentences and frames together in video-time order; a frame comes before a sentence at the same time. */
export function timeline(sentences: readonly SentenceRow[], frames: readonly FrameRow[]): TimelineItem[] {
  const items: TimelineItem[] = [
    ...frames.map((row) => ({ kind: 'frame' as const, row })),
    ...sentences.map((row) => ({ kind: 'sentence' as const, row })),
  ];
  const t = (i: TimelineItem): number => i.row.videoSec ?? Infinity;
  const k = (i: TimelineItem): number => (i.kind === 'frame' ? 0 : 1);
  return items.sort((a, b) => t(a) - t(b) || k(a) - k(b) || a.row.seq - b.row.seq);
}

/** Plain text for Copy: one line per sentence, its video time and the translation (or the original). */
export function historyText(sentences: readonly SentenceRow[]): string {
  return byVideoTime(sentences)
    .map((s) => `${formatTime(s.videoSec)} ${s.translated ?? s.source}`)
    .join('\n');
}

export interface ExportedFrame {
  videoSec: number;
  wallTime: number;
  width: number;
  height: number;
  dataUrl: string;
}

/** The exported file: the video record and its sentences in video-time order, and the frames when asked for. */
export function exportDoc(
  video: VideoRecord,
  sentences: readonly SentenceRow[],
  frames: readonly ExportedFrame[] | null,
  now: number,
): Record<string, unknown> {
  const { nextSeq: _drop, ...v } = video;
  void _drop;
  return {
    format: 'samjhao-history',
    version: 1,
    exportedAt: new Date(now).toISOString(),
    video: v,
    sentences: byVideoTime(sentences).map((s) => ({
      videoSec: s.videoSec,
      videoEndSec: s.videoEndSec,
      wallTime: s.wallTime,
      sourceLang: s.sourceLang,
      source: s.source,
      targetLang: s.targetLang,
      translated: s.translated,
      ...(s.part ? { part: s.part } : {}),
    })),
    ...(frames ? { frames: [...frames].sort((a, b) => a.videoSec - b.videoSec) } : {}),
  };
}

/** A file name for the export: the key with anything but letters, digits, `-` and `_` replaced. */
export function exportName(key: string, withFrames: boolean): string {
  const base = key.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80);
  return `samjhao-${base}${withFrames ? '-frames' : ''}.json`;
}

/**
 * Writes the history. Every change runs one at a time (read, decide, one transaction), so counts and sequence numbers
 * stay right; the service worker is the only writer.
 */
export class HistoryStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: HistoryBackend,
    private readonly now: () => number = Date.now,
  ) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** The record, refreshed; a new one when missing, with the least recently seen deleted beyond `MAX_VIDEOS`. */
  private async ensure(info: VideoInfo, ops: WriteOp[]): Promise<VideoRecord> {
    const now = this.now();
    const have = await this.db.getVideo(info.key);
    if (have) {
      return {
        ...have,
        lastSeen: now,
        title: cleanTitle(info.title) || have.title,
        durationSec: info.durationSec ?? have.durationSec,
        framesUnavailable: have.framesUnavailable || info.framesUnavailable,
      };
    }
    const all = await this.db.listVideos();
    const oldest = [...all].sort((a, b) => a.lastSeen - b.lastSeen);
    for (const v of oldest.slice(0, Math.max(0, all.length - MAX_VIDEOS + 1))) ops.push({ op: 'deleteVideo', key: v.key });
    return {
      key: info.key,
      url: info.url,
      title: cleanTitle(info.title),
      site: info.site,
      firstSeen: now,
      lastSeen: now,
      durationSec: info.durationSec,
      targets: [],
      sentences: 0,
      frames: 0,
      framesUnavailable: info.framesUnavailable,
      nextSeq: 0,
    };
  }

  /** Stores a sentence; null when it is a duplicate (D3). Returns its sequence number. */
  addSentence(info: VideoInfo, s: NewSentence): Promise<number | null> {
    return this.serial(async () => {
      const entry: NewSentence = {
        ...s,
        source: clip(s.source, MAX_TEXT_CHARS),
        translated: s.translated === null ? null : clip(s.translated, MAX_TEXT_CHARS),
      };
      const rows = await this.db.sentences(info.key);
      if (rows.some((r) => isDuplicate(r, entry))) return null;
      const ops: WriteOp[] = [];
      const v = await this.ensure(info, ops);
      const seq = v.nextSeq;
      ops.push({ op: 'putSentence', row: { ...entry, videoKey: v.key, seq } });
      const next: VideoRecord = {
        ...v,
        nextSeq: seq + 1,
        sentences: rows.length + 1,
        targets: v.targets.includes(entry.targetLang) ? v.targets : [...v.targets, entry.targetLang],
      };
      // the oldest stored first
      for (const r of rows.slice(0, Math.max(0, rows.length + 1 - MAX_SENTENCES))) {
        ops.push({ op: 'deleteSentence', videoKey: v.key, seq: r.seq });
        next.sentences--;
      }
      ops.push({ op: 'putVideo', video: next });
      await this.db.write(ops);
      return seq;
    });
  }

  /**
   * Sets a stored sentence's start once the listening wait is known. A sentence that then turns out to be a duplicate
   * of another is removed.
   */
  setStart(key: string, seq: number, videoSec: number | null): Promise<'set' | 'removed' | 'missing'> {
    return this.serial(async () => {
      const rows = await this.db.sentences(key);
      const row = rows.find((r) => r.seq === seq);
      const v = await this.db.getVideo(key);
      if (!row || !v) return 'missing';
      const updated: SentenceRow = { ...row, videoSec };
      if (rows.some((r) => r.seq !== seq && isDuplicate(r, updated))) {
        await this.db.write([
          { op: 'deleteSentence', videoKey: key, seq },
          { op: 'putVideo', video: { ...v, sentences: Math.max(0, rows.length - 1) } },
        ]);
        return 'removed';
      }
      await this.db.write([{ op: 'putSentence', row: updated }]);
      return 'set';
    });
  }

  /** Stores a key frame; false when the video already has `MAX_FRAMES`. */
  addFrame(info: VideoInfo, f: NewFrame): Promise<boolean> {
    return this.serial(async () => {
      const ops: WriteOp[] = [];
      const v = await this.ensure(info, ops);
      if (v.frames >= MAX_FRAMES) return false;
      const seq = v.nextSeq;
      ops.push({ op: 'putFrame', row: { ...f, videoKey: v.key, seq } });
      ops.push({ op: 'putVideo', video: { ...v, nextSeq: seq + 1, frames: v.frames + 1 } });
      await this.db.write(ops);
      return true;
    });
  }

  /**
   * Refreshes the title (a non-empty one wins), duration, last-seen time and `framesUnavailable` of a video that is
   * already stored; never creates one (a new record takes them from the `VideoInfo` of its first sentence or frame).
   */
  updateVideo(info: VideoInfo): Promise<void> {
    return this.serial(async () => {
      const have = await this.db.getVideo(info.key);
      if (!have) return;
      await this.db.write([
        {
          op: 'putVideo',
          video: {
            ...have,
            lastSeen: this.now(),
            title: cleanTitle(info.title) || have.title,
            durationSec: info.durationSec ?? have.durationSec,
            framesUnavailable: have.framesUnavailable || info.framesUnavailable,
          },
        },
      ]);
    });
  }

  /** Deletes a video's record, sentences and frames in one transaction. */
  deleteVideo(key: string): Promise<void> {
    return this.serial(() => this.db.write([{ op: 'deleteVideo', key }]));
  }

  deleteAll(): Promise<void> {
    return this.serial(async () => {
      const all = await this.db.listVideos();
      if (all.length > 0) await this.db.write(all.map((v) => ({ op: 'deleteVideo' as const, key: v.key })));
    });
  }
}
