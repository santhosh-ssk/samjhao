// Pure: is a `heard` text the user, or the agent's own voice picked up by the microphone? Words only, never
// character positions (the speech service revises earlier words while an utterance goes on).

/** Steps whose audio ended longer ago than this no longer count as possible echo. */
export const ECHO_WINDOW_MS = 8_000;
/** At least this many heard words must be new for the text to count as the user's speech. */
export const MIN_USER_WORDS = 2;

/** Lower-cased words: runs of letters (with their combining marks) and digits; punctuation goes. */
export function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

interface Spoken {
  words: Set<string>;
  /** Wall-clock ms the step's audio ended; null while it is still playing. */
  endedAt: number | null;
}

/** The words of the steps spoken in the last 8 seconds (and those still playing). */
export class EchoGuard {
  private spoken = new Map<number, Spoken>();

  /** A step starts playing. */
  started(id: number, say: string): void {
    this.spoken.set(id, { words: new Set(words(say)), endedAt: null });
  }

  /** A step's audio ended (or it was cut). */
  ended(id: number, now: number): void {
    const s = this.spoken.get(id);
    if (s && s.endedAt === null) s.endedAt = now;
  }

  /** Words that may be echo at `now`; older steps are forgotten. */
  recentWords(now: number): Set<string> {
    const out = new Set<string>();
    for (const [id, s] of this.spoken) {
      if (s.endedAt !== null && now - s.endedAt > ECHO_WINDOW_MS) {
        this.spoken.delete(id);
        continue;
      }
      for (const w of s.words) out.add(w);
    }
    return out;
  }

  isUser(heard: string, now: number): boolean {
    return isUserSpeech(heard, this.recentWords(now));
  }

  clear(): void {
    this.spoken.clear();
  }
}

/** True when at least 2 of the heard words are not among `recent` (the words just spoken by the agent). */
export function isUserSpeech(heard: string, recent: ReadonlySet<string>): boolean {
  let fresh = 0;
  for (const w of words(heard)) if (!recent.has(w)) fresh++;
  return fresh >= MIN_USER_WORDS;
}
