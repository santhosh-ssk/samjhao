import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FADE_AFTER_MS, FAB_INSET, FAB_SIZE, fabFaded, fabLabel, fabOffset, fabPosition, fabVisible } from '../src/fab.js';

test('FAB is shown with a suitable video, or while this tab is starting, live or in error', () => {
  for (const state of [null, 'idle', 'starting', 'live', 'error'] as const) {
    assert.equal(fabVisible(true, state), true, `video, ${state}`);
  }
  assert.equal(fabVisible(false, null), false, 'no video, no session here: nothing drawn');
  assert.equal(fabVisible(false, 'idle'), false);
  assert.equal(fabVisible(false, 'starting'), true);
  assert.equal(fabVisible(false, 'live'), true);
  assert.equal(fabVisible(false, 'error'), true);
});

test('FAB fades only while live, unfocused, after 3 s without pointer movement', () => {
  assert.equal(fabFaded(true, FADE_AFTER_MS, false), true);
  assert.equal(fabFaded(true, FADE_AFTER_MS - 1, false), false);
  assert.equal(fabFaded(true, 60_000, true), false, 'focus keeps it visible');
  assert.equal(fabFaded(false, 60_000, false), false, 'not live: never faded');
});

test('default position: top-right of the video, 12 px in', () => {
  const video = { left: 100, top: 50, width: 640, height: 360 };
  assert.deepEqual(fabPosition(video, { x: 0, y: 0 }), { x: 100 + 640 - FAB_SIZE - FAB_INSET, y: 50 + FAB_INSET });
  const viewport = { left: 0, top: 0, width: 1280, height: 720 };
  assert.deepEqual(fabPosition(viewport, { x: 0, y: 0 }), { x: 1280 - 40 - 12, y: 12 });
});

test('a drag moves the FAB but keeps it inside the video', () => {
  const video = { left: 100, top: 50, width: 640, height: 360 };
  assert.deepEqual(fabPosition(video, { x: -200, y: 100 }), { x: 488, y: 162 });
  assert.deepEqual(fabPosition(video, { x: -5_000, y: -5_000 }), { x: 100, y: 50 });
  assert.deepEqual(fabPosition(video, { x: 5_000, y: 5_000 }), { x: 100 + 640 - 40, y: 50 + 360 - 40 });
  // the offset round-trips through a position
  const pos = fabPosition(video, { x: -200, y: 100 });
  assert.deepEqual(fabOffset(video, pos), { x: -200, y: 100 });
});

test('a video smaller than the button keeps it at the top-left corner', () => {
  assert.deepEqual(fabPosition({ left: 10, top: 10, width: 20, height: 20 }, { x: 0, y: 0 }), { x: 10, y: 10 });
});

test('FAB label names the action and the state', () => {
  assert.equal(fabLabel(null), 'Samjhao: open controls (Off)');
  assert.equal(fabLabel('live'), 'Samjhao: open controls (Live)');
  assert.equal(fabLabel('error'), 'Samjhao: open controls (Error)');
});
