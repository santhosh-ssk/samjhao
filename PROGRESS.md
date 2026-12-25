# Progress

## 2026-12-25

Added:
- pnpm workspace scaffold (Node 24, ESM, strict TypeScript, ESLint flat config, `node:test` on compiled output).
- Relay server `@samjhao/server`: config, language sets, sentence segmenter, Sarvam client (live speech-to-text
  socket and translate with retry), usage store and limits, WebSocket session with ordered finals and metering,
  `/healthz`, SIGTERM shutdown.
- Offline tests with fake Sarvam servers; `README.md` and `.env.example`.
- Live test done through the relay on the host.
- Default `STT_STREAM_TYPE` changed from `fast` to `balanced` (fast gave almost no sentence punctuation).
- Held-text timer fixed: the carried fragment has its own `carryFlushMs` clock (2.5 s) that partials do not restart;
  un-emitted text without a sentence boundary is cut after 240 characters.
- Segmenter pieces are aligned by words after the speech service revises its text (the emitted prefix is stored, not
  just an offset), so a piece no longer starts early or mid-word.
- Review fix: a malformed upgrade path (such as `//`) no longer crashes the relay; it gets a 400 and the socket
  has an error listener.
- Review fix: audio is capped to real time (3 s burst), empty frames are dropped, the allowance is checked per
  frame (`quota` at once), and a full upstream buffer ends the session.
- Review fix: translated characters are metered when each attempt is sent (retries count), not after the response.
- Model names and model-specific limits come only from the environment: `server/defaults.conf` holds the non-secret
  defaults (`start` loads it with `--env-file`), the relay has no model name in code, and new variables
  `TRANSLATE_MAX_CHARS`, `TRANSLATE_FALLBACK_MAX_CHARS` and `TRANSLATE_LANGS` replace the hard-coded limits and
  language set. Tests build their config from a shared test env with made-up model names.
- Chrome extension `@samjhao/extension` (Manifest V3, esbuild, no runtime dependencies): toolbar icon or
  Alt+Shift+S toggles tab-audio capture; the offscreen document resamples to 16 kHz mono, keeps the tab audible
  through an "Original volume" gain, and streams 3,200-byte frames to the relay after `ready` (at most 2 s held, one
  reconnect after an unexpected close). The service worker keeps the session in `chrome.storage.session`, shows an
  `ON` badge and stops on tab close or cross-origin navigation.
- In-page UI in a closed shadow root: draggable round button with state dot, two-line subtitles with the original
  above and the live partial dimmed, plain messages for relay errors, fullscreen support. Options page with "Test
  connection". A side panel placeholder.
- Extension tests: resampler, subtitle state (order, expiry, injected clock), error messages, settings, language
  list against the relay's, built manifest references.

- Separate "Spoken language" (default Auto-detect, `source`) and "Subtitles in" (`target`) controls in the in-page
  UI and Options page; the live status shows the detected language; error `bad_source` has a plain message.
- A reloaded extension's stale UI is removed, and the content script tears itself down when its extension context
  is gone.
- All controls moved into the side view (Start/Stop, status, and Settings / Sketch / Transcript / Explain / Quiz
  tabs; the last four are "coming soon"). On the video only the subtitles and a small round "स" button remain; the
  button opens the side view, can be dragged within the video and fades while live. The toolbar icon and shortcut also
  open the side view on a start.
- Review fixes: the in-page host is a plain `div` and in-page handlers ignore untrusted events; the content script can
  no longer start, stop or change settings, and the service worker checks who sends each message type (offscreen and
  side view included). A missing content script is injected on start (`scripting` permission), or the start fails
  with "Samjhao can't run on this page.". Each session has an id so late offscreen events are dropped. Navigation:
  back/forward-cache restores ask for the state again, prerendered pages are ignored, and a cross-origin load stops the
  session. The relay URL must be `wss://` (or `ws://` to this computer); audio set-up failures release the capture;
  a relay without `ready` within 10 s ends the session.

- Subtitles switch, live Transcript tab and translated voice (branch `agent/voice`):
  - Relay: Sarvam text-to-speech per translated sentence (`synthesize`, one retry after 300 ms, 20 s timeout), asked
    for with `&voice=1`; `ready.voice`; `audio` messages sent after their `final`, in `id` order, `tts_failed` and
    `skipped` errors; at most 2 requests in flight and 3 waiting per session. Speech characters are metered per attempt
    (`ttsChars` in the usage record, in `costInr`, budgets and logs). All speech settings come from the environment
    (`TTS_MODEL`, `TTS_SPEAKER`, `TTS_LANGS`, `TTS_MAX_CHARS`, ...); an unset `TTS_MODEL` turns the feature off.
  - Extension: `showSubtitles` and `audioMode` settings and side-view controls; speech decoded and played in the
    offscreen document with catch-up rates and the original turned down; a real Transcript tab backed by
    `chrome.storage.session` with Copy, Clear and "Jump to latest"; status line when voice is unavailable.
  - Tests added for the relay (fake speech endpoint) and for the extension's pure logic. The extension side is not
    tried in a browser yet.

Next:
- Load and try the extension on the host (YouTube, fullscreen, language switch, relay down, translated voice).
- Sign-in (replaces `AUTH_DISABLED` development users).
- Pause-and-explain / quiz.
- Persistent `UsageStore`.
