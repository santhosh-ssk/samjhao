# Samjhao

Samjhao is a Chrome extension (Manifest V3, TypeScript) that sits over any web video (YouTube first) and gives
live translated subtitles in Indian languages, a live transcript, translated voice, pause-and-explain by voice, and a
quiz. Live speech-to-text, translation and text-to-speech all come from **Sarvam AI**. Built for the Sarvam Year-End Hackathon.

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
 │ plays the voice  │◀─ PCM frames │ translate per sentence ─┼───────────▶│ translate        │
 └──────────────────┘              │ speech per sentence ────┼─ HTTPS ───▶│ (mayura:v1)      │
                                   └─────────────────────────┘            │ text-to-speech   │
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
| `TTS_MODEL` | see defaults file | Sarvam text-to-speech model; empty or unset switches the voice feature off (the relay still starts) |
| `TTS_SPEAKER` | see defaults file | the default voice persona (letters, digits, `_ : . -`, max 64), specific to the model; required when `TTS_MODEL` is set |
| `TTS_SPEAKERS` | see defaults file | personas a client may choose: comma-separated `id=Label` pairs (`id` alone uses the id as label; labels: letters, digits, spaces, `(` `)` `-`, max 40; at most 30 entries). `TTS_SPEAKER` is put in front if missing. An invalid entry fails start-up. Set it together with `TTS_MODEL` and `TTS_SPEAKER` (see below) |
| `TTS_LANGS` | 11 codes, see file (defaults file) | comma-separated language codes speech can be made in; required when `TTS_MODEL` is set |
| `TTS_MAX_CHARS` | `2500` (defaults file) | per-request input limit, longer text is cut at the last whitespace before it; required when `TTS_MODEL` is set |
| `TTS_URL` | `https://api.sarvam.ai/text-to-speech` | overridable for tests |
| `TTS_CODEC` | `mp3` | `mp3` (sent to clients as `audio/mpeg`) or `wav` (`audio/wav`) |
| `TTS_SAMPLE_RATE` | `22050` | one of 8000, 16000, 22050, 24000, 32000, 44100, 48000 |
| `TTS_PACE` | `1.0` | 0.5 to 2.0 and not above `TTS_PACE_MAX`; the base pace, raised by the relay to fit the speaker's time and when sentences wait (see below) |
| `TTS_PACE_MAX` | `1.5` | 1.0 to 2.0; the highest pace the relay asks for |
| `TTS_CHARS_PER_SEC` | `14` | 5 to 40; starting estimate of spoken characters per second at pace 1.0, which each session then learns from its streamed audio |
| `TTS_STREAMING` | `1` | `1` streams speech from the HTTP stream endpoint as it is made; `0` is the whole-clip call (`audio` messages) |
| `TTS_STREAM_URL` | `https://api.sarvam.ai/text-to-speech/stream` | overridable for tests |
| `TTS_STREAM_SAMPLE_RATE` | `24000` | PCM rate asked of the stream endpoint (and of its whole-clip fallback): 8000, 16000, 22050 or 24000 |
| `STT_SILENCE_MS` | unset | optional integer 200 to 2000, sent as `silence_duration_ms` on the speech-to-text connection; unset sends nothing (the service default) |
| `SEGMENT_CLAUSE_MIN_CHARS` | `45` | integer 20 to 200: shortest piece cut at a clause mark; `0` switches clause cutting off (round 2's cutting) |
| `SEGMENT_MAX_WAIT_MS` | `6000` | integer 2000 to 20000: words pending longer than this are cut (see below); `0` switches the wait limit off |
| `TTS_INR_PER_1K` | `3.0` | text-to-speech price per 1,000 characters |
| `AUTH_DISABLED` | unset | `1` enables development users (sign-in is a later run) |
| `USER_FREE_MINUTES` | `10` | free audio minutes per user, lifetime |
| `DAILY_BUDGET_INR` | `200` | overall spend cap per UTC day |
| `TOTAL_BUDGET_INR` | `800` | overall lifetime spend cap |
| `MAX_SESSION_MINUTES` | `20` | one connection's maximum length |
| `MAX_CONCURRENT` | `3` | simultaneous sessions |
| `STT_INR_PER_MIN` | `0.49` | speech-to-text price |
| `TRANSLATE_INR_PER_1K` | `2.0` | translate price per 1,000 characters |
| `EXPLAIN_MODEL` | see defaults file | chat model of the Explain call (`WS /explain`); empty or unset switches Explain off (the relay answers `/explain` with `explain_unavailable`) |
| `EXPLAIN_CHAT_URL` | `https://api.sarvam.ai/v2/chat/completions` | overridable for tests |
| `EXPLAIN_REASONING_EFFORT` | empty | sent as `reasoning_effort` only when set (a lower-case word) |
| `EXPLAIN_MAX_TOKENS` | `600` | `max_tokens` per answer (it includes reasoning tokens) |
| `EXPLAIN_TEMPERATURE` | `0.4` | 0 to 2 |
| `EXPLAIN_MAX_MINUTES` | `10` | one call's maximum length |
| `EXPLAIN_MAX_TURNS` | `30` | answers per call |
| `EXPLAIN_CONTEXT_CHARS` | `6000` | most transcript characters a call's `context` keeps (the latest) |
| `EXPLAIN_INR_PER_1M_IN` | `10` | chat price per million input tokens |
| `EXPLAIN_INR_PER_1M_OUT` | `25` | chat price per million output tokens |

Model names and model-specific limits live only in the environment, never in code. The variables marked "defaults
file" have no default in code: the committed, non-secret `server/defaults.conf` supplies them, and `pnpm start` loads
it with `node --env-file=defaults.conf` (the path is relative to `server/`, which `pnpm --filter` uses as the working
directory). A value already in the real environment wins over the file, so any of them can be overridden without
editing it. A missing or empty required variable, or an invalid number, stops start-up with a message naming it.

Usage is kept in memory (a `UsageStore` interface allows a database later), so it resets on restart.

## HTTP

`GET /healthz` returns `200 {"ok":true}`. Any other path is 404. No endpoint returns configuration.

## WebSocket protocol

Endpoint: `/live?target=<code>&source=<code|auto>[&voice=1]`. `target` must be one of the 23 supported language codes
(e.g. `hi-IN`, `ta-IN`, `en-IN`); `source` defaults to `auto`. A bad target gets `bad_target`. `voice=1` asks for
translated speech (see below). `&speaker=<id>` picks the voice persona: it must be an id from `TTS_SPEAKERS` (else the
connection closes with `bad_speaker`); absent means `TTS_SPEAKER`. It is used for every synthesis of the session, and
`session_start` logs its position in the list as `speakerIndex`, never the text from the client.

Client to relay:
1. Text JSON `{"type":"auth","devUser":"name"}` within 5 seconds (else `auth_timeout`). With `AUTH_DISABLED=1`
   the user is `dev:<devUser>` (letters, digits, `-`, `_`, max 40; default `anonymous`); otherwise `auth_unavailable`.
2. Binary frames of mono 16-bit little-endian PCM at 16 kHz, about 100 ms (3,200 bytes) each, sent after `ready`.
   Frames over 16,000 bytes are dropped and empty frames are ignored. Audio is capped to real time: after `ready`,
   at most the elapsed time plus a 3-second burst is forwarded, and frames beyond that are dropped (counted, not
   metered). A frame that would pass the user's allowance ends the session with `quota` at once.
3. Optional text JSON `{"type":"client_stats","voice":{"received":n,"started":n,"finished":n,"dropped":n,"queuedMs":n}}`
   after `ready`: what the client's player did with the speech. The relay keeps the last valid one (five non-negative
   numbers, at most 2,048 bytes) only to log it in `session_end`, and never acts on it. Any other text message, or a
   malformed one, is ignored and does not close the session.

Relay to client (text JSON):

| Message | Meaning |
|---|---|
| `{"type":"ready","userId","remainingSeconds","voice","voiceStream"}` | speech socket is open; start sending audio. `voice` is `true` only when `voice=1` was requested, `TTS_MODEL` is set and the target language is in `TTS_LANGS`; `voiceStream` is `true` when `voice` is and `TTS_STREAMING` is `1`. Only when `voice` is `true`: `"voices":[{"id","label"}]` (the personas to choose from) and `"voiceId"` (the one in use) |
| `{"type":"partial","text","lang"}` | cumulative live transcript in the spoken language |
| `{"type":"final","id","part","source":{"text","lang"},"translated":{"text","lang"}\|null,"translateMs"}` | one piece of speech; `id` rises by one, always in spoken order; `part` is `"sentence"` (cut at an end mark, or the end of an utterance) or `"clause"` (cut inside a sentence: at a clause mark, after 240 characters or by the wait limit); `translated` is `null` when target is `en-IN` or equals the spoken language, or with `"error":"translate_failed"` |
| `{"type":"audio","id","mime","data"}` or `{"type":"audio","id","error"}` | whole-clip speech (`voiceStream` false) for the final with the same `id`, only when `ready.voice` is `true`: `data` is base64 audio, `mime` is `audio/mpeg` or `audio/wav` (from `TTS_CODEC`); `error` is `tts_failed` or `skipped` |
| `{"type":"audio_start","id","sampleRate"}` | streamed speech (`voiceStream` true) for the final with the same `id` begins; binary frames follow |
| binary frame | 4-byte big-endian sentence `id`, then mono 16-bit little-endian PCM at `sampleRate`, always an even number of bytes (at least 2). Frames of two sentences may interleave; the `id` tells them apart |
| `{"type":"audio_end","id"}` or `{"type":"audio_end","id","error"}` | no more frames for `id`; `error` is `tts_failed`, `skipped` (then no `audio_start` was sent) or `none`: the piece gets no speech (its shown text is not in the target language or it was not translated), sent after its `final` so a player never waits for it |
| `{"type":"timing","id","heardMs","translateMs","ttsFirstMs","ttsTotalMs","pace","audioMs"}` | delays of one sentence in ms on the relay's clock, after its `audio`/`audio_end` (after its `final` when it has no speech; then the `tts` fields, `pace` and `audioMs` are absent, as is `ttsFirstMs` when no audio byte came). `pace` is the pace the speech was asked for; `audioMs` is the length of the streamed speech forwarded (absent for whole clips) |
| `{"type":"usage","usedSeconds","remainingSeconds","sessionInr"}` | every 30 s and at session end |
| `{"type":"error","code","message"}` | then the socket closes |

Sentences are cut at end marks. A final without an end mark that is shorter than 40 characters is carried and joined
to the next sentence; a carried fragment is released on its own 2.5 s clock (`carryFlushMs`) even while speech
continues. Text without a sentence boundary is cut at its last clause mark (`,` `;` `:` or a dash `—`, `–`, ` - `)
that is followed by whitespace and another word, when the piece up to it has at least `SEGMENT_CLAUSE_MIN_CHARS`
characters and 4 words (so `1,000` or a trailing comma is no cut). A sentence shorter than 20 characters is not sent
alone: it goes out with the following text at that text's first such clause mark or sentence end, whichever comes
first. Text without a cut is still cut after 240 characters, at the last `, ` (when the piece is at least 60
characters) or at a word boundary. Finally, when at least 8 words of the current utterance have been waiting longer
than `SEGMENT_MAX_WAIT_MS` since the first of them was heard, they are cut at a word boundary leaving the newest 2
words (the service still revises those); this is checked on every partial and on the relay's 5 s limit tick. Text
the service revises after a cut is followed by words (letters with their combining marks, and digits, so a revised
dash or quote does not matter and no cut falls inside an Indic word); when the last emitted word itself is revised,
the words before it are used and the revision, if it starts with the same letter, is skipped (a different word may be
new speech and is kept); when the word before it is revised, the last emitted word alone is used, if it is found at
about its old word position. Words are compared ignoring case and punctuation. Nothing is said twice: a partial
shorter than what was already emitted does not move the emitted point back, a partial that arrives after its
utterance's final is ignored, a carried fragment loses its last 1 to 3 words when the next text starts with the same
words (`But` + `But something` is `But something`), and after a piece that ends in a word (no punctuation: a wait-limit
or word cut, a long final, a carry) a next piece of the same utterance, or starting with a carry, that starts with
that word drops it. A repeat inside one piece (`very very good`) or after punctuation (`very, very`) is kept. With
`SEGMENT_CLAUSE_MIN_CHARS=0` and `SEGMENT_MAX_WAIT_MS=0` the cut rules are round 2's.

Error codes: `bad_target`, `bad_speaker`, `bad_source`, `auth_timeout`, `bad_auth`, `auth_unavailable`, `quota`, `budget_daily`, `budget_total`,
`busy`, `session_limit`, `stt_unavailable`, `internal`.

Translated voice: after sending a `final` whose shown text is in the target language (the translation, or the source
text when the target is `en-IN`), the relay makes speech for it with Sarvam's text-to-speech endpoint, one request per
sentence, and sends the `audio` message after that `final`. A final that was not translated because the spoken
language equals the target gets no audio. Audio messages are sent in `id` order. Staying live matters more than
completeness: at most 2 speech requests run per session, and when more than 3 sentences are waiting the oldest waiting
one is dropped and reported as `skipped`. A failed request (one retry after 300 ms on 429 or 5xx, 20 s timeout) is
reported as `tts_failed`. Sentences still waiting when the session ends are abandoned, and requests in flight are
aborted. No `audio`, `audio_*` message or binary frame is ever sent when `ready.voice` is `false`.

Set `TTS_MODEL`, `TTS_SPEAKER` and `TTS_SPEAKERS` together. A voice persona belongs to one model, and Sarvam refuses a
persona of another model. The relay does not check this: if only `TTS_MODEL` and `TTS_SPEAKER` are overridden, the
default `TTS_SPEAKERS` list from the defaults file stays, and choosing one of its personas fails upstream (`tts_failed`)
with no other sign.

Streamed speech (`TTS_STREAMING=1`, the default): each sentence is sent to Sarvam's HTTP stream endpoint asking for
`linear16` at `TTS_STREAM_SAMPLE_RATE` (a leading WAV header, if one comes, is removed), and the audio is forwarded to
the client as it arrives: `audio_start`, binary frames, `audio_end`. An odd trailing byte is carried over to the
sentence's next frame (and dropped at its end). Two sentences are made at a time, so the next one's audio is already
arriving while the current one plays; the backlog rule above is the same. A request is aborted and the sentence ends
with `tts_failed` after 20 s in total or 8 s without any byte. If the stream request fails before any byte was
forwarded (an error status, a refused connection or an empty answer; not a timeout), the relay falls back once to the
whole-clip call for that sentence, asking for `linear16` at the same rate, and sends it as `audio_start`, one frame,
`audio_end`; after bytes were forwarded there is no retry. A client that leaves aborts all requests in flight, and a
client that falls more than 2 MB behind has the sentence cut off as `tts_failed`.

Pace instead of pitch: the relay asks for faster speech rather than the client playing faster (which raises the
voice's pitch). Fit to the speaker's time: for each piece it estimates the voice's length as characters ÷
`charsPerSec` and asks for `pace` = that estimate ÷ the time the piece took to say (`heardMs`, at least 1.5 s), kept
between `TTS_PACE` and `TTS_PACE_MAX`. The backlog when the request is sent then adds ×1.1 with one sentence waiting
or ×1.2 with two or more, still at most `TTS_PACE_MAX`. This applies to both modes. `charsPerSec` starts at
`TTS_CHARS_PER_SEC`; after each complete streamed synthesis the session updates it from the real length (PCM bytes ÷
2 ÷ sample rate × the pace used) as a moving average with weight 0.3, kept within 5 to 40. Whole clips do not update
it (their length is not known), so there the starting value is used throughout.

Timing: per sentence, `heardMs` runs from the first partial that holds the sentence's first word to the moment the
sentence is cut, `translateMs` is the translate call, `ttsFirstMs` is request sent to first audio byte and
`ttsTotalMs` request sent to its end (a whole clip arrives at once, so both are equal there). The `session_end` log line
adds the p50 and p95 of each stage (`heardP50Ms`, `heardP95Ms`, `translateP50Ms`, ..., `ttsTotalP95Ms`; absent with no
sample) and counts `skipped`, `ttsFailed` and `upstream429` (429 answers from translate and text-to-speech), and,
when the client sent `client_stats`, its last counts as `clientReceived`, `clientStarted`, `clientFinished`,
`clientDropped` and `clientQueuedMs`. Numbers only, never text.

Speech counts toward the rupee budgets, not toward a user's free minutes (those are audio seconds; speech length
follows from the audio that was allowed).

Translated and spoken characters are metered when sent, including retries (and both a stream attempt and its
fallback), so a request still in flight when the client leaves, or a sentence later dropped or cut off, is already
counted. The usage record has `ttsChars`; the rupee cost adds `ttsChars / 1000 *
TTS_INR_PER_1K`, and budgets and `sessionInr` include it. Logs carry `ttsChars` per session.

Logs are single-line JSON on stdout (user id, target, seconds, rupees); never audio, transcript text or the key.
`SIGTERM` closes all sessions and calls (usage written) and exits.

## Explain call (`WS /explain`)

A voice call that explains the paused video, drawing on a chalk board. The loop is the relay's own: microphone →
Sarvam speech-to-text → Sarvam chat model (streamed) → Sarvam text-to-speech (streamed). It is handled by
`server/src/explain.ts`; sign-in, the concurrency slot, the budgets and usage writing are the same helpers as `/live`
(`auth.ts`, `Limits`, `UsageWriter`).

Endpoint: `/explain?lang=<code>[&speaker=<id>]`. `lang` is the language the agent speaks; it must be in `TTS_LANGS` or
`TRANSLATE_LANGS` (else `bad_lang`). `speaker` follows the `/live` rule (`bad_speaker`). With an empty `EXPLAIN_MODEL`
the relay answers `{"type":"error","code":"explain_unavailable"}` and closes.

Client to relay (text JSON, type-checked and size-capped; anything else is ignored and does not close the call):

| Message | Meaning |
|---|---|
| `{"type":"auth","devUser"}` | first, within 5 s, the same rules as `/live` |
| `{"type":"context","videoSec","sentences":[{"sec","text"}]}` | the transcript before the pause (`sec` a number or `null`), once before the first turn; a second one replaces it. The relay keeps the latest 200 sentences and the latest `EXPLAIN_CONTEXT_CHARS` characters; at most 60,000 bytes |
| `{"type":"begin"}` | the agent opens by explaining what was just said |
| `{"type":"ask","text"}` | a spoken or typed question, at most 500 characters |
| `{"type":"stop"}` | interrupt the current answer |
| binary frame | microphone audio, PCM16LE 16 kHz mono, as on `/live` (16,000 bytes at most, capped to real time plus a 3 s burst) |

Every other text message must be under 4,096 bytes. The video's link and title are never sent.

Relay to client:

| Message | Meaning |
|---|---|
| `{"type":"ready","userId","remainingSeconds","voice","maxMinutes"}` | the call is open; `voice` is false when `TTS_MODEL` is empty or `lang` is not in `TTS_LANGS` (then no audio is sent and each step is shown for `estMs`) |
| `{"type":"heard","text","final"}` | what speech-to-text heard from the microphone (partials may shrink or change) |
| `{"type":"turn_start","turn"}` | an answer begins; `turn` counts the `begin` and `ask` messages the relay received (1, 2, …, one cancelled before it started included), so the client can tell which request it answers |
| `{"type":"step","turn","id","say","draws","estMs"}` | one line of the answer: `say` (at most 220 characters) and 0 to 4 checked drawing commands; `id` rises across the call; `estMs` = characters ÷ `TTS_CHARS_PER_SEC` × 1000 |
| `{"type":"audio_start","id","sampleRate"}`, binary frames, `{"type":"audio_end","id"[,"error"]}` | the step's speech, framed as on `/live` (4-byte big-endian step id + PCM16LE); `error` is `tts_failed` and the call goes on |
| `{"type":"turn_end","turn","reason"}` | `done` (the chat ended and all the turn's speech requests are over), `interrupted`, `error` (chat failed or timed out, an `error` object came inside a 200 chat stream, or the answer gave no step at all) or `limit` |
| `{"type":"usage","usedSeconds","remainingSeconds","sessionInr"}` | every 30 s and at the end |
| `{"type":"error","code":"mic_unavailable"}` | sent once when speech-to-text has been opened 5 times in the call and will not be opened again; the call stays open and questions are typed |
| `{"type":"error","code"}` | any other code: then the socket closes |

The relay never starts a turn from speech on its own: it forwards `heard`, and the client sends `ask` or `stop`. A new
`ask` or `begin` while an answer runs interrupts it first. An interrupt aborts the chat request and every speech
request of that turn at once and sends `turn_end` `interrupted`; nothing of that turn (no step, frame or `audio_end`)
is sent afterwards.

The chat call: `POST EXPLAIN_CHAT_URL` with `api-subscription-key`, body `{model, messages, stream:true,
stream_options:{include_usage:true}, max_tokens, temperature}` (plus `reasoning_effort` when set). The server-sent
events are read line by line with a streaming decoder (`delta.reasoning_content` is never passed on); 20 s without a
first byte or 45 s in total end the turn with `error`; one immediate retry on a network error or a 5xx before any
answer text, none after, none on 429 or other statuses. The conversation (system prompt, the transcript, earlier turns
with the lines that were sent) is kept per call and trimmed from the oldest turns to stay under 24,000 characters.

What the model writes (`server/src/explain-prompt.ts` teaches it with two short examples): one JSON object per line,
`{"say":"...","draw":[...]}`. Each line is parsed as soon as its newline arrives (a line may be split across chunks),
so the first step is spoken while the rest is still being written. Text that looks like JSON (it starts with `{`, `[`
or a `"key":`, or contains `"say"` or `"draw"`) is never spoken as it is: a line that parses to an array of step
objects is those steps in order; a line of only brackets, braces and commas (such as `[`, `},` or `]}`) is skipped
(one trailing comma after a step is ignored); a line
that does not parse alone while its braces are open is joined with the following lines (up to 2,000 characters) and
the joined text parsed, so pretty-printed objects work; JSON-looking text that never parses gives only its `say` when
that string is complete (a closed JSON string after `"say":`), without drawings, else nothing. Only text that does not
look like JSON at all is spoken, without drawing (code fences and markup stripped). When the chat's `finish_reason` is
`length` (cut at `max_tokens`), an unfinished last line that does not look like JSON is dropped. Empty lines are
skipped; at most 12 steps per answer (the request is then aborted, so nothing more is paid for).

Drawing commands (board 480 × 540, origin top-left), each `{t, id?, color?, sw?}`: `line`, `arrow` `{x1,y1,x2,y2}`,
`rect {x,y,w,h}`, `circle {cx,cy,r}`, `ellipse {cx,cy,rx,ry}`, `path {d}`, `text {x,y,text,size?}`,
`brace {x1,y1,x2,y2,label?}`, `highlight {ref}`, `erase {ref}`, `clear`. `id`/`ref`: letters, digits, `-`, `_`, at most
24 (else the command is dropped). `color`: `white` (default), `yellow`, `blue`, `green`, `red`, `orange`; `sw` 1 to 8
(default 3); `size` 12 to 40 (default 20). Numbers must be finite and are clamped to the board; text and labels are cut
to 60 characters; `path.d` is at most 600 characters of `M L H V C S Q T A Z` (either case), digits, `.`, `-`, `,` and
spaces, starting with a move. Its numbers are clamped too: a path of absolute commands (no arcs) is written again with
every x clamped to 0…480 and every y to 0…540 (a command with the wrong count of numbers drops the path); a path using
relative commands or arcs is kept as written only when every number is within −540…540, else dropped. Only the first 4 entries of a step are looked at, and a command that fails is dropped
while the rest of the step is kept. The same rule (`server/src/draw.ts`, copied as `extension/src/draw.ts`; a test
checks the two files are equal) runs on the relay before `step` is sent and again in the extension before anything is
drawn.

Speech: each step's `say` is spoken with the streamed speech call (`TTS_STREAM_URL`, its whole-clip fallback as on
`/live`) in `lang` with the chosen persona, in step order, at most 2 requests at a time, and forwarded as it arrives.

Metering and limits (no Sarvam call without its metering):

- Microphone audio forwarded to speech-to-text: seconds, exactly like `/live`, and it counts against the user's free
  minutes (a frame past the allowance ends the call with `quota`).
- Speech: characters, when each request (or fallback) is sent.
- Chat: `UsageRecord` has `llmInTokens` and `llmOutTokens`. Input is metered when each request (or retry) is sent, as
  characters ÷ 3 rounded up; output as answer and reasoning characters arrive (÷ 3). When the `usage` chunk arrives,
  any amount above the estimate is added (never subtracted). The rupee cost adds `llmInTokens / 1M ×
  EXPLAIN_INR_PER_1M_IN + llmOutTokens / 1M × EXPLAIN_INR_PER_1M_OUT`.
- Before each turn the relay writes the call's usage so far and checks the user's remaining allowance and the daily
  and total budgets; a refusal is `turn_end` `limit` plus `error` with `quota`, `budget_daily` or `budget_total`, and
  the call closes. A budget passed during an answer ends the call at the next usage write (every 30 s), cutting the
  answer.
- The call ends with `error` `limit` at `EXPLAIN_MAX_MINUTES` (checked every 5 s and before each turn) or when an
  answer beyond `EXPLAIN_MAX_TURNS` is asked for; an answer running then gets `turn_end` `limit`.
- A call holds one concurrency slot (`MAX_CONCURRENT`, shared with `/live`). Usage is written every 30 s and at the end.
- The per-user free allowance is audio minutes only (microphone seconds here, tab audio on `/live`). Chat tokens and
  speech characters are recorded per user and count toward the daily and total rupee budgets, but no per-user cap
  applies to them: a user typing questions without a microphone is limited by `EXPLAIN_MAX_TURNS`,
  `EXPLAIN_MAX_MINUTES`, `MAX_CONCURRENT` and the overall budgets. A per-user rupee cap is a later decision.

Logs carry counts and timings only, never audio, transcript, question or answer text, or the key: `explain_start`
(user, lang, voice, persona position), `explain_turn` (turn, steps, reason), `chat_failed` (error kind, `upstream` for
an `error` object inside a 200 stream, and status), `stt_unavailable` (the open cap was reached), `tts_failed`, and
`explain_end` with turns, steps, audio seconds, speech characters, input and output tokens, rupees,
the first-step delay (`firstStepP50Ms`, `firstStepP95Ms`: request sent to first step parsed), dropped frames, chat
errors, failed speech and 429 answers.

Error codes added by `/explain`: `explain_unavailable`, `bad_lang`, `limit`, and `mic_unavailable` (the only one that
leaves the call open).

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
window; a session on another tab is shown as "Live on another tab", with Stop. Below are six tabs: **Settings**
(selected first), **Sketch**, **Transcript**, **Explain**, **Quiz** and **History**. Settings holds "Spoken language" (Auto-detect
first, sent as `source`), "Subtitles in" (default Hindi, sent as `target`), a "Subtitles on video" switch (on by
default; off hides the subtitle box only, the round button stays), "Audio" ("Original", the default, or "Translated
voice"), subtitle size, "Original volume", the switches "Remember transcripts and key frames on this device" and
"Keep key frames" (both on by default; see [History](#history-stored-on-this-device)) and a link to the Options
page. Changes are saved at once and apply to a
live session at once. Under "Audio", with "Translated voice", a **Voice** dropdown lists the personas the relay
offered in its last `ready` (kept in `chrome.storage.session`; before any it shows a disabled "Start once to load
voices"). The choice is the setting `voiceSpeaker` (`''` = the relay's default) and is sent as `&speaker=`; changing
it while live reconnects and clears the playback queue. If the saved persona is not in a new list (or the relay
answers `bad_speaker`), the setting goes back to `''` and the status reads "That voice isn't available now; using the
default." until Stop. A language, voice or audio change reconnects to the relay and keeps the capture. **Transcript** shows
the current video's stored transcript (all sessions on it, not only this one) in video-time order, each line with its
video time as `m:ss` and the original small and dim above the translation (the original alone when there is none),
with the stored key frames as 120 px thumbnails at their time; it follows the newest line unless you scroll up, when
a "Jump to latest" button appears. "Copy" puts the lines on the clipboard as plain text (`m:ss` and the translation),
"Export" downloads one JSON file with the video record and its sentences, "Export with frames" adds the frames as
data URLs, and "Clear this video" (pressed twice) deletes the video's stored record. With "Remember" off it shows,
as before, only the current session's sentences, kept by the service worker in `chrome.storage.session` (at most
500, emptied when a new session starts), and Clear empties that list. **History** is described below. **Explain**
is described below. Sketch and Quiz are placeholders ("Coming soon").

### Explain (a voice call with a chalk board)

The Explain tab shows, top to bottom: a status line (Ready / Listening / Thinking / Speaking, or why the call ended in
plain words), the chalk board, the current step's text as a caption, and one row of controls: **Start explain** /
**End**, **Stop** (while the agent speaks), **Mute microphone**, **Clear board**, **Back to video**, and an "Interrupt
by speaking" switch (on); the free minutes left appear once the relay reports them.

**Start explain**: the side view asks for the microphone (`getUserMedia` with echo cancellation, noise suppression and
gain control). If that fails, Chrome may simply not have shown the prompt in a side view: a full extension tab
`mic.html` opens once with an "Allow microphone" button, and you press Start again; if there is still no microphone,
the call runs without it and a text box under the board sends your questions. Then the service worker tells the tab's
content script to **pause the video** (`videoControl`; the content script acts only on messages from the extension
itself, and only the side view may ask) and answers for the tab asked about now (`explain-source.ts`): the stored-video
key of the live session only while it is live on that tab, otherwise the key of the tab's current link; and whether
the session's transcript lines may be used, which needs them to have been heard in that tab and the tab to still show
their video (live there, or its link still giving the session's key). The context is that video's stored sentences
from 120 s before to 5 s after the pause (spoken-language text, through `history-read.ts`), else those session lines,
the latest kept (200 sentences, 6,000 characters). An incognito tab uses the session's lines only, and only while the
session is live on it. With neither, Start stays disabled with "Play the video with Samjhao on first, then pause and
ask." Leaving the Explain tab or closing the side view while Start is still waiting (for the microphone prompt or the
service worker) cancels it: the microphone is released, the video is not paused (or is played again if this start
paused it) and the status stays at Ready. The call then opens its own WebSocket to the relay URL from Settings (`/explain` with the
"Subtitles in" language and the chosen voice), sends the context and `begin`, and the agent starts explaining.

What is sent to the relay during a call: microphone audio (only while the call runs and the microphone is not muted),
the transcript text of the context, and your questions. Never the page's link or title. It is metered as described in
[Explain call](#explain-call-ws-explain): the microphone's seconds count against your free minutes like the tab audio
of a live session.

You can interrupt by speaking or ask a follow-up by voice. The echo rule keeps the agent from interrupting itself: a
heard text counts as you only if, lower-cased and without punctuation, at least 2 of its words are not among the words
of the steps spoken in the last 8 seconds. While the agent speaks, such a text (partial or final) stops the playback at
once and sends `stop` (unless "Interrupt by speaking" is off); a final one of at least 2 words is sent as your
question. Stop always works. Closing the side view, leaving the Explain tab, End or **Back to video** ends the call;
Back to video also plays the video again. If the relay answers `mic_unavailable`, the microphone is released, the
text box appears and the status reads "I can't hear the microphone any more — type your question."; the call goes on.

The agent's voice uses the stream scheduler of the translated voice with larger caps (12 waiting, 240 s held), so no
step of an answer is dropped however far the speech runs ahead; `/live` keeps its caps (3 waiting, 60 s held).

The board (`board.ts`, drawn from the pure `board-plan.ts`) is an SVG, `viewBox="0 0 480 540"`, the side view's width,
dark green-black, with a chalk look (round caps and joins, a light `feTurbulence` + `feDisplacementMap` roughness and
the hand-writing font stack `"Caveat", "Segoe Print", "Comic Sans MS", cursive`; no font is bundled). Elements are made
with `createElementNS` and `setAttribute` / `textContent` only: nothing from the relay reaches `innerHTML`, an event
attribute, `href` or `style` text. A step's drawings and caption start when its audio actually starts playing (its
first chunk's time on the audio clock, not when it is scheduled up to 2 s ahead; the step before is completed at that
same moment; `step-starts.ts`) (at once without voice, each
step then shown for its `estMs`) and are revealed one after another across `min(estMs, the audio's real length once
known)`: shapes by stroke dash offset, text letter by letter; when the audio ends early, the step is completed.
`highlight` pulses the element with that id for 1.2 s, `erase` fades it out, `clear` wipes the board, and drawing an id
again replaces it. On an interrupt the step being drawn is completed at once and later ones are discarded. At most 150
elements stay (oldest removed). With `prefers-reduced-motion` steps appear without animation.

### History (stored on this device)

With "Remember transcripts and key frames on this device" on (the default), the extension remembers each video it
subtitles, **in this browser only**: the extension's own IndexedDB database `samjhao`, opened by the service worker
and the side view. Nothing is uploaded, there is no server or database for it, and the page's address and title are
never sent to the relay. `chrome.storage.local` still holds only settings. No new permission is needed.

What is stored, per video (one record per normalised link: `youtube:<video id>` for `watch?v=`, `youtu.be/`,
`/shorts/` and `/embed/` links; for other pages origin + path + query, without the fragment and the `utm_*`, `si`,
`feature`, `t` and `start` parameters):

- the record: link as first seen, tab title (at most 200 characters), site, first and last seen, duration when known,
  subtitle languages used, sentence and frame counts, and `framesUnavailable` when the picture cannot be read;
- each sentence: the video time it began (`videoSec`) and was cut (`videoEndSec`), the wall-clock time, spoken
  language and text, subtitle language and translation (or none), and `part` (`sentence` or `clause`);
- key frames (with "Keep key frames" on): JPEG at most 480 px wide (quality 0.6) with their video time.

How: while a session is live, the content script reports the video's `currentTime`, `duration`, `paused` and
playback rate (when not 1) once a second and on seeked / play / pause / ratechange. The video's link and title are
the tab's (they follow an in-page navigation such as YouTube's move from the home page to a video). The service
worker keeps the reports of the last minute (in `storage.session`) and writes each sentence to IndexedDB as soon as
its `final` arrives, stamped with the video and video time of the moment it was cut (`translateMs` before it
arrived), so a seek or a change of video after the cut does not move it; when the relay's `timing` for it arrives,
its start becomes that time minus `heardMs` at the playback rate (a page with no usable video, or no report in the 5 s
before the cut, gives no time). A record is created only by a video's first sentence, and at most 5 new records a
minute per session: a page that changes its link every few seconds cannot fill the history or push out stored
videos. Starting the same video again adds to its record. A sentence is stored once per subtitle language: the same
source text within 2 s of a stored row of the same language is not stored again, except that a translated one
replaces a stored row that has no translation (a failed translation is repaired on a re-watch); rows of other
languages are kept side by side. Once a second while playing, the content script draws a 32×18 greyscale thumbnail
and keeps a frame only when it differs from the last kept one by more than 12 (of 255) on average, never less than
4 s after the last one; the service worker does not store a frame within 2 s (video time) of a stored frame of the
same video, at most 300 per video. Frames that come before a video's first sentence are held in memory (at most 10,
the newest) and written with that sentence, else dropped. A cross-origin video that cannot be read stops the frames
for that page and sets `framesUnavailable` (protected video draws black: at most one black frame is kept); the
transcript still works.

Not stored: anything from an **incognito** tab (even when the extension is allowed there; the Transcript tab shows
only the session's list, as with "Remember" off), and **YouTube advertisements**: while the player shows an ad
(class `ad-showing`), no frames are taken, and sentences spoken during it are not stored and its length is not taken
as the video's. With "Remember" off, not even the page's link or title is kept in `storage.session`.

Limits: at most 50 videos (adding a 51st deletes the one seen least recently, with its sentences and frames), 5,000
sentences per video (the oldest dropped), 300 frames per video (then no new ones).

The **History** tab lists the stored videos, newest first: title, site, date, sentence and frame counts, languages,
and how much of the video has stored subtitles in the current "Subtitles in" language ("Hindi subtitles stored for
6:40 of 18:40"; ranges less than 3 s apart are merged). "Open" opens the link in a new tab, "View" shows its
transcript in the Transcript tab.

How to delete: "Delete" on a History row, "Clear this video" in the Transcript tab, or "Delete all" at the bottom of
History (each asks once more: press again within 4 s). A video's record, sentences and frames go in one transaction.
Removing the extension deletes the database too. Turning "Remember" off stops all writing (what is stored stays until
deleted); "Keep key frames" off stops new frames.

For Explain (and later features), `history-read.ts` is the read interface: `getVideo(key)`, `listVideos()`,
`getSentences(key, fromSec?, toSec?)`, `getFrames(key, fromSec?, toSec?)`, `nearestFrame(key, sec)` and
`coverage(key, targetLang)` (the merged `[fromSec, toSec]` ranges with translated sentences in that language; rows of
other languages and untranslated rows do not count).

Translated voice: with "Translated voice" the extension adds `&voice=1` to the relay URL. When the relay answers
`ready` with `voice: true`, the speech is played in the offscreen document and the original audio is turned down to at
most 15% (never above your "Original volume"). Everything plays at normal speed; when it falls behind, the relay makes
the speech itself faster. Streamed speech (`voiceStream: true`): sentences play in `id` order; each binary frame of the
sentence playing is converted to floats and scheduled straight after the previous one (with a 0.12 s lead only when
starting after silence), and frames of later sentences are held until their turn. Ids need not start at 0 or follow
each other: an id with no `audio_start` (such as a piece answered with `audio_end` `none`) holds nothing up, and a
waiting sentence whose `audio_end` comes without any frame is done at once. A sentence ends with its
`audio_end`, or, if that never comes, 5 s after its last frame or its turn, whichever is later (25 s when no frame
has come yet: the relay may take 8 s to a first byte or fall back to a whole clip, and ends every request within 20
s); the next one's turn comes once less than 2 s of audio is
still scheduled ahead (it then follows without a gap), so speech made faster than real time waits and counts toward
the backlog. Beyond 3 sentences waiting the oldest waiting one is
discarded, and held audio is capped at 60 s (oldest sentence first). Whole clips (`voiceStream: false`) are decoded and
played one at a time in `id` order, the oldest waiting dropped beyond 3. Stop, an error, a language change or an audio
change stop everything scheduled and clear the queues. When voice arrives while the audio context is suspended, the
context is asked to resume.

What the player did: per relay connection, the offscreen document counts sentences received, started, finished and
dropped (with the reason: `backlog`, more than 3 waiting; `held_cap`, the 60 s cap; `reset`, cut by a stop or
reconnect; `late_end`, released because its `audio_end` never came) and the audio queued ahead in seconds. It sends
these to the service worker at most once a second while they change, and the side view shows them under the delay
line: "Voice: 12 played · 1 dropped · 3.2 s queued" ("played" counts sentences played to their end; the reasons are in
the line's tooltip). The same counts, without the reasons, go to the relay as `client_stats` at most every 10 s and
when the connection is closed.

While live, a small line under the status shows the median delays of the last 10 sentences: "Delay: listen 1.2 s ·
translate 0.4 s · voice 0.6 s" (voice is the relay's `ttsFirstMs` plus the extension's queue time, first frame
received to playback start; left out when there is no voice). With clause cutting, "listen" is the time to each
cut piece. The offscreen document sends these numbers, and the player's counts, to the service worker only, which
keeps them in `chrome.storage.session` for the side view; no tab receives them. If voice was asked for but the
relay says `voice: false`, the original stays at full volume and the status reads "Voice isn't available for
Urdu; showing subtitles." (with the subtitle language's name). Audio (`audio`, `audio_*` and binary frames) goes only
to the offscreen document, never to the page's content script; the service worker forwards to a tab only `ready`,
`partial`, `final`, `usage` and `error`.

Chrome lets an extension capture a tab only after it was invoked on that tab, so the first start on a tab must come
from the toolbar icon or the shortcut ("Click the Samjhao icon in the toolbar (or press Alt+Shift+S) on the video's tab
to start." otherwise); after that the side view's Start also works. A tab that was already open when the extension was
installed or reloaded has no content script yet: a start injects it (`scripting`, allowed by `activeTab` after the
click), and where scripts cannot run (`chrome://` pages, the Web Store) the session does not start: "Samjhao can't run
on this page."

Options page (`chrome.storage.local`, like all settings): relay URL (default `ws://localhost:8787`; `wss://`, or
`ws://` only for `localhost`, `127.0.0.1` or `[::1]`, so tab audio never crosses a network unencrypted; a "Test
connection" button calls `/healthz`), dev user name (sent as `devUser`), and the language and size settings again. The
tab stays audible while captured; "Original volume" sets its level (translated voice turns it down from there).

Parts: the service worker (`background.ts`) starts and stops sessions and keeps their state in
`chrome.storage.session`; the offscreen document (`offscreen.ts`, `pcm-worklet.ts`) owns the tab audio and the
WebSocket, resampling to 16 kHz mono and sending 3,200-byte frames after `ready` (never more than 2 s held; a relay that
sends no `ready` within 10 s of opening ends the session with "Relay did not answer"); the content script
(`content.ts`, `ui.ts`, `fab.ts`) draws the button and subtitles inside one closed shadow root on a plain `div` host
(and removes its UI when the extension is reloaded, or a stale one from an earlier instance on start-up). Players that
fullscreen the bare `<video>` element, rather than a container as YouTube does, show no overlay in fullscreen: nothing
can be drawn inside a `<video>`. On a page without a `<video>` the content script runs no timer and no scroll or
pointer listener; it waits for a media event. Videos inside iframes are not handled yet. Only one tab is captured at a
time. The extension makes no network calls other than the WebSockets to the relay (`/live` from the offscreen
document, `/explain` from the side view) and the Options page's health check, and sends nothing about the page.

Protection against the page: a web page can make its content script send messages, so the content script may send
only `getState`, `openSidePanel`, `videoTime` and `frame`, and writes no settings; the service worker answers only
those from a tab, and only from the top frame of an active page (not one being prerendered or held in the
back/forward cache; such a page asks again once it is shown). `videoTime` and `frame` are ignored unless a session is
live on that very tab, and are type-checked and capped: times are finite numbers from 0 to 1,000,000 s, a frame is a
`data:image/jpeg;base64,` URL of at most 200 KB whose bytes start like a JPEG, at most 480×960, and the service worker
keeps frames at least 3.5 s apart and drops `videoTime` reports less than 200 ms apart whatever arrives. Stored titles and text are shown with `textContent` only; the
only URLs made from stored data are object URLs of frames the extension stored, and "Open" accepts only http(s)
links. `start`, `stop`, `clearTranscript`, `deleteVideo`, `deleteAllVideos` and `videoControl` are
accepted only from the side view, offscreen events (`offscreenStatus`, `offscreenRelay`, `offscreenTiming`,
`offscreenVoiceStats`) only from
the offscreen document, and the offscreen document
listens only to the service worker. In-page handlers ignore events the page made up (`isTrusted` false). Each start has
a random session id that the offscreen document echoes; late messages from an earlier session are dropped. A session
ends when its tab starts loading a page of another origin, and a page restored from the back/forward cache asks for the
state again.

Tests (`pnpm test`) cover the resampler, the subtitle state, the error messages, settings and relay URL rules, the
message guard and session-id filter, the button's visibility, position and fade rules, the side view's status line,
the relay message parser (including audio, streamed speech and timing), the voice rules (clip drop, original volume
while the voice speaks), the streamed-speech scheduler (order, lead, missing `audio_end`, backlog, 60 s cap, reset,
the first sentence after `ready`, ids with gaps, its counts and drop reasons), the voice counts (reporting rules,
`client_stats`, stored values, the side view line),
the frame parser and PCM conversion, the timing join and delay line, the transcript list (order, cap, clear, plain-text export), the language list and the built manifest,
and the history (on an in-memory store in place of IndexedDB): link normalisation, the duplicate rule, the frame keep
rule on synthetic thumbnails, time stamping, the `videoTime` / `frame` guard, eviction and cascade delete, coverage
and the covered-time figure, the export shape, `m:ss` and the read interface, and for Explain the drawing rule (the
same cases as the relay), the board plan (element specs, reveal schedule across `estMs`, early audio end, interrupt,
150 cap, highlight / erase / clear by id), the echo rule, the context builder (window, caps, fallback order), the
`/explain` message parser and the `videoControl` guard; the extension itself is loaded and tried in Chrome on the host.
