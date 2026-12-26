import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATS_RELAY_MS,
  StatsReporter,
  VoiceCounts,
  clientStatsMessage,
  parseVoiceStats,
  voiceStatsDetail,
  voiceStatsLine,
  type VoiceStats,
} from '../src/voice-stats.js';

const stats = (over: Partial<VoiceStats> = {}): VoiceStats => ({
  received: 14,
  started: 13,
  finished: 12,
  dropped: 1,
  reasons: { backlog: 1, held_cap: 0, reset: 0, late_end: 0 },
  queuedMs: 3_200,
  ...over,
});

test('counts: drops add up over their reasons; clear starts again', () => {
  const c = new VoiceCounts();
  c.received = 3;
  c.started = 2;
  c.finished = 1;
  c.drop('backlog');
  c.drop('reset');
  c.drop('reset');
  const s = c.snapshot(1_234.4);
  assert.equal(s.dropped, 3);
  assert.deepEqual(s.reasons, { backlog: 1, held_cap: 0, reset: 2, late_end: 0 });
  assert.equal(s.queuedMs, 1_234);
  assert.equal(c.snapshot(-5).queuedMs, 0);
  c.clear();
  assert.deepEqual(c.snapshot(0), stats({ received: 0, started: 0, finished: 0, dropped: 0, queuedMs: 0, reasons: { backlog: 0, held_cap: 0, reset: 0, late_end: 0 } }));
});

test('reporter: the service worker gets changes only, the relay at most every 10 s', () => {
  const r = new StatsReporter();
  assert.deepEqual(r.due(stats(), 0), { worker: true, relay: true });
  assert.deepEqual(r.due(stats(), 1_000), { worker: false, relay: false }, 'no change: nothing sent');
  assert.deepEqual(r.due(stats({ queuedMs: 2_000 }), 2_000), { worker: true, relay: false });
  assert.deepEqual(r.due(stats({ queuedMs: 1_000 }), STATS_RELAY_MS - 1), { worker: true, relay: false });
  assert.deepEqual(r.due(stats({ queuedMs: 1_000 }), STATS_RELAY_MS), { worker: false, relay: true });
  assert.deepEqual(r.due(stats({ queuedMs: 1_000 }), 3 * STATS_RELAY_MS), { worker: false, relay: false });
  // a reason alone changes what the side view shows, not what the relay gets
  const moved = stats({ queuedMs: 1_000, reasons: { backlog: 0, held_cap: 1, reset: 0, late_end: 0 } });
  assert.deepEqual(r.due(moved, 4 * STATS_RELAY_MS), { worker: true, relay: false });
  r.reset();
  assert.deepEqual(r.due(moved, 4 * STATS_RELAY_MS), { worker: true, relay: true });
});

test('client_stats message: numbers only, without the reasons', () => {
  assert.deepEqual(JSON.parse(clientStatsMessage(stats())), {
    type: 'client_stats',
    voice: { received: 14, started: 13, finished: 12, dropped: 1, queuedMs: 3_200 },
  });
});

test('stored counts are parsed as non-negative integers only', () => {
  assert.deepEqual(parseVoiceStats(stats()), stats());
  assert.deepEqual(parseVoiceStats({ ...stats(), text: 'x' }), stats(), 'other fields are dropped');
  for (const bad of [
    null,
    'x',
    { ...stats(), received: -1 },
    { ...stats(), queuedMs: 1.5 },
    { ...stats(), finished: '3' },
    { ...stats(), reasons: { backlog: 1 } },
    { ...stats(), reasons: null },
  ]) {
    assert.equal(parseVoiceStats(bad), null, JSON.stringify(bad));
  }
});

test('side view line and its tooltip', () => {
  assert.equal(voiceStatsLine(stats()), 'Voice: 12 played · 1 dropped · 3.2 s queued');
  assert.equal(voiceStatsLine(stats({ finished: 0, dropped: 0, queuedMs: 0 })), 'Voice: 0 played · 0 dropped · 0.0 s queued');
  assert.equal(voiceStatsDetail(stats()), 'Dropped: backlog 1 · held cap 0 · reset 0 · late end 0');
});
