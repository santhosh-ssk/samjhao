// Pure: what the side view's header shows for the stored session and the active tab; sidepanel.ts applies it.
import { IDLE_SESSION, type Session, type SessionState } from './messages.js';
import { languageName } from './languages.js';
import { errorMessage, liveStatus } from './subtitles.js';
import { VOICE_FELL_BACK } from './voices.js';

export interface PanelView {
  status: string;
  /** "12 free minutes left" while a session runs, otherwise null. */
  remaining: string | null;
  /** Stop ends the running session (on whichever tab); Start starts on the active tab. */
  action: 'start' | 'stop';
  /** Start needs an active tab. */
  enabled: boolean;
}

export const LIVE_ELSEWHERE = 'Live on another tab';

export function remainingText(seconds: number): string {
  const min = Math.floor(Math.max(0, seconds) / 60);
  return min >= 1 ? `${min} free minute${min === 1 ? '' : 's'} left` : 'Less than a minute left';
}

export function panelView(s: Session, activeTabId: number | null): PanelView {
  const running = s.state === 'starting' || s.state === 'live';
  const here = s.tabId !== null && s.tabId === activeTabId;
  let status: string;
  if (!here && s.notice !== null && s.notice.tabId === activeTabId) status = errorMessage(s.notice.code);
  else if (here) status = stateText(s);
  else if (running) status = LIVE_ELSEWHERE;
  else status = 'Off';
  return {
    status,
    remaining: running && s.remainingSeconds !== null ? remainingText(s.remainingSeconds) : null,
    action: running ? 'stop' : 'start',
    enabled: running || activeTabId !== null,
  };
}

/** Voice was asked for but the relay cannot make it for the language: the original audio stays on. */
export function voiceUnavailable(targetLang: string): string {
  return `Voice isn't available for ${languageName(targetLang)}; showing subtitles.`;
}

function stateText(s: Session): string {
  switch (s.state) {
    case 'idle':
      return 'Off';
    case 'starting':
      return 'Starting…';
    case 'live':
      if (s.voiceRequested && s.voice === false) return voiceUnavailable(s.targetLang);
      if (s.voiceFellBack) return VOICE_FELL_BACK;
      return liveStatus(s.sourceLang, s.targetLang, s.detected);
    case 'error':
      return errorMessage(s.code);
  }
}

const STATES: readonly SessionState[] = ['idle', 'starting', 'live', 'error'];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** The stored session as read from `chrome.storage.session`; anything missing or malformed is idle. */
export function parseSession(raw: unknown): Session {
  if (!isObj(raw)) return { ...IDLE_SESSION };
  const notice = isObj(raw.notice) && intOrNull(raw.notice.tabId) !== null && typeof raw.notice.code === 'string'
    ? { tabId: raw.notice.tabId as number, code: raw.notice.code }
    : null;
  return {
    state: STATES.includes(raw.state as SessionState) ? (raw.state as SessionState) : 'idle',
    tabId: intOrNull(raw.tabId),
    sourceLang: strOrNull(raw.sourceLang) ?? IDLE_SESSION.sourceLang,
    targetLang: strOrNull(raw.targetLang) ?? IDLE_SESSION.targetLang,
    code: strOrNull(raw.code),
    detected: strOrNull(raw.detected),
    remainingSeconds: typeof raw.remainingSeconds === 'number' && Number.isFinite(raw.remainingSeconds)
      ? raw.remainingSeconds
      : null,
    notice,
    voiceRequested: raw.voiceRequested === true,
    voice: typeof raw.voice === 'boolean' ? raw.voice : null,
    voiceFellBack: raw.voiceFellBack === true,
  };
}
