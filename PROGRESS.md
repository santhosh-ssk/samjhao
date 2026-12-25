# Progress

## 2026-12-25

Added:
- pnpm workspace scaffold (Node 24, ESM, strict TypeScript, ESLint flat config, `node:test` on compiled output).
- Relay server `@samjhao/server`: config, language sets, sentence segmenter, Sarvam client (live speech-to-text
  socket and translate with retry), usage store and limits, WebSocket session with ordered finals and metering,
  `/healthz`, SIGTERM shutdown.
- Offline tests with fake Sarvam servers; `README.md` and `.env.example`.

Next:
- Chrome extension (`extension/`): tab audio capture, subtitle overlay.
- Sign-in (replaces `AUTH_DISABLED` development users).
- Voice dubbing (text-to-speech) and pause-and-explain / quiz.
- Persistent `UsageStore`.
