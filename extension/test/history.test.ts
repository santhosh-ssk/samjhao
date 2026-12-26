import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HistoryStore,
  MAX_FRAMES,
  MAX_HELD_FRAMES,
  MAX_SENTENCES,
  MAX_VIDEOS,
  applyAll,
  cutTime,
  exportDoc,
  exportName,
  formatTime,
  historyText,
  isDuplicate,
  startFromHeard,
  timeline,
  type NewSentence,
  type VideoInfo,
  type WriteOp,
} from '../src/history.js';
import { coverageLine, coveredSeconds, historyReader, mergeCoverage } from '../src/history-read.js';
import { MAX_NEW_RECORDS, mayCreateRecord, noteCreated } from '../src/history-state.js';
import { MemoryBackend } from './fake-history.js';

const info = (key = 'youtube:abcdefghijk', extra: Partial<VideoInfo> = {}): VideoInfo => ({
  key,
  url: `https://www.youtube.com/watch?v=${key.slice(8)}`,
  site: 'www.youtube.com',
  title: 'A talk',
  durationSec: 1120,
  framesUnavailable: false,
  ...extra,
});

const sentence = (videoSec: number | null, source: string, extra: Partial<NewSentence> = {}): NewSentence => ({
  videoSec,
  videoEndSec: videoSec === null ? null : videoSec + 2,
  wallTime: 1_000,
  sourceLang: 'en-IN',
  source,
  targetLang: 'hi-IN',
  translated: `hi:${source}`,
  ...extra,
});

const frame = (videoSec: number) => ({ videoSec, wallTime: 1, width: 480, height: 270, blob: new Blob(['jpeg']) });

function setup(start = 1_000) {
  let now = start;
  const db = new MemoryBackend();
  const store = new HistoryStore(db, () => now);
  return { db, store, reader: historyReader(db), tick: (ms: number) => (now += ms) };
}

// ---- D3 duplicates ----

test('isDuplicate: same source text within 2 s of start (or of cut time)', () => {
  const a = { source: 'Hello there.', targetLang: 'hi-IN', videoSec: 10, videoEndSec: 12 };
  assert.equal(isDuplicate(a, { ...a, source: 'Hello there.', videoSec: 11.5, videoEndSec: 20 }), true);
  assert.equal(isDuplicate(a, { ...a, source: ' Hello there. ', videoSec: 12, videoEndSec: 30 }), true, '2 s exactly, spaces trimmed');
  assert.equal(isDuplicate(a, { ...a, source: 'Hello there.', videoSec: 12.5, videoEndSec: 30 }), false);
  assert.equal(isDuplicate(a, { ...a, source: 'Hello there!', videoSec: 10, videoEndSec: 12 }), false, 'other text');
  assert.equal(isDuplicate(a, { ...a, source: 'Hello there.', videoSec: 30, videoEndSec: 13 }), true, 'cut times close');
  assert.equal(isDuplicate({ ...a, videoSec: null, videoEndSec: null }, { ...a, videoSec: null, videoEndSec: null }), false, 'no video time: never a duplicate');
  assert.equal(isDuplicate(a, { ...a, targetLang: 'ta-IN' }), false, 'another target language is not a duplicate (D2)');
});

// ---- round 2, D2: duplicates per target language (R2, confirmed) ----

test('R2: an untranslated row, then Hindi, then Tamil gives two translated rows and Tamil coverage', async () => {
  const { store, reader } = setup();
  assert.equal(await store.addSentence(info(), sentence(10, 'One.', { translated: null })), 0);
  assert.equal(await store.addSentence(info(), sentence(10.5, 'One.')), 0, 'the Hindi translation replaces the untranslated row');
  assert.equal(await store.addSentence(info(), sentence(11, 'One.', { targetLang: 'ta-IN', translated: 'ta:One.' })), 1, 'Tamil is kept beside Hindi');
  const rows = await reader.getSentences(info().key);
  assert.deepEqual(rows.map((r) => [r.targetLang, r.translated]), [['hi-IN', 'hi:One.'], ['ta-IN', 'ta:One.']]);
  assert.equal((await reader.getVideo(info().key))?.sentences, 2);
  assert.deepEqual((await reader.getVideo(info().key))?.targets, ['hi-IN', 'ta-IN']);
  assert.ok((await reader.coverage(info().key, 'ta-IN')).length > 0, 'Tamil coverage above zero');
  // the same sentence again, translated or not, is a duplicate in both languages
  assert.equal(await store.addSentence(info(), sentence(10, 'One.')), null);
  assert.equal(await store.addSentence(info(), sentence(10, 'One.', { targetLang: 'ta-IN', translated: null })), null);
  assert.equal((await reader.getVideo(info().key))?.sentences, 2);
});

test('coverage counts only translated rows of the asked language', async () => {
  const { store, reader } = setup();
  await store.addSentence(info(), sentence(10, 'A.', { targetLang: 'ta-IN', translated: null }));
  assert.deepEqual(await reader.coverage(info().key, 'ta-IN'), []);
  await store.addSentence(info(), sentence(10, 'A.'));
  assert.deepEqual(await reader.coverage(info().key, 'ta-IN'), [], 'a Hindi row does not cover Tamil');
  assert.deepEqual(await reader.coverage(info().key, 'hi-IN'), [[10, 12]]);
});

test('setStart keeps the translated row when two rows of one language meet', async () => {
  const { store, reader } = setup();
  await store.addSentence(info(), sentence(10, 'One.', { translated: null, videoEndSec: 13 }));
  const seq = await store.addSentence(info(), sentence(16, 'One.', { videoEndSec: 16 }));
  assert.equal(seq, 1);
  assert.equal(await store.setStart(info().key, 1, 10.5), 'set', 'the translated row stays, the untranslated one goes');
  assert.deepEqual((await reader.getSentences(info().key)).map((r) => [r.seq, r.translated]), [[1, 'hi:One.']]);
  assert.equal((await reader.getVideo(info().key))?.sentences, 1);
});

test('starting the same video again adds to its record; re-watching a part does not duplicate it', async () => {
  const { db, store, reader } = setup();
  assert.equal(await store.addSentence(info(), sentence(10, 'One.')), 0);
  assert.equal(await store.addSentence(info(), sentence(20, 'Two.')), 1);
  // a second session over the same part, then further on
  assert.equal(await store.addSentence(info(), sentence(11, 'One.')), null);
  assert.equal(await store.addSentence(info(), sentence(40, 'One.')), 2, 'the same words much later are a new sentence');
  assert.equal(await store.addSentence(info(), sentence(30, 'Three.', { targetLang: 'ta-IN', translated: 'ta' })), 3);
  const v = await reader.getVideo(info().key);
  assert.equal(v?.sentences, 4);
  assert.deepEqual(v?.targets, ['hi-IN', 'ta-IN']);
  assert.deepEqual((await reader.getSentences(info().key)).map((s) => s.source), ['One.', 'Two.', 'Three.', 'One.']);
  assert.equal(db.sentenceRows.size, 4);
});

test('setStart corrects the start, and removes a row that turns out to be a duplicate', async () => {
  const { store, reader } = setup();
  await store.addSentence(info(), sentence(10, 'One.', { videoEndSec: 13 }));
  const seq = await store.addSentence(info(), sentence(16, 'One.', { videoEndSec: 16 }));
  assert.equal(seq, 1, 'not a duplicate yet: 6 s from the start, 3 s from the cut');
  assert.equal(await store.setStart(info().key, 1, startFromHeard(16, 5_200)), 'removed');
  assert.equal((await reader.getVideo(info().key))?.sentences, 1);
  const seq2 = await store.addSentence(info(), sentence(30, 'Two.', { videoEndSec: 30 }));
  assert.equal(await store.setStart(info().key, seq2 as number, 27.5), 'set');
  assert.equal((await reader.getSentences(info().key, 27, 28))[0]?.videoSec, 27.5);
  assert.equal(await store.setStart(info().key, 99, 1), 'missing');
});

test('sentences of a page without a usable video have no time and are kept in order', async () => {
  const { store, reader } = setup();
  await store.addSentence(info(), sentence(null, 'A.'));
  await store.addSentence(info(), sentence(null, 'A.'));
  await store.addSentence(info(), sentence(5, 'B.'));
  assert.deepEqual((await reader.getSentences(info().key)).map((s) => [s.videoSec, s.source]), [[5, 'B.'], [null, 'A.'], [null, 'A.']]);
  assert.deepEqual(await reader.getSentences(info().key, 0, 100), [(await reader.getSentences(info().key))[0]], 'a range only matches timed rows');
});

// ---- D5 time stamping ----

test('cutTime: the latest report, or null when there is none or it is stale', () => {
  const t = { sec: 125.4, durationSec: 600, paused: false, at: 10_000 };
  assert.equal(cutTime(t, 10_500), 125.4);
  assert.equal(cutTime(t, 15_000), 125.4);
  assert.equal(cutTime(t, 15_001), null, 'older than 5 s: no usable video');
  assert.equal(cutTime(null, 10_000), null);
  assert.equal(cutTime(t, 1_000), null, 'from the future: clock changed');
});

test('startFromHeard subtracts the listening wait, never below 0', () => {
  assert.equal(startFromHeard(125.4, 3_200), 122.2);
  assert.equal(startFromHeard(1, 3_000), 0);
  assert.equal(startFromHeard(null, 3_000), null);
  assert.equal(startFromHeard(50, Number.NaN), 50);
  assert.equal(startFromHeard(50, -1), 50);
  // round 2 (D5): the listening wait at the playback rate
  assert.equal(startFromHeard(100, 4_000, 2), 92);
  assert.equal(startFromHeard(100, 4_000, 0.5), 98);
  assert.equal(startFromHeard(100, 4_000, Number.NaN), 96, 'a bad rate counts as 1');
});

// ---- D7 limits and clean-up ----

test('a 51st video evicts the one seen least recently, with its sentences and frames', async () => {
  const { db, store, reader, tick } = setup();
  for (let i = 0; i < MAX_VIDEOS; i++) {
    tick(1_000);
    await store.addSentence(info(`site:${i}`), sentence(1, `s${i}`));
  }
  await store.addFrame(info('site:0'), frame(1));
  tick(1_000);
  // site:0 was touched last by the frame; site:1 is now the oldest
  await store.addSentence(info('site:new'), sentence(1, 'new'));
  const keys = (await reader.listVideos()).map((v) => v.key);
  assert.equal(keys.length, MAX_VIDEOS);
  assert.equal(keys[0], 'site:new', 'newest first');
  assert.ok(!keys.includes('site:1'));
  assert.ok(keys.includes('site:0'));
  assert.equal([...db.sentenceRows.values()].filter((r) => r.videoKey === 'site:1').length, 0);
});

test('deleting a video removes all three stores in one write; delete all empties everything', async () => {
  const { db, store, reader } = setup();
  await store.addSentence(info('a:1'), sentence(1, 'x'));
  await store.addFrame(info('a:1'), frame(1));
  await store.addSentence(info('b:2'), sentence(1, 'y'));
  const before = db.writes;
  await store.deleteVideo('a:1');
  assert.equal(db.writes, before + 1);
  assert.equal(await reader.getVideo('a:1'), null);
  assert.deepEqual(await reader.getSentences('a:1'), []);
  assert.deepEqual(await reader.getFrames('a:1'), []);
  assert.equal(db.sentenceRows.size, 1);
  await store.deleteAll();
  assert.equal(db.videos.size + db.sentenceRows.size + db.frameRows.size, 0);
});

test('a failed write leaves nothing half-written', async () => {
  const { db, store } = setup();
  await store.addSentence(info(), sentence(1, 'x'));
  db.failNext = true;
  await assert.rejects(store.addSentence(info(), sentence(10, 'y')));
  assert.equal(db.sentenceRows.size, 1);
  assert.equal(db.videos.get(info().key)?.sentences, 1);
  assert.equal(await store.addSentence(info(), sentence(10, 'y')), 1, 'the queue goes on after a failure');
});

test('at most 5,000 sentences per video: the oldest are dropped', async () => {
  const { db, store } = setup();
  const rows = Array.from({ length: MAX_SENTENCES }, (_, i) => ({ ...sentence(i * 3, `s${i}`), videoKey: info().key, seq: i }));
  await db.write([
    { op: 'putVideo', video: { key: info().key, url: '', title: '', site: '', firstSeen: 0, lastSeen: 0, durationSec: null, targets: ['hi-IN'], sentences: rows.length, frames: 0, framesUnavailable: false, nextSeq: rows.length } },
    ...rows.map((row) => ({ op: 'putSentence' as const, row })),
  ]);
  assert.equal(await store.addSentence(info(), sentence(99_999, 'last')), MAX_SENTENCES);
  assert.equal(db.sentenceRows.size, MAX_SENTENCES);
  assert.equal(db.videos.get(info().key)?.sentences, MAX_SENTENCES);
  const left = await db.sentences(info().key);
  assert.equal(left[0]?.source, 's1', 's0 dropped');
  assert.equal(left.at(-1)?.source, 'last');
});

test('frames: at most 300 per video, then none; framesUnavailable is recorded', async () => {
  const { db, store, reader } = setup();
  // round 2 (D3): a frame never creates the record; the first sentence does
  await store.addSentence(info(), sentence(1, 'x'));
  for (let i = 0; i < MAX_FRAMES; i++) assert.equal(await store.addFrame(info(), frame(i * 5)), true);
  assert.equal(await store.addFrame(info(), frame(9_999)), false);
  assert.equal(db.frameRows.size, MAX_FRAMES);
  assert.equal((await reader.getVideo(info().key))?.frames, MAX_FRAMES);
  await store.updateVideo(info(undefined, { framesUnavailable: true, durationSec: null }));
  const v = await reader.getVideo(info().key);
  assert.equal(v?.framesUnavailable, true);
  assert.equal(v?.durationSec, 1120, 'an unknown duration keeps the known one');
  // a record created with the previous video's title (single-page site) is corrected by a later title
  await store.updateVideo(info(undefined, { title: 'The right title' }));
  assert.equal((await reader.getVideo(info().key))?.title, 'The right title');
  await store.updateVideo(info(undefined, { title: '' }));
  assert.equal((await reader.getVideo(info().key))?.title, 'The right title', 'an empty title keeps the known one');
  await store.updateVideo(info('never:seen'));
  assert.equal(await reader.getVideo('never:seen'), null, 'updateVideo never creates a record');
});

test('a new record takes title (cut to 200), site, duration and framesUnavailable from the first write', async () => {
  const { reader, store } = setup(5_000);
  await store.addSentence(info(undefined, { title: `  ${'t'.repeat(300)}\n`, framesUnavailable: true }), sentence(1, 'x'));
  const v = await reader.getVideo(info().key);
  assert.equal(v?.title.length, 200);
  assert.equal(v?.framesUnavailable, true);
  assert.equal(v?.firstSeen, 5_000);
  assert.equal(v?.durationSec, 1120);
});

// ---- round 2, D3: records only from sentences; at most 5 new records a minute (R3) ----

test('frames never create a record: held in memory (10 at most, newest kept) and written with the first sentence', async () => {
  const { db, store, reader } = setup();
  for (let i = 0; i < 12; i++) assert.equal(await store.addFrame(info(), frame(i * 5)), false);
  assert.equal(db.videos.size + db.frameRows.size, 0, 'nothing written');
  assert.equal(store.heldFrames, MAX_HELD_FRAMES);
  await store.updateVideo(info());
  assert.equal(db.videos.size, 0, 'a video time never creates one either');
  assert.equal(await store.addSentence(info(), sentence(3, 'First.')), 0);
  const frames = await reader.getFrames(info().key);
  assert.deepEqual(frames.map((f) => f.videoSec), [10, 15, 20, 25, 30, 35, 40, 45, 50, 55], 'the two oldest were dropped');
  const v = await reader.getVideo(info().key);
  assert.equal(v?.frames, 10);
  assert.equal(v?.nextSeq, 11, 'sentence 0, frames 1-10');
  assert.equal(store.heldFrames, 0);
});

test('held frames of a video whose sentence never comes are dropped', async () => {
  const { db, store } = setup();
  await store.addFrame(info('a:1'), frame(1));
  await store.addFrame(info('b:2'), frame(1));
  await store.addSentence(info('b:2'), sentence(1, 'x'));
  assert.equal(db.frameRows.size, 1, 'only b:2 frame');
  assert.equal(store.heldFrames, 1);
  store.dropHeld();
  await store.addSentence(info('a:1'), sentence(1, 'y'));
  assert.equal(db.frameRows.size, 1, 'a:1 frame was dropped');
});

test('R3: a page changing link and picture every few seconds leaves the 50 stored videos in place', async () => {
  const { db, store, reader, tick } = setup();
  for (let i = 0; i < MAX_VIDEOS; i++) {
    tick(1_000);
    await store.addSentence(info(`old:${i}`), sentence(1, `s${i}`));
  }
  const before = (await reader.listVideos()).map((v) => v.key).sort();
  // a new link and a new picture every two seconds for ten minutes, with video times
  for (let i = 0; i < 300; i++) {
    tick(2_000);
    await store.addFrame(info(`evil:${i}`), frame(i));
    await store.updateVideo(info(`evil:${i}`));
  }
  assert.deepEqual((await reader.listVideos()).map((v) => v.key).sort(), before, 'no record created, none evicted');
  assert.equal(db.frameRows.size, 0);
  // with speech too: at most five new records in a minute
  let created: number[] = [];
  const now = (): number => 2_000_000;
  for (let i = 0; i < 20; i++) {
    let ok = false;
    await store.addSentence(info(`talk:${i}`), sentence(1, `t${i}`), {
      mayCreate: () => (ok = mayCreateRecord(created, now())),
    });
    if (ok) created = noteCreated(created, now());
  }
  const keys = (await reader.listVideos()).map((v) => v.key);
  assert.equal(keys.filter((k) => k.startsWith('talk:')).length, MAX_NEW_RECORDS);
  assert.equal(keys.filter((k) => k.startsWith('old:')).length, MAX_VIDEOS - MAX_NEW_RECORDS);
  assert.equal(mayCreateRecord(created, now() + 59_999), false, 'still within the minute');
  assert.equal(mayCreateRecord(created, now() + 60_000), true, 'the minute has passed');
  // an existing record takes further sentences whatever the limit
  assert.equal(await store.addSentence(info('talk:0'), sentence(30, 'more'), { mayCreate: () => false }), 1);
});

// ---- round 2, D7: frame duplicates ----

test('a frame within 2 s of a stored frame of the same video is not stored again', async () => {
  const { db, store } = setup();
  await store.addSentence(info(), sentence(1, 'x'));
  assert.equal(await store.addFrame(info(), frame(30)), true);
  assert.equal(await store.addFrame(info(), frame(31.5)), false, 'a re-watch of the same picture');
  assert.equal(await store.addFrame(info(), frame(28)), false, '2 s exactly');
  assert.equal(await store.addFrame(info(), frame(32.5)), true);
  await store.addSentence(info('other:1'), sentence(1, 'y'));
  assert.equal(await store.addFrame(info('other:1'), frame(30)), true, 'another video');
  assert.equal(db.videos.get(info().key)?.frames, 2);
  // held frames are judged among themselves too
  await store.addFrame(info('new:1'), frame(5));
  await store.addFrame(info('new:1'), frame(6));
  await store.addSentence(info('new:1'), sentence(1, 'z'));
  assert.equal(db.videos.get('new:1')?.frames, 1);
});

// ---- round 2, R9: batch abort ----

test('a put that throws at once aborts the whole batch', async () => {
  const { db, store } = setup();
  await store.addSentence(info(), sentence(1, 'x'));
  db.throwOn = (o) => o.op === 'putVideo';
  // putSentence comes before putVideo in the batch: it must not stay
  await assert.rejects(store.addSentence(info(), sentence(10, 'y')));
  db.throwOn = null;
  assert.equal(db.aborts, 1);
  assert.equal(db.sentenceRows.size, 1);
  assert.equal(db.videos.get(info().key)?.sentences, 1);
});

test('applyAll calls abort and passes the error on', () => {
  const applied: string[] = [];
  let aborted = 0;
  const ops: WriteOp[] = [
    { op: 'deleteSentence', videoKey: 'k', seq: 1 },
    { op: 'deleteVideo', key: 'bad' },
    { op: 'deleteSentence', videoKey: 'k', seq: 2 },
  ];
  const apply = (o: WriteOp): void => {
    if (o.op === 'deleteVideo') throw new Error('DataCloneError');
    applied.push(o.op);
  };
  assert.throws(() => applyAll(ops, apply, () => aborted++), /DataCloneError/);
  assert.equal(aborted, 1);
  assert.deepEqual(applied, ['deleteSentence'], 'stopped at the throw');
  // an abort that itself throws (transaction already finished) still passes the first error on
  assert.throws(() => applyAll(ops, apply, () => { throw new Error('InvalidStateError'); }), /DataCloneError/);
  applyAll(ops.slice(0, 1), apply, () => aborted++);
  assert.equal(aborted, 1, 'no abort without a throw');
});

// ---- D11 read interface and coverage ----

test('read interface: ranges, nearest frame, newest-first list', async () => {
  const { store, reader, tick } = setup();
  await store.addSentence(info(), sentence(10, 'a', { videoEndSec: 14 }));
  await store.addSentence(info(), sentence(20, 'b', { videoEndSec: 25 }));
  await store.addSentence(info(), sentence(40, 'c', { videoEndSec: 44 }));
  for (const s of [5, 22, 60]) await store.addFrame(info(), frame(s));
  tick(10);
  await store.addSentence(info('other:1'), sentence(1, 'z'));
  assert.deepEqual((await reader.getSentences(info().key, 12, 21)).map((s) => s.source), ['a', 'b'], 'overlapping the range');
  assert.deepEqual((await reader.getSentences(info().key, 26)).map((s) => s.source), ['c']);
  assert.deepEqual((await reader.getSentences(info().key, undefined, 15)).map((s) => s.source), ['a']);
  assert.deepEqual((await reader.getFrames(info().key, 5, 22)).map((f) => f.videoSec), [5, 22]);
  assert.equal((await reader.nearestFrame(info().key, 30))?.videoSec, 22);
  assert.equal((await reader.nearestFrame(info().key, 50))?.videoSec, 60);
  assert.equal(await reader.nearestFrame('other:1', 1), null);
  assert.deepEqual((await reader.listVideos()).map((v) => v.key), ['other:1', info().key]);
  assert.deepEqual(await reader.coverage(info().key, 'hi-IN'), [[10, 14], [20, 25], [40, 44]]);
});

test('coverage merges translated sentences less than 3 s apart, per language', () => {
  const row = (videoSec: number | null, videoEndSec: number | null, targetLang = 'hi-IN', translated: string | null = 't') => ({
    ...sentence(videoSec, 's', { videoEndSec, targetLang, translated }),
    videoKey: 'k',
    seq: 0,
  });
  const rows = [
    row(30, 34),
    row(0, 4),
    row(6.9, 10), // 2.9 s after 4: same range
    row(13, 15), // exactly 3 s after 10: a new range
    row(34.5, 33), // end before start: counts as its start
    row(50, 60, 'ta-IN'),
    row(70, 80, 'hi-IN', null), // not translated
    row(null, null),
  ];
  const ranges = mergeCoverage(rows, 'hi-IN');
  assert.deepEqual(ranges, [[0, 10], [13, 15], [30, 34.5]]);
  assert.equal(coveredSeconds(ranges), 16.5);
  assert.deepEqual(mergeCoverage(rows, 'ta-IN'), [[50, 60]]);
  assert.deepEqual(mergeCoverage(rows, 'bn-IN'), []);
  assert.equal(coverageLine([[0, 400]], 1120), '6:40 of 18:40');
  assert.equal(coverageLine([[0, 400]], null), '6:40');
  assert.equal(coverageLine([], 60), '0:00 of 1:00');
});

// ---- display, copy and export ----

test('m:ss formatting', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(5.9), '0:05');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(1120), '18:40');
  assert.equal(formatTime(3725), '62:05');
  assert.equal(formatTime(null), '-:--');
  assert.equal(formatTime(Number.NaN), '-:--');
  assert.equal(formatTime(-1), '-:--');
});

test('timeline puts frames at their time, before a sentence at the same time', () => {
  const s = (seq: number, videoSec: number | null) => ({ ...sentence(videoSec, `s${seq}`), videoKey: 'k', seq });
  const f = (seq: number, videoSec: number) => ({ ...frame(videoSec), videoKey: 'k', seq });
  const items = timeline([s(0, 10), s(1, null), s(2, 4)], [f(3, 10), f(4, 0)]);
  assert.deepEqual(items.map((i) => `${i.kind}${i.row.seq}`), ['frame4', 'sentence2', 'frame3', 'sentence0', 'sentence1']);
});

test('copy text: one line per sentence with its time', () => {
  const rows = [
    { ...sentence(65, 'b'), videoKey: 'k', seq: 1 },
    { ...sentence(3, 'a', { translated: null }), videoKey: 'k', seq: 0 },
  ];
  assert.equal(historyText(rows), '0:03 a\n1:05 hi:b');
});

test('export shape: video record without internals, sentences in time order, frames only when asked', () => {
  const video = { key: 'youtube:abcdefghijk', url: 'https://youtu.be/abcdefghijk', title: 'T', site: 'youtu.be', firstSeen: 1, lastSeen: 2, durationSec: 100, targets: ['hi-IN'], sentences: 2, frames: 1, framesUnavailable: false, nextSeq: 3 };
  const rows = [
    { ...sentence(20, 'b', { part: 'clause' }), videoKey: video.key, seq: 1 },
    { ...sentence(10, 'a'), videoKey: video.key, seq: 0 },
  ];
  const doc = exportDoc(video, rows, null, Date.UTC(2026, 11, 26));
  assert.deepEqual(Object.keys(doc), ['format', 'version', 'exportedAt', 'video', 'sentences']);
  assert.equal(doc.format, 'samjhao-history');
  assert.equal(doc.exportedAt, '2026-12-26T00:00:00.000Z');
  assert.deepEqual(doc.video, { key: video.key, url: video.url, title: 'T', site: 'youtu.be', firstSeen: 1, lastSeen: 2, durationSec: 100, targets: ['hi-IN'], sentences: 2, frames: 1, framesUnavailable: false });
  assert.deepEqual(doc.sentences, [
    { videoSec: 10, videoEndSec: 12, wallTime: 1000, sourceLang: 'en-IN', source: 'a', targetLang: 'hi-IN', translated: 'hi:a' },
    { videoSec: 20, videoEndSec: 22, wallTime: 1000, sourceLang: 'en-IN', source: 'b', targetLang: 'hi-IN', translated: 'hi:b', part: 'clause' },
  ]);
  const withFrames = exportDoc(video, rows, [{ videoSec: 9, wallTime: 1, width: 480, height: 270, dataUrl: 'data:image/jpeg;base64,AA==' }], 0);
  assert.deepEqual(withFrames.frames, [{ videoSec: 9, wallTime: 1, width: 480, height: 270, dataUrl: 'data:image/jpeg;base64,AA==' }]);
  assert.ok(JSON.stringify(withFrames).length > 0);
  assert.equal(exportName('youtube:abcdefghijk', false), 'samjhao-youtube_abcdefghijk.json');
  assert.equal(exportName('https://example.org/a?b=1', true), 'samjhao-example_org_a_b_1-frames.json');
});
