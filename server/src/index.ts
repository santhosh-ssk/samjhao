import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { ExplainCall } from './explain.js';
import type { ExplainDeps } from './explain.js';
import { Session } from './session.js';
import type { TimerApi } from './sarvam.js';
import type { LogFn, SessionTimers } from './session.js';
import { Limits, MemoryUsageStore } from './usage.js';
import type { UsageStore } from './usage.js';

export interface RelayOptions {
  config: Config;
  store?: UsageStore;
  timers?: Partial<SessionTimers>;
  /** Timers of the streamed-speech timeouts (tests move this clock by hand). */
  ttsTimers?: TimerApi;
  /** Replacements for the Explain call's timers, clock and upstream calls (tests). */
  explain?: Partial<Omit<ExplainDeps, 'config' | 'limits' | 'log'>>;
  log?: LogFn;
}

export interface Relay {
  port: number;
  limits: Limits;
  close(): Promise<void>;
}

const stdoutLog: LogFn = (event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
};

export async function startRelay(opts: RelayOptions): Promise<Relay> {
  const { config } = opts;
  const log = opts.log ?? stdoutLog;
  const limits = new Limits(opts.store ?? new MemoryUsageStore(), config);
  const sessions = new Set<Session>();
  const calls = new Set<ExplainCall>();

  const server = http.createServer((req, res) => {
    try {
      const path = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && path === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not_found"}');
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/explain') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          try {
            const lang = url.searchParams.get('lang') ?? '';
            const speaker = url.searchParams.get('speaker');
            const call = new ExplainCall(ws, { lang, ...(speaker ? { speaker } : {}) }, {
              ...opts.explain,
              config,
              limits,
              log,
            });
            calls.add(call);
            void call.done.then(() => calls.delete(call));
          } catch {
            ws.terminate();
          }
        });
        return;
      }
      if (url.pathname !== '/live') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          const target = url.searchParams.get('target') ?? '';
          const source = url.searchParams.get('source') || 'auto';
          const voice = url.searchParams.get('voice') === '1';
          const speaker = url.searchParams.get('speaker');
          const session = new Session(ws, { target, source, voice, ...(speaker ? { speaker } : {}) }, {
            config,
            limits,
            log,
            timers: opts.timers,
            ...(opts.ttsTimers ? { ttsTimers: opts.ttsTimers } : {}),
          });
          sessions.add(session);
          void session.done.then(() => sessions.delete(session));
        } catch {
          ws.terminate();
        }
      });
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  log('listening', { port });

  return {
    port,
    limits,
    async close() {
      server.close(); // stop accepting first so no session slips in during the drain
      await Promise.all([...sessions].map((s) => s.close()));
      await Promise.all([...calls].map((c) => c.close()));
      wss.close();
      server.closeAllConnections();
    },
  };
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  const relay = await startRelay({ config });
  process.once('SIGTERM', () => {
    void relay.close().then(() => process.exit(0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
