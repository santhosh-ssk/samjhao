// Pure layout decisions for the top bar; ui.ts applies them.

export type BarMode = 'full' | 'two-row' | 'compact';

/** Below this video width the bar wraps to two rows (controls, then status). */
export const TWO_ROW_BELOW = 720;
/** Below this video width the size buttons and the volume slider are hidden as well. */
export const COMPACT_BELOW = 420;
/** While live, the bar fades after this long without pointer movement over the video or the bar. */
export const FADE_AFTER_MS = 3_000;

export function barMode(width: number): BarMode {
  if (width < COMPACT_BELOW) return 'compact';
  if (width < TWO_ROW_BELOW) return 'two-row';
  return 'full';
}

export interface BarInput {
  /** A session is live on this tab. */
  live: boolean;
  msSincePointer: number;
  /** A control in the bar has focus (an open select keeps its focus). */
  hasFocus: boolean;
  collapsed: boolean;
}

export interface BarVisibility {
  /** The full bar is shown; otherwise only the chip. */
  expanded: boolean;
  /** Faded: the bar is transparent and the chip at 40% opacity. */
  faded: boolean;
}

export function barVisibility(i: BarInput): BarVisibility {
  const faded = i.live && !i.hasFocus && i.msSincePointer >= FADE_AFTER_MS;
  return { expanded: !i.collapsed, faded };
}
