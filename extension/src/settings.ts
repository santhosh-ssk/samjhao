import { isLanguage } from './languages.js';

export type SubtitleSize = 'small' | 'medium' | 'large';

export interface Settings {
  relayUrl: string;
  /** Spoken language: `"auto"` or a code from `languages.ts`. */
  sourceLang: string;
  targetLang: string;
  devUser: string;
  subtitleSize: SubtitleSize;
  originalVolume: number;
  /** The in-page bar shows only its chip. */
  barCollapsed: boolean;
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
  barCollapsed: false,
};

const DEV_USER = /^[A-Za-z0-9_-]{1,40}$/;

export function isRelayUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && u.search === '' && u.hash === '';
  } catch {
    return false;
  }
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
  if (typeof r.barCollapsed === 'boolean') s.barCollapsed = r.barCollapsed;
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

/** The relay's live socket URL for a pair of languages. */
export function buildRelayUrl(relayUrl: string, targetLang: string, sourceLang: string): string {
  return `${relayUrl}/live?target=${encodeURIComponent(targetLang)}&source=${encodeURIComponent(sourceLang)}`;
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
