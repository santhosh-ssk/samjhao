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
- In-page UI in a closed shadow root: draggable launcher with state dot, popover (Start/Stop, language, size,
  volume, status, free minutes), two-line subtitles with the original above and the live partial dimmed, plain
  messages for relay errors, fullscreen support. Options page with "Test connection". Placeholders: Sketch board
  over the paused video and a side panel with Transcript / Explain / Quiz, both "coming soon".
- Extension tests: resampler, subtitle state (order, expiry, injected clock), error messages, settings, language
  list against the relay's, built manifest references.

- Separate "Spoken language" (default Auto-detect, `source`) and "Subtitles in" (`target`) controls in the in-page
  UI and Options page; the live status shows the detected language; error `bad_source` has a plain message.
- In-page controls moved to a slim top bar over the video (collapsible chip saved as `barCollapsed`, fades while
  live, wraps on narrow videos), replacing the earlier floating button and panel. A reloaded extension's stale UI is
  removed, and the content script tears itself down when its extension context is gone.

Next:
- Load and try the extension on the host (YouTube, fullscreen, language switch, relay down).
- Sign-in (replaces `AUTH_DISABLED` development users).
- Voice dubbing (text-to-speech) and pause-and-explain / quiz.
- Persistent `UsageStore`.
