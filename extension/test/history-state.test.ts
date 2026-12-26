import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_HISTORY_STATE,
  MAX_NEW_RECORDS,
  MAX_PENDING,
  NEW_RECORD_WINDOW_MS,
  addPending,
  addSample,
  mayCreateRecord,
  nextPage,
  noteCreated,
  pageChanged,
  parseHistoryState,
  reportedPage,
  sampleAt,
  sentenceStamp,
  storesHistory,
  takePending,
  type HistoryState,
  type TimeSample,
} from '../src/history-state.js';
import type { VideoInfo } from '../src/history.js';

const YT = 'https://www.youtube.com/watch?v=abcdefghijk';

// ---- round 2, D1: key and title from the tab (R1, confirmed) ----

test('R1: after pushState the tab link names the video, not the stale sender link', () => {
  const sender = {
    url: 'https://www.youtube.com/', // the page the content script loaded on
    tab: { id: 7, url: YT, title: 'A talk - YouTube', incognito: false },
  };
  const link = reportedPage(sender);
  assert.deepEqual(link, { url: YT, title: 'A talk - YouTube' });
  const page = nextPage(null, link?.url, link?.title, 600, false);
  assert.equal(page?.key, 'youtube:abcdefghijk');
  // two videos opened from the home page get two keys
  const second = reportedPage({ ...sender, tab: { ...sender.tab, url: 'https://www.youtube.com/watch?v=zyxwvutsrqp', title: 'B' } });
  assert.equal(nextPage(page, second?.url, second?.title, null, false)?.key, 'youtube:zyxwvutsrqp');
  // without the tab's link (not visible), the sender's link is used, and no title
  assert.deepEqual(reportedPage({ url: YT, tab: { id: 7 } }), { url: YT, title: undefined });
});

test('D4: an incognito tab reports no page, and a session stores history only on a known normal tab', () => {
  assert.equal(reportedPage({ url: YT, tab: { id: 7, url: YT, title: 'T', incognito: true } }), null);
  assert.equal(storesHistory({ incognito: false }), true);
  assert.equal(storesHistory({ incognito: true }), false);
  assert.equal(storesHistory(null), false, 'tab unknown: nothing stored');
  assert.equal(storesHistory({}), false);
});

// ---- round 2, D5: sentence time from a short time history (R5) ----

const A = nextPage(null, YT, 'A', 600, false) as VideoInfo;
const B = nextPage(null, 'https://www.youtube.com/watch?v=zyxwvutsrqp', 'B', 300, false) as VideoInfo;

/** A state after reports once a second from `from` (wall ms) at video time `sec0`, all for `key`. */
function reports(from: number, n: number, sec0: number, key: string, extra: Partial<TimeSample> = {}): TimeSample[] {
  let samples: TimeSample[] = [];
  for (let i = 0; i < n; i++) samples = addSample(samples, { at: from + i * 1_000, sec: sec0 + i, key, ...extra });
  return samples;
}

const state = (patch: Partial<HistoryState>): HistoryState => ({ ...EMPTY_HISTORY_STATE, sessionId: 's', incognito: false, page: A, ...patch });

test('the sentence is stamped with the video time when it was cut, translateMs before it arrived', () => {
  const samples = reports(10_000, 10, 100, A.key); // 100 s at 10.0 s wall ... 109 s at 19.0 s wall
  const h = state({ samples, time: { sec: 109, durationSec: 600, paused: false, at: 19_000 } });
  // the final arrives at 19.5 s after 1.6 s of translation: cut at 17.9 s, the 17.0 s report (107 s)
  assert.deepEqual(sentenceStamp(h, 19_500, 1_600), { page: A, endSec: 107 });
  assert.deepEqual(sentenceStamp(h, 19_500, 0), { page: A, endSec: 109 });
});

test('a seek between the cut and the final does not move the sentence', () => {
  let samples = reports(10_000, 5, 100, A.key); // ... 104 s at 14.0 s
  samples = addSample(samples, { at: 14_800, sec: 500, key: A.key }); // the user seeks to 500 s
  const h = state({ samples, time: { sec: 500, durationSec: 600, paused: false, at: 14_800 } });
  // cut at 14.5 s (final at 15.0 s, 0.5 s translation): before the seek
  assert.equal(sentenceStamp(h, 15_000, 500)?.endSec, 104);
  // before round 2 the sentence would have been stamped 500 s
  assert.equal(sentenceStamp(h, 15_000, 0)?.endSec, 500);
});

test('a change of video between the cut and the final stores the sentence under the earlier video', () => {
  let samples = reports(10_000, 5, 100, A.key);
  samples = addSample(samples, { at: 14_500, sec: 0, key: B.key });
  const h = state({ page: B, prevPage: A, samples, time: { sec: 0, durationSec: 300, paused: false, at: 14_500 } });
  assert.deepEqual(sentenceStamp(h, 15_000, 1_000), { page: A, endSec: 104 }, 'cut at 14.0 s: video A');
  assert.deepEqual(sentenceStamp(h, 15_000, 200), { page: B, endSec: 0 }, 'cut at 14.8 s: video B');
  // the video of that moment is no longer known: not stored under the wrong one
  assert.equal(sentenceStamp({ ...h, prevPage: null }, 15_000, 1_000), null);
});

test('the playback rate is carried to the start; without a sample the latest report is used as before', () => {
  const h = state({ samples: reports(10_000, 3, 50, A.key, { rate: 2 }) });
  assert.deepEqual(sentenceStamp(h, 12_100, 0), { page: A, endSec: 52, rate: 2 });
  const none = state({ time: { sec: 70, durationSec: 600, paused: false, at: 12_000 } });
  assert.deepEqual(sentenceStamp(none, 12_500, 300), { page: A, endSec: 70 });
  assert.deepEqual(sentenceStamp(state({}), 12_500, 300), { page: A, endSec: null });
  // a sample older than 5 s before the cut is not used
  assert.deepEqual(sentenceStamp(state({ samples: reports(1_000, 1, 9, A.key) }), 12_500, 0), { page: A, endSec: null });
  assert.equal(sentenceStamp(state({ page: null }), 12_500, 0), null);
});

test('samples are kept for a minute', () => {
  const samples = reports(0, 90, 0, A.key);
  assert.equal(samples.length, 61);
  assert.equal(samples[0]?.at, 29_000);
  assert.equal(sampleAt(samples, 50_500)?.sec, 50);
  assert.equal(sampleAt(samples, 28_000), null, 'nothing at or before');
});

// ---- round 2, D6: advertisements ----

test('nothing is stamped while an advertisement plays; the video after it is', () => {
  let samples = reports(10_000, 5, 0, A.key, { ad: true }); // a five-second ad
  samples = addSample(samples, { at: 15_000, sec: 0, key: A.key });
  samples = addSample(samples, { at: 16_000, sec: 1, key: A.key });
  const h = state({ samples, time: { sec: 1, durationSec: 600, paused: false, at: 16_000 } });
  assert.equal(sentenceStamp(h, 15_000, 1_000), null, 'spoken in the ad, arriving after it');
  assert.equal(sentenceStamp(h, 16_200, 0)?.endSec, 1, 'ad off');
  const adNow = state({ time: { sec: 3, durationSec: 15, paused: false, at: 12_000, ad: true } });
  assert.equal(sentenceStamp(adNow, 12_500, 0), null, 'without samples, the latest report says ad');
  const parsed = parseHistoryState({ ...h, samples: [{ at: 1, sec: 2, key: 'k', ad: true, rate: 99 }] });
  assert.deepEqual(parsed.samples, [{ at: 1, sec: 2, key: 'k', ad: true }], 'checked when read back');
});

test('new records: at most five a minute', () => {
  let created: number[] = [];
  for (let i = 0; i < MAX_NEW_RECORDS; i++) {
    assert.equal(mayCreateRecord(created, 1_000 + i), true);
    created = noteCreated(created, 1_000 + i);
  }
  assert.equal(mayCreateRecord(created, 30_000), false);
  assert.equal(mayCreateRecord(created, 999 + NEW_RECORD_WINDOW_MS), false, 'all five still within the minute');
  assert.equal(mayCreateRecord(created, 1_000 + NEW_RECORD_WINDOW_MS), true, 'the first has left the minute');
  assert.equal(mayCreateRecord(created, 1_004 + NEW_RECORD_WINDOW_MS), true);
  assert.equal(mayCreateRecord(created, 0), false, 'a clock set back still counts them');
  assert.equal(parseHistoryState({ created: [1, 2, 3, 4, 5, 6, 'x'] }).created.length, MAX_NEW_RECORDS);
  assert.equal(parseHistoryState({}).incognito, true, 'only an explicit false lets a session store');
});

test('nextPage: the same video keeps its info, another starts afresh, a bad link keeps the previous', () => {
  const first = nextPage(null, `${YT}&t=5`, ' A  talk ', 600.4, false);
  assert.deepEqual(first, { key: 'youtube:abcdefghijk', url: `${YT}&t=5`, site: 'www.youtube.com', title: 'A talk', durationSec: 600, framesUnavailable: false });
  const same = nextPage(first, `${YT}&t=99`, 'Other title', null, true);
  assert.equal(same?.url, `${YT}&t=5`, 'url as first seen');
  assert.equal(same?.title, 'Other title', 'the latest title wins (a single-page site updates it after the link)');
  assert.equal(nextPage(same, YT, undefined, null, false)?.title, 'Other title', 'no title keeps the known one');
  assert.equal(same?.durationSec, 600, 'unknown duration keeps the known one');
  assert.equal(same?.framesUnavailable, true);
  const other = nextPage(same, 'https://youtu.be/zyxwvutsrqp', undefined, null, false);
  assert.equal(other?.key, 'youtube:zyxwvutsrqp');
  assert.equal(other?.title, '');
  assert.equal(other?.framesUnavailable, false);
  assert.equal(nextPage(first, 'chrome://newtab', 't', 1, false), first);
  assert.equal(nextPage(null, undefined, 't', 1, false), null);
});

test('pageChanged: only key, duration, frames flag or title', () => {
  const a = nextPage(null, YT, 'T', 600, false);
  assert.equal(pageChanged(a, nextPage(a, YT, 'T', 600.2, false)), false, 'a wobble under a second');
  assert.equal(pageChanged(a, nextPage(a, YT, 'T', 700, false)), true);
  assert.equal(pageChanged(a, nextPage(a, YT, 'T', null, true)), true);
  assert.equal(pageChanged(nextPage(null, YT, '', null, false), nextPage(nextPage(null, YT, '', null, false), YT, 'Now known', null, false)), true);
  assert.equal(pageChanged(null, a), true);
  assert.equal(pageChanged(null, null), false);
});

test('pending sentences: replaced by id, capped, taken once', () => {
  let list = addPending([], { id: 1, key: 'k', seq: 0, endSec: 10 });
  list = addPending(list, { id: 1, key: 'k', seq: 5, endSec: 12 });
  assert.equal(list.length, 1);
  for (let i = 2; i < 100; i++) list = addPending(list, { id: i, key: 'k', seq: i, endSec: i });
  assert.equal(list.length, MAX_PENDING);
  const [p, rest] = takePending(list, 99);
  assert.equal(p?.seq, 99);
  assert.equal(rest.length, MAX_PENDING - 1);
  assert.deepEqual(takePending(rest, 99), [null, rest]);
});

test('the stored state is checked: anything malformed falls back', () => {
  assert.deepEqual(parseHistoryState(undefined), EMPTY_HISTORY_STATE);
  const good = {
    sessionId: 's1',
    page: { key: 'youtube:abcdefghijk', url: YT, site: 'x', title: 'T', durationSec: 60, framesUnavailable: false },
    time: { sec: 12, durationSec: 60, paused: false, at: 5 },
    lastFrameAt: 3,
    pending: [{ id: 1, key: 'k', seq: 2, endSec: 3 }, { id: 'x' }],
  };
  const s = parseHistoryState(good);
  assert.equal(s.sessionId, 's1');
  assert.equal(s.page?.key, 'youtube:abcdefghijk');
  assert.equal(s.page?.site, 'www.youtube.com', 'derived from the link again');
  assert.deepEqual(s.time, good.time);
  assert.deepEqual(s.pending, [{ id: 1, key: 'k', seq: 2, endSec: 3 }]);
  assert.equal(parseHistoryState({ ...good, page: { ...good.page, key: 'youtube:other' } }).page, null, 'key must match the link');
  assert.equal(parseHistoryState({ ...good, page: { ...good.page, url: 'javascript:alert(1)' } }).page, null);
  assert.equal(parseHistoryState({ ...good, time: { sec: 'x' } }).time, null);
});
