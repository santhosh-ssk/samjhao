// Pure: the read interface over the stored history, for the side view and the later Explain feature. Explain will
// replay stored subtitles for the ranges `coverage` returns instead of listening again.
import { byVideoTime, formatTime, type FrameRow, type HistoryBackend, type SentenceRow, type VideoRecord } from './history.js';

/** Two translated sentences less than this many seconds apart belong to one covered range. */
export const COVERAGE_GAP_SEC = 3;

export type Range = [fromSec: number, toSec: number];

export interface HistoryReader {
  getVideo(key: string): Promise<VideoRecord | null>;
  /** Stored videos, newest (last seen) first. */
  listVideos(): Promise<VideoRecord[]>;
  /** Sentences in video-time order; with a range, only those with a video time that overlap it. */
  getSentences(key: string, fromSec?: number, toSec?: number): Promise<SentenceRow[]>;
  /** Frames in video-time order; with a range, only those inside it. */
  getFrames(key: string, fromSec?: number, toSec?: number): Promise<FrameRow[]>;
  /** The frame closest in video time to `sec`, or null when the video has none. */
  nearestFrame(key: string, sec: number): Promise<FrameRow | null>;
  /** The merged ranges of the video that already have translated sentences in `targetLang`. */
  coverage(key: string, targetLang: string): Promise<Range[]>;
}

const inRange = (from: number | undefined, to: number | undefined, start: number, end: number): boolean =>
  (from === undefined || end >= from) && (to === undefined || start <= to);

export function sentencesIn(rows: readonly SentenceRow[], fromSec?: number, toSec?: number): SentenceRow[] {
  const sorted = byVideoTime(rows);
  if (fromSec === undefined && toSec === undefined) return sorted;
  return sorted.filter((s) => s.videoSec !== null && inRange(fromSec, toSec, s.videoSec, s.videoEndSec ?? s.videoSec));
}

export function framesIn(rows: readonly FrameRow[], fromSec?: number, toSec?: number): FrameRow[] {
  return byVideoTime(rows).filter((f) => inRange(fromSec, toSec, f.videoSec, f.videoSec));
}

export function nearest(rows: readonly FrameRow[], sec: number): FrameRow | null {
  let best: FrameRow | null = null;
  for (const f of rows) if (best === null || Math.abs(f.videoSec - sec) < Math.abs(best.videoSec - sec)) best = f;
  return best;
}

/** Ranges `[videoSec, videoEndSec]` of the translated sentences in `targetLang`, merged across gaps under 3 s. */
export function mergeCoverage(rows: readonly SentenceRow[], targetLang: string): Range[] {
  const spans: Range[] = rows
    .filter((s) => s.translated !== null && s.targetLang === targetLang && s.videoSec !== null)
    .map((s) => {
      const from = s.videoSec as number;
      return [from, Math.max(from, s.videoEndSec ?? from)] as Range;
    })
    .sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const [from, to] of spans) {
    const last = out[out.length - 1];
    if (last && from - last[1] < COVERAGE_GAP_SEC) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

export const coveredSeconds = (ranges: readonly Range[]): number => ranges.reduce((n, [a, b]) => n + (b - a), 0);

/** "6:40 of 18:40", or "6:40" when the video's length is not known. */
export function coverageLine(ranges: readonly Range[], durationSec: number | null): string {
  const covered = formatTime(coveredSeconds(ranges));
  return durationSec !== null && durationSec > 0 ? `${covered} of ${formatTime(durationSec)}` : covered;
}

export function historyReader(db: HistoryBackend): HistoryReader {
  return {
    getVideo: async (key) => (await db.getVideo(key)) ?? null,
    listVideos: async () => (await db.listVideos()).sort((a, b) => b.lastSeen - a.lastSeen),
    getSentences: async (key, fromSec, toSec) => sentencesIn(await db.sentences(key), fromSec, toSec),
    getFrames: async (key, fromSec, toSec) => framesIn(await db.frames(key), fromSec, toSec),
    nearestFrame: async (key, sec) => nearest(await db.frames(key), sec),
    coverage: async (key, targetLang) => mergeCoverage(await db.sentences(key), targetLang),
  };
}
