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
- Low-delay voice, round 2 (branch `agent/voice`):
  - Relay: speech from Sarvam's HTTP stream endpoint as raw PCM (`TTS_STREAMING`, `TTS_STREAM_URL`,
    `TTS_STREAM_SAMPLE_RATE`), forwarded as it arrives: `audio_start`, binary frames (4-byte id + even PCM),
    `audio_end`; `ready.voiceStream`. 20 s / 8 s-without-a-byte timeouts; one whole-clip fallback (PCM, WAV header
    stripped) when the stream fails before its first byte; no retry after bytes; client disconnect aborts requests.
    Every attempt metered, fallback included. `TTS_STREAMING=0` keeps round 1's `audio` messages.
  - Pace instead of pitch: the relay sets `pace` from its backlog (×1.1 with one waiting, ×1.2 with more, at most
    2.0); the extension's faster playback rates are gone.
  - Timing per sentence (`heardMs`, `translateMs`, `ttsFirstMs`, `ttsTotalMs`) as a `timing` message; session-end log
    has p50/p95 per stage and counts of skipped, failed and 429. Optional `STT_SILENCE_MS`.
  - Extension: pure streamed-speech scheduler (id order, 0.12 s lead after silence, 5 s release without `audio_end`,
    backlog of 3, 60 s held cap) with a thin Web Audio layer in the offscreen document; the side view shows "Delay:
    listen · translate · voice" from the last 10 sentences. Timing goes to the service worker and
    `chrome.storage.session` only, never to a tab.
  - Offline tests: fake chunked stream endpoint with injected delays and a hand-moved clock; scheduler, frame parser
    and timing tests. Not yet tried against Sarvam or in a browser.
  - Review fixes: the next streamed sentence starts only when under 2 s of audio is scheduled ahead (speech made
    faster than real time no longer piles up, and the backlog rule applies); a sentence cut off for a slow client ends
    as `tts_failed` on the fallback path too; `translateMs` uses the injected clock.
- Voice round 3 (branch `agent/voice`), after a live test (English lecture to Tamil) showed 5-13 s lost waiting for
  full stops, voice about twice as long as the speech, and no record of what the player dropped:
  - Segmenter: cuts at the last clause mark (`,` `;` `:` or a dash, followed by another word) once the piece has
    `SEGMENT_CLAUSE_MIN_CHARS` (45) characters and 4 words; a sentence under 20 characters goes out with the next
    clause instead of waiting for the next full stop; a wait limit (`SEGMENT_MAX_WAIT_MS`, 6 s, 8 words) cuts leaving
    the newest 2 words, checked on each partial and the limit tick. Injected clock. `0` switches either off;
    `SEGMENT_CLAUSE_MIN_CHARS=0` gives round 2's cuts. `final` gains `part` (`clause` or `sentence`).
  - Relay: the voice is fitted to the speaker's time: `pace` = estimated length (chars ÷ chars per second) ÷ the
    piece's `heardMs` (at least 1.5 s), between `TTS_PACE` and `TTS_PACE_MAX` (1.5), backlog factor on top. Chars per
    second starts at `TTS_CHARS_PER_SEC` (14) and is learned per session from the streamed audio (moving average,
    weight 0.3, kept within 5-40). `timing` gains `pace` and `audioMs`. A piece without speech gets `audio_end`
    `"error":"none"`. `client_stats` from the client is logged in `session_end` (numbers only) and otherwise ignored.
  - Extension: the player counts received, started, finished and dropped (`backlog`, `held_cap`, `reset`,
    `late_end`) and the queued audio; the side view shows "Voice: 12 played · 1 dropped · 3.2 s queued" and the
    relay gets the counts every 10 s and at stop. First-sentence path reviewed: an `audio_end` without frames no
    longer takes a place in the backlog, the missing-`audio_end` wait starts at a sentence's turn, and a suspended
    audio context is resumed when voice arrives.
  - Offline tests for all of it (the live fixture among them). Not yet tried against Sarvam or in a browser.
  - Review fixes: word alignment ignores tokens without letters or digits (a revised ` - ` no longer loses a word) and,
    when the last emitted word is revised ("buy" to "by"), aligns on the words before it, so the next word is not
    lost; the player waits 25 s (not 5 s) for a sentence's first frame, so a slow first byte or whole-clip fallback
    still plays; the backlog pace test no longer depends on which of two requests reaches the fake server first.
- Round 4, voice persona (the voice sounded like an old person): the Settings tab has a Voice dropdown.
  - Relay: `TTS_SPEAKERS` (`id=Label` list, only from the environment; `TTS_SPEAKER` stays the default and is put in
    front if missing; invalid entries fail start-up). `ready` gains `voices` and `voiceId` when voice is on. `/live`
    takes `&speaker=<id>`; an id outside the list closes with `bad_speaker`; it is used for the stream and the
    whole-clip call alike and logged as `speakerIndex` only. `defaults.conf` lists six personas.
  - Extension: setting `voiceSpeaker` (`''` = default); the service worker keeps the last list in
    `chrome.storage.session`; the dropdown shows only with "Translated voice" ("Start once to load voices" before any
    list); a change reconnects without a new capture and clears the queue; a saved persona missing from a new list (or
    `bad_speaker`) falls back to `''` with a status line. The URL builder adds `&speaker=` only with voice and a valid id.
  - Offline tests for both sides. Not yet tried against Sarvam or in a browser.

## 2026-12-26

- Voice round 5, segmenter review fixes (live: 22 pieces voiced, none dropped, but the Tamil voice said "but, but"):
  - A carried fragment loses its last 1 to 3 words when the next text starts with the same words (case and
    punctuation ignored), so `But` + `But something…` is said once.
  - When the word before the last emitted word is revised ("ideas but" to "identities. But"), alignment uses the last
    emitted word alone (nearest occurrence, within one word of its old position) before falling back to character
    position. As a last guard, after a piece that ends in a word (no punctuation), a next piece of the same utterance
    (or starting with a carry) that starts with that word drops it. Repeats inside one piece and after punctuation
    ("…of that. That is", "very, very") are kept.
  - Independent review: two word-loss paths found and fixed before merge (single-word alignment jumping to a later
    copy of the word; the guard dropping "very, very" across a comma cut).
  - Words include combining marks (and the Indic joiners), so a wait-limit cut no longer splits a Hindi or Tamil word
    such as `चाहिए`; a 240-character run without whitespace is not cut before a combining mark either.
  - A partial shorter than the emitted text no longer moves the emitted point back (nothing said again on regrowth),
    and a partial for an utterance that already has its final is ignored.
  - README: `TTS_MODEL`, `TTS_SPEAKER` and `TTS_SPEAKERS` must be set together (a persona of another model fails
    upstream with no other sign).
  - Offline tests, one per finding. Not yet tried against Sarvam.
- Story history (extension only; the relay is unchanged and receives nothing new):
  - Each video is remembered in the extension's own IndexedDB (`samjhao`): one record per normalised link
    (`youtube:<id>` for every YouTube form; otherwise origin + path + query without the fragment and tracking
    parameters), its sentences with the video time they began and were cut, and key frames (JPEG, at most 480 px
    wide). Nothing is uploaded; `chrome.storage.local` still holds only settings; no new permission.
  - While live, the content script reports the video's time once a second and on seeked / play / pause, and sends a
    frame when a 32×18 greyscale thumbnail differs from the last kept one by more than 12 of 255 (at least 4 s apart,
    at most 300 per video; a protected or cross-origin video records `framesUnavailable`). The service worker writes
    each sentence when it arrives, stamped with the latest reported time, and corrects its start by the relay's
    `heardMs` when the timing arrives. Re-watching does not store a sentence twice (same text within 2 s).
  - `videoTime` and `frame` are accepted only from the live session's own tab (top frame, active page), type-checked
    and size-capped (frame data URL at most 200 KB, JPEG only, at most 480×960).
  - Limits: 50 videos (the least recently seen is deleted with its rows), 5,000 sentences per video (oldest dropped),
    300 frames per video.
  - Side view: the Transcript tab shows the current video's stored transcript with `m:ss` times and inline frame
    thumbnails, Copy, Export (JSON), Export with frames, Clear this video; a new History tab lists stored videos with
    counts, languages and how much is covered in the current subtitle language ("6:40 of 18:40"), with Open, View,
    Delete and Delete all (each delete asks once more). Settings: "Remember transcripts and key frames on this
    device" and "Keep key frames", both on by default.
  - `history-read.ts`: the read interface for the later Explain feature (`getVideo`, `listVideos`, `getSentences`,
    `getFrames`, `nearestFrame`, `coverage`).
  - Offline tests on an in-memory store: link normalisation, duplicate rule, frame keep rule, time stamping, guard,
    eviction and cascade delete, coverage, export shape, `m:ss`, read interface. Not yet tried in a browser.
  - Independent review: two essential findings fixed before merge (the video time stopped being reported while the
    tab was hidden, so sentences heard from another tab had no time; a record could keep the previous video's title
    after a YouTube in-page move: the latest non-empty title now wins). Also fixed: `videoTime` reports under 200 ms
    apart are dropped, frame base64 must be whole groups, detached thumbnails are no longer observed, "Clear this
    video" on a past video leaves the live list alone. Deferred items are listed in the review record.
- Story history, round 2 (independent review fixes; extension only, no new permission or dependency):
  - The video's link and title come from the tab, not the sender: after YouTube's in-page move from the home page to
    a video, every video was merged into the home page's record.
  - Sentences are kept per subtitle language: a re-watch in another language is stored beside the first, and a
    translated sentence replaces a stored untranslated one (a failed translation is repaired). Coverage counts only
    translated rows of the asked language.
  - A record is created only by a video's first sentence, at most 5 new ones a minute per session; video times and
    frames never create one (frames before the first sentence are held in memory, at most 10). A page changing its
    link and picture every few seconds can no longer push out the stored videos.
  - Nothing is stored from an incognito tab; YouTube advertisements (`ad-showing`) are not recorded (no frames, no
    sentences, no ad length as duration); a frame within 2 s of a stored frame of the same video is not stored again.
  - Sentence times come from the last minute of reported times: the video time at the cut (`translateMs` before the
    final arrived), start at the playback rate; a seek or change of video after the cut no longer moves the sentence.
  - A write that throws part-way aborts the whole transaction; with "Remember" off no link or title is kept in
    `storage.session`; turning "Remember" off cancels a stored-transcript load in progress.
  - Offline tests, one per decision, including both reproductions (tab link vs sender link; untranslated, Hindi,
    Tamil). Not yet tried in a browser.
- Story explain (relay and extension; no new dependency or manifest permission; `/live` unchanged):
  - Relay `WS /explain?lang=&speaker=` (`server/src/explain.ts`): a voice call that explains the paused video. Mic
    audio → Sarvam speech-to-text (forwarded to the client as `heard`; the client decides `ask` or `stop`), questions →
    Sarvam chat model (streamed server-sent events, `chat.ts`), each answer line → a `step` with checked drawing
    commands, spoken with the streamed speech call (2 at a time). Interrupt aborts the chat and every speech request
    of the turn at once; nothing of it is sent afterwards.
  - Configuration from the environment only (`EXPLAIN_*`; empty `EXPLAIN_MODEL` switches it off with
    `explain_unavailable`); the model name lives in `server/defaults.conf`.
  - Shared with `/live`: sign-in parsing (`auth.ts`), slot and budget checks (`Limits`), usage writing
    (`UsageWriter`). `UsageRecord` gains `llmInTokens` / `llmOutTokens`; chat input is metered at send as characters ÷
    3, output as it arrives, topped up (never down) from the usage chunk. Limits before each turn, at
    `EXPLAIN_MAX_MINUTES` and `EXPLAIN_MAX_TURNS`; one concurrency slot per call; logs counts and timings only, with the
    first-step delay p50/p95.
  - The model writes one JSON object per line (`explain-prompt.ts` teaches it); lines are parsed as they complete, at
    most 12 steps, 220 characters each. One drawing rule (`draw.ts`) on the relay and again in the extension (the two
    files are the same; a test compares them).
  - Extension: the Explain tab (status, chalk board, caption, Start/End, Stop, Mute microphone, Clear board, Back to
    video, "Interrupt by speaking"); the call runs in the side view with its own WebSocket, the microphone through the
    existing worklet and resampler, and the agent's voice through the existing stream scheduler. Echo rule: a `heard`
    counts as the user only with 2 words not spoken by the agent in the last 8 s. `mic.html` asks for the microphone
    when the side view cannot; without one, questions are typed. Start pauses the video (`videoControl` through the
    service worker to the content script) and sends the stored transcript from 120 s before to 5 s after the pause
    (else the session's lines); never the link or title. Board: SVG built with `createElementNS` / `setAttribute` /
    `textContent` only, steps revealed with their audio, 150 elements at most, reduced motion respected.
  - Offline tests: relay against fake speech-to-text, chat and speech servers with a hand-moved clock (parser,
    validator, step and audio order, interrupt, token metering and rupees by hand, every refusal, feature off,
    `bad_lang`, `bad_speaker`, bad and oversize messages, voice off, first-byte and total timeouts, clean logs);
    extension pure logic (validator, board plan, echo rule, context builder, message parser, `videoControl` guard).
    Not yet tried against Sarvam or in a browser.
- Story explain, round 2 (2026-12-26), fixes from the independent review (no new dependency or permission; `/live`
  behaviour and tests unchanged):
  - The stream scheduler's caps are constructor options (defaults 3 waiting / 60 s held, as before); the Explain call
    passes 12 / 240 s, so an 8-step answer no longer plays only steps 1, 6, 7, 8.
  - Truncated or misformatted JSON is never spoken: `finish_reason` `length` is read, JSON-looking lines give only a
    complete `say`, arrays of steps and pretty-printed objects are parsed, lone brackets are skipped.
  - The Explain context describes the tab asked about now (`explain-source.ts`): no old transcript after a stop and
    another video, none of another tab's or an incognito session's lines.
  - Leaving the Explain tab while Start waits cancels it (microphone released, video left as it was).
  - Board and caption start when the step's audio really plays (`step-starts.ts`), not up to 2 s early.
  - `mic_unavailable` (once, at the speech-to-text open cap; the client shows the text box), an `error` inside a 200
    chat stream and a zero-step answer end with `error`.
  - `path.d` numbers are clamped to the board in both copies of the drawing rule.

Next:
- Load the Explain build on the host: microphone prompt in the side view and `mic.html`, pause and play on YouTube, the
  board's timing with real speech, interrupting by voice with speakers (echo), and a live chat call (grade the JSON
  line format and the drawings in Hindi and Tamil before a demo).
- Load the history build on the host: a YouTube video end to end (transcript times, frames, History, export, delete),
  a protected video (frames unavailable), re-watching a part (no duplicates), and a service worker restart mid-session.
- Load and try the extension on the host (YouTube, fullscreen, language switch, relay down, translated voice).
- Live test of streamed speech against Sarvam: confirm the stream answers raw `linear16` without a header, and read
  the delay line and `session_end` percentiles on real videos.
- Live test of round 3: grade clause-cut translations on saved text (Tamil first) before a demo, and compare the
  side view's "Voice" line with `session_end`'s `client*` fields.
- Sign-in (replaces `AUTH_DISABLED` development users).
- Pause-and-explain / quiz.
- Persistent `UsageStore`.
