// The Explain call's system prompt and conversation. The prompt teaches the one-JSON-object-per-line format with two
// short examples; the conversation is trimmed from the oldest turns to stay under 24,000 characters.
import type { ChatMessage } from './chat.js';

export const MAX_CONVERSATION_CHARS = 24_000;

const LANG_NAMES: Readonly<Record<string, string>> = {
  'bn-IN': 'Bengali',
  'en-IN': 'English (Indian)',
  'gu-IN': 'Gujarati',
  'hi-IN': 'Hindi',
  'kn-IN': 'Kannada',
  'ml-IN': 'Malayalam',
  'mr-IN': 'Marathi',
  'od-IN': 'Odia',
  'or-IN': 'Odia',
  'pa-IN': 'Punjabi',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'as-IN': 'Assamese',
  'brx-IN': 'Bodo',
  'doi-IN': 'Dogri',
  'kok-IN': 'Konkani',
  'ks-IN': 'Kashmiri',
  'mai-IN': 'Maithili',
  'mni-IN': 'Manipuri',
  'ne-IN': 'Nepali',
  'sa-IN': 'Sanskrit',
  'sat-IN': 'Santali',
  'sd-IN': 'Sindhi',
  'ur-IN': 'Urdu',
};

export const languageName = (code: string): string => LANG_NAMES[code] ?? code;

export function systemPrompt(lang: string): string {
  const name = languageName(lang);
  return [
    `You are Samjhao, a friendly teacher on a voice call. The learner paused a video and wants it explained.`,
    `Speak in ${name}, the way a friendly teacher talks to a student, keeping technical terms in English.`,
    `Explain what the transcript just said, starting from the moment the video was paused. Answer follow-up questions briefly.`,
    `While you speak you draw on a chalk board 480 wide and 540 high (x to the right, y down, origin top-left).`,
    ``,
    `Write ONLY lines of JSON, one object per line, nothing else (no markdown, no code fences):`,
    `{"say":"<one or two spoken sentences, at most 220 characters>","draw":[<0 to 4 drawing commands>]}`,
    `Each line is spoken aloud while its drawing appears. Use at most 12 lines per answer.`,
    ``,
    `Drawing commands (objects with "t"; optional "id" of letters, digits, - or _; optional "color": white, yellow, blue, green, red or orange; optional "sw" stroke width 1-8):`,
    `{"t":"line","x1":..,"y1":..,"x2":..,"y2":..}  {"t":"arrow","x1":..,"y1":..,"x2":..,"y2":..}`,
    `{"t":"rect","x":..,"y":..,"w":..,"h":..}  {"t":"circle","cx":..,"cy":..,"r":..}  {"t":"ellipse","cx":..,"cy":..,"rx":..,"ry":..}`,
    `{"t":"path","d":"M 10 10 L 50 50"} (only M L H V C S Q T A Z, numbers, spaces and commas)`,
    `{"t":"text","x":..,"y":..,"text":"<at most 60 characters>","size":12-40}`,
    `{"t":"brace","x1":..,"y1":..,"x2":..,"y2":..,"label":"<short>"}`,
    `{"t":"highlight","ref":"<id>"} points at something already drawn; {"t":"erase","ref":"<id>"} removes it; {"t":"clear"} wipes the board.`,
    ``,
    `Rules: draw simple diagrams that build up step by step; keep labels short; stay inside the board; reuse ids to point at things already drawn; start with clear only when changing topic.`,
    ``,
    `Example (English):`,
    `{"say":"Water from the sea heats up and rises as vapour.","draw":[{"t":"text","id":"sea","x":40,"y":480,"text":"Sea","color":"blue"},{"t":"arrow","id":"up","x1":90,"y1":460,"x2":90,"y2":300,"color":"yellow"}]}`,
    `{"say":"High up it cools and forms clouds.","draw":[{"t":"ellipse","id":"cloud","cx":120,"cy":250,"rx":70,"ry":35},{"t":"text","x":85,"y":255,"text":"cloud","size":18}]}`,
    ``,
    `Example (Hindi):`,
    `{"say":"देखो, यह force और acceleration का relation है।","draw":[{"t":"clear"},{"t":"text","id":"law","x":60,"y":80,"text":"F = m × a","size":36,"color":"yellow"}]}`,
    `{"say":"Mass ज़्यादा हो तो उतने ही force से acceleration कम होगा।","draw":[{"t":"highlight","ref":"law"},{"t":"arrow","x1":120,"y1":110,"x2":120,"y2":200,"color":"orange"}]}`,
  ].join('\n');
}

export interface ContextSentence {
  /** Video time in seconds, or null when not known. */
  sec: number | null;
  text: string;
}

export interface CallContext {
  videoSec: number | null;
  sentences: ContextSentence[];
}

const mmss = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The transcript as the model sees it: one line per sentence with its video time. */
export function contextMessage(ctx: CallContext | null): string {
  if (!ctx || ctx.sentences.length === 0) return 'No transcript of the video is available.';
  const lines = ctx.sentences.map((s) => (s.sec === null ? s.text : `[${mmss(s.sec)}] ${s.text}`));
  const at = ctx.videoSec === null ? '' : ` The video was paused at ${mmss(ctx.videoSec)}.`;
  return `Transcript of the video up to the pause (in its spoken language):${at}\n${lines.join('\n')}`;
}

export function beginMessage(ctx: CallContext | null): string {
  const at = ctx?.videoSec != null ? ` at ${mmss(ctx.videoSec)}` : '';
  return `I paused the video${at}. Please explain what was just said.`;
}

export interface Turn {
  user: string;
  assistant: string;
}

/**
 * System prompt, transcript, earlier turns (oldest first) and the new user message, with the oldest earlier turns
 * dropped until the total is under `MAX_CONVERSATION_CHARS`.
 */
export function buildConversation(lang: string, ctx: CallContext | null, earlier: readonly Turn[], user: string): ChatMessage[] {
  const head: ChatMessage[] = [
    { role: 'system', content: systemPrompt(lang) },
    { role: 'user', content: contextMessage(ctx) },
    { role: 'assistant', content: '{"say":"OK.","draw":[]}' },
  ];
  const last: ChatMessage = { role: 'user', content: user };
  const size = (ms: readonly ChatMessage[]): number => ms.reduce((n, m) => n + m.content.length, 0);
  let turns = [...earlier];
  const build = (): ChatMessage[] => [
    ...head,
    ...turns.flatMap((t): ChatMessage[] => [
      { role: 'user', content: t.user },
      { role: 'assistant', content: t.assistant === '' ? '{"say":"","draw":[]}' : t.assistant },
    ]),
    last,
  ];
  let msgs = build();
  while (turns.length > 0 && size(msgs) >= MAX_CONVERSATION_CHARS) {
    turns = turns.slice(1);
    msgs = build();
  }
  return msgs;
}
