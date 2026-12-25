# Samjhao

Samjhao is a Chrome extension (Manifest V3, TypeScript) that sits over any web video (YouTube first) and gives
live translated subtitles in Indian languages, pause-and-explain by voice, and a quiz. Live speech-to-text,
translation and (later) speech all come from **Sarvam AI**. Built for the Sarvam Year-End Hackathon.

This repository contains the **relay server** (`server/`), the only component that talks to Sarvam AI, and the
**Chrome extension** (`extension/`, see [Extension](#extension)), which captures tab audio, streams it to the relay and
draws the subtitles.

## Architecture

```
 Browser (extension)                 Relay (server/)                       Sarvam AI
 ┌──────────────────┐  WebSocket   ┌─────────────────────────┐  WebSocket ┌──────────────────┐
 │ tab audio, 16 kHz│─ PCM frames─▶│ auth, limits, metering  │─ PCM ─────▶│ live speech-to-  │
 │ PCM              │              │ segmenter (sentences)   │◀─ partial/ │ text (saaras:v4) │
 │ subtitles overlay│◀─ partial,  ─│ ordered finals          │   final ───└──────────────────┘
 │                  │   final,     │                         │  HTTPS     ┌──────────────────┐
 │                  │   usage      │ translate per sentence ─┼───────────▶│ translate        │
 └──────────────────┘              └─────────────────────────┘            │ (mayura:v1)      │
                                                                          └──────────────────┘
```

The Sarvam key lives only in the relay's environment (`SARVAM_API_KEY`); it is never sent to a client, logged or
written to a file.

## Run the relay locally

```
pnpm install && pnpm build && AUTH_DISABLED=1 SARVAM_API_KEY=... pnpm --filter @samjhao/server start
```

Other commands: `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test` (offline; fake Sarvam servers, no key needed).
Node 24, pnpm 8. `.env.example` lists the variable names; the relay does not read dotenv files.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | HTTP and WebSocket port |
| `SARVAM_API_KEY` | none | required; start-up fails when missing |
| `SARVAM_STT_URL` | `wss://api.sarvam.ai/speech-to-text-realtime/ws` | overridable for tests |
| `SARVAM_TRANSLATE_URL` | `https://api.sarvam.ai/translate` | overridable for tests |
| `STT_MODEL` | `saaras:v4` (defaults file) | speech-to-text model; required |
| `STT_STREAM_TYPE` | `balanced` (defaults file) | sent as `stream_type`; required |
| `TRANSLATE_MODEL` | `mayura:v1` (defaults file) | primary translate model; required |
| `TRANSLATE_MODE` | `code-mixed` (defaults file) | sent as `mode` with the primary model only; optional, empty or unset sends no `mode` |
| `TRANSLATE_MAX_CHARS` | `1000` (defaults file) | primary model's input limit; required |
| `TRANSLATE_LANGS` | 11 codes, see file (defaults file) | comma-separated language codes the primary model supports; required |
| `TRANSLATE_FALLBACK_MODEL` | `sarvam-translate:v1` (defaults file) | used when the source or target is outside `TRANSLATE_LANGS`; required |
| `TRANSLATE_FALLBACK_MAX_CHARS` | `2000` (defaults file) | fallback model's input limit; required |
| `AUTH_DISABLED` | unset | `1` enables development users (sign-in is a later run) |
| `USER_FREE_MINUTES` | `10` | free audio minutes per user, lifetime |
| `DAILY_BUDGET_INR` | `200` | overall spend cap per UTC day |
| `TOTAL_BUDGET_INR` | `800` | overall lifetime spend cap |
| `MAX_SESSION_MINUTES` | `20` | one connection's maximum length |
| `MAX_CONCURRENT` | `3` | simultaneous sessions |
| `STT_INR_PER_MIN` | `0.49` | speech-to-text price |
| `TRANSLATE_INR_PER_1K` | `2.0` | translate price per 1,000 characters |

Model names and model-specific limits live only in the environment, never in code. The variables marked "defaults
file" have no default in code: the committed, non-secret `server/defaults.conf` supplies them, and `pnpm start` loads
it with `node --env-file=defaults.conf` (the path is relative to `server/`, which `pnpm --filter` uses as the working
directory). A value already in the real environment wins over the file, so any of them can be overridden without
editing it. A missing or empty required variable stops start-up with a message naming it.

Usage is kept in memory (a `UsageStore` interface allows a database later), so it resets on restart.

## HTTP

`GET /healthz` returns `200 {"ok":true}`. Any other path is 404. No endpoint returns configuration.

## WebSocket protocol

Endpoint: `/live?target=<code>&source=<code|auto>`. `target` must be one of the 23 supported language codes
(e.g. `hi-IN`, `ta-IN`, `en-IN`); `source` defaults to `auto`. A bad target gets `bad_target`.

Client to relay:
1. Text JSON `{"type":"auth","devUser":"name"}` within 5 seconds (else `auth_timeout`). With `AUTH_DISABLED=1`
   the user is `dev:<devUser>` (letters, digits, `-`, `_`, max 40; default `anonymous`); otherwise `auth_unavailable`.
2. Binary frames of mono 16-bit little-endian PCM at 16 kHz, about 100 ms (3,200 bytes) each, sent after `ready`.
   Frames over 16,000 bytes are dropped and empty frames are ignored. Audio is capped to real time: after `ready`,
   at most the elapsed time plus a 3-second burst is forwarded, and frames beyond that are dropped (counted, not
   metered). A frame that would pass the user's allowance ends the session with `quota` at once.

Relay to client (text JSON):

| Message | Meaning |
|---|---|
| `{"type":"ready","userId","remainingSeconds"}` | speech socket is open; start sending audio |
| `{"type":"partial","text","lang"}` | cumulative live transcript in the spoken language |
| `{"type":"final","id","source":{"text","lang"},"translated":{"text","lang"}\|null,"translateMs"}` | one sentence; `id` rises by one, always in spoken order; `translated` is `null` when target is `en-IN` or equals the spoken language, or with `"error":"translate_failed"` |
| `{"type":"usage","usedSeconds","remainingSeconds","sessionInr"}` | every 30 s and at session end |
| `{"type":"error","code","message"}` | then the socket closes |

Sentences are cut at end marks. A final without an end mark that is shorter than 40 characters is carried and joined
to the next sentence; a carried fragment is released on its own 2.5 s clock (`carryFlushMs`) even while speech
continues. Text without a sentence boundary is cut after 240 characters, at the last `, ` (when the piece is at least
60 characters) or at a word boundary, so a speaker who does not pause is never held back.

Error codes: `bad_target`, `bad_source`, `auth_timeout`, `bad_auth`, `auth_unavailable`, `quota`, `budget_daily`, `budget_total`,
`busy`, `session_limit`, `stt_unavailable`, `internal`.

Translated characters are metered when sent, including retries, so a translation still in flight when the client
leaves is already counted.

Logs are single-line JSON on stdout (user id, target, seconds, rupees); never audio, transcript text or the key.
`SIGTERM` closes all sessions (usage written) and exits.

## Extension

Manifest V3, TypeScript, bundled with esbuild; no runtime dependencies and no model names (the extension knows
languages and the relay URL only). It holds no key: it talks only to the relay.

Build and load:

1. `pnpm install && pnpm build` (or `pnpm --filter @samjhao/extension build`). The extension is written to
   `extension/dist/` (not committed); the build fails if a file the manifest names is missing.
2. In Chrome 116 or later open `chrome://extensions`, turn on Developer mode, **Load unpacked** and pick
   `extension/dist`. After a rebuild press the reload button on the extension's card.
3. Start the relay (see [Run the relay locally](#run-the-relay-locally); `AUTH_DISABLED=1` is needed until sign-in).
4. Open a page with a video, click the **Samjhao icon** in the toolbar (or press **Alt+Shift+S**). The icon's badge
   shows `ON` while live; click it again to stop. A slim bar across the top edge of the video holds every
   control in one row: the "स" chip (collapse/expand, with the state dot), Start/Stop, spoken language → subtitle
   language, subtitle size, "Original volume", Sketch, Side view, and the status with remaining free minutes. The
   chip collapses the bar to itself (Escape in the bar does too; remembered as `barCollapsed`); while live the bar
   fades after 3 s without pointer movement. Narrow videos get two rows, and below 420 px no size or volume controls.

Chrome lets an extension capture a tab only after it was invoked on that tab, so the first start on a tab must come
from the toolbar icon or the shortcut; after that the bar's Start button also works.

Settings (`chrome.storage.local`, also on the extension's Options page): relay URL (default `ws://localhost:8787`,
with a "Test connection" button that calls `/healthz`), dev user name (sent as `devUser`), two language controls, "Spoken
language" (default Auto-detect, sent as `source`) and "Subtitles in" (default Hindi, sent as `target`), and subtitle
size. Changing either language while live reconnects to the relay and keeps the capture. The tab stays audible
while captured; "Original volume" sets its level (this is what voice dubbing will use).

Parts: the service worker (`background.ts`) starts and stops sessions and keeps their state in
`chrome.storage.session`; the offscreen document (`offscreen.ts`, `pcm-worklet.ts`) owns the tab audio and the
WebSocket, resampling to 16 kHz mono and sending 3,200-byte frames after `ready` (never more than 2 s held); the
content script (`content.ts`, `ui.ts`, `bar.ts`) draws the bar and subtitles inside one closed shadow root (and
removes its UI when the extension is reloaded, or a stale one from an earlier instance on start-up), and
moves inside a fullscreen element when the page goes fullscreen (players that fullscreen the bare `<video>` element,
rather than a container as YouTube does, show no overlay in fullscreen: nothing can be drawn inside a `<video>`).
Videos inside iframes are not handled yet. Only one tab is captured at a time. The extension
makes no network calls other than the WebSocket to the relay (and the Options page's health check), and sends nothing
about the page.

Placeholders, both marked "coming soon": **Sketch** pauses the video and lays a translucent board over it (drawing on
the paused video to ask for an explanation comes later); **Side view** opens Chrome's side panel with empty
Transcript, Explain and Quiz sections.

Tests (`pnpm test`) cover the resampler, the subtitle state, the error messages, settings, the bar's layout mode and
fade rules, the language list and the built manifest; the extension itself is loaded and tried in Chrome on the host.
