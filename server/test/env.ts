/** Made-up speech settings, added on top of `testEnv()` by tests that exercise voice. */
export const ttsTestEnv = {
  TTS_MODEL: 'tts-test',
  TTS_SPEAKER: 'speaker-test',
  TTS_LANGS: 'bn-IN,en-IN,hi-IN,ta-IN',
  TTS_MAX_CHARS: '2500',
};

/** A complete relay environment with made-up model names, so no test depends on a real one. */
export function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SARVAM_API_KEY: 'test-key',
    STT_MODEL: 'stt-test',
    STT_STREAM_TYPE: 'stream-test',
    TRANSLATE_MODEL: 'tr-primary',
    TRANSLATE_MODE: 'mode-test',
    TRANSLATE_MAX_CHARS: '1000',
    TRANSLATE_LANGS: 'bn-IN,en-IN,gu-IN,hi-IN,kn-IN,ml-IN,mr-IN,od-IN,pa-IN,ta-IN,te-IN',
    TRANSLATE_FALLBACK_MODEL: 'tr-fallback',
    TRANSLATE_FALLBACK_MAX_CHARS: '2000',
    ...extra,
  };
}
