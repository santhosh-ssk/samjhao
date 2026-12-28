import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  END_WAIT_MS,
  EXPLAIN_SCHEDULER_CAPS,
  FIRST_CHUNK_WAIT_MS,
  LEAD_S,
  MAX_AHEAD_S,
  MAX_HELD_S,
  MAX_WAITING,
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
  // a sentence with no chunk at all waits longer (the relay may be slow to its first byte), then is released
  s.end(1);
  s.start(2, RATE);
  clock.ms += END_WAIT_MS;
  s.tick();
  assert.equal(s.currentId(), 2, 'no chunk yet: still waiting after 5 s');
  clock.ms += FIRST_CHUNK_WAIT_MS - END_WAIT_MS;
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

/**
 * An Explain answer as the relay sends it: 12 steps of 8 s of speech, each step's audio arriving within 2 s (four 2 s
 * chunks, one every 0.5 s, then `audio_end`), at most two speech requests in flight. Runs the real scheduler on the
 * hand-moved clocks for two minutes, ticking every 100 ms.
 */
function runAnswer(caps?: { maxWaiting?: number; maxHeldS?: number }): { played: PlayOp[]; discarded: number[]; dropped: number } {
  const played: PlayOp[] = [];
  const discarded: number[] = [];
  const clock = { audio: 10, ms: 1_000 };
  const s = new StreamScheduler(
    { audioNow: () => clock.audio, nowMs: () => clock.ms, play: (op) => played.push(op), onDiscard: (id) => discarded.push(id) },
    caps,
  );
  // step k's request starts when one of the two slots frees: 0 and 1 at once, 2 and 3 after 2 s, …
  const startTick = (k: number): number => Math.floor(k / 2) * 20;
  for (let i = 0; i <= 1_200; i++) {
    clock.audio = 10 + i / 10;
    clock.ms = 1_000 + i * 100;
    for (let k = 0; k < 12; k++) {
      const since = i - startTick(k);
      if (since === 0) s.start(k, RATE);
      if (since > 0 && since <= 20 && since % 5 === 0) s.chunk(k, chunk(2_000, k));
      if (since === 20) s.end(k);
    }
    s.tick();
  }
  return { played, discarded, dropped: s.stats().dropped };
}

test('explain caps: 12 steps of 8 s arriving in 2 s each, two in flight, are all played in order, nothing dropped', () => {
  const { played, discarded, dropped } = runAnswer(EXPLAIN_SCHEDULER_CAPS);
  assert.deepEqual(discarded, []);
  assert.equal(dropped, 0);
  const order = played.map((p) => p.id).filter((id, i, all) => i === 0 || all[i - 1] !== id);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'every step, in order, each once');
  for (let k = 0; k < 12; k++) {
    const samples = played.filter((p) => p.id === k).reduce((n, p) => n + p.samples.length, 0);
    assert.equal(samples, 8 * RATE, `all 8 s of step ${k}`);
  }
  for (let i = 1; i < played.length; i++) {
    const prev = played[i - 1]!;
    assert.ok(close(played[i]!.at, prev.at + prev.samples.length / prev.sampleRate), `chunk ${i} follows without a gap`);
  }
  assert.ok(EXPLAIN_SCHEDULER_CAPS.maxWaiting >= 12 && EXPLAIN_SCHEDULER_CAPS.maxHeldS >= 180);
});

test('default caps are unchanged: the same answer loses steps to the backlog and held-audio rules, as /live does', () => {
  const { played, discarded } = runAnswer();
  assert.ok(discarded.length > 0, 'steps were discarded');
  const ids = new Set(played.map((p) => p.id));
  for (const id of discarded) assert.ok(!ids.has(id), `discarded step ${id} never played`);
  assert.equal(MAX_WAITING, 3);
  assert.equal(MAX_HELD_S, 60);
  // passing no caps and passing the defaults behave the same
  assert.deepEqual(runAnswer({ maxWaiting: MAX_WAITING, maxHeldS: MAX_HELD_S }).discarded, discarded);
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

// ---- round 3: what the player did, and the first sentences ----

test('counts: received, started, finished, and every drop with its reason', () => {
  const { s, discarded, clock } = setup();
  for (const id of [0, 1, 2, 3]) s.start(id, RATE);
  s.chunk(0, chunk(100, 0));
  s.start(4, RATE); // five known, four waiting: 1 goes (backlog)
  s.end(0); // played to its end; 2 is next
  assert.equal(s.currentId(), 2);
  s.chunk(3, chunk(61_000, 3)); // over the 60 s held cap (held_cap)
  clock.ms += FIRST_CHUNK_WAIT_MS;
  s.tick(); // 2 never had a frame nor an audio_end (late_end); 4 is next
  assert.equal(s.currentId(), 4);
  s.chunk(4, chunk(100, 4));
  s.reset(); // 4 was still playing (reset)
  const st = s.stats();
  assert.deepEqual(
    { received: st.received, started: st.started, finished: st.finished, dropped: st.dropped },
    { received: 5, started: 2, finished: 1, dropped: 4 },
  );
  assert.deepEqual(st.reasons, { backlog: 1, held_cap: 1, reset: 1, late_end: 1 });
  assert.deepEqual(discarded, [1, 3, 2], 'a late sentence that never played is reported to the timing join');
  s.clearStats();
  assert.deepEqual(s.stats().reasons, { backlog: 0, held_cap: 0, reset: 0, late_end: 0 });
  assert.equal(s.stats().received, 0);
});

test('queue length: audio scheduled ahead plus audio held', () => {
  const { s, clock } = setup();
  assert.equal(s.stats().queuedMs, 0);
  s.start(0, RATE);
  s.chunk(0, chunk(1_000, 0)); // starts after the lead
  assert.equal(s.stats().queuedMs, Math.round((LEAD_S + 1) * 1000));
  s.start(1, RATE);
  s.chunk(1, chunk(500, 1)); // held
  clock.audio = 10 + LEAD_S + 0.5;
  assert.equal(s.stats().queuedMs, 1_000);
  clock.audio = 30;
  assert.equal(s.stats().queuedMs, 500, 'only the held audio is left');
});

test('first sentence: audio_start right after ready plays at once, on a fresh clock and after a reset', () => {
  const { s, played, starts, clock } = setup();
  clock.audio = 0; // a context that has just started
  s.start(0, RATE);
  s.chunk(0, chunk(100, 0));
  assert.equal(played.length, 1);
  assert.ok(close(played[0]!.at, LEAD_S));
  assert.deepEqual(starts[0], [0, Math.round(LEAD_S * 1000)]);
  // a connection ended mid-sentence 7; the next connection's ids start at 0 again
  s.start(7, RATE);
  s.chunk(7, chunk(100, 7));
  s.reset();
  clock.audio = 5;
  s.start(0, RATE);
  s.chunk(0, chunk(100, 0));
  assert.equal(played.at(-1)!.id, 0);
  assert.ok(close(played.at(-1)!.at, 5 + LEAD_S));
  assert.equal(s.stats().dropped, 2, 'the cut sentences count as reset');
});

test('a sentence arriving while the previous one has more than 2 s ahead waits, then follows it; nothing dropped', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  s.chunk(0, chunk(5_000, 0));
  s.end(0);
  s.start(1, RATE);
  s.chunk(1, chunk(1_000, 1));
  s.end(1);
  s.tick();
  assert.deepEqual(played.map((p) => p.id), [0], 'held while 5 s are ahead');
  assert.deepEqual(s.waitingIds(), [1]);
  clock.audio = 10 + LEAD_S + 5 - MAX_AHEAD_S + 0.01;
  s.tick();
  assert.deepEqual(played.map((p) => p.id), [0, 1]);
  assert.ok(close(played[1]!.at, 10 + LEAD_S + 5), 'straight after sentence 0');
  const st = s.stats();
  assert.equal(st.dropped, 0);
  assert.equal(st.finished, 2);
  assert.equal(s.idle(), true);
});

test('ids that do not start at 0 or have gaps; an id without audio holds nothing up', () => {
  const { s, played } = setup();
  s.start(5, RATE);
  s.chunk(5, chunk(100, 5));
  s.start(7, RATE);
  s.chunk(7, chunk(100, 7));
  s.end(6); // the relay's audio_end "none" for a piece without speech: no audio_start came
  assert.deepEqual(played.map((p) => p.id), [5]);
  s.end(5);
  assert.deepEqual(played.map((p) => p.id), [5, 7], '7 follows 5 without waiting for 6');
  // an audio_end without frames while it waits: done at once, no place in the backlog
  s.start(8, RATE);
  s.end(8);
  assert.deepEqual(s.waitingIds(), []);
  for (const id of [9, 10, 11]) s.start(id, RATE);
  assert.deepEqual(s.waitingIds(), [9, 10, 11]);
  assert.equal(s.stats().dropped, 0);
  s.chunk(9, chunk(100, 9));
  s.end(7);
  assert.equal(played.at(-1)!.id, 9);
});

test('the wait for a missing audio_end starts at the sentence\'s turn, not at its last frame', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  s.chunk(0, chunk(3_000, 0));
  s.end(0);
  s.start(1, RATE);
  s.chunk(1, chunk(100, 1)); // held behind 3 s of audio; its audio_end is still to come
  clock.ms += END_WAIT_MS + 1_000;
  clock.audio = 10 + LEAD_S + 3 - MAX_AHEAD_S + 0.01;
  s.tick();
  assert.equal(s.currentId(), 1, 'its turn');
  s.tick();
  assert.equal(s.currentId(), 1, 'not released at once');
  s.chunk(1, chunk(100, 1));
  assert.deepEqual(played.map((p) => p.id), [0, 1, 1], 'later frames still play');
  clock.ms += END_WAIT_MS;
  s.tick();
  assert.equal(s.currentId(), null);
  assert.equal(s.stats().reasons.late_end, 1);
});

test('a first sentence whose first frame takes 6 s (slow first byte or whole-clip fallback) still plays', () => {
  const { s, played, clock } = setup();
  s.start(0, RATE);
  clock.ms += 6_000;
  s.tick();
  assert.equal(s.currentId(), 0);
  s.chunk(0, chunk(100, 0));
  s.end(0);
  assert.deepEqual(played.map((p) => p.id), [0]);
  assert.equal(s.stats().finished, 1);
  assert.equal(s.stats().dropped, 0);
});
