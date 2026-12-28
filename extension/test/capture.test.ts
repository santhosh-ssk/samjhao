import { test } from 'node:test';
import assert from 'node:assert/strict';
// the check `capture.ts` makes before reporting a time or taking a frame
import { youtubeAdShowing } from '../src/video-key.js';

/** A video element whose closest `.html5-video-player` has `classes`, or none. */
const video = (classes: string[] | null) => ({
  closest: (sel: string) => (sel === '.html5-video-player' && classes ? { classList: { contains: (c: string) => classes.includes(c) } } : null),
});

test('D6: a YouTube advertisement is seen from the player class ad-showing', () => {
  assert.equal(youtubeAdShowing('www.youtube.com', video(['html5-video-player', 'ad-showing'])), true, 'ad on');
  assert.equal(youtubeAdShowing('www.youtube.com', video(['html5-video-player', 'playing-mode'])), false, 'ad off');
  assert.equal(youtubeAdShowing('m.youtube.com', video(['ad-showing'])), true);
  assert.equal(youtubeAdShowing('www.youtube.com', video(null)), false, 'no player element');
});

test('D6: other sites are never treated as showing an advertisement', () => {
  for (const host of ['example.org', 'youtube.com.evil.example', 'www.youtube-nocookie.com.example']) {
    assert.equal(youtubeAdShowing(host, video(['ad-showing'])), false, host);
  }
});
