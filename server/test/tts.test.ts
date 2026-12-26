import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { cutAtWhitespace, synthesize, ttsMime } from '../src/sarvam.js';
import { testEnv, ttsTestEnv } from './env.js';

interface Seen {
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function fake(statuses: number[]): Promise<{ url: string; seen: Seen[]; close(): void }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) });
      const status = statuses[Math.min(seen.length, statuses.length) - 1] ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? '{"request_id":"r","audios":["QUJD"]}' : `secret-key ${'x'.repeat(500)}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen, close: () => server.close() };
}

const cfg = (f: { url: string }, extra: Record<string, string> = {}) =>
  loadConfig(testEnv({ ...ttsTestEnv, SARVAM_API_KEY: 'secret-key', TTS_URL: f.url, ...extra }));

test('synthesize sends the documented body and key header and returns the first audio', async () => {
  const f = await fake([200]);
  const r = await synthesize(cfg(f), 'नमस्ते दुनिया', 'hi-IN');
  assert.deepEqual(r, { audio: 'QUJD', chars: 'नमस्ते दुनिया'.length });
  const s = f.seen[0]!;
  assert.equal(s.headers['api-subscription-key'], 'secret-key');
  assert.equal(s.headers['content-type'], 'application/json');
  assert.deepEqual(s.body, {
    text: 'नमस्ते दुनिया',
    language_code: 'hi-IN',
    model: 'tts-test',
    speaker: 'speaker-test',
    pace: 1,
    speech_sample_rate: 22050,
    output_audio_codec: 'mp3',
  });
  f.close();
});

test('synthesize honours codec, rate and pace settings', async () => {
  const f = await fake([200]);
  const c = cfg(f, { TTS_CODEC: 'wav', TTS_SAMPLE_RATE: '16000', TTS_PACE: '1.25' });
  await synthesize(c, 'hello', 'en-IN');
  assert.equal(f.seen[0]!.body['output_audio_codec'], 'wav');
  assert.equal(f.seen[0]!.body['speech_sample_rate'], 16000);
  assert.equal(f.seen[0]!.body['pace'], 1.25);
  assert.equal(ttsMime(c), 'audio/wav');
  assert.equal(ttsMime(cfg(f)), 'audio/mpeg');
  f.close();
});

test('synthesize cuts long text at the last whitespace before the limit', async () => {
  const f = await fake([200]);
  const calls: number[] = [];
  const r = await synthesize(cfg(f, { TTS_MAX_CHARS: '12' }), 'one two three four', 'en-IN', (n) => calls.push(n));
  assert.equal(f.seen[0]!.body['text'], 'one two');
  assert.equal(r.chars, 7);
  assert.deepEqual(calls, [7]);
  f.close();
});

test('cutAtWhitespace edge cases', () => {
  assert.equal(cutAtWhitespace('short', 10), 'short');
  assert.equal(cutAtWhitespace('one two three', 7), 'one two'); // limit lands on a word boundary
  assert.equal(cutAtWhitespace('one two three', 9), 'one two');
  assert.equal(cutAtWhitespace('abcdefghij', 4), 'abcd'); // no whitespace: hard cut
});

test('synthesize reports every attempt, retries once on 5xx and 429', async () => {
  for (const status of [500, 429]) {
    const f = await fake([status, 200]);
    const calls: Array<[number, number]> = [];
    const r = await synthesize(cfg(f), 'hello', 'en-IN', (n) => calls.push([n, f.seen.length]));
    assert.equal(r.audio, 'QUJD');
    assert.deepEqual(calls, [
      [5, 0],
      [5, 1],
    ]);
    f.close();
  }
});

test('synthesize errors carry the status and a capped, redacted body, never the text', async () => {
  const f = await fake([500]);
  await assert.rejects(synthesize(cfg(f), 'private words', 'en-IN'), (e: Error) => {
    assert.match(e.message, /500/);
    assert.ok(e.message.length < 300);
    assert.ok(!e.message.includes('secret-key'));
    assert.ok(!e.message.includes('private words'));
    return true;
  });
  assert.equal(f.seen.length, 2);
  f.close();
});

test('synthesize does not retry on 4xx', async () => {
  const f = await fake([400]);
  await assert.rejects(synthesize(cfg(f), 'hi', 'en-IN'), /400/);
  assert.equal(f.seen.length, 1);
  f.close();
});
