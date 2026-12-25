import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FADE_AFTER_MS, barMode, barVisibility } from '../src/bar.js';

test('barMode: full from 720 px, two rows below 720, compact below 420', () => {
  assert.equal(barMode(1280), 'full');
  assert.equal(barMode(720), 'full');
  assert.equal(barMode(719.5), 'two-row');
  assert.equal(barMode(420), 'two-row');
  assert.equal(barMode(419), 'compact');
  assert.equal(barMode(200), 'compact');
  assert.equal(barMode(0), 'compact');
});

const base = { live: false, msSincePointer: 0, hasFocus: false, collapsed: false };

test('barVisibility: expanded follows the collapsed setting', () => {
  assert.deepEqual(barVisibility(base), { expanded: true, faded: false });
  assert.deepEqual(barVisibility({ ...base, collapsed: true }), { expanded: false, faded: false });
});

test('barVisibility: an idle bar never fades', () => {
  assert.equal(barVisibility({ ...base, msSincePointer: 60_000 }).faded, false);
  assert.equal(barVisibility({ ...base, msSincePointer: 60_000, collapsed: true }).faded, false);
});

test('barVisibility: while live it fades 3 s after the last pointer movement', () => {
  const live = { ...base, live: true };
  assert.equal(barVisibility({ ...live, msSincePointer: 0 }).faded, false);
  assert.equal(barVisibility({ ...live, msSincePointer: FADE_AFTER_MS - 1 }).faded, false);
  assert.equal(barVisibility({ ...live, msSincePointer: FADE_AFTER_MS }).faded, true);
  assert.equal(FADE_AFTER_MS, 3_000);
  // the chip of a collapsed bar dims too
  assert.deepEqual(barVisibility({ ...live, msSincePointer: 5_000, collapsed: true }), { expanded: false, faded: true });
});

test('barVisibility: focus in the bar (or an open select) keeps it shown', () => {
  assert.equal(barVisibility({ ...base, live: true, msSincePointer: 60_000, hasFocus: true }).faded, false);
});
