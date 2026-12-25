export interface Config {
  readonly port: number;
  readonly sarvamApiKey: string;
  readonly sttUrl: string;
  readonly translateUrl: string;
  readonly sttModel: string;
  readonly sttStreamType: string;
  readonly translateModel: string;
  readonly translateMode: string;
  readonly translateFallbackModel: string;
  readonly authDisabled: boolean;
  readonly userFreeMinutes: number;
  readonly dailyBudgetInr: number;
  readonly totalBudgetInr: number;
  readonly maxSessionMinutes: number;
  readonly maxConcurrent: number;
  readonly sttInrPerMin: number;
  readonly translateInrPer1k: number;
}

type Env = Record<string, string | undefined>;

function str(env: Env, name: string, def: string): string {
  const v = env[name];
  return v === undefined || v === '' ? def : v;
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
    sttModel: str(env, 'STT_MODEL', 'saaras:v4'),
    sttStreamType: str(env, 'STT_STREAM_TYPE', 'balanced'),
    translateModel: str(env, 'TRANSLATE_MODEL', 'mayura:v1'),
    translateMode: str(env, 'TRANSLATE_MODE', 'code-mixed'),
    translateFallbackModel: str(env, 'TRANSLATE_FALLBACK_MODEL', 'sarvam-translate:v1'),
    authDisabled: env['AUTH_DISABLED'] === '1',
    userFreeMinutes: num(env, 'USER_FREE_MINUTES', 10),
    dailyBudgetInr: num(env, 'DAILY_BUDGET_INR', 200),
    totalBudgetInr: num(env, 'TOTAL_BUDGET_INR', 800),
    maxSessionMinutes: num(env, 'MAX_SESSION_MINUTES', 20),
    maxConcurrent: num(env, 'MAX_CONCURRENT', 3),
    sttInrPerMin: num(env, 'STT_INR_PER_MIN', 0.49),
    translateInrPer1k: num(env, 'TRANSLATE_INR_PER_1K', 2.0),
  });
}
