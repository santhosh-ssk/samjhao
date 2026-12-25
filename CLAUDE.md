# Samjhao

A Chrome extension that sits over any web video and gives live translated subtitles in Indian languages, with pause-and-explain and a quiz to follow. Built for the Sarvam Year-End Hackathon (25–29 Dec 2026).

## Layout

- `extension/` — Manifest V3 extension (TypeScript, esbuild). Captures tab audio and draws the subtitle overlay.
- `server/` — relay (Node, TypeScript). The only place that talks to Sarvam; holds the key, sign-in checks and usage metering.
- `PROGRESS.md` — what changed each day. Update it with every change.

## Working practices

- **Build through the sandbox.** Code that ends in a commit is written by a build-with-ai sandbox run from a spec. The interactive session writes specs, verifies on the host and tests.
- **The Sarvam key never enters the browser, the repo or the sandbox.** It is read from the `SARVAM_API_KEY` environment variable by the relay only. Never commit a key, token or `.env` file; this repo is public.
- **Every Sarvam call goes through the relay and is metered**, per user (free allowance) and overall (daily and total budget). No Sarvam feature ships without its metering.
- **Model names are configuration** (`STT_MODEL`, `TRANSLATE_MODEL`, later `TTS_MODEL`), never hard-coded, so early-access models can be tried without a code change.
- **Early-access Sarvam models are never named in this repo.** No model id or preview-docs link in code, tests, README, `PROGRESS.md`, commit messages or PR text. Write "Sarvam's latest TTS model"; the id lives only in the relay's environment.
- **`AUTH_DISABLED=1` is for local development only** and must never be set on a public deployment: the client picks its own user name, so the per-user allowance does not hold.
- **Every pull request gets an independent review of its full diff before merge**, focused on key leaks and metering bypass. Essential findings are fixed on the same PR; the rest are listed as deferred.
- **Quality is measured, not assumed.** A new language pair or model is graded on saved transcript and translation text before it is used in a demo.
- **One merged pull request a day at minimum.**

## Conventions

- pnpm 8, Node 24, TypeScript strict. New dependencies pinned exactly (`pnpm add -E`).
- Checks before a change is done: `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test` where tests exist.
- There is no browser and no Sarvam access in the sandbox: the extension is loaded and tested on the host, and anything that calls Sarvam is tested offline against fake servers (see `server/test/relay.test.ts`).
- Tests use the built-in `node:test` runner on compiled output. Timers and the clock are injectable so no test waits in real time.
- Logs are single-line JSON and never contain audio, transcript text or the key.

## Relay facts learned from live tests

- The relay's protocol and environment table are in `README.md`; keep them in step with the code.
- Speech `stream_type` is `balanced`: `fast` returns almost no sentence punctuation, so sentences cannot be cut.
- The speech service revises earlier words of an utterance while it is still speaking. Anything that tracks "text already shown" must align by words, not by character position (`server/src/segmenter.ts`).
- Usage is metered when work is sent upstream (audio forwarded, characters per translate attempt), not when the reply arrives.
- Deferred from the first review, to do with sign-in: one session per user, idle timeout, connection caps, re-queue failed usage writes, usage that survives a restart.
