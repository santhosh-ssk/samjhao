// Pure checks on who sent a message to the service worker; background.ts applies them.

/** The `chrome.runtime.MessageSender` fields the checks use. */
export interface SenderInfo {
  id?: string;
  tab?: unknown;
  frameId?: number;
  url?: string;
  documentLifecycle?: string;
}

/**
 * `content`: the content script in the top frame of an active (not prerendered or cached) page. `offscreen`: the
 * offscreen document. `page`: another of the extension's own pages outside a tab (the side view). Anything else is
 * `null` and gets no answer.
 */
export type SenderKind = 'content' | 'offscreen' | 'page' | null;

const ALLOWED: Record<Exclude<SenderKind, null>, readonly string[]> = {
  // a web page can make its content script send these, so none may start, stop or change anything; `videoTime` and
  // `frame` are also checked with `mayRecord` and `parseVideoTime` / `parseFrame`
  content: ['getState', 'openSidePanel', 'videoTime', 'frame'],
  offscreen: ['offscreenStatus', 'offscreenRelay', 'offscreenTiming', 'offscreenVoiceStats'],
  page: ['start', 'stop', 'clearTranscript', 'deleteVideo', 'deleteAllVideos', 'videoControl'],
};

function extensionPath(url: string | undefined, extensionId: string): string | null {
  if (url === undefined) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'chrome-extension:' && u.host === extensionId ? u.pathname : null;
  } catch {
    return null;
  }
}

export function senderKind(sender: SenderInfo, extensionId: string): SenderKind {
  if (sender.id !== extensionId) return null;
  const path = extensionPath(sender.url, extensionId);
  if (sender.tab !== undefined) {
    // an extension page opened in a tab is neither a content script nor the side view
    if (path !== null) return null;
    return sender.frameId === 0 && sender.documentLifecycle === 'active' ? 'content' : null;
  }
  if (path === null) return null;
  return path === '/offscreen.html' ? 'offscreen' : 'page';
}

/** True when a message of `type` from `sender` may be handled. */
export function acceptMessage(type: string, sender: SenderInfo, extensionId: string): boolean {
  const kind = senderKind(sender, extensionId);
  return kind !== null && ALLOWED[kind].includes(type);
}

/** True when an offscreen message's session id is the current session's: late events of an older one are dropped. */
export function isCurrentSession(id: unknown, current: string | null): boolean {
  return typeof id === 'string' && id !== '' && current !== null && id === current;
}

// ---- what a content script may report for the history (a web page can shape it, so all of it is checked) ----

/** Longest frame data URL accepted (characters); a larger one is dropped. */
export const MAX_FRAME_CHARS = 200 * 1024;
/** Frames are drawn at most 480 wide; a 9:16 picture is then 853 high. */
export const MAX_FRAME_W = 480;
export const MAX_FRAME_H = 960;
/** Longest video time accepted (seconds; about 11 days). */
export const MAX_VIDEO_SEC = 1_000_000;

const JPEG_PREFIX = 'data:image/jpeg;base64,';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isSec = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_VIDEO_SEC;
const isSize = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;

/**
 * `videoTime` and `frame` are handled only from the tab of a live session: the sender's tab id must be the session's.
 * (The sender itself must already be a top-frame content script of an active page: `acceptMessage`.)
 */
export function mayRecord(senderTabId: unknown, session: { state: string; tabId: number | null }): boolean {
  return session.state === 'live' && session.tabId !== null && senderTabId === session.tabId;
}

/** Highest playback rate accepted (browsers allow at most 16). */
export const MAX_PLAYBACK_RATE = 16;

export interface VideoTime {
  currentTime: number;
  duration: number | null;
  paused: boolean;
  framesUnavailable: boolean;
  /** An advertisement plays in the video element (YouTube): nothing is stored meanwhile. Only when true. */
  ad?: true;
  /** Only when reported. */
  playbackRate?: number;
}

/** A `videoTime` message from a content script, or null when anything is missing, mistyped or out of range. */
export function parseVideoTime(m: unknown): VideoTime | null {
  if (!isObj(m) || m.type !== 'videoTime' || !isSec(m.currentTime) || typeof m.paused !== 'boolean') return null;
  if (m.duration !== null && !(isSec(m.duration) && m.duration > 0)) return null;
  if (m.framesUnavailable !== undefined && typeof m.framesUnavailable !== 'boolean') return null;
  if (m.ad !== undefined && typeof m.ad !== 'boolean') return null;
  const rate = m.playbackRate;
  const rateOk = typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate <= MAX_PLAYBACK_RATE;
  if (rate !== undefined && !rateOk) return null;
  return {
    currentTime: m.currentTime,
    duration: m.duration,
    paused: m.paused,
    framesUnavailable: m.framesUnavailable === true,
    ...(m.ad === true ? { ad: true as const } : {}),
    ...(typeof rate === 'number' ? { playbackRate: rate } : {}),
  };
}

export interface FrameReport {
  videoSec: number;
  width: number;
  height: number;
  dataUrl: string;
}

/** A `frame` message: a JPEG data URL of at most 200 KB and at most 480×960; anything else gives null. */
export function parseFrame(m: unknown): FrameReport | null {
  if (!isObj(m) || m.type !== 'frame' || !isSec(m.videoSec)) return null;
  if (!isSize(m.width, MAX_FRAME_W) || !isSize(m.height, MAX_FRAME_H)) return null;
  const d = m.dataUrl;
  if (typeof d !== 'string' || d.length > MAX_FRAME_CHARS || !d.startsWith(JPEG_PREFIX)) return null;
  // the bytes must start like a JPEG (FF D8 FF is `/9j/` in base64)
  const body = d.slice(JPEG_PREFIX.length);
  if (!body.startsWith('/9j/') || body.length % 4 !== 0 || !BASE64.test(body)) return null;
  return { videoSec: m.videoSec, width: m.width, height: m.height, dataUrl: d };
}
