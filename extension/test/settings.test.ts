import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  buildRelayUrl,
  httpBase,
  isRelayUrl,
  mergeSettings,
  relayUrlError,
  sameLanguage,
} from '../src/settings.js';

test('defaults', () => {
  assert.deepEqual(mergeSettings(undefined), {
    relayUrl: 'ws://localhost:8787',
    sourceLang: 'auto',
    targetLang: 'hi-IN',
    devUser: 'anonymous',
    subtitleSize: 'medium',
    originalVolume: 1,
    showSubtitles: true,
    audioMode: 'original',
    voiceSpeaker: '',
    remember: true,
    keepFrames: true,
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
      showSubtitles: false,
      audioMode: 'translated',
    }),
    {
      relayUrl: 'wss://relay.example.org',
      sourceLang: 'en-IN',
      targetLang: 'ta-IN',
      devUser: 'santhosh_1',
      subtitleSize: 'large',
      originalVolume: 0.4,
      showSubtitles: false,
      audioMode: 'translated',
      voiceSpeaker: '',
      remember: true,
      keepFrames: true,
    },
  );
});

test('remember and keepFrames: on by default, booleans only', () => {
  assert.equal(mergeSettings({ remember: false }).remember, false);
  assert.equal(mergeSettings({ keepFrames: false }).keepFrames, false);
  assert.equal(mergeSettings({ remember: 'no' }).remember, true);
  assert.equal(mergeSettings({ keepFrames: 0 }).keepFrames, true);
});

test('showSubtitles and audioMode: defaults and fallbacks', () => {
  assert.equal(mergeSettings({}).showSubtitles, true);
  assert.equal(mergeSettings({}).audioMode, 'original');
  assert.equal(mergeSettings({ showSubtitles: false }).showSubtitles, false);
  assert.equal(mergeSettings({ showSubtitles: 'no' }).showSubtitles, true);
  assert.equal(mergeSettings({ showSubtitles: 0 }).showSubtitles, true);
  assert.equal(mergeSettings({ audioMode: 'translated' }).audioMode, 'translated');
  assert.equal(mergeSettings({ audioMode: 'dubbed' }).audioMode, 'original');
  assert.equal(mergeSettings({ audioMode: true }).audioMode, 'original');
});

test('buildRelayUrl carries voice=1 only when asked', () => {
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true), 'ws://localhost:8787/live?target=ta-IN&source=auto&voice=1');
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', false), 'ws://localhost:8787/live?target=ta-IN&source=auto');
  assert.ok(!buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto').includes('voice'));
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

test('a stored key the extension no longer has is dropped', () => {
  assert.deepEqual(mergeSettings({ removedSetting: true }), DEFAULT_SETTINGS);
});

test('relay URL: wss:// anywhere, ws:// only for localhost, 127.0.0.1 and [::1]', () => {
  for (const ok of [
    'ws://localhost:8787',
    'ws://localhost',
    'ws://127.0.0.1:8787',
    'ws://[::1]:8787',
    'wss://relay.example.org',
    'wss://relay.example.org/',
    'wss://192.168.1.5:8787',
  ]) {
    assert.equal(relayUrlError(ok), null, ok);
    assert.equal(isRelayUrl(ok), true, ok);
  }
  for (const bad of [
    'ws://192.168.1.5',
    'ws://192.168.1.5:8787',
    'ws://relay.example.org',
    'ws://localhost.example.org',
    'ws://127.0.0.2',
    'ws://10.0.0.1:8787',
    'http://localhost:8787',
    'https://relay.example.org',
    'wss://relay.example.org/?a=1',
    'wss://relay.example.org/#x',
    'wss://user:pw@relay.example.org',
    'not a url',
    '',
  ]) {
    assert.notEqual(relayUrlError(bad), null, bad);
    assert.equal(isRelayUrl(bad), false, bad);
  }
  assert.equal(relayUrlError(42), 'Enter the relay address.');
  assert.match(relayUrlError('ws://192.168.1.5') ?? '', /not encrypted.*wss:\/\//);
});

test('a stored ws:// relay URL on another host falls back to the default', () => {
  assert.equal(mergeSettings({ relayUrl: 'ws://192.168.1.5:8787' }).relayUrl, DEFAULT_SETTINGS.relayUrl);
  assert.equal(mergeSettings({ relayUrl: 'ws://[::1]:9000' }).relayUrl, 'ws://[::1]:9000');
});

test('httpBase maps ws to http and wss to https', () => {
  assert.equal(httpBase('ws://localhost:8787'), 'http://localhost:8787');
  assert.equal(httpBase('wss://relay.example.org/'), 'https://relay.example.org');
});
