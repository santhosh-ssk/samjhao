// Pure: a step's drawings and caption start when its audio really starts playing, not when the scheduler hands it to
// the audio clock (up to MAX_AHEAD_S, 2 s, ahead). The board completes the step before at that same moment. The audio
// clock and the timers are injected.

export interface StepStartHooks {
  /** Audio clock in seconds (`AudioContext.currentTime`). */
  audioNow(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The step's audio is playing now: the board shows it (and completes the steps before it). */
  start(id: number): void;
}

export class StepStarts {
  private readonly pending = new Map<number, unknown>();

  constructor(private readonly hooks: StepStartHooks) {}

  /** The first chunk of step `id` was scheduled to play at `at` on the audio clock. */
  scheduled(id: number, at: number): void {
    if (this.pending.has(id)) return;
    const ms = (at - this.hooks.audioNow()) * 1000;
    if (!(ms > 0)) {
      this.hooks.start(id);
      return;
    }
    const handle = this.hooks.setTimer(() => {
      this.pending.delete(id);
      this.hooks.start(id);
    }, ms);
    this.pending.set(id, handle);
  }

  /** Whether step `id`'s start is still to come. */
  waiting(id: number): boolean {
    return this.pending.has(id);
  }

  /**
   * Step `id` is over (played out or discarded). A start still pending (a timer running late) runs first, so the board
   * never ends a step it has not begun.
   */
  ended(id: number): void {
    const handle = this.pending.get(id);
    if (handle === undefined) return;
    this.hooks.clearTimer(handle);
    this.pending.delete(id);
    this.hooks.start(id);
  }

  /** Stop or interrupt: no pending start runs. */
  clear(): void {
    for (const handle of this.pending.values()) this.hooks.clearTimer(handle);
    this.pending.clear();
  }
}
