// Pure: the voice personas the relay offers (from its `ready`) and what the Settings dropdown shows for them.

export interface Voice {
  id: string;
  label: string;
}

/** What the service worker remembers of the relay's last `ready`: the list and the persona that was in use. */
export interface VoiceList {
  voices: Voice[];
  voiceId: string;
}

/** `chrome.storage.session` key of the last voice list. */
export const VOICES_KEY = 'voices';

/** A persona id, as the relay accepts it (same pattern as the relay's). */
const VOICE_ID = /^[A-Za-z0-9_:.-]{1,64}$/;
const MAX_VOICES = 30;
const MAX_LABEL = 40;

export function isVoiceId(value: unknown): value is string {
  return typeof value === 'string' && VOICE_ID.test(value);
}

/** The relay's `voices` (untrusted); invalid entries are dropped, and anything but a list gives an empty one. */
export function parseVoices(raw: unknown): Voice[] {
  if (!Array.isArray(raw)) return [];
  const out: Voice[] = [];
  for (const v of raw.slice(0, MAX_VOICES)) {
    if (typeof v !== 'object' || v === null) continue;
    const { id, label } = v as Record<string, unknown>;
    if (!isVoiceId(id) || typeof label !== 'string' || label === '' || label.length > MAX_LABEL) continue;
    if (out.some((o) => o.id === id)) continue;
    out.push({ id, label });
  }
  return out;
}

/** The stored list (untrusted); null when there is none. */
export function parseVoiceList(raw: unknown): VoiceList | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const voices = parseVoices(r.voices);
  if (voices.length === 0) return null;
  return { voices, voiceId: isVoiceId(r.voiceId) ? r.voiceId : '' };
}

export const NO_VOICES_TEXT = 'Start once to load voices';
export const VOICE_FELL_BACK = "That voice isn't available now; using the default.";

export interface VoiceDropdown {
  options: { value: string; label: string }[];
  /** The option shown as chosen. */
  value: string;
  disabled: boolean;
}

/**
 * What the Voice dropdown shows. Without a list: one disabled entry. With one: every label, the saved persona chosen,
 * or, when none is saved or it is not in the list, the persona the relay used last (its default), else the first.
 */
export function voiceDropdown(list: VoiceList | null, saved: string): VoiceDropdown {
  if (!list) return { options: [{ value: '', label: NO_VOICES_TEXT }], value: '', disabled: true };
  const has = (id: string): boolean => list.voices.some((v) => v.id === id);
  const value = saved !== '' && has(saved) ? saved : has(list.voiceId) ? list.voiceId : list.voices[0]!.id;
  return { options: list.voices.map((v) => ({ value: v.id, label: v.label })), value, disabled: false };
}

/** True when a saved persona is set and the list does not have it. */
export function voiceMissing(list: VoiceList, saved: string): boolean {
  return saved !== '' && !list.voices.some((v) => v.id === saved);
}
