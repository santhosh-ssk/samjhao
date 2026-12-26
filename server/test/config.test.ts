import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { ALL_LANGS, pickTranslateModel, toTranslateCode } from '../src/languages.js';
import { testEnv, ttsTestEnv } from './env.js';

test('defaults and frozen object', () => {
  const c = loadConfig(testEnv());
  assert.equal(c.port, 8787);
  assert.equal(c.sttModel, 'stt-test');
  assert.equal(c.translateLangs.size, 11);
  assert.equal(c.authDisabled, false);
  assert.equal(c.userFreeMinutes, 10);
  assert.ok(Object.isFrozen(c));
});

test('missing key and invalid numbers fail with clear messages', () => {
  assert.throws(() => loadConfig({}), /SARVAM_API_KEY/);
  assert.throws(() => loadConfig(testEnv({ MAX_CONCURRENT: 'abc' })), /MAX_CONCURRENT/);
  assert.throws(() => loadConfig(testEnv({ PORT: '-1' })), /PORT/);
});

test('a missing or empty model variable fails naming it', () => {
  for (const name of [
    'STT_MODEL',
    'STT_STREAM_TYPE',
    'TRANSLATE_MODEL',
    'TRANSLATE_FALLBACK_MODEL',
    'TRANSLATE_MAX_CHARS',
    'TRANSLATE_FALLBACK_MAX_CHARS',
    'TRANSLATE_LANGS',
  ]) {
    const without = testEnv();
    delete without[name];
    assert.throws(() => loadConfig(without), new RegExp(name), `missing ${name}`);
    assert.throws(() => loadConfig({ ...without, [name]: '' }), new RegExp(name), `empty ${name}`);
  }
});

test('malformed limits and language lists fail start-up', () => {
  assert.throws(() => loadConfig(testEnv({ TRANSLATE_LANGS: ',' })), /TRANSLATE_LANGS/);
  assert.throws(() => loadConfig(testEnv({ TRANSLATE_LANGS: 'hi-IN,,ta-IN' })), /TRANSLATE_LANGS/);
  assert.throws(() => loadConfig(testEnv({ TRANSLATE_MAX_CHARS: '0' })), /TRANSLATE_MAX_CHARS/);
  assert.throws(() => loadConfig(testEnv({ TRANSLATE_FALLBACK_MAX_CHARS: 'x' })), /TRANSLATE_FALLBACK_MAX_CHARS/);
});

test('TRANSLATE_MODE is optional', () => {
  assert.equal(loadConfig(testEnv({ TRANSLATE_MODE: '' })).translateMode, '');
  assert.equal(loadConfig(testEnv()).translateMode, 'mode-test');
});

test('voice is off without TTS_MODEL and the rest of the TTS settings may be absent', () => {
  for (const c of [loadConfig(testEnv()), loadConfig(testEnv({ TTS_MODEL: '  ' }))]) {
    assert.equal(c.ttsModel, '');
    assert.equal(c.ttsLangs.size, 0);
  }
  const c = loadConfig(testEnv());
  assert.equal(c.ttsUrl, 'https://api.sarvam.ai/text-to-speech');
  assert.equal(c.ttsCodec, 'mp3');
  assert.equal(c.ttsSampleRate, 22050);
  assert.equal(c.ttsPace, 1);
  assert.equal(c.ttsInrPer1k, 3);
});

test('a set TTS_MODEL needs speaker, languages and limit, naming the missing one', () => {
  const on = testEnv(ttsTestEnv);
  const c = loadConfig(on);
  assert.equal(c.ttsModel, 'tts-test');
  assert.equal(c.ttsSpeaker, 'speaker-test');
  assert.equal(c.ttsMaxChars, 2500);
  assert.deepEqual([...c.ttsLangs], ['bn-IN', 'en-IN', 'hi-IN', 'ta-IN']);
  for (const name of ['TTS_SPEAKER', 'TTS_LANGS', 'TTS_MAX_CHARS']) {
    const without = { ...on };
    delete without[name];
    assert.throws(() => loadConfig(without), new RegExp(name), `missing ${name}`);
    assert.throws(() => loadConfig({ ...without, [name]: '' }), new RegExp(name), `empty ${name}`);
  }
});

test('invalid speech numbers fail start-up naming the variable', () => {
  for (const [name, value] of [
    ['TTS_MAX_CHARS', '0'],
    ['TTS_MAX_CHARS', 'x'],
    ['TTS_SAMPLE_RATE', '12345'],
    ['TTS_SAMPLE_RATE', 'abc'],
    ['TTS_PACE', '3'],
    ['TTS_PACE', 'fast'],
    ['TTS_INR_PER_1K', '-1'],
    ['TTS_CODEC', 'flac'],
    ['TTS_STREAMING', 'yes'],
    ['TTS_STREAM_SAMPLE_RATE', '44100'],
    ['TTS_STREAM_SAMPLE_RATE', 'x'],
    ['STT_SILENCE_MS', '199'],
    ['STT_SILENCE_MS', '2001'],
    ['STT_SILENCE_MS', '500.5'],
    ['STT_SILENCE_MS', 'x'],
  ] as const) {
    assert.throws(() => loadConfig(testEnv({ ...ttsTestEnv, [name]: value })), new RegExp(name), `${name}=${value}`);
    assert.throws(() => loadConfig(testEnv({ [name]: value })), new RegExp(name), `${name}=${value} with voice off`);
  }
});

test('streamed speech settings: defaults and accepted values', () => {
  const c = loadConfig(testEnv(ttsTestEnv));
  assert.equal(c.ttsStreaming, true);
  assert.equal(c.ttsStreamUrl, 'https://api.sarvam.ai/text-to-speech/stream');
  assert.equal(c.ttsStreamSampleRate, 24000);
  assert.equal(c.sttSilenceMs, undefined);
  assert.equal(loadConfig(testEnv({ ...ttsTestEnv, TTS_STREAMING: '0' })).ttsStreaming, false);
  for (const rate of [8000, 16000, 22050, 24000]) {
    assert.equal(loadConfig(testEnv({ TTS_STREAM_SAMPLE_RATE: String(rate) })).ttsStreamSampleRate, rate);
  }
  assert.equal(loadConfig(testEnv({ STT_SILENCE_MS: '200' })).sttSilenceMs, 200);
  assert.equal(loadConfig(testEnv({ STT_SILENCE_MS: '2000' })).sttSilenceMs, 2000);
});

test('segmenter and voice-fit settings: defaults, accepted values, 0 is off, invalid values name the variable', () => {
  const c = loadConfig(testEnv());
  assert.equal(c.segmentClauseMinChars, 45);
  assert.equal(c.segmentMaxWaitMs, 6000);
  assert.equal(c.ttsPaceMax, 1.5);
  assert.equal(c.ttsCharsPerSec, 14);
  const set = (env: Record<string, string>): ReturnType<typeof loadConfig> => loadConfig(testEnv({ ...ttsTestEnv, ...env }));
  assert.equal(set({ SEGMENT_CLAUSE_MIN_CHARS: '0' }).segmentClauseMinChars, 0);
  assert.equal(set({ SEGMENT_CLAUSE_MIN_CHARS: '20' }).segmentClauseMinChars, 20);
  assert.equal(set({ SEGMENT_CLAUSE_MIN_CHARS: '200' }).segmentClauseMinChars, 200);
  assert.equal(set({ SEGMENT_MAX_WAIT_MS: '0' }).segmentMaxWaitMs, 0);
  assert.equal(set({ SEGMENT_MAX_WAIT_MS: '2000' }).segmentMaxWaitMs, 2000);
  assert.equal(set({ SEGMENT_MAX_WAIT_MS: '20000' }).segmentMaxWaitMs, 20000);
  assert.equal(set({ TTS_PACE_MAX: '2' }).ttsPaceMax, 2);
  assert.equal(set({ TTS_PACE_MAX: '1' }).ttsPaceMax, 1);
  assert.equal(set({ TTS_CHARS_PER_SEC: '5' }).ttsCharsPerSec, 5);
  assert.equal(set({ TTS_CHARS_PER_SEC: '40' }).ttsCharsPerSec, 40);
  assert.equal(set({ TTS_PACE: '1.8', TTS_PACE_MAX: '1.8' }).ttsPace, 1.8);
  for (const [name, value] of [
    ['SEGMENT_CLAUSE_MIN_CHARS', '19'],
    ['SEGMENT_CLAUSE_MIN_CHARS', '201'],
    ['SEGMENT_CLAUSE_MIN_CHARS', '45.5'],
    ['SEGMENT_CLAUSE_MIN_CHARS', 'x'],
    ['SEGMENT_CLAUSE_MIN_CHARS', '-1'],
    ['SEGMENT_MAX_WAIT_MS', '1999'],
    ['SEGMENT_MAX_WAIT_MS', '20001'],
    ['SEGMENT_MAX_WAIT_MS', 'soon'],
    ['TTS_PACE_MAX', '0.9'],
    ['TTS_PACE_MAX', '2.1'],
    ['TTS_PACE_MAX', 'x'],
    ['TTS_CHARS_PER_SEC', '4'],
    ['TTS_CHARS_PER_SEC', '41'],
    ['TTS_CHARS_PER_SEC', 'x'],
  ] as const) {
    assert.throws(() => set({ [name]: value }), new RegExp(name), `${name}=${value}`);
  }
  // the base pace may not be above the highest pace
  assert.throws(() => set({ TTS_PACE: '1.8' }), /TTS_PACE/);
});

test('language sets and model choice', () => {
  const langs = loadConfig(testEnv()).translateLangs;
  assert.equal(ALL_LANGS.size, 23);
  assert.equal(toTranslateCode('or-IN'), 'od-IN');
  assert.equal(toTranslateCode('hi-IN'), 'hi-IN');
  assert.equal(pickTranslateModel('en-IN', 'hi-IN', 'p', 'fb', langs), 'p');
  assert.equal(pickTranslateModel('en-IN', 'ur-IN', 'p', 'fb', langs), 'fb');
  assert.equal(pickTranslateModel('or-IN', 'hi-IN', 'p', 'fb', langs), 'p');
  assert.equal(pickTranslateModel('en-IN', 'hi-IN', 'p', 'fb', new Set(['en-IN'])), 'fb');
});

test('server/defaults.conf parses and is accepted by loadConfig', () => {
  const env: Record<string, string> = {};
  const raw = readFileSync(new URL('../../defaults.conf', import.meta.url), 'utf8');
  for (const line of raw.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    assert.ok(eq > 0, `not NAME=value: ${line}`);
    env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  assert.equal('SARVAM_API_KEY' in env, false);
  assert.throws(() => loadConfig(env), /SARVAM_API_KEY/);
  const c = loadConfig({ ...env, SARVAM_API_KEY: 'k' });
  assert.ok(c.sttModel !== '' && c.translateModel !== '' && c.translateLangs.size > 0);
  assert.ok(c.ttsModel !== '' && c.ttsSpeaker !== '' && c.ttsLangs.size === 11 && c.ttsMaxChars === 2500);
});
