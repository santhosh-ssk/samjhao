import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DUCK_GAIN, base64ToBytes, originalGain, queueRule } from '../src/voice.js';

test('queue rule: normal speed alone, 1.15 with two, 1.3 with three, the oldest dropped beyond three', () => {
  assert.deepEqual(queueRule(0), { drop: 0, rate: 1 });
  assert.deepEqual(queueRule(1), { drop: 0, rate: 1 });
  assert.deepEqual(queueRule(2), { drop: 0, rate: 1.15 });
  assert.deepEqual(queueRule(3), { drop: 0, rate: 1.3 });
  assert.deepEqual(queueRule(4), { drop: 1, rate: 1.3 });
  assert.deepEqual(queueRule(7), { drop: 4, rate: 1.3 });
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
