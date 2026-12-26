import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_SESSION, type Session } from '../src/messages.js';
import { LIVE_ELSEWHERE, panelView, parseSession, remainingText } from '../src/panel-view.js';

const s = (patch: Partial<Session>): Session => ({ ...IDLE_SESSION, ...patch });

test('no session: Off, Start on the active tab', () => {
  assert.deepEqual(panelView(s({}), 5), { status: 'Off', remaining: null, action: 'start', enabled: true });
  assert.equal(panelView(s({}), null).enabled, false, 'no active tab: nothing to start on');
});

test('starting and live on this tab', () => {
  assert.equal(panelView(s({ state: 'starting', tabId: 5 }), 5).status, 'Starting…');
  const live = panelView(
    s({ state: 'live', tabId: 5, sourceLang: 'auto', targetLang: 'ta-IN', detected: 'en-IN', remainingSeconds: 600 }),
    5,
  );
  assert.deepEqual(live, {
    status: 'Live · English (detected) → Tamil',
    remaining: '10 free minutes left',
    action: 'stop',
    enabled: true,
  });
  assert.equal(panelView(s({ state: 'live', tabId: 5, sourceLang: 'hi-IN', targetLang: 'ta-IN' }), 5).status, 'Live · Hindi → Tamil');
  assert.equal(panelView(s({ state: 'live', tabId: 5, targetLang: 'ta-IN' }), 5).status, 'Live · Auto-detect → Tamil');
});

test('live on another tab: says so, Stop available', () => {
  const v = panelView(s({ state: 'live', tabId: 9, remainingSeconds: 30 }), 5);
  assert.equal(v.status, LIVE_ELSEWHERE);
  assert.equal(v.status, 'Live on another tab');
  assert.equal(v.action, 'stop');
  assert.equal(v.enabled, true);
  assert.equal(v.remaining, 'Less than a minute left');
  assert.equal(panelView(s({ state: 'live', tabId: 9 }), null).action, 'stop', 'even without an active tab');
});

test('errors on this tab show their message; an error elsewhere is Off here', () => {
  assert.equal(
    panelView(s({ state: 'error', tabId: 5, code: 'not_invoked' }), 5).status,
    "Click the Samjhao icon in the toolbar (or press Alt+Shift+S) on the video's tab to start.",
  );
  assert.equal(panelView(s({ state: 'error', tabId: 5, code: 'cant_run' }), 5).status, "Samjhao can't run on this page.");
  assert.equal(panelView(s({ state: 'error', tabId: 5, code: 'relay_no_answer' }), 5).status, 'Relay did not answer');
  assert.equal(panelView(s({ state: 'error', tabId: 5, code: 'quota' }), 5).status, 'Free minutes used up');
  const err = panelView(s({ state: 'error', tabId: 5, code: 'quota', remainingSeconds: 0 }), 5);
  assert.equal(err.action, 'start');
  assert.equal(err.remaining, null);
  assert.equal(panelView(s({ state: 'error', tabId: 9, code: 'quota' }), 5).status, 'Off');
});

test('a failed start on this tab while another tab is live shows why', () => {
  const v = panelView(s({ state: 'live', tabId: 9, notice: { tabId: 5, code: 'not_invoked' } }), 5);
  assert.match(v.status, /^Click the Samjhao icon/);
  assert.equal(v.action, 'stop');
  // on the live tab itself the notice does not apply
  assert.equal(panelView(s({ state: 'live', tabId: 9, notice: { tabId: 5, code: 'not_invoked' } }), 9).status, 'Live · Auto-detect → Hindi');
});

test('voice requested but not available for the language: says so', () => {
  const status = (patch: Partial<Session>): string =>
    panelView(s({ state: 'live', tabId: 5, targetLang: 'ur-IN', ...patch }), 5).status;
  assert.equal(
    status({ voiceRequested: true, voice: false }),
    "Voice isn't available for Urdu; showing subtitles.",
  );
  assert.equal(status({ voiceRequested: true, voice: true }), 'Live · Auto-detect → Urdu');
  assert.equal(status({ voiceRequested: true, voice: null }), 'Live · Auto-detect → Urdu', 'not answered yet');
  assert.equal(status({ voiceRequested: false, voice: false }), 'Live · Auto-detect → Urdu', 'voice was not asked for');
});

test('remaining minutes', () => {
  assert.equal(remainingText(60), '1 free minute left');
  assert.equal(remainingText(179), '2 free minutes left');
  assert.equal(remainingText(59), 'Less than a minute left');
  assert.equal(remainingText(-5), 'Less than a minute left');
});

test('parseSession: malformed stored values become idle defaults', () => {
  assert.deepEqual(parseSession(undefined), IDLE_SESSION);
  assert.deepEqual(parseSession('x'), IDLE_SESSION);
  assert.deepEqual(parseSession({ state: 'weird', tabId: 'a', remainingSeconds: Number.NaN, notice: { tabId: 1 } }), IDLE_SESSION);
  const full = s({ state: 'live', tabId: 3, code: null, detected: 'en-IN', remainingSeconds: 12, notice: { tabId: 4, code: 'x' } });
  assert.deepEqual(parseSession({ ...full, origin: 'https://a', sessionId: 'secret' }), full, 'extra stored fields are not passed on');
  const voiced = s({ state: 'live', tabId: 3, voiceRequested: true, voice: false });
  assert.deepEqual(parseSession({ ...voiced }), voiced);
  assert.deepEqual(parseSession({ voiceRequested: 'yes', voice: 'no' }), IDLE_SESSION);
});
