import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptMessage, isCurrentSession, senderKind, type SenderInfo } from '../src/guard.js';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const BASE = `chrome-extension://${ID}/`;
const TAB = { id: 7 };

const content: SenderInfo = { id: ID, tab: TAB, frameId: 0, url: 'https://www.youtube.com/watch?v=x', documentLifecycle: 'active' };
const sidePanel: SenderInfo = { id: ID, url: `${BASE}sidepanel.html` };
const offscreen: SenderInfo = { id: ID, url: `${BASE}offscreen.html` };

const ALL = ['start', 'stop', 'clearTranscript', 'getState', 'openSidePanel', 'offscreenStatus', 'offscreenRelay', 'offscreenTiming', 'setVolume', 'setLanguages', 'nonsense'];
const accepted = (sender: SenderInfo): string[] => ALL.filter((t) => acceptMessage(t, sender, ID));

test('a content script may only ask for the state and open the side view', () => {
  assert.equal(senderKind(content, ID), 'content');
  assert.deepEqual(accepted(content), ['getState', 'openSidePanel']);
});

test('the side view may start, stop and clear the transcript, and nothing else', () => {
  assert.equal(senderKind(sidePanel, ID), 'page');
  assert.deepEqual(accepted(sidePanel), ['start', 'stop', 'clearTranscript']);
});

test('offscreen events only from the offscreen document', () => {
  assert.equal(senderKind(offscreen, ID), 'offscreen');
  assert.deepEqual(accepted(offscreen), ['offscreenStatus', 'offscreenRelay', 'offscreenTiming']);
  assert.deepEqual(accepted({ ...offscreen, url: `${BASE}offscreen.html?x=1` }), ['offscreenStatus', 'offscreenRelay', 'offscreenTiming']);
});

test('a tab sender can never send page or offscreen messages, whatever its URL says', () => {
  for (const url of [`${BASE}sidepanel.html`, `${BASE}offscreen.html`, 'https://evil.example/']) {
    const s = { ...content, url };
    for (const t of ['start', 'stop', 'clearTranscript', 'offscreenStatus', 'offscreenRelay', 'offscreenTiming']) assert.equal(acceptMessage(t, s, ID), false, `${t} ${url}`);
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

test('session id: only the current session passes', () => {
  assert.equal(isCurrentSession('s2', 's2'), true);
  assert.equal(isCurrentSession('s1', 's2'), false, 'a late event from the previous session');
  assert.equal(isCurrentSession('s1', null), false, 'no session now');
  assert.equal(isCurrentSession(undefined, 's2'), false);
  assert.equal(isCurrentSession('', ''), false);
  assert.equal(isCurrentSession(42, 's2'), false);
});
