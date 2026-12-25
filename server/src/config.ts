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
  readonly ttsSpeaker: string;
  /** Language codes speech can be made in. */
  readonly ttsLangs: ReadonlySet<string>;
  readonly ttsMaxChars: number;
  readonly ttsCodec: 'mp3' | 'wav';
  readonly ttsSampleRate: number;
  readonly ttsPace: number;
  readonly ttsInrPer1k: number;
  /** Speech is synthesised with the HTTP stream endpoint and forwarded as it arrives; false is the whole-clip call. */
  readonly ttsStreaming: boolean;
  readonly ttsStreamUrl: string;
  /** PCM sample rate asked of the stream endpoint (and of the whole-clip call used as its fallback). */
  readonly ttsStreamSampleRate: number;
  /** Sent as `silence_duration_ms` on the speech-to-text connection; undefined sends nothing. */
  readonly sttSilenceMs: number | undefined;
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
  | 'ttsLangs'
  | 'ttsMaxChars'
  | 'ttsCodec'
  | 'ttsSampleRate'
  | 'ttsPace'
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
  const streaming = str(env, 'TTS_STREAMING', '1').trim();
  if (streaming !== '0' && streaming !== '1') throw new Error('Invalid value for TTS_STREAMING: expected 0 or 1');
  const streamRate = num(env, 'TTS_STREAM_SAMPLE_RATE', 24000);
  if (!TTS_STREAM_SAMPLE_RATES.includes(streamRate)) {
    throw new Error(`Invalid number for TTS_STREAM_SAMPLE_RATE: expected one of ${TTS_STREAM_SAMPLE_RATES.join(', ')}`);
  }
  const maxCharsSet = (env['TTS_MAX_CHARS'] ?? '').trim() !== '';
  return {
    ttsModel,
    ttsUrl: str(env, 'TTS_URL', 'https://api.sarvam.ai/text-to-speech'),
    ttsSpeaker: on ? required(env, 'TTS_SPEAKER') : (env['TTS_SPEAKER'] ?? '').trim(),
    ttsLangs: on ? langList(env, 'TTS_LANGS') : new Set<string>(),
    ttsMaxChars: on || maxCharsSet ? positiveInt(env, 'TTS_MAX_CHARS') : 0,
    ttsCodec: codec,
    ttsSampleRate: sampleRate,
    ttsPace: pace,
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
  });
}
