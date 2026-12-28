// Pure: the `/explain` protocol as the side view sees it (see README.md). Every relay message is type-checked and
// every drawing command checked again with the shared rule before anything is drawn.
import { validateDraws, type DrawCommand } from './draw.js';

export const MAX_SAY = 220;
export const MAX_ASK = 500;
const MAX_HEARD = 1_000;
const MAX_EST_MS = 60_000;

export interface ExplainReady {
  type: 'ready';
  remainingSeconds: number;
  voice: boolean;
  maxMinutes: number;
}
export interface ExplainHeard {
  type: 'heard';
  text: string;
  final: boolean;
}
export interface ExplainTurnStart {
  type: 'turn_start';
  turn: number;
}
export interface ExplainStep {
  type: 'step';
  turn: number;
  id: number;
  say: string;
  draws: DrawCommand[];
  estMs: number;
}
export interface ExplainAudioStart {
  type: 'audio_start';
  id: number;
  sampleRate: number;
}
export interface ExplainAudioEnd {
  type: 'audio_end';
  id: number;
  error?: string;
}
export type TurnEndReason = 'done' | 'interrupted' | 'error' | 'limit';
export interface ExplainTurnEnd {
  type: 'turn_end';
  turn: number;
  reason: TurnEndReason;
}
export interface ExplainUsage {
  type: 'usage';
  remainingSeconds: number;
}
export interface ExplainError {
  type: 'error';
  code: string;
}
export type ExplainEvent =
  | ExplainReady
  | ExplainHeard
  | ExplainTurnStart
  | ExplainStep
  | ExplainAudioStart
  | ExplainAudioEnd
  | ExplainTurnEnd
  | ExplainUsage
  | ExplainError;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;
const REASONS: readonly TurnEndReason[] = ['done', 'interrupted', 'error', 'limit'];
const CODE = /^[a-z_]{1,40}$/;

const plain = (s: string, max: number): string => Array.from(s.replace(/\s+/g, ' ').trim()).slice(0, max).join('');

/** One text frame from the relay's `/explain` socket; anything unknown or malformed gives null. */
export function parseExplainEvent(data: string): ExplainEvent | null {
  let m: unknown;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObj(m)) return null;
  switch (m.type) {
    case 'ready':
      return isNum(m.remainingSeconds)
        ? {
            type: 'ready',
            remainingSeconds: Math.max(0, m.remainingSeconds),
            voice: m.voice === true,
            maxMinutes: isNum(m.maxMinutes) && m.maxMinutes > 0 ? m.maxMinutes : 10,
          }
        : null;
    case 'heard':
      return typeof m.text === 'string' ? { type: 'heard', text: plain(m.text, MAX_HEARD), final: m.final === true } : null;
    case 'turn_start':
      return isId(m.turn) ? { type: 'turn_start', turn: m.turn } : null;
    case 'step':
      if (!isId(m.turn) || !isId(m.id) || typeof m.say !== 'string') return null;
      return {
        type: 'step',
        turn: m.turn,
        id: m.id,
        say: plain(m.say, MAX_SAY),
        draws: validateDraws(m.draws),
        estMs: isNum(m.estMs) ? Math.min(MAX_EST_MS, Math.max(0, m.estMs)) : 0,
      };
    case 'audio_start':
      return isId(m.id) && isNum(m.sampleRate) ? { type: 'audio_start', id: m.id, sampleRate: m.sampleRate } : null;
    case 'audio_end':
      if (!isId(m.id)) return null;
      return typeof m.error === 'string' && CODE.test(m.error)
        ? { type: 'audio_end', id: m.id, error: m.error }
        : { type: 'audio_end', id: m.id };
    case 'turn_end':
      return isId(m.turn) && REASONS.includes(m.reason as TurnEndReason)
        ? { type: 'turn_end', turn: m.turn, reason: m.reason as TurnEndReason }
        : null;
    case 'usage':
      return isNum(m.remainingSeconds) ? { type: 'usage', remainingSeconds: Math.max(0, m.remainingSeconds) } : null;
    case 'error':
      return typeof m.code === 'string' && CODE.test(m.code) ? { type: 'error', code: m.code } : null;
    default:
      return null;
  }
}

// ---- side view → relay (only what the protocol lists: never the page's link or title) ----

export interface ContextSentence {
  sec: number | null;
  text: string;
}

export const authMessage = (devUser: string): string => JSON.stringify({ type: 'auth', devUser });
export const contextMessage = (videoSec: number | null, sentences: readonly ContextSentence[]): string =>
  JSON.stringify({ type: 'context', videoSec, sentences: sentences.map((s) => ({ sec: s.sec, text: s.text })) });
export const beginMessage = (): string => JSON.stringify({ type: 'begin' });
export const stopMessage = (): string => JSON.stringify({ type: 'stop' });

/** An `ask`, or null when the text is empty; cut to 500 characters. */
export function askMessage(text: string): string | null {
  const t = text.trim().slice(0, MAX_ASK);
  return t === '' ? null : JSON.stringify({ type: 'ask', text: t });
}

/** `${relay}/explain?lang=..[&speaker=..]` */
export function explainUrl(relayUrl: string, lang: string, speaker: string): string {
  const url = `${relayUrl}/explain?lang=${encodeURIComponent(lang)}`;
  return speaker === '' ? url : `${url}&speaker=${encodeURIComponent(speaker)}`;
}

/** The relay will not hear the microphone again in this call (its speech-to-text open cap); the call goes on. */
export const MIC_UNAVAILABLE = 'mic_unavailable';
export const MIC_LOST_TEXT = "I can't hear the microphone any more — type your question.";

/** What the status line says when a call ends with a relay or local code. */
export function endedText(code: string | null): string {
  switch (code) {
    case null:
      return 'Ended.';
    case 'limit':
      return 'Ended: the call reached its time or question limit.';
    case 'quota':
      return 'Ended: your free minutes are used up.';
    case 'budget_daily':
      return "Ended: today's Samjhao budget is used up. Try again tomorrow.";
    case 'budget_total':
      return 'Ended: the Samjhao budget is used up.';
    case 'busy':
      return 'Ended: the relay is busy. Try again in a minute.';
    case 'explain_unavailable':
      return "Ended: Explain isn't switched on at this relay.";
    case 'bad_lang':
      return "Ended: Explain isn't available in this language.";
    case 'bad_speaker':
      return "Ended: that voice isn't available.";
    case 'auth_unavailable':
    case 'bad_auth':
    case 'auth_timeout':
      return "Ended: the relay didn't accept the sign-in.";
    case 'relay_unreachable':
      return "Ended: can't reach the relay.";
    case 'relay_closed':
      return 'Ended: the relay closed the call.';
    case 'relay_no_answer':
      return 'Ended: the relay did not answer.';
    case 'bad_relay_url':
      return 'Ended: the relay address in Settings is not valid.';
    default:
      return 'Ended: something went wrong.';
  }
}
