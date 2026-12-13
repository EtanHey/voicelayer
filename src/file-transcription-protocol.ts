export const TRANSCRIPT_FORMAT = "voicelayer-transcript/1";
export const FILE_TRANSCRIPTION_COMMAND = "transcribe_file";
export const FILE_TRANSCRIPTION_LANGUAGES = { auto: "auto", en: "english", he: "hebrew" } as const;
export type FileLanguage = keyof typeof FILE_TRANSCRIPTION_LANGUAGES;

export interface FileTranscript {
  format: typeof TRANSCRIPT_FORMAT;
  text: string;
  backend: string;
  model: string;
  language: FileLanguage;
}

export function isFileLanguage(value: unknown): value is FileLanguage {
  return value === "auto" || value === "en" || value === "he";
}

export const FILE_REFUSALS = {
  busy: "VoiceLayer is busy with another transcription or capture",
  "file-too-long": "The file exceeds the daemon's 10-minute WAV limit",
  "protected-path": "The file is outside VoiceBar's permitted file locations",
  "parakeet-failed": "Resident Parakeet could not transcribe the file",
  "recognizer-failed": "The selected daemon recognizer could not transcribe the file",
} as const;

export type FileRefusal = keyof typeof FILE_REFUSALS;

export function isFileRefusal(value: unknown): value is FileRefusal {
  return typeof value === "string" && Object.hasOwn(FILE_REFUSALS, value);
}

export class FileTranscriptionError extends Error {
  constructor(readonly fileRefusal: FileRefusal) {
    super(FILE_REFUSALS[fileRefusal]);
  }
}
