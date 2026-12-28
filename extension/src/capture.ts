// Content script, while a session is live on this tab and "Remember" is on: reports the video's time to the service
// worker once a second and on seeked / play / pause / ratechange, and sends a key frame when the picture has changed
// (not while a YouTube advertisement plays). Nothing else about the page is sent; the service worker decides what is
// stored.
import { CHECK_MS, FRAME_QUALITY, FrameKeeper, THUMB_H, THUMB_W, frameSize, greyThumb } from './frame-keep.js';
import { MAX_FRAME_CHARS, MAX_PLAYBACK_RATE, MAX_VIDEO_SEC } from './guard.js';
import type { FrameMessage, VideoTimeMessage } from './messages.js';
import { youtubeAdShowing } from './video-key.js';

const VIDEO_EVENTS = ['seeked', 'play', 'pause', 'ratechange'] as const;

export interface CaptureOptions {
  send: (msg: VideoTimeMessage | FrameMessage) => void;
  now?: () => number;
}

export class HistoryCapture {
  private video: HTMLVideoElement | null = null;
  private active = false;
  private keepFrames = true;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly keeper = new FrameKeeper();
  /** The page's video could not be read: no more tries until the page changes. */
  private unavailable = false;
  private page = location.href;
  private thumb: CanvasRenderingContext2D | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: CaptureOptions) {
    this.now = opts.now ?? (() => performance.now());
  }

  /** `on`: a session is live on this tab and "Remember" is on. */
  setActive(on: boolean, keepFrames: boolean): void {
    this.keepFrames = keepFrames;
    if (on === this.active) return;
    this.active = on;
    clearInterval(this.timer);
    this.timer = undefined;
    if (on) {
      this.timer = setInterval(() => this.tick(), CHECK_MS);
      this.report();
    }
  }

  /** The page's main video, or null; the last one is kept while it is still in the page (scrolled out of view). */
  setVideo(v: HTMLVideoElement | null): void {
    const next = v ?? (this.video?.isConnected ? this.video : null);
    if (next === this.video) return;
    for (const type of VIDEO_EVENTS) this.video?.removeEventListener(type, this.onVideoEvent);
    this.video = next;
    for (const type of VIDEO_EVENTS) this.video?.addEventListener(type, this.onVideoEvent);
  }

  stop(): void {
    this.setActive(false, this.keepFrames);
    for (const type of VIDEO_EVENTS) this.video?.removeEventListener(type, this.onVideoEvent);
    this.video = null;
  }

  private readonly onVideoEvent = (e: Event): void => {
    if (e.isTrusted && this.active) this.report();
  };

  private pageChanged(): void {
    // a single-page site moved to another video: its frames are judged afresh
    if (location.href === this.page) return;
    this.page = location.href;
    this.keeper.reset();
    this.unavailable = false;
  }

  private report(): void {
    const v = this.video;
    if (!v || !this.active) return;
    this.pageChanged();
    const t = v.currentTime;
    if (!Number.isFinite(t) || t < 0) return;
    const d = v.duration;
    const rate = v.playbackRate;
    this.opts.send({
      to: 'background',
      type: 'videoTime',
      currentTime: Math.min(t, MAX_VIDEO_SEC),
      duration: Number.isFinite(d) && d > 0 && d <= MAX_VIDEO_SEC ? d : null,
      paused: v.paused,
      ...(this.unavailable ? { framesUnavailable: true } : {}),
      ...(this.adShowing(v) ? { ad: true } : {}),
      ...(Number.isFinite(rate) && rate > 0 && rate <= MAX_PLAYBACK_RATE && rate !== 1 ? { playbackRate: rate } : {}),
    });
  }

  /** A YouTube advertisement plays in this video element: its time is flagged and no frames are taken (D6). */
  private adShowing(v: HTMLVideoElement): boolean {
    return youtubeAdShowing(location.hostname, v);
  }

  private tick(): void {
    if (!this.active) return;
    if (this.video && !this.video.isConnected) this.setVideo(null);
    // the time is reported in a hidden tab too (the user may listen from another tab); frames are not checked there
    this.report();
    this.checkFrame();
  }

  private checkFrame(): void {
    const v = this.video;
    if (!v || document.hidden || !this.keepFrames || this.unavailable || this.keeper.full) return;
    if (v.paused || v.ended || v.readyState < 2 || this.adShowing(v)) return;
    const size = frameSize(v.videoWidth, v.videoHeight);
    if (!size) return;
    let pixels: Uint8ClampedArray;
    try {
      if (!this.thumb) {
        const c = document.createElement('canvas');
        c.width = THUMB_W;
        c.height = THUMB_H;
        this.thumb = c.getContext('2d', { willReadFrequently: true });
      }
      if (!this.thumb) return;
      this.thumb.drawImage(v, 0, 0, THUMB_W, THUMB_H);
      pixels = this.thumb.getImageData(0, 0, THUMB_W, THUMB_H).data;
    } catch {
      // cross-origin video without CORS: the canvas cannot be read on this page
      this.markUnavailable();
      return;
    }
    if (!this.keeper.offer(greyThumb(pixels), this.now())) return;
    let dataUrl: string;
    try {
      const c = document.createElement('canvas');
      c.width = size.width;
      c.height = size.height;
      const ctx = c.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, size.width, size.height);
      dataUrl = c.toDataURL('image/jpeg', FRAME_QUALITY);
    } catch {
      this.markUnavailable();
      return;
    }
    if (dataUrl.length > MAX_FRAME_CHARS) return; // too large: dropped
    this.opts.send({
      to: 'background',
      type: 'frame',
      videoSec: Math.min(v.currentTime, MAX_VIDEO_SEC),
      width: size.width,
      height: size.height,
      dataUrl,
    });
  }

  private markUnavailable(): void {
    this.unavailable = true;
    this.report();
  }
}
