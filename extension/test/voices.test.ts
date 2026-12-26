import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRelayEvent } from '../src/messages.js';
import { buildRelayUrl, mergeSettings } from '../src/settings.js';
import { NO_VOICES_TEXT, parseVoiceList, parseVoices, voiceDropdown, voiceMissing } from '../src/voices.js';

const BASE = 'ws://localhost:8787/live?target=ta-IN&source=auto';
const LIST = parseVoiceList({
  voices: [
    { id: 'aa', label: 'Alpha' },
    { id: 'bb', label: 'Beta' },
  ],
  voiceId: 'aa',
})!;

test('buildRelayUrl: a persona only with voice, escaped; none or an invalid one adds nothing', () => {
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true, 'bb'), `${BASE}&voice=1&speaker=bb`);
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true, ''), `${BASE}&voice=1`);
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true), `${BASE}&voice=1`);
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', false, 'bb'), BASE);
  for (const bad of ['a b', 'a&voice=0', 'x/y', 'é', 'a'.repeat(65), '../x']) {
    assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true, bad), `${BASE}&voice=1`, bad);
  }
  assert.equal(buildRelayUrl('ws://localhost:8787', 'ta-IN', 'auto', true, 'a:b.c_d-1'), `${BASE}&voice=1&speaker=a%3Ab.c_d-1`);
});

test('voiceSpeaker: default empty, a valid id kept, anything else falls back to empty', () => {
  assert.equal(mergeSettings(undefined).voiceSpeaker, '');
  assert.equal(mergeSettings({ voiceSpeaker: 'bb' }).voiceSpeaker, 'bb');
  for (const bad of [1, null, 'a b', 'x'.repeat(65), {}]) assert.equal(mergeSettings({ voiceSpeaker: bad }).voiceSpeaker, '');
});

test('voice dropdown: no list yet gives one disabled entry', () => {
  assert.deepEqual(voiceDropdown(null, ''), {
    options: [{ value: '', label: NO_VOICES_TEXT }],
    value: '',
    disabled: true,
  });
  assert.equal(parseVoiceList(undefined), null);
  assert.equal(parseVoiceList({ voices: [], voiceId: 'aa' }), null);
});

test('voice dropdown: a list with the saved persona chooses it', () => {
  const d = voiceDropdown(LIST, 'bb');
  assert.deepEqual(d.options, [
    { value: 'aa', label: 'Alpha' },
    { value: 'bb', label: 'Beta' },
  ]);
  assert.equal(d.value, 'bb');
  assert.equal(d.disabled, false);
  assert.equal(voiceMissing(LIST, 'bb'), false);
});

test('voice dropdown: a list without the saved persona shows the default, and the saved one counts as missing', () => {
  assert.equal(voiceDropdown(LIST, 'zz').value, 'aa');
  assert.equal(voiceDropdown(LIST, '').value, 'aa');
  assert.equal(voiceDropdown({ ...LIST, voiceId: '' }, 'zz').value, 'aa'); // first when the default is unknown
  assert.equal(voiceMissing(LIST, 'zz'), true);
  assert.equal(voiceMissing(LIST, ''), false);
});

test('ready carries a validated voice list and voiceId', () => {
  const ok = parseRelayEvent(
    JSON.stringify({
      type: 'ready',
      remainingSeconds: 10,
      voice: true,
      voiceStream: true,
      voices: [{ id: 'aa', label: 'Alpha' }, { id: 'bad id', label: 'x' }, { id: 'cc' }, 7],
      voiceId: 'aa',
    }),
  );
  assert.deepEqual(ok && ok.type === 'ready' && [ok.voices, ok.voiceId], [[{ id: 'aa', label: 'Alpha' }], 'aa']);
  const off = parseRelayEvent(
    JSON.stringify({ type: 'ready', remainingSeconds: 10, voice: false, voiceStream: false, voices: [{ id: 'aa', label: 'A' }] }),
  );
  assert.ok(off && off.type === 'ready' && off.voices === undefined && off.voiceId === undefined);
  assert.deepEqual(parseVoices('nope'), []);
});
