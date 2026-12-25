import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AUDIO_CHARS, parseRelayEvent } from '../src/messages.js';

test('ready carries the voice flag, false unless it is exactly true', () => {
  assert.deepEqual(parseRelayEvent('{"type":"ready","userId":"u","remainingSeconds":60,"voice":true}'), {
    type: 'ready',
    userId: 'u',
    remainingSeconds: 60,
    voice: true,
  });
  for (const v of ['false', '"yes"', '1', 'null']) {
    const e = parseRelayEvent(`{"type":"ready","userId":"u","remainingSeconds":60,"voice":${v}}`);
    assert.equal(e?.type === 'ready' && e.voice, false, v);
  }
  const old = parseRelayEvent('{"type":"ready","userId":"u","remainingSeconds":60}');
  assert.equal(old?.type === 'ready' && old.voice, false);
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
