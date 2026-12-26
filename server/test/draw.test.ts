// The same file is in server/test and extension/test: both copies of the drawing rule pass the same cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_H, BOARD_W, validateDraw, validateDraws } from '../src/draw.js';

test('draw: every command is accepted with defaults filled in and nothing extra passed on', () => {
  assert.deepEqual(validateDraw({ t: 'line', x1: 1, y1: 2, x2: 3, y2: 4, extra: '<b>' }), {
    t: 'line', color: 'white', sw: 3, x1: 1, y1: 2, x2: 3, y2: 4,
  });
  assert.deepEqual(validateDraw({ t: 'arrow', id: 'a-1', color: 'yellow', sw: 5, x1: 10, y1: 20, x2: 30, y2: 40 }), {
    t: 'arrow', id: 'a-1', color: 'yellow', sw: 5, x1: 10, y1: 20, x2: 30, y2: 40,
  });
  assert.deepEqual(validateDraw({ t: 'rect', x: 10, y: 20, w: 100, h: 50, color: 'blue' }), {
    t: 'rect', color: 'blue', sw: 3, x: 10, y: 20, w: 100, h: 50,
  });
  assert.deepEqual(validateDraw({ t: 'circle', cx: 100, cy: 100, r: 30, color: 'green' }), {
    t: 'circle', color: 'green', sw: 3, cx: 100, cy: 100, r: 30,
  });
  assert.deepEqual(validateDraw({ t: 'ellipse', cx: 100, cy: 100, rx: 60, ry: 20, color: 'red' }), {
    t: 'ellipse', color: 'red', sw: 3, cx: 100, cy: 100, rx: 60, ry: 20,
  });
  assert.deepEqual(validateDraw({ t: 'path', d: 'M 10 10 L 50,50 Q 60 70 80 90 Z', color: 'orange' }), {
    t: 'path', color: 'orange', sw: 3, d: 'M 10 10 L 50 50 Q 60 70 80 90 Z',
  });
  assert.deepEqual(validateDraw({ t: 'text', x: 20, y: 40, text: 'F = m × a' }), {
    t: 'text', color: 'white', sw: 3, x: 20, y: 40, text: 'F = m × a', size: 20,
  });
  assert.deepEqual(validateDraw({ t: 'brace', x1: 10, y1: 100, x2: 200, y2: 100, label: 'mass' }), {
    t: 'brace', color: 'white', sw: 3, x1: 10, y1: 100, x2: 200, y2: 100, label: 'mass',
  });
  assert.deepEqual(validateDraw({ t: 'brace', x1: 10, y1: 100, x2: 200, y2: 100 }), {
    t: 'brace', color: 'white', sw: 3, x1: 10, y1: 100, x2: 200, y2: 100,
  });
  assert.deepEqual(validateDraw({ t: 'highlight', ref: 'law' }), { t: 'highlight', ref: 'law' });
  assert.deepEqual(validateDraw({ t: 'erase', ref: 'law_2' }), { t: 'erase', ref: 'law_2' });
  assert.deepEqual(validateDraw({ t: 'clear', id: 'x', color: 'red' }), { t: 'clear' });
});

test('draw: bad numbers drop the command', () => {
  for (const bad of [NaN, Infinity, -Infinity, '10', null, undefined, {}, [1]]) {
    assert.equal(validateDraw({ t: 'line', x1: bad, y1: 0, x2: 1, y2: 1 }), null, String(bad));
    assert.equal(validateDraw({ t: 'circle', cx: 10, cy: 10, r: bad }), null, String(bad));
    assert.equal(validateDraw({ t: 'text', x: 10, y: bad, text: 'a' }), null, String(bad));
  }
  assert.equal(validateDraw({ t: 'rect', x: 1, y: 1, w: 10 }), null);
});

test('draw: numbers are clamped to the board', () => {
  assert.deepEqual(validateDraw({ t: 'line', x1: -50, y1: -1, x2: 9999, y2: 600 }), {
    t: 'line', color: 'white', sw: 3, x1: 0, y1: 0, x2: BOARD_W, y2: BOARD_H,
  });
  const r = validateDraw({ t: 'rect', x: 400, y: 500, w: 300, h: -20 });
  assert.deepEqual(r, { t: 'rect', color: 'white', sw: 3, x: 400, y: 500, w: 80, h: 0 });
  const c = validateDraw({ t: 'circle', cx: 100, cy: 100, r: 1000 });
  assert.equal(c && c.t === 'circle' ? c.r : -1, 240);
  const e = validateDraw({ t: 'ellipse', cx: 10, cy: 10, rx: 999, ry: 999 });
  assert.deepEqual(e && e.t === 'ellipse' ? [e.rx, e.ry] : [], [240, 270]);
  const s = validateDraw({ t: 'text', x: 10, y: 10, text: 'a', size: 400, sw: 0 });
  assert.deepEqual(s && s.t === 'text' ? [s.size, s.sw] : [], [40, 1]);
  const s2 = validateDraw({ t: 'text', x: 10, y: 10, text: 'a', size: 2, sw: 99 });
  assert.deepEqual(s2 && s2.t === 'text' ? [s2.size, s2.sw] : [], [12, 8]);
  const s3 = validateDraw({ t: 'text', x: 10, y: 10, text: 'a', size: 'big', color: 'pink' });
  assert.deepEqual(s3 && s3.t === 'text' ? [s3.size, s3.color] : [], [20, 'white']);
});

test('draw: the path character rule', () => {
  assert.ok(validateDraw({ t: 'path', d: 'm10 10 h 20 v 20 c 1 2 3 4 5 6 s 1 2 3 4 t 5 5 a 5 5 0 0 1 10 10 z' }));
  for (const d of [
    'M 10 10 L 20 20"/><script>',
    'M 10 10 url(#x)',
    'M 1e3 10',
    'M 10\n10',
    'M 10\t10',
    'L 10 10', // must start with a move
    '',
    'M 10 10 B 5',
  ]) {
    assert.equal(validateDraw({ t: 'path', d }), null, JSON.stringify(d));
  }
  assert.equal(validateDraw({ t: 'path', d: 42 }), null);
});

test('draw: path numbers are clamped to the board like every other number', () => {
  const d = (raw: string): string | null => {
    const c = validateDraw({ t: 'path', d: raw });
    return c && c.t === 'path' ? c.d : null;
  };
  // absolute commands: each x to 0…480, each y to 0…540, written again with single spaces
  assert.equal(d('M -50 10 L 9999 600 H -3 V 700 C 500 1 2 3 4 5 Z'), `M 0 10 L ${BOARD_W} ${BOARD_H} H 0 V ${BOARD_H} C ${BOARD_W} 1 2 3 4 5 Z`);
  assert.equal(d('M10,20L30.25,40.04S1 2 3 4T5 6Q1 2 3 4z'), 'M 10 20 L 30.3 40 S 1 2 3 4 T 5 6 Q 1 2 3 4 z');
  assert.equal(d('M 1 1 2 2 3 3'), 'M 1 1 2 2 3 3', 'more pairs after M are kept');
  assert.equal(d('M -.5-.5 L 100000 .5'), `M 0 0 L ${BOARD_W} 0.5`);
  // a wrong count of numbers drops the path
  for (const bad of ['M 10', 'M 10 10 L 5', 'M 10 10 C 1 2 3 4', 'M 10 10 Z 5', 'M 10 10 H']) assert.equal(d(bad), null, bad);
  // relative commands or arcs: kept as written only when every number is within −540…540
  assert.equal(d('m 10 10 l -500 20 z'), 'm 10 10 l -500 20 z');
  assert.equal(d('M 10 10 a 50 50 0 0 1 -540 540'), 'M 10 10 a 50 50 0 0 1 -540 540');
  assert.equal(d('M 10 10 A 50 50 0 0 1 400 500'), 'M 10 10 A 50 50 0 0 1 400 500');
  for (const bad of ['m 10 10 l 600 0', 'M 10 10 A 600 5 0 0 1 20 20', 'M 10 10 l 5 5 L 9999 0', 'm 541 0']) {
    assert.equal(d(bad), null, bad);
  }
});

test('draw: oversize values', () => {
  assert.ok(validateDraw({ t: 'path', d: `M ${'1 '.repeat(298)}` }));
  assert.equal(validateDraw({ t: 'path', d: `M ${'1 '.repeat(300)}` }), null); // over 600 characters
  const long = validateDraw({ t: 'text', x: 1, y: 1, text: 'x'.repeat(200) });
  assert.equal(long && long.t === 'text' ? long.text.length : 0, 60);
  const label = validateDraw({ t: 'brace', x1: 1, y1: 1, x2: 2, y2: 2, label: 'y'.repeat(100) });
  assert.equal(label && label.t === 'brace' ? label.label?.length : 0, 60);
  assert.equal(validateDraw({ t: 'line', id: 'x'.repeat(25), x1: 1, y1: 1, x2: 2, y2: 2 }), null);
  assert.equal(validateDraw({ t: 'line', id: 'bad id', x1: 1, y1: 1, x2: 2, y2: 2 }), null);
  assert.equal(validateDraw({ t: 'highlight', ref: '<x>' }), null);
  assert.equal(validateDraw({ t: 'erase' }), null);
  assert.equal(validateDraw({ t: 'text', x: 1, y: 1, text: '   ' }), null);
  assert.equal(validateDraw({ t: 'text', x: 1, y: 1, text: 'a\u0000b\nc' })?.t, 'text');
});

test('draw: unknown t and non-objects are dropped; a list keeps the valid ones of its first four', () => {
  assert.equal(validateDraw({ t: 'image', href: 'http://x' }), null);
  assert.equal(validateDraw({ t: 'script' }), null);
  assert.equal(validateDraw({ x1: 1 }), null);
  assert.equal(validateDraw('clear'), null);
  assert.equal(validateDraw(null), null);
  assert.equal(validateDraw([{ t: 'clear' }]), null);
  const list = validateDraws([
    { t: 'clear' },
    { t: 'nope' },
    { t: 'text', x: 1, y: 1, text: 'a' },
    { t: 'line', x1: 0, y1: 0, x2: 1, y2: 1 },
    { t: 'circle', cx: 1, cy: 1, r: 1 }, // fifth: not looked at
  ]);
  assert.deepEqual(list.map((c) => c.t), ['clear', 'text', 'line']);
  assert.deepEqual(validateDraws('x'), []);
  assert.deepEqual(validateDraws(undefined), []);
});
