// Pure: starting the Explain call waits on the microphone prompt and the service worker; leaving the Explain tab (or
// closing the side view) meanwhile cancels it. What has to be undone depends on how far the start got.

/** Set when the start is no longer wanted; checked after every await of the start. */
export class CancelToken {
  private done = false;

  get cancelled(): boolean {
    return this.done;
  }

  cancel(): void {
    this.done = true;
  }
}

export interface StartSoFar {
  /** A microphone stream was obtained. */
  mic: boolean;
  /** The service worker's answer to `pause`, once it came (null before it was asked, or without an answer). */
  paused: { ok: boolean; wasPaused: boolean } | null;
}

export interface Undo {
  /** Stop the microphone's tracks. */
  stopMic: boolean;
  /** Play the video again: it was playing and this start paused it. */
  playVideo: boolean;
}

/**
 * A start that will not become a call (cancelled, or without context): the microphone is released and the video goes
 * on as it was. Nothing else exists yet: the socket and the audio context are made only by the call itself, after the
 * last await (once it exists, leaving the tab ends it).
 */
export function undoStart(s: StartSoFar): Undo {
  return { stopMic: s.mic, playVideo: s.paused !== null && s.paused.ok && !s.paused.wasPaused };
}
