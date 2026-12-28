import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DIFF_THRESHOLD, FrameKeeper, MIN_GAP_MS, THUMB_H, THUMB_W, frameSize, greyThumb, meanAbsDiff } from '../src/frame-keep.js';
import { MAX_FRAMES } from '../src/history.js';

const N = THUMB_W * THUMB_H;
const flat = (v: number): Uint8Array => new Uint8Array(N).fill(v);

test('greyThumb: BT.601 luma of RGBA', () => {
  const g = greyThumb([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 0]);
  assert.deepEqual([...g], [255, 0, 76, 150]);
  assert.equal(greyThumb(new Uint8ClampedArray(N * 4)).length, N);
});

test('meanAbsDiff of synthetic thumbnails', () => {
  assert.equal(meanAbsDiff(flat(10), flat(10)), 0);
  assert.equal(meanAbsDiff(flat(10), flat(22)), 12);
  const half = flat(0);
  half.fill(255, 0, N / 2);
  assert.equal(meanAbsDiff(half, flat(0)), 127.5);
  assert.equal(meanAbsDiff(flat(0), new Uint8Array(3)), 255, 'different sizes count as changed');
});

test('a frame is kept only when the picture changed by more than 12 of 255', () => {
  const k = new FrameKeeper();
  assert.equal(k.offer(flat(100), 0), true, 'the first frame is kept');
  assert.equal(k.offer(flat(100 + DIFF_THRESHOLD), 10_000), false, 'exactly 12: not changed');
  assert.equal(k.offer(flat(100 + DIFF_THRESHOLD + 1), 20_000), true, '13: changed');
  // compared with the last kept frame, not the last checked one: slow drift is caught
  assert.equal(k.offer(flat(120), 30_000), false);
  assert.equal(k.offer(flat(127), 40_000), true);
});

test('never two kept frames less than 4 s apart', () => {
  const k = new FrameKeeper();
  assert.equal(k.offer(flat(0), 1_000), true);
  assert.equal(k.offer(flat(255), 1_000 + MIN_GAP_MS - 1), false);
  assert.equal(k.offer(flat(255), 1_000 + MIN_GAP_MS), true);
  assert.equal(k.offer(flat(0), 1_000 + MIN_GAP_MS + 1_000), false);
});

test('at most 300 frames, then none; reset starts again', () => {
  const k = new FrameKeeper();
  for (let i = 0; i < MAX_FRAMES; i++) assert.equal(k.offer(flat(i % 2 === 0 ? 0 : 255), i * MIN_GAP_MS), true, String(i));
  assert.equal(k.full, true);
  assert.equal(k.offer(flat(128), 10_000_000), false);
  k.reset();
  assert.equal(k.offer(flat(128), 10_000_000), true);
});

test('frameSize: at most 480 wide, aspect kept', () => {
  assert.deepEqual(frameSize(1920, 1080), { width: 480, height: 270 });
  assert.deepEqual(frameSize(1080, 1920), { width: 480, height: 853 });
  assert.deepEqual(frameSize(320, 240), { width: 320, height: 240 });
  assert.equal(frameSize(0, 0), null);
  assert.equal(frameSize(Number.NaN, 10), null);
});
