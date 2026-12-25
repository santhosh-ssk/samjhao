// Pure rules for translated voice; offscreen.ts applies them to Web Audio.
import type { AudioMode } from './settings.js';

/** The original audio is never louder than this while the translated voice speaks. */
export const DUCK_GAIN = 0.15;
/** Clips kept waiting for their turn; one more and the oldest is dropped. */
export const MAX_WAITING_CLIPS = 3;

export interface QueueRule {
  /** Oldest waiting clips to drop before the next one starts. */
  drop: number;
  /** Playback rate of the next clip. */
  rate: number;
}

/** What to do when a clip may start, given the clips waiting (the one about to play included). */
export function queueRule(waiting: number): QueueRule {
  const drop = Math.max(0, waiting - MAX_WAITING_CLIPS);
  const left = waiting - drop;
  return { drop, rate: left >= 3 ? 1.3 : left === 2 ? 1.15 : 1 };
}

/** Gain of the original audio: turned down while the translated voice is on, otherwise the user's volume. */
export function originalGain(audioMode: AudioMode, voiceOn: boolean, originalVolume: number): number {
  return audioMode === 'translated' && voiceOn ? Math.min(originalVolume, DUCK_GAIN) : originalVolume;
}

/** Base64 to bytes (a fresh buffer: `decodeAudioData` detaches what it is given). */
export function base64ToBytes(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}
