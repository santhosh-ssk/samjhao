import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TIMING_WINDOW, TimingJoin, addTiming, delayLine, parseTimings, type SentenceTiming } from '../src/timing.js';

const t = (id: number, extra: Partial<SentenceTiming> = {}): SentenceTiming => ({
  id,
  heardMs: 1000,
  translateMs: 400,
  ...extra,
});

test('timing join: without speech at once; with speech once playback started, in either order', () => {
  const out: SentenceTiming[] = [];
  const j = new TimingJoin((x) => out.push(x));
  j.onRelay(t(0));
  assert.deepEqual(out, [t(0)]);
  j.onRelay(t(1, { ttsFirstMs: 500, ttsTotalMs: 900 }));
  assert.equal(out.length, 1, 'waits for its playback start');
  j.onPlayStart(1, 80);
  assert.deepEqual(out[1], t(1, { ttsFirstMs: 500, ttsTotalMs: 900, queueMs: 80 }));
  j.onPlayStart(2, 30); // playback started before the relay's timing came
  j.onRelay(t(2, { ttsFirstMs: 450 }));
  assert.deepEqual(out[2], t(2, { ttsFirstMs: 450, queueMs: 30 }));
  j.onRelay(t(3, { ttsFirstMs: 450 }));
  j.onDropped(3);
  assert.deepEqual(out[3], t(3, { ttsFirstMs: 450 }), 'a dropped sentence has no queue time');
  j.onDropped(4);
  j.onRelay(t(4, { ttsFirstMs: 450 }));
  assert.equal(out.length, 5);
  j.onRelay(t(5, { ttsFirstMs: 450 }));
  j.clear();
  j.onPlayStart(5, 10);
  assert.equal(out.length, 5, 'cleared');
});

test('timing join: what waits is bounded', () => {
  const out: SentenceTiming[] = [];
  const j = new TimingJoin((x) => out.push(x));
  for (let id = 0; id < 25; id++) j.onRelay(t(id, { ttsFirstMs: 1 }));
  assert.equal(out.length, 5, 'the oldest are let go without a queue time');
  assert.deepEqual(out.map((x) => x.id), [0, 1, 2, 3, 4]);
});

test('delay line: medians of the last 10, voice = first byte + queue, left out without voice', () => {
  assert.equal(delayLine([]), null);
  assert.equal(delayLine([t(0, { heardMs: 1200, translateMs: 400 })]), 'Delay: listen 1.2 s · translate 0.4 s');
  const list = [
    t(0, { heardMs: 1000, translateMs: 300, ttsFirstMs: 400, queueMs: 100 }),
    t(1, { heardMs: 1400, translateMs: 500, ttsFirstMs: 500, queueMs: 200 }),
    t(2, { heardMs: 1200, translateMs: 400 }), // no speech: not in the voice median
  ];
  assert.equal(delayLine(list), 'Delay: listen 1.2 s · translate 0.4 s · voice 0.6 s');
  // only the last 10 count
  let many: SentenceTiming[] = [];
  for (let i = 0; i < 15; i++) many = addTiming(many, t(i, { heardMs: i < 5 ? 99_000 : 2000 }));
  assert.equal(many.length, TIMING_WINDOW);
  assert.equal(delayLine(many), 'Delay: listen 2.0 s · translate 0.4 s');
});

test('stored timings are parsed as numbers only', () => {
  assert.deepEqual(parseTimings(undefined), []);
  assert.deepEqual(parseTimings([{ id: 1, heardMs: 5, translateMs: 6, ttsFirstMs: 'x', queueMs: -1 }, { id: 'a' }, 'junk']), [
    { id: 1, heardMs: 5, translateMs: 6 },
  ]);
});
