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

test('a revision that removes everything after the prefix emits nothing', () => {
  const s = new Segmenter();
  s.onPartial(0, 'This is a full sentence. And the');
  assert.deepEqual(s.onPartial(0, 'Short'), []);
  assert.deepEqual(s.onFinal(0, 'Short'), []);
});

test('a revised word and punctuation inside the prefix do not repeat or split words', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'But something resolves these as representing the same idea. While at'), [
    'But something resolves these as representing the same idea.',
  ]);
  assert.deepEqual(s.onFinal(0, 'But something resolves these as representing the same idea, while at the same time recognizing.'), [
    'while at the same time recognizing.',
  ]);
});

test('a revised last word of the prefix is not repeated', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'Other images as their own distinct idea. But if'), ['Other images as their own distinct idea.']);
  assert.deepEqual(s.onPartial(0, 'Other images as their own distinct ideas. But if I told you, hey, sit down. And'), [
    'But if I told you, hey, sit down.',
  ]);
});

test('a revision that inserts punctuation into the prefix is aligned by words', () => {
  const s = new Segmenter();
  assert.deepEqual(s.onPartial(0, 'First part of the sentence is here. Second'), ['First part of the sentence is here.']);
  assert.deepEqual(s.onFinal(0, 'First part of the sentence, is here. Second part ends now.'), ['Second part ends now.']);
});

test('a 30-character final without an end mark is carried, then joined to the next sentence', () => {
  const s = new Segmenter();
  const frag = 'and then we walked to the shop';
  assert.equal(frag.length, 30);
  assert.deepEqual(s.onFinal(0, frag), []);
  assert.deepEqual(s.onFinal(1, 'It was closed.'), [`${frag} It was closed.`]);
});

test('a 60-character final without an end mark is emitted at once', () => {
  const s = new Segmenter();
  const text = 'and then we walked to the shop and found that it was closed!'.replace('!', 'd');
  assert.equal(text.length, 60);
  assert.deepEqual(s.onFinal(0, text), [text]);
  assert.equal(s.hasCarry(), false);
});

test('a long partial with a comma at 150 is cut at the comma and not re-emitted', () => {
  const s = new Segmenter();
  const head = 'a'.repeat(149);
  const text = `${head}, ${'word '.repeat(30)}`.trimEnd();
  assert.ok(text.length > 240 && text.indexOf(', ') === 149);
  assert.deepEqual(s.onPartial(0, text), [`${head},`]);
  assert.deepEqual(s.onPartial(0, `${text} ${'more '.repeat(10)}`), []);
});

test('a long partial without a comma is cut at a word boundary within 240 characters', () => {
  const s = new Segmenter();
  const text = 'wordy '.repeat(50).trim();
  assert.equal(text.length, 299);
  const out = s.onPartial(0, text);
  assert.equal(out.length, 1);
  assert.ok(out[0]!.length <= 240 && out[0]!.endsWith('wordy'));
  assert.deepEqual(s.onPartial(0, text), []);
});

test('hasCarry follows the carried fragment', () => {
  const s = new Segmenter();
  assert.equal(s.hasCarry(), false);
  s.onFinal(0, 'and to feel like you');
  assert.equal(s.hasCarry(), true);
  s.flush();
  assert.equal(s.hasCarry(), false);
  s.onFinal(1, 'and to feel like you');
  s.onFinal(2, 'Know what it means.');
  assert.equal(s.hasCarry(), false);
});
