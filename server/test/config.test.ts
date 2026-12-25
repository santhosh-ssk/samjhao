import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { ALL_LANGS, MAYURA_LANGS, pickTranslateModel, toTranslateCode } from '../src/languages.js';

test('defaults and frozen object', () => {
  const c = loadConfig({ SARVAM_API_KEY: 'k' });
  assert.equal(c.port, 8787);
  assert.equal(c.sttModel, 'saaras:v4');
  assert.equal(c.authDisabled, false);
  assert.equal(c.userFreeMinutes, 10);
  assert.ok(Object.isFrozen(c));
});

test('missing key and invalid numbers fail with clear messages', () => {
  assert.throws(() => loadConfig({}), /SARVAM_API_KEY/);
  assert.throws(() => loadConfig({ SARVAM_API_KEY: 'k', MAX_CONCURRENT: 'abc' }), /MAX_CONCURRENT/);
  assert.throws(() => loadConfig({ SARVAM_API_KEY: 'k', PORT: '-1' }), /PORT/);
});

test('language sets and model choice', () => {
  assert.equal(MAYURA_LANGS.size, 11);
  assert.equal(ALL_LANGS.size, 23);
  assert.equal(toTranslateCode('or-IN'), 'od-IN');
  assert.equal(toTranslateCode('hi-IN'), 'hi-IN');
  assert.equal(pickTranslateModel('en-IN', 'hi-IN', 'mayura:v1', 'fb'), 'mayura:v1');
  assert.equal(pickTranslateModel('en-IN', 'ur-IN', 'mayura:v1', 'fb'), 'fb');
  assert.equal(pickTranslateModel('or-IN', 'hi-IN', 'mayura:v1', 'fb'), 'mayura:v1');
});
