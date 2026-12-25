export interface Language {
  code: string;
  english: string;
  native: string;
}

/** Every target language the relay accepts, with its name in English and in its own script. */
export const LANGUAGES: readonly Language[] = [
  { code: 'as-IN', english: 'Assamese', native: 'অসমীয়া' },
  { code: 'bn-IN', english: 'Bengali', native: 'বাংলা' },
  { code: 'brx-IN', english: 'Bodo', native: 'बड़ो' },
  { code: 'doi-IN', english: 'Dogri', native: 'डोगरी' },
  { code: 'en-IN', english: 'English', native: 'English' },
  { code: 'gu-IN', english: 'Gujarati', native: 'ગુજરાતી' },
  { code: 'hi-IN', english: 'Hindi', native: 'हिन्दी' },
  { code: 'kn-IN', english: 'Kannada', native: 'ಕನ್ನಡ' },
  { code: 'kok-IN', english: 'Konkani', native: 'कोंकणी' },
  { code: 'ks-IN', english: 'Kashmiri', native: 'کٲشُر' },
  { code: 'mai-IN', english: 'Maithili', native: 'मैथिली' },
  { code: 'ml-IN', english: 'Malayalam', native: 'മലയാളം' },
  { code: 'mni-IN', english: 'Manipuri', native: 'ꯃꯤꯇꯩꯂꯣꯟ' },
  { code: 'mr-IN', english: 'Marathi', native: 'मराठी' },
  { code: 'ne-IN', english: 'Nepali', native: 'नेपाली' },
  { code: 'od-IN', english: 'Odia', native: 'ଓଡ଼ିଆ' },
  { code: 'pa-IN', english: 'Punjabi', native: 'ਪੰਜਾਬੀ' },
  { code: 'sa-IN', english: 'Sanskrit', native: 'संस्कृतम्' },
  { code: 'sat-IN', english: 'Santali', native: 'ᱥᱟᱱᱛᱟᱲᱤ' },
  { code: 'sd-IN', english: 'Sindhi', native: 'سنڌي' },
  { code: 'ta-IN', english: 'Tamil', native: 'தமிழ்' },
  { code: 'te-IN', english: 'Telugu', native: 'తెలుగు' },
  { code: 'ur-IN', english: 'Urdu', native: 'اردو' },
];

export function isLanguage(code: unknown): code is string {
  return typeof code === 'string' && LANGUAGES.some((l) => l.code === code);
}

export function languageName(code: string): string {
  return LANGUAGES.find((l) => l.code === code)?.english ?? code;
}

/** Option label: native name plus English name. */
export function languageLabel(l: Language): string {
  return l.native === l.english ? l.english : `${l.native} — ${l.english}`;
}
