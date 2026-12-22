/** Only the preload paths needed by small STT fixtures. Copying the entire
 * environment would select the preload's Unix socket instead of default HTTP. */
export function sttTestPaths() {
  return {
    VOICELAYER_STATE_DIR: process.env.VOICELAYER_STATE_DIR,
    QA_VOICE_STT_COMMANDS_DIR: process.env.QA_VOICE_STT_COMMANDS_DIR,
    QA_VOICE_STT_VOCABULARY_PATH: process.env.QA_VOICE_STT_VOCABULARY_PATH,
    QA_VOICE_STT_POLISH_LOG_PATH: process.env.QA_VOICE_STT_POLISH_LOG_PATH,
  };
}
