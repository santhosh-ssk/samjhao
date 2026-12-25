export const MAYURA_LANGS: ReadonlySet<string> = new Set([
  'bn-IN', 'en-IN', 'gu-IN', 'hi-IN', 'kn-IN', 'ml-IN',
  'mr-IN', 'od-IN', 'pa-IN', 'ta-IN', 'te-IN',
]);

export const ALL_LANGS: ReadonlySet<string> = new Set([
  ...MAYURA_LANGS,
  'as-IN', 'brx-IN', 'doi-IN', 'kok-IN', 'ks-IN', 'mai-IN',
  'mni-IN', 'ne-IN', 'sa-IN', 'sat-IN', 'sd-IN', 'ur-IN',
]);

/** The speech service names Odia `or-IN`; the translate service names it `od-IN`. */
export function toTranslateCode(code: string): string {
  return code === 'or-IN' ? 'od-IN' : code;
}

export function pickTranslateModel(
  source: string,
  target: string,
  primary: string,
  fallback: string,
): string {
  const s = toTranslateCode(source);
  const t = toTranslateCode(target);
  return MAYURA_LANGS.has(s) && MAYURA_LANGS.has(t) ? primary : fallback;
}
