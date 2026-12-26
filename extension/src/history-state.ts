// Pure: what the service worker remembers about the live session's video between wake-ups (kept in
// `chrome.storage.session`, which content scripts cannot read): the page's video key, the latest reported video time,
// and the stored sentences still waiting for the relay's listening wait.
import { STALE_TIME_MS, cleanTitle, cutTime, type ReportedTime, type VideoInfo } from './history.js';
import { videoKeyOf } from './video-key.js';

/** `chrome.storage.session` key of the history state. */
export const HISTORY_KEY = 'history';
/** `chrome.storage.session` key bumped after every history write, so the side view reloads: `{ key, n }`. */
export const HISTORY_REV_KEY = 'historyRev';
/** Sentences of the current connection waiting for their `timing`. */
export const MAX_PENDING = 50;
/** Reported video times are kept this long (ms) to stamp sentences with the time they were spoken. */
export const SAMPLE_WINDOW_MS = 60_000;
/** At most this many samples (five reports a second over the window). */
export const MAX_SAMPLES = 300;
/** At most this many new video records per live session within `NEW_RECORD_WINDOW_MS`. */
export const MAX_NEW_RECORDS = 5;
export const NEW_RECORD_WINDOW_MS = 60_000;

/** A stored sentence whose start is set once its `timing.heardMs` arrives. */
export interface Pending {
  id: number;
  key: string;
  seq: number;
  endSec: number;
  /** The video's playback rate when the sentence was cut, when reported. */
  rate?: number;
}

/** One reported video time: when it arrived, the time, the video it belongs to. */
export interface TimeSample {
  at: number;
  sec: number;
  key: string;
  rate?: number;
  /** An advertisement was playing (YouTube). */
  ad?: boolean;
}

export interface HistoryState {
  /** The session the rest belongs to. */
  sessionId: string | null;
  /** The session's tab is incognito, or not known to be a normal tab: nothing is stored. */
  incognito: boolean;
  /** The video being watched (kept after a stop: the side view's "current video"). */
  page: VideoInfo | null;
  /** The video watched before `page` in this session, for sentences spoken just before the change. */
  prevPage: VideoInfo | null;
  time: ReportedTime | null;
  /** The reported times of the last minute, oldest first. */
  samples: TimeSample[];
  /** Wall-clock ms of the last frame accepted. */
  lastFrameAt: number;
  pending: Pending[];
  /** Wall-clock ms of the video records this session created within the last minute. */
  created: number[];
}

export const EMPTY_HISTORY_STATE: Readonly<HistoryState> = {
  sessionId: null,
  incognito: false,
  page: null,
  prevPage: null,
  time: null,
  samples: [],
  lastFrameAt: 0,
  pending: [],
  created: [],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRate = (v: unknown): v is number => isNum(v) && v > 0 && v <= 16;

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
  return {
    sec: raw.sec,
    at: raw.at,
    paused: raw.paused,
    durationSec: isNum(raw.durationSec) ? raw.durationSec : null,
    ...(raw.ad === true ? { ad: true } : {}),
  };
}

function parseSample(raw: unknown): TimeSample | null {
  if (!isObj(raw) || !isNum(raw.at) || !isNum(raw.sec) || typeof raw.key !== 'string') return null;
  return {
    at: raw.at,
    sec: raw.sec,
    key: raw.key,
    ...(isRate(raw.rate) ? { rate: raw.rate } : {}),
    ...(raw.ad === true ? { ad: true } : {}),
  };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

/** The stored state (untrusted); anything malformed falls back to empty. */
export function parseHistoryState(raw: unknown): HistoryState {
  if (!isObj(raw)) return { ...EMPTY_HISTORY_STATE };
  const pending = list(raw.pending)
    .filter(
      (p): p is Pending =>
        isObj(p) && Number.isInteger(p.id) && typeof p.key === 'string' && Number.isInteger(p.seq) && isNum(p.endSec),
    )
    .map((p) => ({ id: p.id, key: p.key, seq: p.seq, endSec: p.endSec, ...(isRate(p.rate) ? { rate: p.rate } : {}) }));
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    // only an explicit `false` lets a session store anything
    incognito: raw.incognito !== false,
    page: parsePage(raw.page),
    prevPage: parsePage(raw.prevPage),
    time: parseTime(raw.time),
    samples: list(raw.samples)
      .map(parseSample)
      .filter((s): s is TimeSample => s !== null)
      .slice(-MAX_SAMPLES),
    lastFrameAt: isNum(raw.lastFrameAt) ? raw.lastFrameAt : 0,
    pending: pending.slice(-MAX_PENDING),
    created: list(raw.created).filter(isNum).slice(-MAX_NEW_RECORDS),
  };
}

/** What a tab sender names as its page; null for an incognito tab (nothing is stored from it). */
export interface SenderPage {
  url?: string;
  tab?: { id?: number; url?: string; title?: string; incognito?: boolean };
}

/**
 * The page link and title for `videoTime` and `frame`: the tab's, which follow an in-page navigation (`pushState`),
 * while `sender.url` stays the page the content script loaded on. The sender's link only when the tab's is not visible.
 */
export function reportedPage(sender: SenderPage): { url: string | undefined; title: string | undefined } | null {
  if (sender.tab?.incognito === true) return null;
  return { url: sender.tab?.url ?? sender.url, title: sender.tab?.title };
}

/** A session stores history only on a tab known to be a normal (not incognito) one. */
export const storesHistory = (tab: { incognito?: boolean } | null | undefined): boolean => tab?.incognito === false;

/** The samples with `s` added, those older than `SAMPLE_WINDOW_MS` before it dropped. */
export function addSample(samples: readonly TimeSample[], s: TimeSample): TimeSample[] {
  return [...samples.filter((p) => p.at <= s.at && s.at - p.at <= SAMPLE_WINDOW_MS), s].slice(-MAX_SAMPLES);
}

/** The latest sample at or before `at`, when it is no older than `STALE_TIME_MS`. */
export function sampleAt(samples: readonly TimeSample[], at: number): TimeSample | null {
  let best: TimeSample | null = null;
  for (const s of samples) if (s.at <= at && (best === null || s.at >= best.at)) best = s;
  return best !== null && at - best.at <= STALE_TIME_MS ? best : null;
}

/** Where a final is stored: the video, its cut time (null without a usable video) and the playback rate. */
export interface SentenceStamp {
  page: VideoInfo;
  endSec: number | null;
  rate?: number;
}

/**
 * The video and time a final belongs to: the reported time when it was cut, `translateMs` before it arrived, looked
 * up in the samples. A seek or a change of video after the cut does not move it. Null when an advertisement was
 * playing, or the video of that moment is not known. Without a sample, the latest report, as before.
 */
export function sentenceStamp(h: HistoryState, now: number, translateMs: number): SentenceStamp | null {
  if (h.page === null) return null;
  const cut = now - (Number.isFinite(translateMs) && translateMs > 0 ? translateMs : 0);
  const s = sampleAt(h.samples, cut);
  if (s === null) return h.time?.ad ? null : { page: h.page, endSec: cutTime(h.time, now) };
  if (s.ad) return null;
  const page = s.key === h.page.key ? h.page : s.key === h.prevPage?.key ? h.prevPage : null;
  if (page === null) return null;
  return { page, endSec: s.sec, ...(s.rate !== undefined ? { rate: s.rate } : {}) };
}

/** True when this session may create one more video record now (D3). */
export const mayCreateRecord = (created: readonly number[], now: number): boolean =>
  created.filter((t) => Math.abs(now - t) < NEW_RECORD_WINDOW_MS).length < MAX_NEW_RECORDS;

/** The creation times with `now` added, those outside the window dropped (a clock set back still counts them). */
export const noteCreated = (created: readonly number[], now: number): number[] =>
  [...created.filter((t) => Math.abs(now - t) < NEW_RECORD_WINDOW_MS), now].slice(-MAX_NEW_RECORDS);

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
