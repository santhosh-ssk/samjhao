import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { ALL_LANGS, pickTranslateModel, toTranslateCode } from '../src/languages.js';
import { testEnv } from './env.js';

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
});
