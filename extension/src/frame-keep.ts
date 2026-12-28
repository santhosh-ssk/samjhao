// Pure: which pictures of the video are kept as key frames. The content script draws a 32×18 greyscale thumbnail once
// a second while live and playing; a frame is kept only when it differs enough from the last kept one.
import { MAX_FRAMES } from './history.js';

export const THUMB_W = 32;
export const THUMB_H = 18;
/** Mean absolute difference (of 255) above which the picture has changed. */
export const DIFF_THRESHOLD = 12;
/** Never two kept frames closer than this (wall clock). */
export const MIN_GAP_MS = 4_000;
/** Kept frames are at most this wide. */
export const FRAME_MAX_W = 480;
export const FRAME_QUALITY = 0.6;
/** How often the picture is checked. */
export const CHECK_MS = 1_000;

/** Greyscale (BT.601 luma) of RGBA pixels. */
export function greyThumb(rgba: ArrayLike<number>): Uint8Array {
  const n = Math.floor(rgba.length / 4);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(0.299 * (rgba[i * 4] ?? 0) + 0.587 * (rgba[i * 4 + 1] ?? 0) + 0.114 * (rgba[i * 4 + 2] ?? 0));
  }
  return out;
}

/** Mean absolute difference of two thumbnails; 255 when their sizes differ. */
export function meanAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / a.length;
}

/** The size a frame is drawn at: at most 480 wide, aspect kept; null for a video with no picture yet. */
export function frameSize(videoWidth: number, videoHeight: number): { width: number; height: number } | null {
  if (!(videoWidth > 0) || !(videoHeight > 0)) return null;
  const width = Math.min(FRAME_MAX_W, Math.round(videoWidth));
  return { width, height: Math.max(1, Math.round((videoHeight * width) / videoWidth)) };
}

/** Decides, per page, which checked pictures to keep. */
export class FrameKeeper {
  private last: Uint8Array | null = null;
  private lastAt = -Infinity;
  private kept = 0;

  constructor(private readonly max = MAX_FRAMES) {}

  /** True when `thumb`, checked at `nowMs`, should be kept; a kept one becomes the new reference. */
  offer(thumb: Uint8Array, nowMs: number): boolean {
    if (this.kept >= this.max) return false;
    if (nowMs - this.lastAt < MIN_GAP_MS) return false;
    if (this.last !== null && meanAbsDiff(thumb, this.last) <= DIFF_THRESHOLD) return false;
    this.last = thumb;
    this.lastAt = nowMs;
    this.kept++;
    return true;
  }

  get full(): boolean {
    return this.kept >= this.max;
  }

  reset(): void {
    this.last = null;
    this.lastAt = -Infinity;
    this.kept = 0;
  }
}
