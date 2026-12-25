// Pure rules for the round "स" button (FAB) on the page; ui.ts and content.ts apply them.
import type { SessionState } from './messages.js';

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export const FAB_SIZE = 40;
/** Default place: this far in from the video's (or viewport's) top-right corner. */
export const FAB_INSET = 12;
/** While live, the button fades after this long without pointer movement over the video. */
export const FADE_AFTER_MS = 3_000;
/** A press that moves less than this is a click, not a drag. */
export const DRAG_THRESHOLD = 4;

/**
 * The button is drawn when the page has a suitable video, or when this tab's session is starting, live or in error.
 * `state` is null when the session belongs to another tab (or there is none).
 */
export function fabVisible(hasVideo: boolean, state: SessionState | null): boolean {
  return hasVideo || state === 'starting' || state === 'live' || state === 'error';
}

export function fabFaded(live: boolean, msSincePointer: number, hasFocus: boolean): boolean {
  return live && !hasFocus && msSincePointer >= FADE_AFTER_MS;
}

/**
 * Top-left of the button: the anchor's top-right corner inset by 12 px, moved by the drag `offset`, and kept inside
 * the anchor (the video, or the viewport when there is none).
 */
export function fabPosition(anchor: Rect, offset: Point): Point {
  const minX = anchor.left;
  const minY = anchor.top;
  const maxX = Math.max(minX, anchor.left + anchor.width - FAB_SIZE);
  const maxY = Math.max(minY, anchor.top + anchor.height - FAB_SIZE);
  const x = anchor.left + anchor.width - FAB_SIZE - FAB_INSET + offset.x;
  const y = anchor.top + FAB_INSET + offset.y;
  return { x: Math.min(maxX, Math.max(minX, x)), y: Math.min(maxY, Math.max(minY, y)) };
}

/** The drag offset that puts the button at `pos` (already kept inside the anchor). */
export function fabOffset(anchor: Rect, pos: Point): Point {
  return { x: pos.x - (anchor.left + anchor.width - FAB_SIZE - FAB_INSET), y: pos.y - (anchor.top + FAB_INSET) };
}

const STATE_LABEL: Record<SessionState, string> = {
  idle: 'Off',
  starting: 'Starting',
  live: 'Live',
  error: 'Error',
};

/** The button's title and accessible name. */
export function fabLabel(state: SessionState | null): string {
  return `Samjhao: open controls (${STATE_LABEL[state ?? 'idle']})`;
}
