import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, buildRelayUrl, httpBase, mergeSettings, sameLanguage } from '../src/settings.js';

test('defaults', () => {
  assert.deepEqual(mergeSettings(undefined), {
    relayUrl: 'ws://localhost:8787',
    sourceLang: 'auto',
    targetLang: 'hi-IN',
    devUser: 'anonymous',
    subtitleSize: 'medium',
    originalVolume: 1,
    barCollapsed: false,
  });
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings('nonsense'), DEFAULT_SETTINGS);
});

test('valid stored values override the defaults', () => {
  assert.deepEqual(
    mergeSettings({
      relayUrl: 'wss://relay.example.org/',
      sourceLang: 'en-IN',
      targetLang: 'ta-IN',
      devUser: 'santhosh_1',
      subtitleSize: 'large',
      originalVolume: 0.4,
      barCollapsed: true,
    }),
    {
      relayUrl: 'wss://relay.example.org',
      sourceLang: 'en-IN',
      targetLang: 'ta-IN',
      devUser: 'santhosh_1',
      subtitleSize: 'large',
      originalVolume: 0.4,
      barCollapsed: true,
    },
  );
});

test('sourceLang: auto or a known language, anything else falls back to auto', () => {
  assert.equal(mergeSettings({ sourceLang: 'auto' }).sourceLang, 'auto');
  assert.equal(mergeSettings({ sourceLang: 'ta-IN' }).sourceLang, 'ta-IN');
  assert.equal(mergeSettings({ sourceLang: 'fr-FR' }).sourceLang, 'auto');
  assert.equal(mergeSettings({ sourceLang: 7 }).sourceLang, 'auto');
  assert.equal(mergeSettings({}).sourceLang, 'auto');
});

test('buildRelayUrl carries both languages, encoded, with auto passed through', () => {
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto'), 'ws://localhost:8787/live?target=ta-IN&source=auto');
  assert.equal(buildRelayUrl('wss://r.example.org', 'hi-IN', 'en-IN'), 'wss://r.example.org/live?target=hi-IN&source=en-IN');
  assert.equal(buildRelayUrl('ws://x', 'a&b', 'c d'), 'ws://x/live?target=a%26b&source=c%20d');
});

test('sameLanguage is only true for an equal fixed pair', () => {
  assert.equal(sameLanguage('hi-IN', 'hi-IN'), true);
  assert.equal(sameLanguage('auto', 'hi-IN'), false);
  assert.equal(sameLanguage('en-IN', 'hi-IN'), false);
});

test('a partial object keeps defaults for the rest', () => {
  assert.deepEqual(mergeSettings({ targetLang: 'bn-IN' }), { ...DEFAULT_SETTINGS, targetLang: 'bn-IN' });
});

test('invalid values fall back to their default', () => {
  assert.deepEqual(
    mergeSettings({
      relayUrl: 'http://localhost:8787',
      sourceLang: 'xx',
      targetLang: 'fr-FR',
      devUser: 'has space',
      subtitleSize: 'huge',
      originalVolume: Number.NaN,
      barCollapsed: 'yes',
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

test('barCollapsed: only a boolean is kept, anything else falls back to false', () => {
  assert.equal(mergeSettings({ barCollapsed: true }).barCollapsed, true);
  assert.equal(mergeSettings({ barCollapsed: false }).barCollapsed, false);
  assert.equal(mergeSettings({ barCollapsed: 1 }).barCollapsed, false);
  assert.equal(mergeSettings({ barCollapsed: 'true' }).barCollapsed, false);
  assert.equal(mergeSettings({}).barCollapsed, false);
});

test('httpBase maps ws to http and wss to https', () => {
  assert.equal(httpBase('ws://localhost:8787'), 'http://localhost:8787');
  assert.equal(httpBase('wss://relay.example.org/'), 'https://relay.example.org');
});
