// Pure: what the service worker remembers about the live session's video between wake-ups (kept in
// `chrome.storage.session`, which content scripts cannot read): the page's video key, the latest reported video time,
// and the stored sentences still waiting for the relay's listening wait.
import { cleanTitle, type ReportedTime, type VideoInfo } from './history.js';
import { videoKeyOf } from './video-key.js';

/** `chrome.storage.session` key of the history state. */
export const HISTORY_KEY = 'history';
/** `chrome.storage.session` key bumped after every history write, so the side view reloads: `{ key, n }`. */
export const HISTORY_REV_KEY = 'historyRev';
/** Sentences of the current connection waiting for their `timing`. */
export const MAX_PENDING = 50;

/** A stored sentence whose start is set once its `timing.heardMs` arrives. */
export interface Pending {
  id: number;
  key: string;
  seq: number;
  endSec: number;
}

export interface HistoryState {
  /** The session the rest belongs to. */
  sessionId: string | null;
  /** The video being watched (kept after a stop: the side view's "current video"). */
  page: VideoInfo | null;
  time: ReportedTime | null;
  /** Wall-clock ms of the last frame accepted. */
  lastFrameAt: number;
  pending: Pending[];
}

export const EMPTY_HISTORY_STATE: Readonly<HistoryState> = {
  sessionId: null,
  page: null,
  time: null,
  lastFrameAt: 0,
  pending: [],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePage(raw: unknown): VideoInfo | null {
  if (!isObj(raw)) return null;
  const k = videoKeyOf(raw.url);
  if (!k || raw.key !== k.key) return null;
  return {
    ...k,
    title: cleanTitle(raw.title),
    durationSec: isNum(raw.durationSec) && raw.durationSec > 0 ? raw.durationSec : null,
    framesUnavailable: raw.framesUnavailable === true,
  };
}

function parseTime(raw: unknown): ReportedTime | null {
  if (!isObj(raw) || !isNum(raw.sec) || !isNum(raw.at) || typeof raw.paused !== 'boolean') return null;
  return { sec: raw.sec, at: raw.at, paused: raw.paused, durationSec: isNum(raw.durationSec) ? raw.durationSec : null };
}

/** The stored state (untrusted); anything malformed falls back to empty. */
export function parseHistoryState(raw: unknown): HistoryState {
  if (!isObj(raw)) return { ...EMPTY_HISTORY_STATE };
  const pending = Array.isArray(raw.pending)
    ? (raw.pending as unknown[]).filter(
        (p): p is Pending =>
          isObj(p) && Number.isInteger(p.id) && typeof p.key === 'string' && Number.isInteger(p.seq) && isNum(p.endSec),
      )
    : [];
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    page: parsePage(raw.page),
    time: parseTime(raw.time),
    lastFrameAt: isNum(raw.lastFrameAt) ? raw.lastFrameAt : 0,
    pending: pending.slice(-MAX_PENDING),
  };
}

/** The page after a `videoTime` report from `url`: the same video keeps its record info, another one starts afresh. */
export function nextPage(
  prev: VideoInfo | null,
  url: string | undefined,
  title: string | undefined,
  durationSec: number | null,
  framesUnavailable: boolean,
): VideoInfo | null {
  const k = videoKeyOf(url);
  if (!k) return prev;
  // whole seconds, so a duration that wobbles does not rewrite the record every second
  if (durationSec !== null) durationSec = Math.round(durationSec);
  if (prev && prev.key === k.key) {
    return {
      ...prev,
      // the latest title wins: a single-page site updates it a little after the link
      title: cleanTitle(title) || prev.title,
      durationSec: durationSec ?? prev.durationSec,
      framesUnavailable: prev.framesUnavailable || framesUnavailable,
    };
  }
  return { ...k, title: cleanTitle(title), durationSec, framesUnavailable };
}

/** True when the stored record needs refreshing (another video, a new duration, frames found unreadable). */
export function pageChanged(a: VideoInfo | null, b: VideoInfo | null): boolean {
  if (a === null || b === null) return a !== b;
  return a.key !== b.key || a.durationSec !== b.durationSec || a.framesUnavailable !== b.framesUnavailable || a.title !== b.title;
}

export function addPending(list: readonly Pending[], p: Pending): Pending[] {
  return [...list.filter((q) => q.id !== p.id), p].slice(-MAX_PENDING);
}

/** The pending entry for `id`, and the list without it. */
export function takePending(list: readonly Pending[], id: number): [Pending | null, Pending[]] {
  const p = list.find((q) => q.id === id) ?? null;
  return [p, p ? list.filter((q) => q !== p) : [...list]];
}
