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
4. Open a page with a video, click the **Samjhao icon** in the toolbar (or press **Alt+Shift+S**). This starts
   subtitles and opens Chrome's side panel (the **side view**) for the tab. The icon's badge shows `ON` while live;
   click it again to stop.

On the video there are only the subtitles and a small round **"स" button** with a state dot (grey off, amber
starting, green live, red error). It is drawn when the page has a suitable video (the largest visible `<video>`, at
least 200×120) or while a session on this tab is starting, live or in error; otherwise nothing is drawn. It sits 12 px
in from the video's top-right corner (the viewport's when there is no video), can be dragged anywhere within the
video (kept until the page is left; a drag is not a click), fades to 40% after 3 s without pointer movement over the
video while live, and follows the page into fullscreen. Clicking it opens the side view; it does nothing else.

The **side view** (`sidepanel.html`) holds every control. At the top: Start/Stop and the status line ("Live · English
(detected) → Tamil", remaining free minutes, error messages). Start/Stop acts on the active tab of the side view's
window; a session on another tab is shown as "Live on another tab", with Stop. Below are five tabs: **Settings**
(selected first), **Sketch**, **Transcript**, **Explain** and **Quiz**. Settings holds "Spoken language" (Auto-detect
first, sent as `source`), "Subtitles in" (default Hindi, sent as `target`), subtitle size, "Original volume" and a link
to the Options page. Changes are saved at once and apply to a live session at once: a language change reconnects to
the relay and keeps the capture. The other four tabs are placeholders ("Coming soon").

Chrome lets an extension capture a tab only after it was invoked on that tab, so the first start on a tab must come
from the toolbar icon or the shortcut ("Click the Samjhao icon in the toolbar (or press Alt+Shift+S) on the video's tab
to start." otherwise); after that the side view's Start also works. A tab that was already open when the extension was
installed or reloaded has no content script yet: a start injects it (`scripting`, allowed by `activeTab` after the
click), and where scripts cannot run (`chrome://` pages, the Web Store) the session does not start: "Samjhao can't run
on this page."

Options page (`chrome.storage.local`, like all settings): relay URL (default `ws://localhost:8787`; `wss://`, or
`ws://` only for `localhost`, `127.0.0.1` or `[::1]`, so tab audio never crosses a network unencrypted; a "Test
connection" button calls `/healthz`), dev user name (sent as `devUser`), and the language and size settings again. The
tab stays audible while captured; "Original volume" sets its level (this is what voice dubbing will use).

Parts: the service worker (`background.ts`) starts and stops sessions and keeps their state in
`chrome.storage.session`; the offscreen document (`offscreen.ts`, `pcm-worklet.ts`) owns the tab audio and the
WebSocket, resampling to 16 kHz mono and sending 3,200-byte frames after `ready` (never more than 2 s held; a relay that
sends no `ready` within 10 s of opening ends the session with "Relay did not answer"); the content script
(`content.ts`, `ui.ts`, `fab.ts`) draws the button and subtitles inside one closed shadow root on a plain `div` host
(and removes its UI when the extension is reloaded, or a stale one from an earlier instance on start-up). Players that
fullscreen the bare `<video>` element, rather than a container as YouTube does, show no overlay in fullscreen: nothing
can be drawn inside a `<video>`. On a page without a `<video>` the content script runs no timer and no scroll or
pointer listener; it waits for a media event. Videos inside iframes are not handled yet. Only one tab is captured at a
time. The extension makes no network calls other than the WebSocket to the relay (and the Options page's health
check), and sends nothing about the page.

Protection against the page: a web page can make its content script send messages, so the content script may send
only `getState` and `openSidePanel`, and writes no settings; the service worker answers only those from a tab, and only
from the top frame of an active page (not one being prerendered or held in the back/forward cache; such a page asks
again once it is shown). `start` and `stop` are
accepted only from the side view, offscreen events only from the offscreen document, and the offscreen document
listens only to the service worker. In-page handlers ignore events the page made up (`isTrusted` false). Each start has
a random session id that the offscreen document echoes; late messages from an earlier session are dropped. A session
ends when its tab starts loading a page of another origin, and a page restored from the back/forward cache asks for the
state again.

Tests (`pnpm test`) cover the resampler, the subtitle state, the error messages, settings and relay URL rules, the
message guard and session-id filter, the button's visibility, position and fade rules, the side view's status line,
the language list and the built manifest; the extension itself is loaded and tried in Chrome on the host.
