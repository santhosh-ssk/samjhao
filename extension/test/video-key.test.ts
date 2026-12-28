import { test } from 'node:test';
import assert from 'node:assert/strict';
import { videoKeyOf } from '../src/video-key.js';

const key = (u: string): string | undefined => videoKeyOf(u)?.key;

test('YouTube links of every form give youtube:<id>', () => {
  for (const u of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&list=PL1&si=abc',
    'https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ#comments',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ?si=xyz&t=10',
    'https://www.youtube.com/shorts/dQw4w9WgXcQ',
    'https://youtube.com/shorts/dQw4w9WgXcQ?feature=share',
    'https://www.youtube.com/embed/dQw4w9WgXcQ?start=30',
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    'http://music.youtube.com/watch?v=dQw4w9WgXcQ',
  ]) {
    assert.equal(key(u), 'youtube:dQw4w9WgXcQ', u);
  }
  assert.equal(videoKeyOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.site, 'www.youtube.com');
});

test('a YouTube page that is not one video falls back to the plain rule', () => {
  assert.equal(key('https://www.youtube.com/'), 'https://www.youtube.com/');
  assert.equal(key('https://www.youtube.com/watch?v=bad id!'), 'https://www.youtube.com/watch?v=bad+id%21');
  assert.equal(key('https://www.youtube.com/results?search_query=x'), 'https://www.youtube.com/results?search_query=x');
});

test('other pages: origin, path and query, without the fragment and tracking parameters', () => {
  assert.equal(
    key('https://Example.org/talks/42?id=7&utm_source=x&UTM_Medium=y&si=1&feature=f&t=3&start=9&lang=hi#part2'),
    'https://example.org/talks/42?id=7&lang=hi',
  );
  assert.equal(key('https://example.org/v?utm_campaign=z'), 'https://example.org/v');
  assert.equal(key('https://example.org/v#x'), 'https://example.org/v');
  assert.equal(key('http://localhost:8080/a/b'), 'http://localhost:8080/a/b');
  const k = videoKeyOf('https://user:pw@example.org/v?a=1#f');
  assert.equal(k?.key, 'https://example.org/v?a=1');
  assert.equal(k?.site, 'example.org');
  assert.equal(k?.url, 'https://example.org/v?a=1#f', 'the link as seen, without the user name');
});

test('non-web and malformed links are not remembered', () => {
  for (const u of ['chrome://extensions', 'file:///tmp/a.mp4', 'about:blank', 'not a url', '', `https://e.org/${'a'.repeat(2100)}`]) {
    assert.equal(videoKeyOf(u), null, u);
  }
  assert.equal(videoKeyOf(42), null);
});
