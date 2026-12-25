// Pure: the transcript list of the current session, as the service worker keeps it and the side view shows it.
import type { RelayFinal } from './messages.js';

/** `chrome.storage.session` key of the transcript. */
export const TRANSCRIPT_KEY = 'transcript';
export const TRANSCRIPT_CAP = 500;

export interface TranscriptEntry {
  /** Relay connection the id belongs to: ids start at 0 again when the relay is reconnected. */
  epoch: number;
  id: number;
  source: string;
  /** The translation, or null when the sentence was not translated. */
  translated: string | null;
}

export interface Transcript {
  epoch: number;
  entries: TranscriptEntry[];
}

export const emptyTranscript = (): Transcript => ({ epoch: 0, entries: [] });

/** A new relay connection (`ready`): its ids sort after every earlier one. */
export function onReady(t: Transcript): Transcript {
  return { epoch: t.epoch + 1, entries: t.entries };
}

/** Adds a final in order of (connection, id); a repeated id is ignored; the oldest beyond the cap are dropped. */
export function addFinal(t: Transcript, final: RelayFinal): Transcript {
  if (t.entries.some((e) => e.epoch === t.epoch && e.id === final.id)) return t;
  const entry: TranscriptEntry = {
    epoch: t.epoch,
    id: final.id,
    source: final.source.text,
    translated: final.translated ? final.translated.text : null,
  };
  const entries = [...t.entries];
  let at = entries.length;
  while (at > 0 && after(entries[at - 1] as TranscriptEntry, entry)) at--;
  entries.splice(at, 0, entry);
  return { epoch: t.epoch, entries: entries.slice(-TRANSCRIPT_CAP) };
}

const after = (a: TranscriptEntry, b: TranscriptEntry): boolean => a.epoch > b.epoch || (a.epoch === b.epoch && a.id > b.id);

/** Empties the list; the connection's epoch stays, so its later finals still sort after the earlier ones. */
export const clearEntries = (t: Transcript): Transcript => ({ epoch: t.epoch, entries: [] });

/** Plain text, one line per sentence: the translation, or the original when there is none. */
export function transcriptText(t: Transcript): string {
  return t.entries.map((e) => e.translated ?? e.source).join('\n');
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** The stored transcript (untrusted); anything malformed is dropped. */
export function parseTranscript(raw: unknown): Transcript {
  if (!isObj(raw) || !isInt(raw.epoch) || !Array.isArray(raw.entries)) return emptyTranscript();
  const entries: TranscriptEntry[] = [];
  for (const e of raw.entries as unknown[]) {
    if (!isObj(e) || !isInt(e.epoch) || !isInt(e.id) || typeof e.source !== 'string') continue;
    if (e.translated !== null && typeof e.translated !== 'string') continue;
    entries.push({ epoch: e.epoch, id: e.id, source: e.source, translated: e.translated as string | null });
  }
  return { epoch: raw.epoch, entries: entries.slice(-TRANSCRIPT_CAP) };
}

/** True when the list is scrolled to (within a few pixels of) its end, so new lines may be followed. */
export function atBottom(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - scrollTop - clientHeight <= 8;
}
