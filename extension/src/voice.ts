// Pure rules for translated voice; offscreen.ts applies them to Web Audio.
import type { AudioMode } from './settings.js';

/** The original audio is never louder than this while the translated voice speaks. */
export const DUCK_GAIN = 0.15;
/** Clips kept waiting for their turn; one more and the oldest is dropped. */
export const MAX_WAITING_CLIPS = 3;

/**
 * Oldest waiting clips to drop, given the clips waiting (the one about to play included). Clips always play at rate 1:
 * the relay speeds up the speech itself (`pace`) when it falls behind, so the voice keeps its pitch.
 */
export function clipsToDrop(waiting: number): number {
  return Math.max(0, waiting - MAX_WAITING_CLIPS);
}

/** Gain of the original audio: turned down while the translated voice is on, otherwise the user's volume. */
export function originalGain(audioMode: AudioMode, voiceOn: boolean, originalVolume: number): number {
  return audioMode === 'translated' && voiceOn ? Math.min(originalVolume, DUCK_GAIN) : originalVolume;
}

/** Base64 to bytes (a fresh buffer: `decodeAudioData` detaches what it is given). */
export function base64ToBytes(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}
