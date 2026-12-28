// Fakes for the Explain tests: speech-to-text socket, chat server speaking server-sent events, streamed speech server,
// a relay client, and a hand-moved clock.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { TimerApi } from '../src/sarvam.js';

export interface FakeStt {
  url: string;
  frames: number[];
  sockets: WebSocket[];
  close(): void;
}

export async function fakeStt(): Promise<FakeStt> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const fake: FakeStt = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/speech-to-text-realtime/ws`,
    frames: [],
    sockets: [],
    close: () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
  wss.on('connection', (ws) => {
    fake.sockets.push(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary) fake.frames.push((data as Buffer).length);
    });
  });
  return fake;
}

/** Streamed speech: by default 4,800 PCM bytes in two pieces per request. */
export type TtsHandler = (res: http.ServerResponse, body: Record<string, unknown>, n: number) => void;

export interface FakeTts {
  url: string;
  bodies: Record<string, unknown>[];
  closed: number;
  close(): void;
}

export const pcmAnswer: TtsHandler = (res) => {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  res.write(Buffer.alloc(2400, 1));
  setTimeout(() => res.end(Buffer.alloc(2400, 2)), 5);
};

export async function fakeTts(handler: TtsHandler = pcmAnswer): Promise<FakeTts> {
  const fake: FakeTts = { url: '', bodies: [], closed: 0, close: () => {} };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      fake.bodies.push(body);
      res.on('close', () => fake.closed++);
      handler(res, body, fake.bodies.length);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/text-to-speech/stream`;
  fake.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return fake;
}

export type Event = Record<string, unknown> & { bin?: number; len?: number };

export interface Client {
  ws: WebSocket;
  events: Event[];
  waitFor(p: (m: Event) => boolean): Promise<Event>;
  send(msg: unknown): void;
}

export async function connectExplain(port: number, query: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/explain?${query}`);
  const events: Event[] = [];
  const waiters: Array<{ p: (m: Event) => boolean; r: (m: Event) => void }> = [];
  ws.on('message', (d, isBinary) => {
    const buf = d as Buffer;
    const m: Event = isBinary ? { bin: buf.readUInt32BE(0), len: buf.length - 4 } : (JSON.parse(buf.toString()) as Event);
    events.push(m);
    for (const w of [...waiters]) {
      if (w.p(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.r(m);
      }
    }
  });
  const waitFor = (p: (m: Event) => boolean): Promise<Event> => {
    const hit = events.find(p);
    if (hit) return Promise.resolve(hit);
    return new Promise((r) => waiters.push({ p, r }));
  };
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('close', () => resolve());
  });
  return { ws, events, waitFor, send: (msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg)) };
}

/** One handler per request, in order (the last one repeats). */
export type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>) => void;

export interface FakeChat {
  url: string;
  bodies: Record<string, unknown>[];
  headers: http.IncomingHttpHeaders[];
  close(): void;
}

export async function fakeChat(handlers: Handler[]): Promise<FakeChat> {
  const bodies: Record<string, unknown>[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      headers.push(req.headers);
      const h = handlers[Math.min(bodies.length, handlers.length) - 1] as Handler;
      h(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/chat/completions`,
    bodies,
    headers,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
export const delta = (content: string): string => sse({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
export const usageChunk = (prompt: number, completion: number): string =>
  sse({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } });
export const DONE = 'data: [DONE]\n\n';

/** A whole answer: the given lines (each a JSON step), then usage when given, then `[DONE]`. */
export function answer(lines: string[], usage?: [number, number]): Handler {
  return (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(lines.map((l) => delta(`${l}\n`)).join('') + (usage ? usageChunk(usage[0], usage[1]) : '') + DONE);
  };
}

export interface ManualTimers {
  api: TimerApi;
  fire(ms: number): void;
  pending(ms: number): number;
}

export function manualTimers(): ManualTimers {
  const list: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    api: {
      set(fn, ms) {
        const h = { fn, ms, cleared: false };
        list.push(h);
        return h;
      },
      clear(h) {
        if (h) (h as { cleared: boolean }).cleared = true;
      },
    },
    fire(ms) {
      for (const h of list) {
        if (h.ms === ms && !h.cleared) {
          h.cleared = true;
          h.fn();
        }
      }
    },
    pending: (ms) => list.filter((h) => h.ms === ms && !h.cleared).length,
  };
}
