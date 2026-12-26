import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { testEnv } from './env.js';
import { Limits, MemoryUsageStore, UsageWriter, costInr } from '../src/usage.js';

const cfg = (extra: Record<string, string> = {}) => loadConfig(testEnv({ SARVAM_API_KEY: 'test', ...extra }));
const day = new Date('2026-12-25T10:00:00Z');
const totalsZero = { sttSeconds: 0, translateChars: 0, ttsChars: 0, llmInTokens: 0, llmOutTokens: 0 };
const zero = { ...totalsZero, inr: 0 };

test('costInr applies all rates', () => {
  const c = cfg();
  assert.ok(Math.abs(costInr(120, 500, 0, c) - (2 * 0.49 + 0.5 * 2.0)) < 1e-9);
  assert.ok(Math.abs(costInr(120, 500, 2000, c) - (2 * 0.49 + 0.5 * 2.0 + 2 * 3.0)) < 1e-9);
  assert.ok(Math.abs(costInr(0, 0, 1000, cfg({ TTS_INR_PER_1K: '5' })) - 5) < 1e-9);
  assert.equal(costInr(0, 0, 0, c), 0);
});

test('add accumulates per user, per day and in total', async () => {
  const s = new MemoryUsageStore();
  await s.add('a', '2026-12-25', { ...zero, sttSeconds: 10, translateChars: 100, ttsChars: 40, llmInTokens: 7, inr: 1 });
  await s.add('a', '2026-12-26', { ...zero, sttSeconds: 5, translateChars: 50, ttsChars: 10, llmOutTokens: 3, inr: 0.5 });
  await s.add('b', '2026-12-25', { ...zero, sttSeconds: 1, translateChars: 10, ttsChars: 5, inr: 0.1 });
  assert.deepEqual(await s.getUser('a'), {
    sttSeconds: 15,
    translateChars: 150,
    ttsChars: 50,
    llmInTokens: 7,
    llmOutTokens: 3,
    inr: 1.5,
  });
  assert.equal((await s.getDay('2026-12-25')).sttSeconds, 11);
  assert.equal((await s.getDay('2026-12-25')).ttsChars, 45);
  assert.equal((await s.getTotal()).translateChars, 160);
  assert.equal((await s.getTotal()).ttsChars, 55);
  assert.deepEqual(await s.getUser('nobody'), zero);
});

test('costInr adds chat tokens at the two rates per million', () => {
  const c = cfg({ EXPLAIN_INR_PER_1M_IN: '10', EXPLAIN_INR_PER_1M_OUT: '25' });
  // 2,000 in at ₹10/M = ₹0.02; 400 out at ₹25/M = ₹0.01
  assert.ok(Math.abs(costInr(0, 0, 0, c, 2000, 400) - 0.03) < 1e-12);
  assert.ok(Math.abs(costInr(60, 0, 0, c, 1_000_000, 0) - (0.49 + 10)) < 1e-9);
});

test('UsageWriter writes deltas once, in order, and reports a failed write', async () => {
  const s = new MemoryUsageStore();
  const w = new UsageWriter(s, cfg(), () => day);
  await w.write('u', { ...totalsZero, sttSeconds: 60, llmInTokens: 1000 });
  await w.write('u', { ...totalsZero, sttSeconds: 90, llmInTokens: 1000, llmOutTokens: 200 });
  const u = await s.getUser('u');
  assert.equal(u.sttSeconds, 90);
  assert.equal(u.llmInTokens, 1000);
  assert.equal(u.llmOutTokens, 200);
  assert.ok(Math.abs(u.inr - w.inr) < 1e-12);
  let failed = 0;
  const broken = { ...s, add: () => Promise.reject(new Error('x')) } as unknown as MemoryUsageStore;
  await new UsageWriter(broken, cfg(), () => day).write('u', totalsZero, undefined, () => failed++);
  assert.equal(failed, 1);
});

test('checkStart returns remaining seconds', async () => {
  const l = new Limits(new MemoryUsageStore(), cfg({ USER_FREE_MINUTES: '10' }), () => day);
  assert.deepEqual(await l.checkStart('u'), { ok: true, remainingSeconds: 600 });
});

test('checkStart refuses with quota', async () => {
  const store = new MemoryUsageStore();
  await store.add('u', '2026-12-25', { ...zero, sttSeconds: 600 });
  const l = new Limits(store, cfg(), () => day);
  assert.deepEqual(await l.checkStart('u'), { ok: false, code: 'quota' });
  assert.equal(l.activeCount, 0);
});

test('checkStart refuses with budget_daily and budget_total', async () => {
  const store = new MemoryUsageStore();
  await store.add('x', '2026-12-25', { ...zero, inr: 5 });
  const daily = new Limits(store, cfg({ DAILY_BUDGET_INR: '5' }), () => day);
  assert.deepEqual(await daily.checkStart('u'), { ok: false, code: 'budget_daily' });
  const total = new Limits(store, cfg({ TOTAL_BUDGET_INR: '5' }), () => new Date('2026-12-27T00:00:00Z'));
  assert.deepEqual(await total.checkStart('u'), { ok: false, code: 'budget_total' });
});

test('checkStart refuses with busy and release frees the slot', async () => {
  const l = new Limits(new MemoryUsageStore(), cfg({ MAX_CONCURRENT: '1' }), () => day);
  assert.equal((await l.checkStart('a')).ok, true);
  assert.deepEqual(await l.checkStart('b'), { ok: false, code: 'busy' });
  l.release();
  assert.equal((await l.checkStart('b')).ok, true);
});
