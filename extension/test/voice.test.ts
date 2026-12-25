import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DUCK_GAIN, base64ToBytes, clipsToDrop, originalGain } from '../src/voice.js';

test('whole clips: the oldest waiting dropped beyond three (no rate change)', () => {
  assert.equal(clipsToDrop(0), 0);
  assert.equal(clipsToDrop(3), 0);
  assert.equal(clipsToDrop(4), 1);
  assert.equal(clipsToDrop(7), 4);
});

test('original gain: turned down only for translated mode with voice on', () => {
  assert.equal(DUCK_GAIN, 0.15);
  assert.equal(originalGain('translated', true, 1), 0.15);
  assert.equal(originalGain('translated', true, 0.1), 0.1, 'never raised above the user volume');
  assert.equal(originalGain('translated', true, 0), 0);
  assert.equal(originalGain('translated', false, 0.8), 0.8, 'voice not available: original at the user volume');
  assert.equal(originalGain('original', true, 0.8), 0.8);
  assert.equal(originalGain('original', false, 1), 1);
});

test('base64 to bytes', () => {
  assert.deepEqual([...base64ToBytes('QUJD')], [65, 66, 67]);
  assert.equal(base64ToBytes('').length, 0);
});
