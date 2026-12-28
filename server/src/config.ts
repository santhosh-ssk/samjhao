export interface Speaker {
  readonly id: string;
  readonly label: string;
}

export interface Config {
  readonly port: number;
  readonly sarvamApiKey: string;
  readonly sttUrl: string;
  readonly translateUrl: string;
  readonly sttModel: string;
  readonly sttStreamType: string;
  readonly translateModel: string;
  /** Sent as `mode` with the primary model only; empty means no `mode`. */
  readonly translateMode: string;
  readonly translateMaxChars: number;
  /** Language codes the primary translate model supports. */
  readonly translateLangs: ReadonlySet<string>;
  readonly translateFallbackModel: string;
  readonly translateFallbackMaxChars: number;
  readonly authDisabled: boolean;
  readonly userFreeMinutes: number;
  readonly dailyBudgetInr: number;
  readonly totalBudgetInr: number;
  readonly maxSessionMinutes: number;
  readonly maxConcurrent: number;
  readonly sttInrPerMin: number;
  readonly translateInrPer1k: number;
  /** Empty means the voice feature is off. */
  readonly ttsModel: string;
  readonly ttsUrl: string;
  /** The default persona (also the first of `ttsSpeakers` unless that list puts it elsewhere). */
  readonly ttsSpeaker: string;
  /** Personas a client may choose from; empty when voice is off. */
  readonly ttsSpeakers: readonly Speaker[];
  /** Language codes speech can be made in. */
  readonly ttsLangs: ReadonlySet<string>;
  readonly ttsMaxChars: number;
  readonly ttsCodec: 'mp3' | 'wav';
  readonly ttsSampleRate: number;
  readonly ttsPace: number;
  /** Highest pace asked for when the voice is fitted to the speaker's time and the backlog (never below `ttsPace`). */
  readonly ttsPaceMax: number;
  /** Starting estimate of speech characters per second at pace 1.0; each session then learns its own. */
  readonly ttsCharsPerSec: number;
  readonly ttsInrPer1k: number;
  /** Speech is synthesised with the HTTP stream endpoint and forwarded as it arrives; false is the whole-clip call. */
  readonly ttsStreaming: boolean;
  readonly ttsStreamUrl: string;
  /** PCM sample rate asked of the stream endpoint (and of the whole-clip call used as its fallback). */
  readonly ttsStreamSampleRate: number;
  /** Sent as `silence_duration_ms` on the speech-to-text connection; undefined sends nothing. */
  readonly sttSilenceMs: number | undefined;
  /** Shortest piece cut at a clause mark; 0 switches clause cutting off. */
  readonly segmentClauseMinChars: number;
  /** Un-emitted words pending longer than this are cut; 0 switches the wait limit off. */
  readonly segmentMaxWaitMs: number;
  /** Chat model of the Explain call; empty means the feature is off. */
  readonly explainModel: string;
  readonly explainChatUrl: string;
  /** Sent as `reasoning_effort` only when not empty. */
  readonly explainReasoningEffort: string;
  /** `max_tokens` per answer. */
  readonly explainMaxTokens: number;
  readonly explainTemperature: number;
  readonly explainMaxMinutes: number;
  readonly explainMaxTurns: number;
  /** Most transcript characters a call's `context` may hold (the latest are kept). */
  readonly explainContextChars: number;
  readonly explainInrPer1MIn: number;
  readonly explainInrPer1MOut: number;
}

type Env = Record<string, string | undefined>;

function str(env: Env, name: string, def: string): string {
  const v = env[name];
  return v === undefined || v === '' ? def : v;
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new Error(`${name} is required but not set`);
  return v.trim();
}

function positiveInt(env: Env, name: string): number {
  const n = Number(required(env, name));
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid number for ${name}: expected a positive integer`);
  return n;
}

function langList(env: Env, name: string): ReadonlySet<string> {
  const codes = required(env, name)
    .split(',')
    .map((c) => c.trim());
  if (codes.some((c) => c === '')) throw new Error(`Invalid ${name}: expected comma-separated language codes`);
  return new Set(codes);
}

function num(env: Env, name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid number for ${name}: expected a non-negative number`);
  }
  return n;
}

/** A persona id, as accepted from `TTS_SPEAKER(S)` and from a client's `speaker`. */
export const SPEAKER_ID = /^[A-Za-z0-9_:.-]{1,64}$/;
const SPEAKER_LABEL = /^[\p{L}\p{M}\p{N} ()-]{1,40}$/u;
const MAX_SPEAKERS = 30;

/** `TTS_SPEAKERS` (`id=Label,...`) with the default persona put in front when it is missing. */
function speakerList(env: Env, def: string): readonly Speaker[] {
  if (def !== '' && !SPEAKER_ID.test(def)) throw new Error('Invalid value for TTS_SPEAKER: expected letters, digits and _ : . -');
  const out: Speaker[] = [];
  const raw = (env['TTS_SPEAKERS'] ?? '').trim();
  if (raw !== '') {
    for (const entry of raw.split(',')) {
      const at = entry.indexOf('=');
      const id = (at < 0 ? entry : entry.slice(0, at)).trim();
      const label = at < 0 ? id : entry.slice(at + 1).trim();
      if (!SPEAKER_ID.test(id) || !SPEAKER_LABEL.test(label) || out.some((s) => s.id === id)) {
        throw new Error('Invalid TTS_SPEAKERS: expected comma-separated id=Label pairs, ids unique, labels up to 40 characters');
      }
      out.push({ id, label });
    }
  }
  if (def !== '' && !out.some((s) => s.id === def)) out.unshift({ id: def, label: def });
  if (out.length > MAX_SPEAKERS) throw new Error(`Invalid TTS_SPEAKERS: at most ${MAX_SPEAKERS} entries`);
  return out;
}

const TTS_SAMPLE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
const TTS_STREAM_SAMPLE_RATES = [8000, 16000, 22050, 24000];

/** Reads the voice settings. Model-specific values are required only when `TTS_MODEL` is set. */
function loadTts(
  env: Env,
): Pick<
  Config,
  | 'ttsModel'
  | 'ttsUrl'
  | 'ttsSpeaker'
  | 'ttsSpeakers'
  | 'ttsLangs'
  | 'ttsMaxChars'
  | 'ttsCodec'
  | 'ttsSampleRate'
  | 'ttsPace'
  | 'ttsPaceMax'
  | 'ttsCharsPerSec'
  | 'ttsInrPer1k'
  | 'ttsStreaming'
  | 'ttsStreamUrl'
  | 'ttsStreamSampleRate'
> {
  const ttsModel = (env['TTS_MODEL'] ?? '').trim();
  const on = ttsModel !== '';
  const codec = str(env, 'TTS_CODEC', 'mp3').trim();
  if (codec !== 'mp3' && codec !== 'wav') throw new Error('Invalid value for TTS_CODEC: expected mp3 or wav');
  const sampleRate = num(env, 'TTS_SAMPLE_RATE', 22050);
  if (!TTS_SAMPLE_RATES.includes(sampleRate)) {
    throw new Error(`Invalid number for TTS_SAMPLE_RATE: expected one of ${TTS_SAMPLE_RATES.join(', ')}`);
  }
  const pace = num(env, 'TTS_PACE', 1.0);
  if (pace < 0.5 || pace > 2) throw new Error('Invalid number for TTS_PACE: expected 0.5-2.0');
  const paceMax = num(env, 'TTS_PACE_MAX', 1.5);
  if (paceMax < 1 || paceMax > 2) throw new Error('Invalid number for TTS_PACE_MAX: expected 1.0-2.0');
  if (pace > paceMax) throw new Error('Invalid number for TTS_PACE: must not be above TTS_PACE_MAX');
  const charsPerSec = num(env, 'TTS_CHARS_PER_SEC', 14);
  if (charsPerSec < 5 || charsPerSec > 40) throw new Error('Invalid number for TTS_CHARS_PER_SEC: expected 5-40');
  const streaming = str(env, 'TTS_STREAMING', '1').trim();
  if (streaming !== '0' && streaming !== '1') throw new Error('Invalid value for TTS_STREAMING: expected 0 or 1');
  const streamRate = num(env, 'TTS_STREAM_SAMPLE_RATE', 24000);
  if (!TTS_STREAM_SAMPLE_RATES.includes(streamRate)) {
    throw new Error(`Invalid number for TTS_STREAM_SAMPLE_RATE: expected one of ${TTS_STREAM_SAMPLE_RATES.join(', ')}`);
  }
  const speaker = on ? required(env, 'TTS_SPEAKER') : (env['TTS_SPEAKER'] ?? '').trim();
  const maxCharsSet = (env['TTS_MAX_CHARS'] ?? '').trim() !== '';
  return {
    ttsModel,
    ttsUrl: str(env, 'TTS_URL', 'https://api.sarvam.ai/text-to-speech'),
    ttsSpeaker: speaker,
    // a bad list fails start-up even while voice is off; with voice off no persona is offered
    ttsSpeakers: speakerList(env, on ? speaker : '').filter(() => on),
    ttsLangs: on ? langList(env, 'TTS_LANGS') : new Set<string>(),
    ttsMaxChars: on || maxCharsSet ? positiveInt(env, 'TTS_MAX_CHARS') : 0,
    ttsCodec: codec,
    ttsSampleRate: sampleRate,
    ttsPace: pace,
    ttsPaceMax: paceMax,
    ttsCharsPerSec: charsPerSec,
    ttsInrPer1k: num(env, 'TTS_INR_PER_1K', 3.0),
    ttsStreaming: streaming === '1',
    ttsStreamUrl: str(env, 'TTS_STREAM_URL', 'https://api.sarvam.ai/text-to-speech/stream'),
    ttsStreamSampleRate: streamRate,
  };
}

function sttSilence(env: Env): number | undefined {
  const raw = (env['STT_SILENCE_MS'] ?? '').trim();
  if (raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 200 || n > 2000) {
    throw new Error('Invalid number for STT_SILENCE_MS: expected an integer 200-2000');
  }
  return n;
}

/** An integer in `min`-`max`, or 0 (off); unset or empty gives `def`. */
function intOrOff(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || (n !== 0 && (n < min || n > max))) {
    throw new Error(`Invalid number for ${name}: expected 0 (off) or an integer ${min}-${max}`);
  }
  return n;
}

/** A positive integer with a default when unset or empty. */
function intDef(env: Env, name: string, def: number): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid number for ${name}: expected a positive integer`);
  return n;
}

/** Reads the Explain call's settings; the model name comes only from the environment (or the defaults file). */
function loadExplain(
  env: Env,
): Pick<
  Config,
  | 'explainModel'
  | 'explainChatUrl'
  | 'explainReasoningEffort'
  | 'explainMaxTokens'
  | 'explainTemperature'
  | 'explainMaxMinutes'
  | 'explainMaxTurns'
  | 'explainContextChars'
  | 'explainInrPer1MIn'
  | 'explainInrPer1MOut'
> {
  const temperature = num(env, 'EXPLAIN_TEMPERATURE', 0.4);
  if (temperature > 2) throw new Error('Invalid number for EXPLAIN_TEMPERATURE: expected 0-2');
  const effort = (env['EXPLAIN_REASONING_EFFORT'] ?? '').trim();
  if (effort !== '' && !/^[a-z]{1,20}$/.test(effort)) {
    throw new Error('Invalid value for EXPLAIN_REASONING_EFFORT: expected a lower-case word');
  }
  return {
    explainModel: (env['EXPLAIN_MODEL'] ?? '').trim(),
    explainChatUrl: str(env, 'EXPLAIN_CHAT_URL', 'https://api.sarvam.ai/v2/chat/completions'),
    explainReasoningEffort: effort,
    explainMaxTokens: intDef(env, 'EXPLAIN_MAX_TOKENS', 600),
    explainTemperature: temperature,
    explainMaxMinutes: num(env, 'EXPLAIN_MAX_MINUTES', 10),
    explainMaxTurns: intDef(env, 'EXPLAIN_MAX_TURNS', 30),
    explainContextChars: intDef(env, 'EXPLAIN_CONTEXT_CHARS', 6000),
    explainInrPer1MIn: num(env, 'EXPLAIN_INR_PER_1M_IN', 10),
    explainInrPer1MOut: num(env, 'EXPLAIN_INR_PER_1M_OUT', 25),
  };
}

/** Reads all configuration from the given environment. Throws a clear message on bad input. */
export function loadConfig(env: Env = process.env): Config {
  const key = env['SARVAM_API_KEY'];
  if (key === undefined || key.trim() === '') {
    throw new Error('SARVAM_API_KEY is required but not set');
  }
  const port = num(env, 'PORT', 8787);
  if (!Number.isInteger(port) || port > 65535) throw new Error('Invalid number for PORT: expected 0-65535');
  return Object.freeze({
    port,
    sarvamApiKey: key.trim(),
    sttUrl: str(env, 'SARVAM_STT_URL', 'wss://api.sarvam.ai/speech-to-text-realtime/ws'),
    translateUrl: str(env, 'SARVAM_TRANSLATE_URL', 'https://api.sarvam.ai/translate'),
    sttModel: required(env, 'STT_MODEL'),
    sttStreamType: required(env, 'STT_STREAM_TYPE'),
    sttSilenceMs: sttSilence(env),
    segmentClauseMinChars: intOrOff(env, 'SEGMENT_CLAUSE_MIN_CHARS', 45, 20, 200),
    segmentMaxWaitMs: intOrOff(env, 'SEGMENT_MAX_WAIT_MS', 6_000, 2_000, 20_000),
    translateModel: required(env, 'TRANSLATE_MODEL'),
    translateMode: (env['TRANSLATE_MODE'] ?? '').trim(),
    translateMaxChars: positiveInt(env, 'TRANSLATE_MAX_CHARS'),
    translateLangs: langList(env, 'TRANSLATE_LANGS'),
    translateFallbackModel: required(env, 'TRANSLATE_FALLBACK_MODEL'),
    translateFallbackMaxChars: positiveInt(env, 'TRANSLATE_FALLBACK_MAX_CHARS'),
    authDisabled: env['AUTH_DISABLED'] === '1',
    userFreeMinutes: num(env, 'USER_FREE_MINUTES', 10),
    dailyBudgetInr: num(env, 'DAILY_BUDGET_INR', 200),
    totalBudgetInr: num(env, 'TOTAL_BUDGET_INR', 800),
    maxSessionMinutes: num(env, 'MAX_SESSION_MINUTES', 20),
    maxConcurrent: num(env, 'MAX_CONCURRENT', 3),
    sttInrPerMin: num(env, 'STT_INR_PER_MIN', 0.49),
    translateInrPer1k: num(env, 'TRANSLATE_INR_PER_1K', 2.0),
    ...loadTts(env),
    ...loadExplain(env),
  });
}
