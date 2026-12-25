import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, httpBase, mergeSettings } from '../src/settings.js';

test('defaults', () => {
  assert.deepEqual(mergeSettings(undefined), {
    relayUrl: 'ws://localhost:8787',
    targetLang: 'hi-IN',
    devUser: 'anonymous',
    subtitleSize: 'medium',
    originalVolume: 1,
  });
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings('nonsense'), DEFAULT_SETTINGS);
});

test('valid stored values override the defaults', () => {
  assert.deepEqual(
    mergeSettings({
      relayUrl: 'wss://relay.example.org/',
      targetLang: 'ta-IN',
      devUser: 'santhosh_1',
      subtitleSize: 'large',
      originalVolume: 0.4,
    }),
    { relayUrl: 'wss://relay.example.org', targetLang: 'ta-IN', devUser: 'santhosh_1', subtitleSize: 'large', originalVolume: 0.4 },
  );
});

test('a partial object keeps defaults for the rest', () => {
  assert.deepEqual(mergeSettings({ targetLang: 'bn-IN' }), { ...DEFAULT_SETTINGS, targetLang: 'bn-IN' });
});

test('invalid values fall back to their default', () => {
  assert.deepEqual(
    mergeSettings({
      relayUrl: 'http://localhost:8787',
      targetLang: 'fr-FR',
      devUser: 'has space',
      subtitleSize: 'huge',
      originalVolume: Number.NaN,
    }),
    DEFAULT_SETTINGS,
  );
  assert.equal(mergeSettings({ relayUrl: 'ws://x/?a=1' }).relayUrl, DEFAULT_SETTINGS.relayUrl);
  assert.equal(mergeSettings({ devUser: 'x'.repeat(41) }).devUser, 'anonymous');
});

test('volume is clamped to 0..1', () => {
  assert.equal(mergeSettings({ originalVolume: 3 }).originalVolume, 1);
  assert.equal(mergeSettings({ originalVolume: -1 }).originalVolume, 0);
});

test('httpBase maps ws to http and wss to https', () => {
  assert.equal(httpBase('ws://localhost:8787'), 'http://localhost:8787');
  assert.equal(httpBase('wss://relay.example.org/'), 'https://relay.example.org');
});
