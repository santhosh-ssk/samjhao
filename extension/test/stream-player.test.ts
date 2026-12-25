import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  END_WAIT_MS,
  LEAD_S,
  MAX_AHEAD_S,
  MAX_HELD_S,
  StreamScheduler,
  int16ToFloat32,
  parseAudioFrame,
  type PlayOp,
} from '../src/stream-player.js';

/** A scheduler on hand-moved clocks, recording what it plays, starts and discards. */
function setup(): {
  s: StreamScheduler;
  played: PlayOp[];
  starts: Array<[number, number]>;
  discarded: number[];
  clock: { audio: number; ms: number };
} {
  const played: PlayOp[] = [];
  const starts: Array<[number, number]> = [];
  const discarded: number[] = [];
  const clock = { audio: 10, ms: 1_000 };
  const s = new StreamScheduler({
    audioNow: () => clock.audio,
    nowMs: () => clock.ms,
    play: (op) => played.push(op),
    onPlayStart: (id, q) => starts.push([id, q]),
    onDiscard: (id) => discarded.push(id),
  });
  return { s, played, starts, discarded, clock };
}

const RATE = 8000;
/** `ms` milliseconds of audio at `RATE`, every sample `v` (so a played chunk shows whose it is). */
const chunk = (ms: number, v: number): Float32Array => new Float32Array((ms * RATE) / 1000).fill(v);
const close = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

test('sentences play in id order with chunks arriving interleaved; back to back without gaps', () => {
  const { s, played } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.chunk(0, chunk(100, 0));
  s.chunk(1, chunk(200, 1)); // held: sentence 0 is playing
  s.chunk(0, chunk(100, 0));
  s.chunk(1, chunk(200, 1));
  assert.deepEqual(played.map((p) => p.id), [0, 0]);
  s.end(0);
  assert.deepEqual(played.map((p) => p.id), [0, 0, 1, 1]);
  s.chunk(1, chunk(100, 1)); // sentence 1 is current now: scheduled at once
  assert.deepEqual(played.map((p) => p.id), [0, 0, 1, 1, 1]);
  // each chunk starts where the previous one ends
  for (let i = 1; i < played.length; i++) {
    const prev = played[i - 1]!;
    assert.ok(close(played[i]!.at, prev.at + prev.samples.length / prev.sampleRate), `chunk ${i} follows`);
  }
  for (const p of played) assert.ok(p.samples.every((v) => v === p.id));
});

test('the lead is applied only when starting after silence', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  s.chunk(0, chunk(500, 0)); // 0.5 s
  assert.ok(close(played[0]!.at, 10 + LEAD_S), 'first chunk after silence: lead');
  clock.audio = 10.3; // still playing: the next chunk goes straight after, no lead
  s.chunk(0, chunk(500, 0));
  assert.ok(close(played[1]!.at, 10 + LEAD_S + 0.5));
  clock.audio = 20; // everything played out: silence again
  s.chunk(0, chunk(100, 0));
  assert.ok(close(played[2]!.at, 20 + LEAD_S));
  // the next sentence, starting while audio is still scheduled, gets no lead
  s.end(0);
  s.start(1, RATE);
  s.chunk(1, chunk(100, 1));
  assert.ok(close(played[3]!.at, 20 + LEAD_S + 0.1));
});

test('queue time: first chunk received to playback start, held time included', () => {
  const { s, starts, clock } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.chunk(0, chunk(1000, 0)); // 1 s, starts after the lead
  s.chunk(1, chunk(100, 1));
  clock.ms += 400;
  s.end(0); // sentence 1 starts when 0's audio ends: at 10 + 0.12 + 1 on the audio clock
  assert.deepEqual(starts[0], [0, Math.round(LEAD_S * 1000)]);
  assert.deepEqual(starts[1], [1, Math.round(400 + (LEAD_S + 1) * 1000)]);
});

test('a missing audio_end is released 5 s after the last chunk', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.chunk(0, chunk(10, 0));
  s.chunk(1, chunk(10, 1));
  clock.ms += END_WAIT_MS - 1;
  s.tick();
  assert.equal(s.currentId(), 0, 'not yet');
  s.chunk(0, chunk(10, 0)); // a new chunk restarts the wait
  clock.ms += END_WAIT_MS - 1;
  s.tick();
  assert.equal(s.currentId(), 0);
  clock.ms += 1;
  s.tick();
  assert.equal(s.currentId(), 1, 'released: the next sentence plays');
  assert.deepEqual(played.map((p) => p.id), [0, 0, 1]);
  s.chunk(0, chunk(10, 0)); // late chunk of the released sentence: ignored
  assert.equal(played.length, 3);
  // a sentence with no chunk at all is released 5 s after its start
  s.end(1);
  s.start(2, RATE);
  clock.ms += END_WAIT_MS;
  s.tick();
  assert.equal(s.idle(), true);
});

test('more than 3 sentences waiting: the oldest waiting is discarded', () => {
  const { s, played, discarded } = setup();
  for (const id of [0, 1, 2, 3]) s.start(id, RATE);
  assert.deepEqual(s.waitingIds(), [1, 2, 3]);
  s.chunk(1, chunk(10, 1));
  s.start(4, RATE);
  assert.deepEqual(discarded, [1]);
  assert.deepEqual(s.waitingIds(), [2, 3, 4]);
  assert.equal(s.currentId(), 0, 'the playing sentence is never discarded');
  s.end(0);
  assert.equal(s.currentId(), 2);
  assert.equal(played.length, 0, 'the discarded sentence never plays');
  s.chunk(1, chunk(10, 1));
  s.end(1);
  assert.equal(played.length, 0);
});

test('held audio is capped at 60 s in total, the oldest held sentence first', () => {
  const { s, discarded } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.start(2, RATE);
  s.chunk(1, chunk(30_000, 1)); // 30 s
  s.chunk(2, chunk(25_000, 2)); // 55 s
  assert.deepEqual(discarded, []);
  s.chunk(2, chunk(10_000, 2)); // 65 s
  assert.deepEqual(discarded, [1]);
  assert.ok(s.heldSeconds() <= MAX_HELD_S);
  assert.deepEqual(s.waitingIds(), [2]);
  s.chunk(2, chunk(30_000, 2)); // sentence 2 alone over the cap: dropped too
  assert.deepEqual(discarded, [1, 2]);
  assert.equal(s.heldSeconds(), 0);
});

test('reset clears everything: queues, current sentence and the schedule time', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.chunk(0, chunk(5_000, 0));
  s.chunk(1, chunk(100, 1));
  s.reset();
  assert.equal(s.idle(), true);
  assert.equal(s.currentId(), null);
  assert.equal(s.heldSeconds(), 0);
  s.chunk(1, chunk(100, 1));
  s.end(0);
  assert.equal(played.length, 1, 'nothing old plays after a reset');
  // a fresh start after the reset begins after the lead, not after the cut audio
  s.start(0, RATE);
  s.chunk(0, chunk(100, 0));
  assert.ok(close(played[1]!.at, clock.audio + LEAD_S));
});

test('ended sentences already held play through when their turn comes', () => {
  const { s, played } = setup();
  s.start(0, RATE);
  s.start(1, RATE);
  s.start(2, RATE);
  s.chunk(1, chunk(10, 1));
  s.end(1);
  s.chunk(2, chunk(10, 2));
  s.end(0);
  assert.deepEqual(played.map((p) => p.id), [1, 2]);
  assert.equal(s.currentId(), 2);
});

test('speech made faster than real time waits its turn, so the backlog rule holds; then plays on seamlessly', () => {
  const { s, played, discarded, clock } = setup();
  // every sentence (3 s of audio) arrives whole, audio_end included, long before it could have played
  for (const id of [0, 1, 2, 3, 4]) {
    s.start(id, RATE);
    s.chunk(id, chunk(3_000, id));
    s.end(id);
  }
  assert.deepEqual(played.map((p) => p.id), [0], 'only the first is scheduled: 3 s ahead is more than enough');
  assert.equal(s.currentId(), null);
  assert.deepEqual(s.waitingIds(), [2, 3, 4], 'beyond 3 waiting, the oldest waiting (1) was discarded');
  assert.deepEqual(discarded, [1]);
  s.tick();
  assert.equal(played.length, 1, 'still more than MAX_AHEAD_S scheduled');
  clock.audio = 10 + LEAD_S + 3 - MAX_AHEAD_S + 0.01; // under MAX_AHEAD_S left to play
  s.tick();
  assert.deepEqual(played.map((p) => p.id), [0, 2]);
  assert.ok(close(played[1]!.at, 10 + LEAD_S + 3), 'straight after the previous sentence, no lead');
});

test('Int16 to Float32 at the extremes', () => {
  const buf = new ArrayBuffer(8);
  const v = new DataView(buf);
  v.setInt16(0, -32768, true);
  v.setInt16(2, 32767, true);
  v.setInt16(4, 0, true);
  v.setInt16(6, 16384, true);
  assert.deepEqual([...int16ToFloat32(v)], [-1, 32767 / 32768, 0, 0.5]);
  for (const x of int16ToFloat32(v)) assert.ok(x >= -1 && x < 1);
});

test('frame parser: big-endian id, rejects frames under 6 bytes or with an odd PCM length', () => {
  const frame = new Uint8Array([0, 0, 1, 2, 0x00, 0x80, 0xff, 0x7f]);
  const f = parseAudioFrame(frame.buffer);
  assert.ok(f);
  assert.equal(f.id, 258);
  assert.deepEqual([...int16ToFloat32(f.pcm)], [-1, 32767 / 32768]);
  assert.equal(parseAudioFrame(new ArrayBuffer(0)), null);
  assert.equal(parseAudioFrame(new ArrayBuffer(4)), null);
  assert.equal(parseAudioFrame(new ArrayBuffer(5)), null);
  assert.equal(parseAudioFrame(new ArrayBuffer(7)), null, 'odd PCM length');
  assert.ok(parseAudioFrame(new ArrayBuffer(6)));
});
