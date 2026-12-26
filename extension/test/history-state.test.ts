import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_HISTORY_STATE,
  MAX_PENDING,
  addPending,
  nextPage,
  pageChanged,
  parseHistoryState,
  takePending,
} from '../src/history-state.js';

const YT = 'https://www.youtube.com/watch?v=abcdefghijk';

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
