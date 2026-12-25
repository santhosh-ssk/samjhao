import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Segmenter } from '../src/segmenter.js';

test('emits up to the last end mark followed by more text, once piece is >= 20 chars', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And the'), ['This is a full sentence.']);
  // already emitted part is not repeated
  assert.deepEqual(s.onPartial(0, 'This is a full sentence. And then the next one. Then'), ['And then the next one.']);
});

test('does not emit a short piece or a mark with nothing after it', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'Hi there. Next'), []);
  assert.deepEqual(s.onPartial(0, 'This is a full sentence.'), []);
  assert.deepEqual(s.onPartial(0, 'This is a full sentence.  '), []);
});

test('handles the Devanagari danda', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'यह एक पूरा वाक्य है। अगला'), ['यह एक पूरा वाक्य है।']);
});

test('final emits remainder ending with an end mark', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, '  Hello there my friend!  '), ['Hello there my friend!']);
});

test('final with empty remainder emits nothing', () => {
  const s = new Segmenter();
  s.onPartial(0, 'This is a full sentence. And');
  assert.deepEqual(s.onFinal(0, 'This is a full sentence.   '), []);
});

test('final repeat of the last emitted tail is dropped', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, 'We went to the market today.'), ['We went to the market today.']);
  assert.deepEqual(s.onFinal(1, 'market today.'), []);
});

test('final without end mark is carried, flush returns and clears it', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, 'and to feel like you'), []);
  assert.deepEqual(s.flush(), ['and to feel like you']);
  assert.deepEqual(s.flush(), []);
});

test('carried fragment is prepended to the next emitted piece', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onFinal(0, '...and to feel like you'), []);
  assert.deepEqual(s.onPartial(1, 'Know what it means. Next sentence'), ['...and to feel like you Know what it means.']);
  assert.deepEqual(s.flush(), []);
});

test('a rewritten utterance (offset beyond new length) emits nothing', () => {
  const s = new Segmenter();
  s.onPartial(0, 'This is a full sentence. And the');
  assert.deepEqual(s.onPartial(0, 'Short'), []);
  assert.deepEqual(s.onFinal(0, 'Short'), []);
});
