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

Next:
- Chrome extension (`extension/`): tab audio capture, subtitle overlay.
- Sign-in (replaces `AUTH_DISABLED` development users).
- Voice dubbing (text-to-speech) and pause-and-explain / quiz.
- Persistent `UsageStore`.
