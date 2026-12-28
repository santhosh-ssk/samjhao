import { isLanguage } from './languages.js';
import { isVoiceId } from './voices.js';

export type SubtitleSize = 'small' | 'medium' | 'large';

/** `original`: the tab's own audio. `translated`: Sarvam's voice for each translated sentence, original turned down. */
export type AudioMode = 'original' | 'translated';

export interface Settings {
  relayUrl: string;
  /** Spoken language: `"auto"` or a code from `languages.ts`. */
  sourceLang: string;
  targetLang: string;
  devUser: string;
  subtitleSize: SubtitleSize;
  originalVolume: number;
  /** Draw the subtitle box over the video. */
  showSubtitles: boolean;
  audioMode: AudioMode;
  /** The voice persona asked of the relay; `''` is the relay's default. */
  voiceSpeaker: string;
  /** Remember each video's transcript (and key frames) in this browser's IndexedDB. */
  remember: boolean;
  /** With `remember`: also keep key frames of the picture. */
  keepFrames: boolean;
}

export const AUTO_LANG = 'auto';

/** All settings live in `chrome.storage.local` under this one key. */
export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  relayUrl: 'ws://localhost:8787',
  sourceLang: AUTO_LANG,
  targetLang: 'hi-IN',
  devUser: 'anonymous',
  subtitleSize: 'medium',
  originalVolume: 1,
  showSubtitles: true,
  audioMode: 'original',
  voiceSpeaker: '',
  remember: true,
  keepFrames: true,
};

const DEV_USER = /^[A-Za-z0-9_-]{1,40}$/;
/** Hosts for which unencrypted `ws://` is allowed: tab audio must not cross a network in the clear. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Why `value` is not a usable relay URL, or null when it is. */
export function relayUrlError(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return 'Enter the relay address.';
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return 'Not a valid address.';
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return 'The address must start with wss:// (or ws:// for this computer).';
  if (u.search !== '' || u.hash !== '' || u.username !== '' || u.password !== '') {
    return 'The address must not contain a query, a fragment or a user name.';
  }
  if (u.protocol === 'ws:' && !LOOPBACK_HOSTS.has(u.hostname)) {
    return 'ws:// is not encrypted: use wss://, or ws:// only for localhost, 127.0.0.1 or [::1].';
  }
  return null;
}

export function isRelayUrl(value: unknown): value is string {
  return relayUrlError(value) === null;
}

export function isDevUser(value: unknown): value is string {
  return typeof value === 'string' && DEV_USER.test(value);
}

/** Merges stored (untrusted) values over the defaults; anything invalid falls back to its default. */
export function mergeSettings(raw: unknown): Settings {
  const s: Settings = { ...DEFAULT_SETTINGS };
  if (typeof raw !== 'object' || raw === null) return s;
  const r = raw as Record<string, unknown>;
  if (isRelayUrl(r.relayUrl)) s.relayUrl = r.relayUrl.replace(/\/+$/, '');
  if (r.sourceLang === AUTO_LANG || isLanguage(r.sourceLang)) s.sourceLang = r.sourceLang;
  if (isLanguage(r.targetLang)) s.targetLang = r.targetLang;
  if (isDevUser(r.devUser)) s.devUser = r.devUser;
  if (r.subtitleSize === 'small' || r.subtitleSize === 'medium' || r.subtitleSize === 'large') {
    s.subtitleSize = r.subtitleSize;
  }
  if (typeof r.originalVolume === 'number' && Number.isFinite(r.originalVolume)) {
    s.originalVolume = Math.min(1, Math.max(0, r.originalVolume));
  }
  if (typeof r.showSubtitles === 'boolean') s.showSubtitles = r.showSubtitles;
  if (r.audioMode === 'original' || r.audioMode === 'translated') s.audioMode = r.audioMode;
  if (isVoiceId(r.voiceSpeaker)) s.voiceSpeaker = r.voiceSpeaker;
  if (typeof r.remember === 'boolean') s.remember = r.remember;
  if (typeof r.keepFrames === 'boolean') s.keepFrames = r.keepFrames;
  return s;
}

/** `ws://host:port` -> `http://host:port` (and wss -> https), for the health check. */
export function httpBase(relayUrl: string): string {
  return relayUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/+$/, '');
}

export const SAME_LANGUAGE_HINT = 'Same language: subtitles will be a transcript.';

/** True when a fixed spoken language equals the subtitle language. */
export function sameLanguage(sourceLang: string, targetLang: string): boolean {
  return sourceLang !== AUTO_LANG && sourceLang === targetLang;
}

/**
 * The relay's live socket URL for a pair of languages; `voice` asks the relay for translated speech, in the persona
 * `speaker` when that is set and valid (anything else leaves the relay's default).
 */
export function buildRelayUrl(
  relayUrl: string,
  targetLang: string,
  sourceLang: string,
  voice = false,
  speaker = '',
): string {
  const url = `${relayUrl}/live?target=${encodeURIComponent(targetLang)}&source=${encodeURIComponent(sourceLang)}`;
  if (!voice) return url;
  return isVoiceId(speaker) ? `${url}&voice=1&speaker=${encodeURIComponent(speaker)}` : `${url}&voice=1`;
}

export async function loadSettings(): Promise<Settings> {
  const got = await chrome.storage.local.get(SETTINGS_KEY);
  return mergeSettings(got[SETTINGS_KEY]);
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = mergeSettings({ ...(await loadSettings()), ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
