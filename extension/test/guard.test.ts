import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_FRAME_CHARS,
  acceptMessage,
  isCurrentSession,
  mayRecord,
  parseFrame,
  parseVideoTime,
  senderKind,
  type SenderInfo,
} from '../src/guard.js';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const BASE = `chrome-extension://${ID}/`;
const TAB = { id: 7 };

const content: SenderInfo = { id: ID, tab: TAB, frameId: 0, url: 'https://www.youtube.com/watch?v=x', documentLifecycle: 'active' };
const sidePanel: SenderInfo = { id: ID, url: `${BASE}sidepanel.html` };
const offscreen: SenderInfo = { id: ID, url: `${BASE}offscreen.html` };

const ALL = ['start', 'stop', 'clearTranscript', 'deleteVideo', 'deleteAllVideos', 'getState', 'openSidePanel', 'videoTime', 'frame', 'offscreenStatus', 'offscreenRelay', 'offscreenTiming', 'setVolume', 'setLanguages', 'nonsense'];
const accepted = (sender: SenderInfo): string[] => ALL.filter((t) => acceptMessage(t, sender, ID));

test('a content script may only ask for the state, open the side view and report video time and frames', () => {
  assert.equal(senderKind(content, ID), 'content');
  assert.deepEqual(accepted(content), ['getState', 'openSidePanel', 'videoTime', 'frame']);
});

test('the side view may start, stop, clear the transcript and delete stored videos, and nothing else', () => {
  assert.equal(senderKind(sidePanel, ID), 'page');
  assert.deepEqual(accepted(sidePanel), ['start', 'stop', 'clearTranscript', 'deleteVideo', 'deleteAllVideos']);
});

test('offscreen events only from the offscreen document', () => {
  assert.equal(senderKind(offscreen, ID), 'offscreen');
  assert.deepEqual(accepted(offscreen), ['offscreenStatus', 'offscreenRelay', 'offscreenTiming']);
  assert.deepEqual(accepted({ ...offscreen, url: `${BASE}offscreen.html?x=1` }), ['offscreenStatus', 'offscreenRelay', 'offscreenTiming']);
});

test('a tab sender can never send page or offscreen messages, whatever its URL says', () => {
  for (const url of [`${BASE}sidepanel.html`, `${BASE}offscreen.html`, 'https://evil.example/']) {
    const s = { ...content, url };
    for (const t of ['start', 'stop', 'clearTranscript', 'deleteVideo', 'deleteAllVideos', 'offscreenStatus', 'offscreenRelay', 'offscreenTiming']) assert.equal(acceptMessage(t, s, ID), false, `${t} ${url}`);
  }
  // an extension page opened in a tab is neither the side view nor a content script
  assert.equal(senderKind({ ...content, url: `${BASE}sidepanel.html` }, ID), null);
});

test('the voice counts come only from the offscreen document', () => {
  assert.equal(acceptMessage('offscreenVoiceStats', offscreen, ID), true);
  for (const s of [content, sidePanel, { ...content, url: `${BASE}offscreen.html` }]) {
    assert.equal(acceptMessage('offscreenVoiceStats', s, ID), false);
  }
});

test('prerendered, cached or unloading pages and sub-frames get no answer', () => {
  for (const documentLifecycle of ['prerender', 'cached', 'pending_deletion', undefined]) {
    assert.deepEqual(accepted({ ...content, documentLifecycle }), [], String(documentLifecycle));
  }
  assert.deepEqual(accepted({ ...content, frameId: 3 }), []);
  assert.deepEqual(accepted({ ...content, frameId: undefined }), []);
});

test('other extensions and unknown senders are refused', () => {
  assert.equal(senderKind({ ...sidePanel, id: 'other' }, ID), null);
  assert.equal(senderKind({ ...content, id: undefined }, ID), null);
  assert.equal(senderKind({ id: ID }, ID), null);
  assert.equal(senderKind({ id: ID, url: 'https://example.org/' }, ID), null);
  assert.equal(senderKind({ id: ID, url: `chrome-extension://other/offscreen.html` }, ID), null);
  assert.equal(senderKind({ id: ID, url: 'not a url' }, ID), null);
  assert.deepEqual(accepted({ ...sidePanel, id: 'other' }), []);
});

test('video time and frames: sub-frames, inactive pages, the side view and the offscreen document are refused', () => {
  for (const s of [{ ...content, frameId: 2 }, { ...content, documentLifecycle: 'prerender' }, sidePanel, offscreen, { ...content, id: 'other' }]) {
    assert.equal(acceptMessage('videoTime', s, ID), false);
    assert.equal(acceptMessage('frame', s, ID), false);
  }
});

test('mayRecord: only the live session own tab', () => {
  assert.equal(mayRecord(7, { state: 'live', tabId: 7 }), true);
  assert.equal(mayRecord(8, { state: 'live', tabId: 7 }), false, 'wrong tab');
  assert.equal(mayRecord(7, { state: 'starting', tabId: 7 }), false, 'not live yet');
  assert.equal(mayRecord(7, { state: 'idle', tabId: 7 }), false, 'no session');
  assert.equal(mayRecord(7, { state: 'error', tabId: 7 }), false);
  assert.equal(mayRecord(undefined, { state: 'live', tabId: null }), false);
  assert.equal(mayRecord('7', { state: 'live', tabId: 7 }), false);
});

test('parseVideoTime: numbers in range and a boolean, nothing else', () => {
  const ok = { to: 'background', type: 'videoTime', currentTime: 12.5, duration: 600, paused: false };
  assert.deepEqual(parseVideoTime(ok), { currentTime: 12.5, duration: 600, paused: false, framesUnavailable: false });
  assert.deepEqual(parseVideoTime({ ...ok, duration: null, framesUnavailable: true, extra: 'x'.repeat(10) }), {
    currentTime: 12.5,
    duration: null,
    paused: false,
    framesUnavailable: true,
  });
  for (const bad of [
    { ...ok, type: 'frame' },
    { ...ok, currentTime: '12' },
    { ...ok, currentTime: -1 },
    { ...ok, currentTime: Number.NaN },
    { ...ok, currentTime: 2_000_000 },
    { ...ok, duration: 0 },
    { ...ok, duration: '600' },
    { ...ok, duration: undefined },
    { ...ok, paused: 'no' },
    { ...ok, framesUnavailable: 1 },
    null,
    'videoTime',
    [ok],
  ]) {
    assert.equal(parseVideoTime(bad), null, JSON.stringify(bad));
  }
});

test('parseVideoTime: the optional advertisement flag and playback rate are type-checked (round 2)', () => {
  const ok = { to: 'background', type: 'videoTime', currentTime: 12.5, duration: 600, paused: false };
  assert.deepEqual(parseVideoTime({ ...ok, ad: true, playbackRate: 1.5 }), {
    currentTime: 12.5,
    duration: 600,
    paused: false,
    framesUnavailable: false,
    ad: true,
    playbackRate: 1.5,
  });
  assert.equal(parseVideoTime({ ...ok, ad: false })?.ad, undefined, 'only true is kept');
  for (const bad of [
    { ...ok, ad: 'yes' },
    { ...ok, ad: 1 },
    { ...ok, playbackRate: 0 },
    { ...ok, playbackRate: -1 },
    { ...ok, playbackRate: 17 },
    { ...ok, playbackRate: Number.POSITIVE_INFINITY },
    { ...ok, playbackRate: '2' },
    { ...ok, playbackRate: null },
  ]) {
    assert.equal(parseVideoTime(bad), null, JSON.stringify(bad));
  }
});

test('parseFrame: a JPEG data URL of at most 200 KB and at most 480×960', () => {
  const jpeg = `data:image/jpeg;base64,/9j/${'A'.repeat(998)}==`;
  const ok = { to: 'background', type: 'frame', videoSec: 30, width: 480, height: 270, dataUrl: jpeg };
  assert.deepEqual(parseFrame(ok), { videoSec: 30, width: 480, height: 270, dataUrl: jpeg });
  // the largest whole base64 body within 200 KB (the prefix is 23 characters)
  const atLimit = `data:image/jpeg;base64,/9j/${'A'.repeat(204_772)}`;
  assert.ok(atLimit.length <= MAX_FRAME_CHARS && atLimit.length + 4 > MAX_FRAME_CHARS);
  assert.ok(parseFrame({ ...ok, dataUrl: atLimit }));
  for (const bad of [
    { ...ok, dataUrl: `${atLimit}AAAA` }, // oversize
    { ...ok, dataUrl: 'data:image/png;base64,/9j/AAAA' },
    { ...ok, dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' },
    { ...ok, dataUrl: 'data:image/jpeg;base64,PHNjcmlwdD4=' }, // not JPEG bytes
    { ...ok, dataUrl: 'data:image/jpeg;base64,/9j/<script>' },
    { ...ok, dataUrl: 'data:image/jpeg;base64,/9j/AAAAA' }, // not a whole number of base64 groups
    { ...ok, dataUrl: 'javascript:alert(1)' },
    { ...ok, dataUrl: 42 },
    { ...ok, width: 481 },
    { ...ok, width: 0 },
    { ...ok, width: 10.5 },
    { ...ok, height: 961 },
    { ...ok, height: '270' },
    { ...ok, videoSec: -1 },
    { ...ok, videoSec: null },
    { ...ok, type: 'videoTime' },
    null,
  ]) {
    assert.equal(parseFrame(bad), null, JSON.stringify(bad).slice(0, 80));
  }
});

test('session id: only the current session passes', () => {
  assert.equal(isCurrentSession('s2', 's2'), true);
  assert.equal(isCurrentSession('s1', 's2'), false, 'a late event from the previous session');
  assert.equal(isCurrentSession('s1', null), false, 'no session now');
  assert.equal(isCurrentSession(undefined, 's2'), false);
  assert.equal(isCurrentSession('', ''), false);
  assert.equal(isCurrentSession(42, 's2'), false);
});
