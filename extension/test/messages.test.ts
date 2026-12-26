import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AUDIO_CHARS, parseRelayEvent } from '../src/messages.js';

test('ready carries the voice flag, false unless it is exactly true', () => {
  assert.deepEqual(parseRelayEvent('{"type":"ready","userId":"u","remainingSeconds":60,"voice":true}'), {
    type: 'ready',
    userId: 'u',
    remainingSeconds: 60,
    voice: true,
    voiceStream: false,
  });
  const streamed = parseRelayEvent('{"type":"ready","userId":"u","remainingSeconds":60,"voice":true,"voiceStream":true}');
  assert.equal(streamed?.type === 'ready' && streamed.voiceStream, true);
  for (const v of ['false', '"yes"', '1', 'null']) {
    const e = parseRelayEvent(`{"type":"ready","userId":"u","remainingSeconds":60,"voice":${v}}`);
    assert.equal(e?.type === 'ready' && e.voice, false, v);
  }
  const old = parseRelayEvent('{"type":"ready","userId":"u","remainingSeconds":60}');
  assert.equal(old?.type === 'ready' && old.voice, false);
});

test('final keeps part when it is sentence or clause, and drops anything else', () => {
  const f = (part: string): unknown =>
    parseRelayEvent(`{"type":"final","id":1,${part}"source":{"text":"a","lang":"en-IN"},"translated":null,"translateMs":0}`);
  assert.equal((f('"part":"clause",') as { part?: string }).part, 'clause');
  assert.equal((f('"part":"sentence",') as { part?: string }).part, 'sentence');
  assert.equal('part' in (f('"part":"<b>",') as object), false);
  assert.equal('part' in (f('') as object), false);
});

test('audio messages: data with a known mime, or an error reason', () => {
  assert.deepEqual(parseRelayEvent('{"type":"audio","id":3,"mime":"audio/mpeg","data":"QUJD"}'), {
    type: 'audio',
    id: 3,
    mime: 'audio/mpeg',
    data: 'QUJD',
  });
  assert.deepEqual(parseRelayEvent('{"type":"audio","id":4,"error":"tts_failed"}'), { type: 'audio', id: 4, error: 'tts_failed' });
  assert.deepEqual(parseRelayEvent('{"type":"audio","id":5,"error":"skipped"}'), { type: 'audio', id: 5, error: 'skipped' });
});

test('malformed audio messages are dropped', () => {
  for (const bad of [
    '{"type":"audio"}',
    '{"type":"audio","id":"1","data":"QUJD","mime":"audio/mpeg"}',
    '{"type":"audio","id":1,"data":"QUJD"}',
    '{"type":"audio","id":1,"data":"QUJD","mime":"text/html"}',
    '{"type":"audio","id":1,"data":"","mime":"audio/mpeg"}',
    '{"type":"audio","id":1,"error":"boom"}',
    '{"type":"audio","id":1}',
  ]) {
    assert.equal(parseRelayEvent(bad), null, bad);
  }
  const huge = JSON.stringify({ type: 'audio', id: 1, mime: 'audio/wav', data: 'A'.repeat(MAX_AUDIO_CHARS + 1) });
  assert.equal(parseRelayEvent(huge), null);
});

test('streamed speech and timing messages', () => {
  assert.deepEqual(parseRelayEvent('{"type":"audio_start","id":2,"sampleRate":24000}'), {
    type: 'audio_start',
    id: 2,
    sampleRate: 24000,
  });
  assert.deepEqual(parseRelayEvent('{"type":"audio_end","id":2}'), { type: 'audio_end', id: 2 });
  assert.deepEqual(parseRelayEvent('{"type":"audio_end","id":2,"error":"tts_failed"}'), {
    type: 'audio_end',
    id: 2,
    error: 'tts_failed',
  });
  assert.deepEqual(parseRelayEvent('{"type":"audio_end","id":2,"error":"weird"}'), { type: 'audio_end', id: 2 });
  assert.deepEqual(parseRelayEvent('{"type":"audio_end","id":3,"error":"none"}'), {
    type: 'audio_end',
    id: 3,
    error: 'none',
  });
  for (const bad of ['{"type":"audio_start","id":2}', '{"type":"audio_start","id":1.5,"sampleRate":1}', '{"type":"audio_end"}']) {
    assert.equal(parseRelayEvent(bad), null, bad);
  }
  assert.deepEqual(
    parseRelayEvent('{"type":"timing","id":1,"heardMs":900,"translateMs":300,"ttsFirstMs":400,"ttsTotalMs":800,"text":"x"}'),
    { type: 'timing', id: 1, heardMs: 900, translateMs: 300, ttsFirstMs: 400, ttsTotalMs: 800 },
  );
  assert.equal(parseRelayEvent('{"type":"timing","id":1,"heardMs":-1,"translateMs":3}'), null);
});
