import type { AudioMode, Settings } from './settings.js';
import { parseTiming, type SentenceTiming } from './timing.js';
import type { VoiceStats } from './voice-stats.js';
import { isVoiceId, parseVoices, type Voice } from './voices.js';

// ---- relay protocol (see README.md) ----

export interface RelayReady {
  type: 'ready';
  userId: string;
  remainingSeconds: number;
  /** The relay will send speech for this connection. */
  voice: boolean;
  /** Speech comes streamed (`audio_start`, binary frames, `audio_end`) rather than as whole `audio` clips. */
  voiceStream: boolean;
  /** The personas to choose from and the one in use; only when `voice` is true. */
  voices?: Voice[];
  voiceId?: string;
}
export interface RelayPartial {
  type: 'partial';
  text: string;
  lang: string;
}
export interface RelayFinal {
  type: 'final';
  id: number;
  source: { text: string; lang: string };
  translated: { text: string; lang: string } | null;
  translateMs: number;
  error?: 'translate_failed';
  /** How the piece was cut: at a sentence end or inside one. */
  part?: 'sentence' | 'clause';
}
export interface RelayUsage {
  type: 'usage';
  usedSeconds: number;
  remainingSeconds: number;
  sessionInr: number;
}
export interface RelayError {
  type: 'error';
  code: string;
  message: string;
}
/** Speech for the final with the same id: base64 audio, or the reason there is none. */
export interface RelayAudio {
  type: 'audio';
  id: number;
  mime?: 'audio/mpeg' | 'audio/wav';
  data?: string;
  error?: 'tts_failed' | 'skipped';
}
/** Streamed speech for the final with the same id begins: binary frames of 16-bit mono PCM at `sampleRate` follow. */
export interface RelayAudioStart {
  type: 'audio_start';
  id: number;
  sampleRate: number;
}
/** No more frames for `id`; `none`: the piece gets no speech (no `audio_start` was sent). */
export interface RelayAudioEnd {
  type: 'audio_end';
  id: number;
  error?: 'tts_failed' | 'skipped' | 'none';
}
/** The relay's delays for one sentence (numbers only). */
export interface RelayTiming extends SentenceTiming {
  type: 'timing';
}
export type RelayEvent =
  | RelayReady
  | RelayPartial
  | RelayFinal
  | RelayUsage
  | RelayError
  | RelayAudio
  | RelayAudioStart
  | RelayAudioEnd
  | RelayTiming;
/**
 * What may leave the offscreen document for a tab: speech is played there and never forwarded, and timing goes only
 * to the service worker (as `offscreenTiming`), never to a page.
 */
export type ForwardedRelayEvent = Exclude<RelayEvent, RelayAudio | RelayAudioStart | RelayAudioEnd | RelayTiming>;

/** Longest base64 audio accepted (about 12 MB of audio). */
export const MAX_AUDIO_CHARS = 16_000_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isText = (v: unknown): v is { text: string; lang: string } => isObj(v) && isStr(v.text) && isStr(v.lang);

/** Parses one text frame from the relay; anything unknown or malformed gives null. */
export function parseRelayEvent(data: string): RelayEvent | null {
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObj(m)) return null;
  switch (m.type) {
    case 'ready': {
      if (!isNum(m.remainingSeconds)) return null;
      const voice = m.voice === true;
      const voices = voice ? parseVoices(m.voices) : [];
      return {
        type: 'ready',
        userId: isStr(m.userId) ? m.userId : '',
        remainingSeconds: m.remainingSeconds,
        voice,
        voiceStream: m.voiceStream === true,
        ...(voices.length > 0 ? { voices } : {}),
        ...(voice && isStr(m.voiceId) && isVoiceId(m.voiceId) ? { voiceId: m.voiceId } : {}),
      };
    }
    case 'partial':
      return isStr(m.text) && isStr(m.lang) ? { type: 'partial', text: m.text, lang: m.lang } : null;
    case 'final': {
      if (!isNum(m.id) || !isText(m.source) || !(m.translated === null || isText(m.translated))) return null;
      return {
        type: 'final',
        id: m.id,
        source: { text: m.source.text, lang: m.source.lang },
        translated: m.translated === null ? null : { text: m.translated.text, lang: m.translated.lang },
        translateMs: isNum(m.translateMs) ? m.translateMs : 0,
        ...(m.error === 'translate_failed' ? { error: 'translate_failed' as const } : {}),
        ...(m.part === 'sentence' || m.part === 'clause' ? { part: m.part } : {}),
      };
    }
    case 'audio': {
      if (!isNum(m.id)) return null;
      if (isStr(m.data)) {
        if (m.data === '' || m.data.length > MAX_AUDIO_CHARS) return null;
        if (m.mime !== 'audio/mpeg' && m.mime !== 'audio/wav') return null;
        return { type: 'audio', id: m.id, mime: m.mime, data: m.data };
      }
      return m.error === 'tts_failed' || m.error === 'skipped' ? { type: 'audio', id: m.id, error: m.error } : null;
    }
    case 'audio_start':
      return Number.isInteger(m.id) && isNum(m.sampleRate)
        ? { type: 'audio_start', id: m.id as number, sampleRate: m.sampleRate }
        : null;
    case 'audio_end':
      if (!Number.isInteger(m.id)) return null;
      return m.error === 'tts_failed' || m.error === 'skipped' || m.error === 'none'
        ? { type: 'audio_end', id: m.id as number, error: m.error }
        : { type: 'audio_end', id: m.id as number };
    case 'timing': {
      const t = parseTiming(m);
      return t ? { type: 'timing', ...t } : null;
    }
    case 'usage':
      return isNum(m.remainingSeconds)
        ? {
            type: 'usage',
            usedSeconds: isNum(m.usedSeconds) ? m.usedSeconds : 0,
            remainingSeconds: m.remainingSeconds,
            sessionInr: isNum(m.sessionInr) ? m.sessionInr : 0,
          }
        : null;
    case 'error':
      return isStr(m.code) ? { type: 'error', code: m.code, message: isStr(m.message) ? m.message : '' } : null;
    default:
      return null;
  }
}

// ---- session ----

export type SessionState = 'idle' | 'starting' | 'live' | 'error';

/** The session, as the side view and the content script see it (kept in `chrome.storage.session`). */
export interface Session {
  state: SessionState;
  tabId: number | null;
  sourceLang: string;
  targetLang: string;
  /** Error code (relay code or one of the extension's own) when `state` is `error`. */
  code: string | null;
  /** The language the relay reports for the latest speech. */
  detected: string | null;
  /** Free seconds left, from the relay's `ready` and `usage`. */
  remainingSeconds: number | null;
  /** A start that failed on one tab while a session ran on another (that session is kept). */
  notice: { tabId: number; code: string } | null;
  /** Translated voice was asked of the relay for this session. */
  voiceRequested: boolean;
  /** The relay's answer to that (`ready.voice`); null until it has answered. */
  voice: boolean | null;
  /** The saved voice was not in the relay's list and the default is used; shown in the status line until stop. */
  voiceFellBack: boolean;
}

export const IDLE_SESSION: Readonly<Session> = {
  state: 'idle',
  tabId: null,
  sourceLang: 'auto',
  targetLang: 'hi-IN',
  code: null,
  detected: null,
  remainingSeconds: null,
  notice: null,
  voiceRequested: false,
  voice: null,
  voiceFellBack: false,
};

/** `chrome.storage.session` key of the session. */
export const SESSION_KEY = 'session';

/** Error codes the extension itself produces, next to the relay's. */
export const LOCAL_CODES = {
  notInvoked: 'not_invoked',
  cantRun: 'cant_run',
  captureFailed: 'capture_failed',
  relayUnreachable: 'relay_unreachable',
  relayClosed: 'relay_closed',
  relayNoAnswer: 'relay_no_answer',
  badRelayUrl: 'bad_relay_url',
} as const;

// ---- content script / extension pages -> service worker ----

export type ToBackground =
  // from the side view (an extension page, never a tab)
  | { to: 'background'; type: 'start'; tabId: number }
  | { to: 'background'; type: 'stop' }
  | { to: 'background'; type: 'clearTranscript' }
  /** Deletes one stored video (record, sentences, frames), or all of them. */
  | { to: 'background'; type: 'deleteVideo'; key: string }
  | { to: 'background'; type: 'deleteAllVideos' }
  /** Explain: pause or play the tab's video; answered with a `VideoControlReply`. */
  | { to: 'background'; type: 'videoControl'; tabId: number; action: VideoAction }
  // from the content script
  | { to: 'background'; type: 'getState' }
  | { to: 'background'; type: 'openSidePanel' }
  /** While live on this tab: the page's video time (checked with `parseVideoTime`). */
  | VideoTimeMessage
  /** While live on this tab: a key frame (checked with `parseFrame`). */
  | FrameMessage
  // from the offscreen document, always with the id of the session they belong to
  | {
      to: 'background';
      type: 'offscreenStatus';
      sessionId: string;
      state: 'starting' | 'live' | 'error' | 'ended';
      code?: string;
    }
  | { to: 'background'; type: 'offscreenRelay'; sessionId: string; event: ForwardedRelayEvent }
  | { to: 'background'; type: 'offscreenTiming'; sessionId: string; timing: SentenceTiming }
  | { to: 'background'; type: 'offscreenVoiceStats'; sessionId: string; stats: VoiceStats };

export interface VideoTimeMessage {
  to: 'background';
  type: 'videoTime';
  currentTime: number;
  /** Null while not known (or a live stream). */
  duration: number | null;
  paused: boolean;
  /** The page's video cannot be read (protected or cross-origin): no frames will come from this page. */
  framesUnavailable?: boolean;
  /** An advertisement plays in the video element (YouTube): sent only while true. */
  ad?: boolean;
  /** The video's playback rate, sent only when it is not 1. */
  playbackRate?: number;
}

export interface FrameMessage {
  to: 'background';
  type: 'frame';
  videoSec: number;
  width: number;
  height: number;
  /** `data:image/jpeg;base64,...`, at most `MAX_FRAME_CHARS`. */
  dataUrl: string;
}

export type VideoAction = 'pause' | 'play';

/** The service worker's answer to the side view's `videoControl`. */
export interface VideoControlReply {
  /** The tab's content script found a video and acted on it. */
  ok: boolean;
  /** The video's time when it was paused (or played), null when not known. */
  videoSec: number | null;
  /** The video was already paused before a `pause`. */
  wasPaused: boolean;
  /** The tab's stored-video key, null when not known or in an incognito tab. */
  key: string | null;
  incognito: boolean;
  /** The session's transcript lines belong to this tab and the video it shows now, so they may be the context. */
  sessionLines: boolean;
}

/** The content script's answer to `videoControl`. */
export interface ContentVideoReply {
  ok: boolean;
  currentTime?: number;
  paused?: boolean;
}

/** A content script's `videoControl` answer, checked (a page can shape it). */
export function parseContentVideoReply(r: unknown): { ok: boolean; videoSec: number | null; wasPaused: boolean } {
  if (!isObj(r) || r.ok !== true) return { ok: false, videoSec: null, wasPaused: false };
  const t = r.currentTime;
  return {
    ok: true,
    videoSec: isNum(t) && t >= 0 && t <= 1_000_000 ? t : null,
    wasPaused: r.paused === true,
  };
}

/** Reply to `getState`: the session, and whether it belongs to the asking tab. */
export interface StateReply {
  session: Session;
  thisTab: boolean;
}

// ---- service worker -> offscreen document ----

export type ToOffscreen =
  | { to: 'offscreen'; type: 'start'; sessionId: string; streamId: string; tabId: number; settings: Settings }
  | { to: 'offscreen'; type: 'stop' }
  | { to: 'offscreen'; type: 'setVolume'; volume: number }
  | { to: 'offscreen'; type: 'setLanguages'; sourceLang: string; targetLang: string }
  | { to: 'offscreen'; type: 'setAudioMode'; audioMode: AudioMode }
  | { to: 'offscreen'; type: 'setVoiceSpeaker'; voiceSpeaker: string };

// ---- service worker -> content script ----

export type ToContent =
  /** Answered with `{ ok: true }`: tells the service worker the content script is present. */
  | { to: 'content'; type: 'ping' }
  | { to: 'content'; type: 'session'; session: Session }
  /** Explain: pause or play the page's video; answered with a `ContentVideoReply`. */
  | { to: 'content'; type: 'videoControl'; action: VideoAction }
  | { to: 'content'; type: 'relay'; event: ForwardedRelayEvent };

export type AnyMessage = ToBackground | ToOffscreen | ToContent;

export function isMessageTo<T extends AnyMessage['to']>(
  m: unknown,
  to: T,
): m is Extract<AnyMessage, { to: T }> {
  return isObj(m) && m.to === to && isStr(m.type);
}
