import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_BYTES, FrameQueue, Resampler } from '../src/resample.js';

function sine(rate: number, seconds: number, freq: number, amp: number): Float32Array {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function peak(a: Int16Array, skip = 0): number {
  let m = 0;
  for (let i = skip; i < a.length; i++) m = Math.max(m, Math.abs(a[i] as number));
  return m;
}

function concat(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

test('48 kHz stereo -> 16 kHz mono: one output sample per three inputs, amplitude kept', () => {
  const left = sine(48_000, 1, 440, 0.5);
  const right = sine(48_000, 1, 440, 0.5);
  const out = new Resampler(48_000).push([left, right]);
  assert.ok(Math.abs(out.length - 16_000) <= 1, `got ${out.length}`);
  const p = peak(out, 10);
  assert.ok(Math.abs(p - 0.5 * 32767) < 0.01 * 32767, `peak ${p}`);
});

test('stereo is averaged: opposite channels cancel', () => {
  const left = sine(48_000, 0.1, 440, 0.8);
  const right = left.map((x) => -x);
  const out = new Resampler(48_000).push([left, right]);
  assert.equal(peak(out), 0);
});

test('44.1 kHz mono -> 16 kHz: right sample count and amplitude', () => {
  const input = sine(44_100, 2, 300, 0.25);
  const out = new Resampler(44_100).push([input]);
  assert.ok(Math.abs(out.length - 32_000) <= 1, `got ${out.length}`);
  const p = peak(out, 10);
  assert.ok(Math.abs(p - 0.25 * 32767) < 0.01 * 32767, `peak ${p}`);
});

test('carry across calls: 128-frame blocks give exactly the same samples as one buffer', () => {
  for (const rate of [48_000, 44_100]) {
    const input = sine(rate, 1.3, 523, 0.6);
    const whole = new Resampler(rate).push([input]);
    const r = new Resampler(rate);
    const parts: Int16Array[] = [];
    for (let i = 0; i < input.length; i += 128) parts.push(r.push([input.subarray(i, i + 128)]));
    assert.deepEqual(concat(parts), whole, `rate ${rate}`);
  }
});

test('odd block sizes lose no samples over a long run', () => {
  const r = new Resampler(44_100);
  let inTotal = 0;
  let outTotal = 0;
  const sizes = [1, 7, 128, 333, 1024, 2];
  for (let k = 0; k < 600; k++) {
    const n = sizes[k % sizes.length] as number;
    inTotal += n;
    outTotal += r.push([new Float32Array(n).fill(0.1)]).length;
  }
  assert.ok(Math.abs(outTotal - (inTotal * 16_000) / 44_100) <= 1, `${outTotal} vs ${inTotal}`);
});

test('clipping is bounded to the Int16 range', () => {
  const loud = new Float32Array(4800).fill(3);
  const quiet = new Float32Array(4800).fill(-3);
  const r = new Resampler(48_000);
  const a = r.push([loud]);
  const b = new Resampler(48_000).push([quiet]);
  assert.equal(Math.max(...a.subarray(10)), 32767);
  assert.equal(Math.min(...b.subarray(10)), -32768);
  for (const v of [...a, ...b]) assert.ok(v >= -32768 && v <= 32767);
});

test('empty input gives nothing', () => {
  const r = new Resampler(48_000);
  assert.equal(r.push([]).length, 0);
  assert.equal(r.push([new Float32Array(0)]).length, 0);
});

test('FrameQueue: 3,200-byte little-endian frames', () => {
  const q = new FrameQueue();
  const s = new Int16Array(1_600 + 10);
  s[0] = 0x1234;
  s[1] = -2;
  q.push(s);
  assert.equal(q.length, 1);
  const f = q.shift() as ArrayBuffer;
  assert.equal(f.byteLength, FRAME_BYTES);
  const bytes = new Uint8Array(f);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x34, 0x12, 0xfe, 0xff]);
  assert.equal(q.shift(), undefined);
  q.push(new Int16Array(1_590));
  assert.equal(q.length, 1, 'the 10 carried samples complete the next frame');
});

test('FrameQueue: holds under 2 seconds, dropping the oldest', () => {
  const q = new FrameQueue();
  for (let k = 0; k < 50; k++) q.push(new Int16Array(1_600).fill(k));
  assert.equal(q.length, 19);
  assert.equal(q.dropped, 31);
  const first = new DataView(q.shift() as ArrayBuffer);
  assert.equal(first.getInt16(0, true), 31);
});
