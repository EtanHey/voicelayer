import { inlineCodeSpans } from "./stt-coherent-paragraphs";
import type { PausePolish } from "./pause-polish";
import { POLISH_CHUNK_CHARS, planLongTakeChunks, polishLongTake } from "./stt-polish-chunks";
import { salvageSpans } from "./stt-polish-salvage";
import { getSTTDictionaryCommands } from "./stt-cleanup";
import { canonicalDeliveryInput, restoreSourceEllipsisMarkers } from "./stt-delivery-format";
import { requireIsolatedOverride } from "./test-isolation";
import { randomUUID } from "crypto";
import { appendControlLayerEvent } from "./control-layer-journal";
import { processingEnv } from "./processing-settings";
import { existsSync } from "fs";
import { appendFile, mkdir } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
import { isProseOne } from "./rules-engine";
import { endsWithAbbreviation } from "./stt-transcript-alignment";
import { guardPolishQuestionMarks } from "./stt-polish-question-marks";
import { NDJSONByteFramer } from "./ndjson-byte-framer";
import { SocketOutboundQueue } from "./socket-outbound-queue";

export type STTPolishMode = "off" | "shadow" | "on";
export type STTPolishStatus =
  | "skipped"
  | "unavailable"
  | "shadowed"
  | "applied"
  | "partial"
  | "rejected"
  | "failed";
export type STTPolishFailureKind =
  | "connection-refused"
  | "timeout"
  | "endpoint-error"
  | "transport-error";
export type STTPolishSurface = "dictation" | "voice_ask";

export interface STTPolishEnv {
  [key: string]: string | undefined;
  QA_VOICE_STT_POLISH?: string;
  QA_VOICE_STT_POLISH_SOCKET?: string;
  QA_VOICE_STT_POLISH_ENDPOINT?: string;
  QA_VOICE_STT_POLISH_MODEL?: string;
  QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS?: string;
  QA_VOICE_STT_POLISH_TIMEOUT_MS?: string;
  QA_VOICE_STT_POLISH_LOG_PATH?: string;
  VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD?: string;
  VOICELAYER_STT_POLISH_WARMUP?: string;
  VOICELAYER_STT_POLISH_WARM_PREFIX?: string;
  VOICELAYER_STT_POLISH_TOKEN_COUNTS?: string;
  VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS?: string;
}

export interface STTPolishInput {
  signal?: AbortSignal;
  pause?: PausePolish;
  rawText: string;
  cleanedText: string;
  surface?: STTPolishSurface;
  env?: STTPolishEnv;
  /** The cleanup that made `cleanedText` from `rawText`. A long take uses it to show each chunk its own decoded words. */
  clean?: (raw: string) => string;
  dictionaryCommands?: ReadonlySet<string>;
}

export interface STTPolishResult {
  inputText: string;
  text: string;
  polishedText: string | null;
  mode: STTPolishMode;
  status: STTPolishStatus;
  surface: STTPolishSurface;
  changed: boolean;
  retried: boolean;
  latencyMs: number;
  polished: boolean;
  chunkCounts?: { applied: number; attempted: number; total: number };
  reason?: string;
  /** Structured transport failure; timeouts/HTTP errors never trigger recovery. */
  failureKind?: STTPolishFailureKind;
  error?: string;
}

export type STTPolishWarmupStatus = "skipped" | "warmed" | "failed";

export interface STTPolishWarmupResult {
  status: STTPolishWarmupStatus;
  latencyMs: number;
  error?: string;
}

interface STTPolishSocketRequest {
  id: string;
  raw_text: string;
  cleaned_text: string;
  surface: STTPolishSurface;
}

interface STTPolishSocketResponse {
  text?: unknown;
  error?: unknown;
}

const DEFAULT_POLISH_HEALTH_TIMEOUT_MS = 1_200;
const DEFAULT_POLISH_TIMEOUT_MS = 18_000;
const DEFAULT_POLISH_WARMUP_TIMEOUT_MS = 1_500;
// A cold prefix takes ~5 s on M1. Aborting mid-prefill samples transient
// memory growth and can force a server restart at the next idle opportunity.
const PREFIX_WARMUP_TIMEOUT_MS = 15_000;
const DEFAULT_POLISH_SOCKET_TIMEOUT_MS = 1_200;
const DEFAULT_POLISH_MAX_TOKENS = 512;
const RUN_ON_PUNCTUATION_FLOOR_MIN_WORDS = 18;
const SINGLE_NARRATIVE_PUNCTUATION_FLOOR_MIN_WORDS = 40;
const MIN_QUESTION_BOUNDARY_TRANSITIONS = 2;
const MIN_REJECTED_CANDIDATE_PROJECTION_OVERLAP = 0.8;
const MAX_PUNCTUATION_PROJECTION_ALIGNMENT_CELLS = 1_000_000;
const QUESTION_STARTER_WORDS =
  "(?:did|do|does|is|are|can|could|would|should|what|why|how|when|where|who)";
const QUESTION_STARTER_PATTERN = new RegExp(
  `^${QUESTION_STARTER_WORDS}\\b`,
  "iu",
);
const QUESTION_BOUNDARY_PATTERN = new RegExp(
  `\\s+(?=(${QUESTION_STARTER_WORDS})\\b)`,
  "giu",
);
const AUXILIARY_QUESTION_STARTERS = new Set([
  "did",
  "do",
  "does",
  "is",
  "are",
  "can",
  "could",
  "would",
  "should",
]);
const WH_QUESTION_STARTERS = new Set([
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
]);
const QUESTION_SUBJECT_WORDS = new Set([
  "i",
  "you",
  "he",
  "she",
  "it",
  "we",
  "they",
  "this",
  "that",
  "there",
  "the",
  "your",
  "my",
  "our",
  "their",
  "his",
  "her",
  "anyone",
  "someone",
  "a",
  "an",
  "these",
  "those",
  "each",
  "every",
  "any",
  "some",
  "no",
]);
const EMBEDDED_WH_PREDECESSORS = new Set([
  "and",
  "or",
  "me",
  "tell",
  "show",
  "explain",
  "know",
  "understand",
  "wonder",
  "remember",
  "decide",
  "see",
  "that",
  "because",
  "about",
]);
export const DEFAULT_POLISH_MODEL = "mlx-community/Qwen3-4B-Instruct-2507-4bit";
export const DEFAULT_POLISH_ENDPOINT = "http://127.0.0.1:8080/v1/chat/completions";
const DEFAULT_POLISH_SOCKET = join(homedir(), ".voicelayer", "polish.sock");
const DEFAULT_POLISH_LOG_PATH = join(
  homedir(),
  ".voicelayer",
  "eval",
  "polish-shadow.jsonl",
);

export function getSTTPolishMode(
  env: STTPolishEnv = process.env,
): STTPolishMode {
  const raw = env.QA_VOICE_STT_POLISH?.trim().toLowerCase();
  if (raw === "off") return "off";
  if (raw === "shadow" || raw === "on") return raw;
  return "on";
}

export function getSTTPolishSocketPath(
  env: STTPolishEnv = process.env,
): string {
  requireIsolatedOverride(env, "QA_VOICE_STT_POLISH_SOCKET");
  return env.QA_VOICE_STT_POLISH_SOCKET?.trim() || DEFAULT_POLISH_SOCKET;
}

export function getSTTPolishEndpoint(env: STTPolishEnv = process.env): string | null {
  const configured = env.QA_VOICE_STT_POLISH_ENDPOINT?.trim();
  if (configured) return configured;
  if (env.QA_VOICE_STT_POLISH_SOCKET !== undefined) return null;
  return DEFAULT_POLISH_ENDPOINT;
}

export function getSTTPolishModel(env: STTPolishEnv = process.env): string {
  return env.QA_VOICE_STT_POLISH_MODEL?.trim() || DEFAULT_POLISH_MODEL;
}

export function getSTTPolishTimeoutMs(
  env: STTPolishEnv = process.env,
  inputText = "",
): number {
  const raw = Number(env.QA_VOICE_STT_POLISH_TIMEOUT_MS);
  // Keep <=900 characters at 18s; budget 20ms/character for longer inputs.
  // Whole-text polishing retains context/retractions; cap each attempt at 2min.
  if (!Number.isFinite(raw) || raw <= 0) {
    return Math.min(120_000, Math.max(DEFAULT_POLISH_TIMEOUT_MS, inputText.length * 20));
  }
  return Math.min(Math.max(raw, 50), 120_000);
}

export function getSTTPolishHealthTimeoutMs(
  env: STTPolishEnv = process.env,
): number {
  const raw = Number(env.QA_VOICE_STT_POLISH_HEALTH_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_POLISH_HEALTH_TIMEOUT_MS;
  return Math.min(Math.max(raw, 50), 5_000);
}

export function isSTTPolishWarmupEnabled(env: STTPolishEnv = process.env): boolean {
  const raw = env.VOICELAYER_STT_POLISH_WARMUP?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "no" && raw !== "off";
}

export function isPolishWarmPrefixEnabled(env: STTPolishEnv): boolean {
  const raw = env.VOICELAYER_STT_POLISH_WARM_PREFIX?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "no" && raw !== "off";
}

function getSTTPolishWarmupTimeoutMs(
  env: STTPolishEnv = process.env,
): number {
  const prefix = isPolishWarmPrefixEnabled(env);
  const raw = Number(env.VOICELAYER_STT_POLISH_WARMUP_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return prefix ? PREFIX_WARMUP_TIMEOUT_MS : DEFAULT_POLISH_WARMUP_TIMEOUT_MS;
  }
  return Math.min(Math.max(raw, 50), prefix ? 30_000 : 5_000);
}

export function getSTTPolishSocketTimeoutMs(
  env: STTPolishEnv = process.env,
): number {
  const raw = Number(env.QA_VOICE_STT_POLISH_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_POLISH_SOCKET_TIMEOUT_MS;
  return Math.min(Math.max(raw, 50), 60_000);
}

export function getSTTPolishLogPath(env: STTPolishEnv = process.env): string {
  requireIsolatedOverride(env, "QA_VOICE_STT_POLISH_LOG_PATH");
  return env.QA_VOICE_STT_POLISH_LOG_PATH?.trim() || DEFAULT_POLISH_LOG_PATH;
}

type STTPolishRetryReason = "noop" | "rejected";

// AIDEV-NOTE: exported for the lane-P2 prompt coverage in
// src/__tests__/stt-polish.test.ts ("false starts and retractions are KEPT").
// See docs.local/recon-2026-09-06/briefs/lane-p2-codex-2026-09-07.md.
export function buildPolishSystemPrompt(
  retryReason?: STTPolishRetryReason,
): string {
  const lines = [
    "You are a dictation finalizer for local VoiceLayer voice dictation.",
    "Input is raw Whisper output after deterministic VoiceLayer cleanup.",
    "Preserve ALL supplied lexical content in the VoiceLayer cleaned text, in its original order and multiplicity. Raw Whisper text is context; format the cleaned text without borrowing or guessing words.",
    "Fix missing or duplicate punctuation and sentence-start capitalization. Add sentence and paragraph boundaries and Hebrew/English spacing without changing words. Keep digits, PR numbers, ports, versions and counts exactly as supplied. Existing safe code/slash-command renderings are allowed.",
    "Format explicit spoken ordinal sequences into numbered markdown lists only when every item has its own spoken ordering cue. Preserve every spoken ordering cue and connective within its item; add list markers without replacing or deleting words. Keep bare unpunctuated first/second sequences as prose. Preserve existing numbered items.",
    "Keep every clause the speaker said, including false starts, retractions, and self-corrections. When the speaker replaces an earlier phrase with a later one (cues: well no, well, no, no wait, sorry, I mean, actually, rather, scratch that, let me start over), keep BOTH the abandoned phrase and its replacement, in the order spoken. The thinking process is the content. Never collapse, merge, shorten, or delete a retracted phrase, and never resolve a 'did X ... no/actually Y' pattern down to Y.",
    "Preserve literal/code/path tokens exactly, including leading-dot tokens like .env, .at, and .gitignore. Do not attach a leading-dot token to the previous word.",
    "Keep all supplied fillers (um, uh, er, mm), hedges, intensifiers, asides, ordering cues, repeated words and sentences, and abandoned clauses. Keep the English discourse word ah, as in 'Ah, I see.' Never remove text-only duplicates or infer chunk-boundary artifacts from repeated text.",
    "Preserve cut-off fragments and their ellipsis markers exactly, including fu… and fu...; never complete, expand, drop, or merge fragments.",
    "Never summarize, translate, add content, change tone, or invent code identifiers.",
    "Do not correct grammar, paraphrase, or guess recognition repairs. Safe code joins are brain layer to BrainLayer and handle socket command to handleSocketCommand; never join arbitrary split words. Preserve slash-command words while fixing spacing and hyphens.",
    "Preserve Hebrew as Hebrew and English/code terms as English.",
    "For already-good dictation with no applicable rule, output the cleaned text with only minimal punctuation/capitalization fixes.",
    "Output only the corrected text.",
    "",
    "Examples:",
    "Input: Also, do / what's new and output that as your summary.",
    "Output: Also, do /whats-new and output that as your summary.",
    "Input: ask whether brain layer is ready",
    "Output: Ask whether BrainLayer is ready.",
    "Input: תרים את ה handle socket command",
    "Output: תרים את ה-handleSocketCommand",
    "Input: Okay, let's do Gemini deep, well no, Claude deep research.",
    "Output: Okay, let's do Gemini deep, well no, Claude deep research.",
    "Input: Okay, let's do Gemini Deep, well, no, Claude Deep Research.",
    "Output: Okay, let's do Gemini Deep, well, no, Claude Deep Research.",
    "Input: Okay let's do a Claude well no not Claude let's do a Gemini deep research.",
    "Output: Okay, let's do a Claude, well no, not Claude, let's do a Gemini deep research.",
    "Input: Okay, let's do a Claude deep, well, Gemini deep research.",
    "Output: Okay, let's do a Claude deep, well, Gemini deep research.",
    "Input: Okay, so I just went to the gym and, well, no, I just went to the supermarket and I now came back.",
    "Output: Okay, so I just went to the gym and, well, no, I just went to the supermarket and I now came back.",
    "Input: I started a build, actually I started the test suite and then came back.",
    "Output: I started a build, actually I started the test suite and then came back.",
    "Input: So um I think uh we should ship it.",
    "Output: So, um, I think, uh, we should ship it.",
    "Input: keep the fu… fragment and both repeated repeated words",
    "Output: Keep the fu… fragment and both repeated repeated words.",
    "Input: review 42 files before release",
    "Output: Review 42 files before release.",
    "Input: wait actually let me start over the recent benchmarks show a 20% no 22% drop",
    "Output: Wait, actually, let me start over. The recent benchmarks show a 20%, no, 22% drop.",
    "Input: First of all, I wanted to do x, y, and z, and then second of all, I wanted to talk to him, and third of all, I wanted to go home.",
    "Output:\n1. First of all, I wanted to do x, y, and z.\n2. And then second of all, I wanted to talk to him.\n3. And third of all, I wanted to go home.",
    "Input: So first of all, I came back home right now, and then second of all, you've been paused, third, I'm very frustrated.",
    "Output:\n1. So first of all, I came back home right now.\n2. And then second of all, you've been paused.\n3. Third, I'm very frustrated.",
    "Input: Or if I say, okay, first of all, I want to do x, y, z, and then second of all, I want to do the other thing, and then third of all, I want to do this, that, and this.",
    "Output: Or if I say, okay:\n1. First of all, I want to do x, y, z.\n2. And then second of all, I want to do the other thing.\n3. And then third of all, I want to do this, that, and this.",
    "Input: Also, if I say the .at file. Thank you.",
    "Output: Also, if I say the .at file. Thank you.",
    "Input: This is already good.",
    "Output: This is already good.",
    "Input: why did it do that i am confused",
    "Output: Why did it do that? I am confused.",
    "Forbidden rewrite:",
    "Never produce the following output; it invents certainty and changes meaning.",
    "Input: I think this might work.",
    "Output: This solution should work.",
    "Forbidden deletion:",
    "Never produce the following output; it violates the KEEP rule.",
    "Input: I went to the gym, no, the supermarket.",
    "Output: I went to the supermarket.",
  ];
  if (retryReason === "noop") {
    lines.push(
      "",
      "Retry instruction: the previous response copied the input unchanged. Add sentence punctuation and split obvious run-on questions while preserving every supplied word, fragment, and repetition in order.",
    );
  } else if (retryReason === "rejected") {
    lines.push(
      "",
      "Retry instruction: the previous response was rejected. Return the full corrected text, not a summary or partial prefix. Preserve every supplied word, fragment, and repetition in order; only add punctuation, sentence boundaries, casing, and the safe renderings above.",
    );
  }
  return lines.join("\n");
}

function buildPolishUserPrompt(rawText: string, cleanedText: string): string {
  return [
    "Raw Whisper text:",
    rawText,
    "",
    "VoiceLayer cleaned text to fix:",
    cleanedText,
  ].join("\n");
}

interface OpenAIChatCompletionResponse {
  usage?: {
    prompt_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown };
  };
  choices?: Array<{
    message?:
      | string
      | {
          content?: unknown;
        };
  }>;
  error?: unknown;
}

function logPolishTokenCounts(
  env: STTPolishEnv,
  usage: OpenAIChatCompletionResponse["usage"],
  kind: "baseline" | "warmup" | "polish",
  attempt = 1,
  retry: STTPolishRetryReason | null = null,
): void {
  if (env.VOICELAYER_STT_POLISH_TOKEN_COUNTS !== "1") return;
  const prompt = usage?.prompt_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  const valid = typeof prompt === "number" && Number.isSafeInteger(prompt) &&
    typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0 && cached <= prompt;
  // Queue only allowlisted scalars. Never wait for stderr on the polish path.
  const row = {
    event: "polish_token_counts", kind, attempt, retry,
    warm_prefix: isPolishWarmPrefixEnabled(env),
    prompt_tokens: valid ? prompt : null,
    cached_tokens: valid ? cached : null,
  };
  setImmediate(() => {
    try {
      console.error(`[voicelayer] ${JSON.stringify(row)}`);
    } catch {
      // Diagnostics are best effort, including when stderr is unavailable.
    }
  });
}

function extractPolishResponseText(payload: OpenAIChatCompletionResponse): string {
  const message = payload.choices?.[0]?.message;
  if (typeof message === "string") return message.trim();
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  throw new Error("polish endpoint response missing message content");
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function normalizeZeroQuantifierNegation(text: string): string {
  return text.replace(
    /(?<![\p{L}\p{N}_])(?:0|zero)\s+(?=[\p{L}])/giu,
    "no ",
  );
}

function normalizedSimilarityText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;

  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  const current = new Array<number>(b.length + 1);

  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const substitutionCost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + substitutionCost,
      );
    }
    for (let j = 0; j <= b.length; j++) {
      previous[j] = current[j];
    }
  }

  return previous[b.length];
}

function normalizedSimilarity(a: string, b: string): number {
  const left = normalizedSimilarityText(a);
  const right = normalizedSimilarityText(b);
  if (!left && !right) return 1;
  const maxLength = Math.max(left.length, right.length);
  if (maxLength === 0) return 1;
  return 1 - levenshteinDistance(left, right) / maxLength;
}

const NEGATION_TOKENS = new Set([
  "no",
  "not",
  "never",
  "without",
  "cannot",
  "cant",
  "can't",
  "dont",
  "don't",
  "doesnt",
  "doesn't",
  "didnt",
  "didn't",
  "isnt",
  "isn't",
  "arent",
  "aren't",
  "wasnt",
  "wasn't",
  "werent",
  "weren't",
  "wont",
  "won't",
  "couldnt",
  "couldn't",
  "shouldnt",
  "shouldn't",
  "wouldnt",
  "wouldn't",
  "havent",
  "haven't",
  "hasnt",
  "hasn't",
  "hadnt",
  "hadn't",
  ...["אל", "לא", "בלי", "אין", "אסור"].flatMap(word => [word, "ו" + word, "ש" + word]),
]);

const NEGATION_GAP_WORD = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
const PAIRED_MARK = /[\p{Ps}\p{Pe}\p{Pi}\p{Pf}"'＂＇`*_~]/gu;
// What a gap holds besides letters, spaces, dashes, commas and sentence ends.
const GAP_MARK = /[^\p{L}\p{M}\p{N}\p{Z}\p{C}\p{Pd}\p{Term}…‥]/gu;
const LINE_BULLET = /(?<=[\n\v\f\r\u0085\u2028\u2029][ \t]*)[*>+#•◦▪‣·]+(?=[ \t])/gu;

/** A sentence end of any script, or any line break. A cutoff (… or ...) is neither. */
function gapEndsSentence(gap: string): boolean {
  return /[\p{STerm};:؛\n\v\f\r\u0085\u2028\u2029]/u
    .test(gap.replace(/\.{3,}|…/gu, "").normalize("NFKC"));
}

/**
 * "do not delete it" must never come back as "do not. Delete it": the words
 * match, so no other guard objects, but the meaning flips. Where polish or the
 * punctuation floor put a sentence end right after a negation and the cleaned
 * text has none there, the gap is rebuilt from the cleaned one, never from the
 * reply: his marks and spaces, plus only the quotes, brackets and emphasis the
 * reply added, so no pair loses its partner. The next word gets its cleaned
 * first letter back. A negation that ends the text may gain its mark. Same
 * negation list as the guards; words never change.
 */
export function restoreNegationGaps(cleanedText: string, text: string): string {
  return tryRestoreNegationGaps(cleanedText, text) ?? cleanedText;
}

// A null result rejects this span so other sentences can still be polished.
function tryRestoreNegationGaps(cleanedText: string, text: string): string | null {
  if (text === cleanedText) return text;
  const negations = (source: string) => {
    const words = [...source.matchAll(NEGATION_GAP_WORD)];
    return words.flatMap((word, index) => {
      const key = word[0].normalize("NFKC").toLowerCase().replace(/’/gu, "'");
      const end = word.index + word[0].length, next = words[index + 1];
      // לעולם alone can mean "forever". Only tie it to a following לא.
      if (!NEGATION_TOKENS.has(key) && !(/^[וש]?לעולם$/u.test(key) && next?.[0] === "לא")) return [];
      return [{ key: key.replace(/'/gu, ""), end, next, gap: next ? source.slice(end, next.index) : "" }];
    });
  };
  const his = negations(cleanedText), delivered = negations(text);
  // Every delivered text conserves his negations in order, so the k-th is the k-th.
  if (his.length !== delivered.length || his.some((word, index) => word.key !== delivered[index].key)) return text;
  let result = text;
  for (let index = delivered.length - 1; index >= 0; index--) {
    const { end, next, gap } = delivered[index], source = his[index];
    if (!next || !source.next) continue;
    const bare = source.gap.replace(PAIRED_MARK, "");
    const number = /^\p{N}/u.test(source.next[0]);
    const reply = gap.replace(LINE_BULLET, bullet => " ".repeat(bullet.length));
    const changedMarks = String(reply.match(GAP_MARK)) !== String(source.gap.match(GAP_MARK));
    // A pair can lose either end even with no new stop, including after
    // removing a filler. An unchanged opening gap proves nothing about ")".
    if (number && (source.gap !== bare || /[<>|]/u.test(source.gap))) {
      // Straight and typographic quotes have the same role on each side.
      const opening = (part: string) => String(part.match(GAP_MARK)).replace(/“/gu, '"').replace(/‘/gu, "'");
      const closing = (tail: string) => /^[\p{Pe}\p{Pf}"'＂＇`*_~>|]*/u.exec(tail)![0].replace(/”/gu, '"').replace(/’/gu, "'");
      if (opening(reply) !== opening(source.gap) || closing(cleanedText.slice(source.next.index + source.next[0].length)) !==
          closing(text.slice(next.index + next[0].length))) return null;
    }
    if (gap === source.gap || !gapEndsSentence(gap)) continue;
    // Glued to his next word (".5", ".env", "-x"): part of that word, never a stop.
    const glued = (/(?<=\s)\S+$/u.exec(bare) ?? (/^\p{N}/u.test(source.next[0]) ? /\.$/u.exec(bare) : null))?.[0] ?? "";
    let own = bare.slice(0, bare.length - glued.length);
    if (gapEndsSentence(own)) continue;
    // An added "1." opening a line passes the guards only when he spoke a list,
    // so the items keep their lines. A colon ties them to the negation unless he
    // has a mark of his own there. A bullet is no such proof.
    const list = next[0] === source.next[0] ? null
      : /^[^\p{L}\p{N}]*?([\n\v\f\r\u0085\u2028\u2029]\s*)\d{1,2}\.\s/u.exec(text.slice(end));
    if (list) own = own.trimEnd() + (own.trim() ? "" : ":") + list[1];
    let restored = source.gap;
    if (list || changedMarks) {
      // Stripping a math sign before a number can strand the other half of
      // <5>, ~~5~~ or ||5||. The negation itself can also be wrapped.
      if (number && /[<>~|]/u.test(gap)) {
        // A comparison elsewhere in the source is not an added partner.
        const more = (part: string, original: string, mark: string) =>
          part.split(mark).length > original.split(mark).length;
        const before = (mark: string) => more(text.slice(0, end), cleanedText.slice(0, source.end), mark);
        const after = (mark: string) => more(text.slice(next.index), cleanedText.slice(source.next.index), mark);
        if ((gap.includes("<") && after(">")) || (gap.includes(">") && before("<")) ||
            ["~", "|"].some(mark => gap.includes(mark) && (before(mark) || after(mark)))) return null;
      }
      // Closing marks stay on the negation, opening ones on the next word.
      const closed = reply.search(/[\p{Pe}\p{Pf}][^\p{Pe}\p{Pf}]*$/u) + 1;
      const split = closed || (reply + " ").search(/[\s\p{Ps}\p{Pi}]/u);
      const left = [...bare];
      const added = (part: string) => (part.match(GAP_MARK) ?? []).filter(mark => {
        const at = left.indexOf(mark);
        if (at >= 0) left.splice(at, 1);
        // A sign or operator (−, +, <, =, ~) would change the number it lands on.
        return at < 0 && !(number && /\p{Sm}/u.test(mark));
      }).join("");
      restored = added(reply.slice(0, split)) + own + added(reply.slice(split)) + glued;
    }
    const first = String.fromCodePoint(source.next[0].codePointAt(0)!);
    const stopCapital = /\p{Ll}/u.test(first) && !/^i(?:['’]|$)/u.test(source.next[0]) &&
      next[0] === first.toUpperCase() + source.next[0].slice(first.length);
    result = result.slice(0, end) + restored +
      (stopCapital ? source.next[0] + result.slice(next.index + next[0].length) : result.slice(next.index));
  }
  return result;
}

/** A failure here delivers the text as it was. */
function guardedNegationGaps(cleanedText: string, text: string): string | null {
  try {
    return tryRestoreNegationGaps(cleanedText, text);
  } catch {
    try {
      console.error('[voicelayer] {"event":"polish_negation_gap_guard_error"}');
    } catch {
      // A logging failure must not lose the text either.
    }
    return text;
  }
}

const POLISH_REJECTION_REASONS = {
  SELF_CORRECTION_UNGROUNDED:
    "polish response self-correction introduced new content",
  PROTECTED_TOKENS_CHANGED: "polish response changed protected tokens",
  CHANGED_NEGATION_PAIR: "polish response changed paired marks after negation",
  INVENTED_IDENTIFIER: "polish response invented code identifier:",
  CHANGED_NEGATION: "polish response changed negation",
  CHANGED_NEGATION_TOKENS: "polish response changed negation tokens",
  DELETED_RETRACTION: "polish response deleted retraction content",
  RETRACTION_CHECK_UNAVAILABLE:
    "polish response too long to verify retraction fidelity",
  ADDED_UNGROUNDED_CONTENT: "polish response added ungrounded content",
  INVENTED_LIST_ITEM: "polish response invented a list item",
  DROPPED_TOO_MUCH_TEXT: "polish response dropped too much text",
  DROPPED_TOO_MANY_WORDS: "polish response dropped too many words",
  CHANGED_LEXICAL_CONTENT: "polish response changed lexical content or order",
} as const;

const RETRYABLE_POLISH_REJECTION_REASONS = new Set<string>([
  POLISH_REJECTION_REASONS.SELF_CORRECTION_UNGROUNDED,
  POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED,
  POLISH_REJECTION_REASONS.DELETED_RETRACTION,
  POLISH_REJECTION_REASONS.DROPPED_TOO_MUCH_TEXT,
  POLISH_REJECTION_REASONS.DROPPED_TOO_MANY_WORDS,
]);

function negationTokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const tokens =
    normalizeZeroQuantifierNegation(text)
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}'’]+/gu) ?? [];
  for (const token of tokens) {
    const normalized = token.replace(/’/g, "'");
    if (!NEGATION_TOKENS.has(normalized)) continue;
    const orthographicKey = normalized.replace(/'/g, "");
    counts.set(orthographicKey, (counts.get(orthographicKey) ?? 0) + 1);
  }
  return counts;
}

function changedNegationTokens(cleanedText: string, candidate: string): boolean {
  const cleanedCounts = negationTokenCounts(cleanedText);
  const candidateCounts = negationTokenCounts(candidate);
  if (cleanedCounts.size !== candidateCounts.size) return true;
  for (const [token, count] of cleanedCounts) {
    if (candidateCounts.get(token) !== count) return true;
  }
  return false;
}

function negationCount(text: string): number {
  let count = 0;
  for (const tokenCount of negationTokenCounts(text).values()) {
    count += tokenCount;
  }
  return count;
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

const FALSE_START_MARKER_PATTERN =
  /(?:[\p{L}\p{N}]-(?=\s|$)|(?<=^|\s)-(?=\s))/gu;
const RETRACTION_DROP_WINDOW = 24;
const RETRACTION_MIN_DROPPED_RUN = 4;
const MAX_RETRACTION_ALIGNMENT_CELLS = 10_000_000;

function letterDigitStream(text: string): string[] {
  return (
    text
    .normalize("NFKC")
    .toLowerCase()
      .match(/[\p{L}\p{N}]/gu) ?? []
  );
}

function falseStartMarkerStreamPositions(text: string): number[] {
  const normalized = text.normalize("NFKC");
  const streamPositionAtSourceIndex = new Array<number>(normalized.length);
  let streamPosition = 0;
  let sourceIndex = 0;
  for (const character of normalized) {
    streamPositionAtSourceIndex[sourceIndex] = streamPosition;
    if (/[\p{L}\p{N}]/u.test(character)) streamPosition++;
    sourceIndex += character.length;
  }
  return Array.from(normalized.matchAll(FALSE_START_MARKER_PATTERN), (match) =>
    streamPositionAtSourceIndex[match.index ?? 0] ?? 0,
  );
}

function unmatchedCleanedLetterIndices(
  cleanedStream: string[],
  candidateStream: string[],
): number[] | null {
  const cleanedLength = cleanedStream.length;
  const candidateLength = candidateStream.length;
  if (cleanedLength === 0) return [];
  if (candidateLength === 0) {
    return Array.from({ length: cleanedLength }, (_, index) => index);
  }

  const width = candidateLength + 1;
  // AIDEV-NOTE: This validator runs on user-sized dictations, so never let the
  // quadratic LCS matrix grow without a bound. Callers fail closed when the
  // comparison exceeds the 20 MB Uint16 budget: preserving raw words is safer
  // than accepting polish whose retraction fidelity could not be checked.
  if ((cleanedLength + 1) * width > MAX_RETRACTION_ALIGNMENT_CELLS) {
    return null;
  }
  const lengths = new Uint16Array((cleanedLength + 1) * width);
  for (let cleanedIndex = 1; cleanedIndex <= cleanedLength; cleanedIndex++) {
    const cleanedChar = cleanedStream[cleanedIndex - 1];
    const row = cleanedIndex * width;
    const previousRow = row - width;
    for (
      let candidateIndex = 1;
      candidateIndex <= candidateLength;
      candidateIndex++
    ) {
      lengths[row + candidateIndex] =
        cleanedChar === candidateStream[candidateIndex - 1]
          ? lengths[previousRow + candidateIndex - 1] + 1
          : Math.max(
              lengths[previousRow + candidateIndex],
              lengths[row + candidateIndex - 1],
            );
    }
  }

  const unmatched: number[] = [];
  let cleanedIndex = cleanedLength;
  let candidateIndex = candidateLength;
  while (cleanedIndex > 0) {
    if (
      candidateIndex > 0 &&
      cleanedStream[cleanedIndex - 1] === candidateStream[candidateIndex - 1]
    ) {
      cleanedIndex--;
      candidateIndex--;
    } else if (
      candidateIndex > 0 &&
      lengths[cleanedIndex * width + candidateIndex - 1] >=
        lengths[(cleanedIndex - 1) * width + candidateIndex]
    ) {
      candidateIndex--;
    } else {
      unmatched.push(cleanedIndex - 1);
      cleanedIndex--;
    }
  }
  return unmatched.reverse();
}

function retractionContentLoss(
  cleanedText: string,
  candidate: string,
): "deleted" | "unavailable" | null {
  // An ellipsis can mark even a one-letter unfinished word. Protect the exact
  // fragment with multiplicity before the older minimum-length alignment net.
  // NFKC treats U+2026 and three dots alike, without guessing the intended word.
  const fragments = (text: string): string[] =>
    text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}\p{M}]+\.{3}/gu) ?? [];
  const available = new Map<string, number>();
  for (const fragment of fragments(candidate)) {
    available.set(fragment, (available.get(fragment) ?? 0) + 1);
  }
  for (const fragment of fragments(cleanedText)) {
    const count = available.get(fragment) ?? 0;
    if (count === 0) return "deleted";
    available.set(fragment, count - 1);
  }
  // Pauses between complete words are content too, even without a cutoff fragment.
  // Normalize ellipsis spelling while retaining every occurrence of each marker.
  for (const marker of [/—/gu, /\.{3}/gu]) {
    if (countMatches(candidate.normalize("NFKC"), marker) <
        countMatches(cleanedText.normalize("NFKC"), marker)) return "deleted";
  }
  // A dash attached to a word ("go— going") marks THAT word as cut off. The count above would still
  // pass if the model moved the dash to another word; bind each source marker to its word occurrence.
  const attachedDashWords = (text: string): Set<number> => {
    const indices = new Set<number>();
    let index = 0;
    for (const match of text.normalize("NFKC").matchAll(/[\p{L}\p{N}'’]+(—)?/gu)) {
      if (match[1]) indices.add(index);
      index++;
    }
    return indices;
  };
  const candidateDashWords = attachedDashWords(candidate);
  for (const index of attachedDashWords(cleanedText)) {
    if (!candidateDashWords.has(index)) return "deleted";
  }
  const markerPositions = falseStartMarkerStreamPositions(cleanedText);
  if (markerPositions.length === 0) return null;

  const cleanedStream = letterDigitStream(cleanedText);
  const candidateStream = letterDigitStream(candidate);
  if (
    cleanedStream.length === candidateStream.length &&
    cleanedStream.every(
      (character, index) => character === candidateStream[index],
    )
  ) {
    return null;
  }
  const unmatched = unmatchedCleanedLetterIndices(
    cleanedStream,
    candidateStream,
  );
  if (unmatched === null) return "unavailable";
  let runStart = 0;
  for (let index = 0; index <= unmatched.length; index++) {
    const continuesRun =
      index < unmatched.length &&
      (index === runStart || unmatched[index] === unmatched[index - 1] + 1);
    if (continuesRun) continue;

    const runLength = index - runStart;
    if (runLength >= RETRACTION_MIN_DROPPED_RUN) {
      const start = unmatched[runStart];
      const end = unmatched[index - 1];
      if (
        markerPositions.some(
          (marker) =>
            start <= marker + RETRACTION_DROP_WINDOW &&
            end >= marker - RETRACTION_DROP_WINDOW,
        )
      ) {
        return "deleted";
      }
    }
    runStart = index;
  }
  return null;
}

function shouldRetryNoopPolish(cleanedText: string): boolean {
  const words = countWords(cleanedText);
  if (words < 12) return false;

  const trimmed = cleanedText.trim();
  const withoutTerminal = trimmed.replace(/[.?!]+$/u, "");
  const internalPunctuation = countMatches(withoutTerminal, /[.,;:?!]/gu);
  return internalPunctuation / words <= 0.04;
}

function shouldRetryRejectedPolish(
  cleanedText: string,
  result: STTPolishResult,
): boolean {
  if (result.status !== "rejected") return false;
  if (!shouldRetryNoopPolish(cleanedText)) return false;
  return RETRYABLE_POLISH_REJECTION_REASONS.has(result.error ?? "");
}

function getSTTPolishMaxTokens(cleanedText: string): number {
  const wordBudget = Math.ceil(countWords(cleanedText) * 2.2);
  return Math.max(DEFAULT_POLISH_MAX_TOKENS, wordBudget);
}

interface PunctuationProjectionToken {
  value: string;
  end: number;
}

function punctuationProjectionTokens(text: string): PunctuationProjectionToken[] {
  const tokens: PunctuationProjectionToken[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}'’]+/gu)) {
    if (match.index === undefined) continue;
    tokens.push({
      value: normalizeContentToken(match[0]),
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

function alignPunctuationProjectionTokens(
  cleanedTokens: PunctuationProjectionToken[],
  candidateTokens: PunctuationProjectionToken[],
): Array<{ cleanedIndex: number; candidateIndex: number }> {
  const cellCount = (cleanedTokens.length + 1) * (candidateTokens.length + 1);
  if (cellCount > MAX_PUNCTUATION_PROJECTION_ALIGNMENT_CELLS) {
    return [];
  }

  const lengths = Array.from(
    { length: cleanedTokens.length + 1 },
    () => new Uint32Array(candidateTokens.length + 1),
  );
  for (let cleanedIndex = 1; cleanedIndex <= cleanedTokens.length; cleanedIndex++) {
    for (
      let candidateIndex = 1;
      candidateIndex <= candidateTokens.length;
      candidateIndex++
    ) {
      lengths[cleanedIndex][candidateIndex] =
        cleanedTokens[cleanedIndex - 1].value ===
        candidateTokens[candidateIndex - 1].value
          ? lengths[cleanedIndex - 1][candidateIndex - 1] + 1
          : Math.max(
              lengths[cleanedIndex - 1][candidateIndex],
              lengths[cleanedIndex][candidateIndex - 1],
            );
    }
  }

  const aligned: Array<{ cleanedIndex: number; candidateIndex: number }> = [];
  let cleanedIndex = cleanedTokens.length;
  let candidateIndex = candidateTokens.length;
  while (cleanedIndex > 0 && candidateIndex > 0) {
    if (
      cleanedTokens[cleanedIndex - 1].value ===
      candidateTokens[candidateIndex - 1].value
    ) {
      aligned.push({
        cleanedIndex: cleanedIndex - 1,
        candidateIndex: candidateIndex - 1,
      });
      cleanedIndex--;
      candidateIndex--;
    } else if (
      lengths[cleanedIndex - 1][candidateIndex] >
      lengths[cleanedIndex][candidateIndex - 1]
    ) {
      cleanedIndex--;
    } else {
      candidateIndex--;
    }
  }
  return aligned.reverse();
}

function projectRejectedCandidatePunctuation(
  cleanedText: string,
  candidateText: string,
): string {
  if (
    countWords(cleanedText) < RUN_ON_PUNCTUATION_FLOOR_MIN_WORDS ||
    !shouldRetryNoopPolish(cleanedText)
  ) {
    return cleanedText;
  }

  const cleanedTokens = punctuationProjectionTokens(cleanedText);
  const candidateTokens = punctuationProjectionTokens(candidateText);
  if (cleanedTokens.length === 0 || candidateTokens.length === 0) {
    return cleanedText;
  }

  const aligned = alignPunctuationProjectionTokens(
    cleanedTokens,
    candidateTokens,
  );

  const overlap =
    aligned.length / Math.max(cleanedTokens.length, candidateTokens.length);
  if (overlap < MIN_REJECTED_CANDIDATE_PROJECTION_OVERLAP) {
    return cleanedText;
  }

  const code = inlineCodeSpans(cleanedText, true) ?? [];
  const insertions: Array<{ index: number; punctuation: string }> = [];
  for (const { cleanedIndex, candidateIndex } of aligned) {
    const candidateSuffix = candidateText.slice(candidateTokens[candidateIndex].end);
    const punctuation = candidateSuffix.match(
      /^([,.!?…:;]+)(?:["')\]]*)?(?=\s|$)/u,
    )?.[1];
    // A rejected reply cannot supply a cutoff through the punctuation floor.
    if (!punctuation || /…|\.{2}/u.test(punctuation)) continue;

    const insertionIndex = cleanedTokens[cleanedIndex].end;
    if (code.some(({ start, end }) => start < insertionIndex && insertionIndex < end)) continue;
    if (/^[,.!?…:;]+/u.test(cleanedText.slice(insertionIndex))) continue;
    insertions.push({ index: insertionIndex, punctuation });
  }
  if (insertions.length === 0) return cleanedText;

  let projected = cleanedText;
  for (const insertion of insertions.reverse()) {
    projected =
      projected.slice(0, insertion.index) +
      insertion.punctuation +
      projected.slice(insertion.index);
  }
  return projected;
}

function capitalizeRunOnSegmentStart(segment: string): string {
  if (!QUESTION_STARTER_PATTERN.test(segment)) return segment;
  return segment.replace(/^\p{Ll}/u, (char) => char.toUpperCase());
}

export function questionBoundaryIndices(text: string): number[] {
  const indices: number[] = [];
  for (const match of text.matchAll(QUESTION_BOUNDARY_PATTERN)) {
    if (match.index === undefined) continue;
    const starter = match[1]?.toLocaleLowerCase();
    if (!starter) continue;

    const prefix = text.slice(0, match.index).trimEnd();
    const previousWordRaw = prefix.match(/([\p{L}\p{N}'’-]+)$/u)?.[1];
    const previousWord = previousWordRaw?.toLocaleLowerCase();
    const previousWordIsProperName = previousWordRaw
      ? /^\p{Lu}[\p{L}'’-]*$/u.test(previousWordRaw)
      : false;
    const suffix = text
      .slice(match.index + match[0].length + starter.length)
      .trimStart();
    const nextWordRaw = suffix.match(/^([\p{L}\p{N}'’-]+)/u)?.[1];
    const nextWord = nextWordRaw?.toLocaleLowerCase();
    const nextWordIsProperName = nextWordRaw
      ? /^\p{Lu}[\p{L}'’-]*$/u.test(nextWordRaw)
      : false;

    if (
      AUXILIARY_QUESTION_STARTERS.has(starter) &&
      (!nextWord ||
        (!QUESTION_SUBJECT_WORDS.has(nextWord) && !nextWordIsProperName) ||
        (previousWord !== undefined &&
          (WH_QUESTION_STARTERS.has(previousWord) ||
            QUESTION_SUBJECT_WORDS.has(previousWord) ||
            previousWordIsProperName)))
    ) {
      continue;
    }
    if (
      !AUXILIARY_QUESTION_STARTERS.has(starter) &&
      previousWord &&
      EMBEDDED_WH_PREDECESSORS.has(previousWord)
    ) {
      continue;
    }
    indices.push(match.index);
  }
  return indices;
}

function splitAtQuestionBoundaries(text: string, indices: number[]): string[] {
  const segments: string[] = [];
  let segmentStart = 0;
  for (const boundaryIndex of indices) {
    segments.push(text.slice(segmentStart, boundaryIndex).trim());
    segmentStart = boundaryIndex;
  }
  segments.push(text.slice(segmentStart).trim());
  return segments.filter(Boolean);
}

function deterministicRunOnPunctuationFloor(cleanedText: string, openEnd = false): string {
  const words = countWords(cleanedText);
  const compactText = cleanedText.trim().replace(/\s+/gu, " ");
  const boundaryIndices = questionBoundaryIndices(compactText);
  if (
    words < RUN_ON_PUNCTUATION_FLOOR_MIN_WORDS ||
    !shouldRetryNoopPolish(cleanedText)
  ) {
    return cleanedText;
  }

  if (
    !QUESTION_STARTER_PATTERN.test(compactText) ||
    boundaryIndices.length < MIN_QUESTION_BOUNDARY_TRANSITIONS
  ) {
    return words >= SINGLE_NARRATIVE_PUNCTUATION_FLOOR_MIN_WORDS
      ? withTerminalPunctuation(compactText, ".", openEnd)
      : cleanedText;
  }

  const normalized = compactText.replace(/[.?!]+$/u, "");
  const questionSegments = splitAtQuestionBoundaries(
    normalized,
    boundaryIndices,
  );

  return questionSegments
    .map((segment, index) => {
      const spaced = segment.replace(/\s+([,.?!])/gu, "$1");
      if (openEnd && index === questionSegments.length - 1) return capitalizeRunOnSegmentStart(spaced);
      const normalizedSegment = spaced.replace(/,+$/u, "");
      const sentence = capitalizeRunOnSegmentStart(normalizedSegment);
      const fallback = QUESTION_STARTER_PATTERN.test(normalizedSegment)
        ? "?"
        : ".";
      return withTerminalPunctuation(sentence, fallback);
    })
    .join(" ");
}

/** `openEnd`: his sentence goes on after this text, so its end gains no mark. */
function punctuationFloorFallbackText(
  cleanedText: string,
  rejectedCandidateText?: string,
  openEnd = false,
): string {
  const projected = rejectedCandidateText
    ? projectRejectedCandidatePunctuation(cleanedText, rejectedCandidateText)
    : cleanedText;
  const fallback = projected === cleanedText
    ? deterministicRunOnPunctuationFloor(cleanedText, openEnd)
    : withTerminalPunctuation(projected, ".", openEnd);
  const restored = guardedNegationGaps(cleanedText, fallback);
  return restored === null || polishMeaningChanged(cleanedText, restored) ? cleanedText : restored;
}

function protectedCodePunctuationCounts(text: string): Map<string, number> {
  const normalized = text.normalize("NFKC");
  const counts = new Map<string, number>();
  for (const char of normalized.match(/[\/\-_`$@#\\]/gu) ?? []) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }

  const codeDotCount = countMatches(
    normalized,
    /(?:(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])|(?<!\S)\.(?=[\p{L}_]))/gu,
  );
  if (codeDotCount > 0) counts.set(".", codeDotCount);

  // AIDEV-NOTE: Protect hyphens inside alphanumeric tokens and compact leading
  // dash tokens, including flags/negative numbers after punctuation delimiters.
  // Free-standing and attached false-start hyphens remain prose.
  const internalTokenHyphenCount = countMatches(
    normalized,
    /(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/gu,
  );
  const optionPrefixHyphenCount = Array.from(
    normalized.matchAll(
      /(?<![\p{L}\p{N}-])(-+)(?=[\p{L}\p{N}]|\.\d)/gu,
    ),
  ).reduce((count, match) => count + match[1].length, 0);
  const tokenHyphenCount =
    internalTokenHyphenCount + optionPrefixHyphenCount;
  if (tokenHyphenCount > 0) counts.set("-", tokenHyphenCount);
  else counts.delete("-");

  return counts;
}

function removedProtectedCodePunctuation(
  cleanedText: string,
  candidate: string,
): boolean {
  const cleanedCounts = protectedCodePunctuationCounts(cleanedText);
  if (cleanedCounts.size === 0) return false;

  const candidateCounts = protectedCodePunctuationCounts(candidate);
  for (const [char, count] of cleanedCounts.entries()) {
    if ((candidateCounts.get(char) ?? 0) < count) return true;
  }
  return false;
}

function protectedSlashTokens(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .match(/\/[A-Za-z0-9][A-Za-z0-9._-]*/g)
      ?.map((token) => token.toLowerCase()) ?? []
  );
}

const UNIT_NUMBER_WORD_VALUES: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

const TEEN_NUMBER_WORD_VALUES: Record<string, number> = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS_NUMBER_WORD_VALUES: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const NUMBER_WORD_VALUES: Record<string, number> = {
  ...UNIT_NUMBER_WORD_VALUES,
  ...TEEN_NUMBER_WORD_VALUES,
  ...TENS_NUMBER_WORD_VALUES,
};

const NUMBER_WORD_PATTERN = Object.keys(NUMBER_WORD_VALUES).join("|");
const PROTECTED_NUMERIC_TOKEN_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:\\d+(?:[.,:]\\d+)*(?:%|[A-Za-z]+)?|${NUMBER_WORD_PATTERN})(?![\\p{L}\\p{N}_])`,
  "giu",
);

function normalizeProtectedNumericToken(token: string): string {
  const lower = token.toLowerCase();
  return String(NUMBER_WORD_VALUES[lower] ?? lower);
}

function canJoinNumberWordTokens(
  left: string,
  right: string,
  separator: string,
): boolean {
  return (
    TENS_NUMBER_WORD_VALUES[left] !== undefined &&
    UNIT_NUMBER_WORD_VALUES[right] !== undefined &&
    UNIT_NUMBER_WORD_VALUES[right] > 0 &&
    /^[\s-]+$/u.test(separator)
  );
}

function protectedNumericTokens(text: string): string[] {
  const normalized = normalizeZeroQuantifierNegation(text).normalize("NFKC");
  const matches = Array.from(normalized.matchAll(PROTECTED_NUMERIC_TOKEN_PATTERN));
  const tokens: string[] = [];

  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const token = match[0];
    const lower = token.toLowerCase();
    const next = matches[index + 1];
    const nextLower = next?.[0].toLowerCase();

    if (
      next &&
      nextLower &&
      canJoinNumberWordTokens(
        lower,
        nextLower,
        normalized.slice((match.index ?? 0) + token.length, next.index ?? 0),
      )
    ) {
      tokens.push(
        String(TENS_NUMBER_WORD_VALUES[lower] + UNIT_NUMBER_WORD_VALUES[nextLower]),
      );
      index++;
      continue;
    }

    tokens.push(normalizeProtectedNumericToken(token));
  }

  return tokens;
}

function sameTokenSequence(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((token, index) => token === right[index]);
}

function hasSlashPunctuation(text: string): boolean {
  return text.normalize("NFKC").includes("/");
}

function changedProtectedTokens(cleanedText: string, candidate: string): boolean {
  const cleanedSlashTokens = protectedSlashTokens(cleanedText);
  const candidateSlashTokens = protectedSlashTokens(candidate);
  if (candidateSlashTokens.length > 0 && !hasSlashPunctuation(cleanedText)) {
    return true;
  }
  if (
    cleanedSlashTokens.length > 0 &&
    !sameTokenSequence(cleanedSlashTokens, candidateSlashTokens)
  ) {
    return true;
  }

  return !sameTokenSequence(
    protectedNumericTokens(cleanedText),
    protectedNumericTokens(candidate),
  );
}

function codeStyleIdentifierTokens(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .match(/[A-Za-z_$][A-Za-z0-9_$.-]*/g)
      ?.map((token) => token.replace(/[.!?;:]+$/u, ""))
      .filter((token) => /(?:[a-z][A-Z]|[A-Z][a-z]+[A-Z])/u.test(token)) ?? []
  );
}

const KNOWN_CODE_IDENTIFIER_POLISH_ALLOWLIST = new Set([
  "brainlayer",
  "github",
  "handlesocketcommand",
]);

function introducedCodeStyleIdentifier(
  cleanedText: string,
  candidate: string,
): string | null {
  const cleanedIdentifiers = new Set(
    codeStyleIdentifierTokens(cleanedText).map((token) => token.toLowerCase()),
  );
  for (const token of codeStyleIdentifierTokens(candidate)) {
    const normalizedToken = token.toLowerCase();
    if (
      !cleanedIdentifiers.has(normalizedToken) &&
      !KNOWN_CODE_IDENTIFIER_POLISH_ALLOWLIST.has(normalizedToken)
    ) {
      return token;
    }
  }
  return null;
}

const SELF_CORRECTION_SIMILARITY_FLOOR = 0.58;
const SPOKEN_LIST_SIMILARITY_FLOOR = 0.45;

// AIDEV-NOTE: Broadening these cues weakens length/similarity/negation guards
// for dictation rewrites, so keep the list limited to explicit correction speech.
const SELF_CORRECTION_CUE_PATTERN =
  /\b(?:well[\s,]+no|no[\s,]+wait|sorry|i\s+mean|scratch\s+that)\b/iu;
const LETS_DO_REPEATED_NEGATED_CORRECTION_PATTERN =
  /^(?<prefix>.*?\blet(?:'|’)s\s+do\s+a\s+)(?<old>[\p{L}\p{N}][\p{L}\p{N}\s'’-]*?)\s+well[\s,]+no[\s,]+not\s+\k<old>\s+let(?:'|’)s\s+do\s+a\s+(?<replacement>[^.?!]+)(?<ending>[.?!]?)$/iu;
const LETS_DO_WELL_REPLACEMENT_PATTERN =
  /^(?<prefix>.*?\blet(?:'|’)s\s+do\s+)(?:a\s+)?(?<old>[^,.?!]+?)(?:,\s*)?\bwell\s*,\s*(?<replacement>[^.?!]+)(?<ending>[.?!]?)$/iu;

function hasExplicitSelfCorrectionCue(text: string): boolean {
  return (
    SELF_CORRECTION_CUE_PATTERN.test(text) ||
    LETS_DO_REPEATED_NEGATED_CORRECTION_PATTERN.test(text) ||
    LETS_DO_WELL_REPLACEMENT_PATTERN.test(text)
  );
}

// Each line-start marker with its place in the conserved word order, so a
// supplied "3." only counts where he put it, never moved onto another item.
// The one grammar for a line-start list marker: detecting one and collecting
// one use the same whitespace (a non-breaking space included).
const LINE_LIST_MARKER = /(?:^|\n)\s*(\d{1,2})\.\s+\S/gu;

function lineListMarkers(text: string, tokens: (prefix: string) => string[] = conservedContentTokens): string {
  return [...text.matchAll(LINE_LIST_MARKER)]
    .map(match => `${tokens(text.slice(0, match.index)).length}:${match[1]}`)
    .join(",");
}

function hasNumberedMarkdownList(text: string): boolean {
  return /(?:^|\n)\s*1\.\s+\S/u.test(text) && /(?:^|\n)\s*2\.\s+\S/u.test(text);
}

function explicitSpokenListItemCount(text: string): number {
  // Match the ordinal and sequence heads the rules stage recognizes, including
  // mixed phrasing that it currently leaves as prose for polish to format.
  // Explicit cues ("first of all", "firstly", "number one"/"number 1") are
  // unambiguous and Whisper often leaves them unpunctuated. Bare ordinals and
  // sequence words need a spoken comma/colon so a casual "first" or "next"
  // inside an item cannot authorize a new numbered item.
  const headPattern = /\b(first\s+of\s+all|first\s+off|firstly|number\s+(?:one|1)|first|second\s+of\s+all|secondly|number\s+(?:two|2)|second|third\s+of\s+all|thirdly|number\s+(?:three|3)|third|fourthly|number\s+(?:four|4)|fourth|fifthly|number\s+(?:five|5)|fifth|sixth|seventh|eighth|ninth|tenth|then\s+next|then\s+lastly|next|finally|lastly)\b(\s*[:,])?/giu;
  const numberedHeads: Record<string, number> = {
    "first of all": 1, "first off": 1, firstly: 1, "number one": 1, "number 1": 1, first: 1,
    "second of all": 2, secondly: 2, "number two": 2, "number 2": 2, second: 2,
    "third of all": 3, thirdly: 3, "number three": 3, "number 3": 3, third: 3,
    fourthly: 4, "number four": 4, "number 4": 4, fourth: 4,
    fifthly: 5, "number five": 5, "number 5": 5, fifth: 5,
    sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  };
  const needsPunctuation = /^(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|then next|then lastly|next|finally|lastly)$/u;
  let count = 0;
  for (const match of text.matchAll(headPattern)) {
    const head = match[1].toLowerCase().replace(/\s+/gu, " ");
    if (needsPunctuation.test(head) && !match[2]) continue;
    const ordinal = numberedHeads[head];
    if (ordinal === count + 1 || (ordinal === undefined && count >= 1)) {
      count++;
    }
  }
  return count;
}

function isAddedContentGuardEnabled(env: STTPolishEnv): boolean {
  const value = env.VOICELAYER_STT_POLISH_ADDED_CONTENT_GUARD?.trim().toLowerCase();
  return value === "on" || value === "true" || value === "yes" || value === "1";
}

function withoutSpokenListMarkers(text: string): string {
  return text.replace(/(^|\n)\s*\d{1,2}\.\s+/gu, "$1");
}

function numberedMarkdownListMarkers(text: string): number[] {
  return [...text.matchAll(/\b(\d{1,2})\.\s+/gu)].map((match) => Number(match[1]));
}

function isAllowedSelfCorrectionRewrite(
  cleanedText: string,
  candidate: string,
): boolean {
  if (!hasExplicitSelfCorrectionCue(cleanedText)) return false;
  if (countWords(candidate) >= countWords(cleanedText)) return false;
  if (hasUngroundedContent(cleanedText, candidate)) return false;
  return (
    normalizedSimilarity(cleanedText, candidate) >=
      SELF_CORRECTION_SIMILARITY_FLOOR ||
    countWords(candidate) >= 4
  );
}

function normalizeContentToken(token: string): string {
  const lower = token.toLowerCase().replace(/['’]/g, "");
  if (lower === "a" || lower === "an") return "a";
  return NUMBER_WORD_VALUES[lower] !== undefined
    ? String(NUMBER_WORD_VALUES[lower])
    : lower;
}

function normalizeSpokenNumberPairs(text: string): string {
  return text.replace(
    /\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/giu,
    (_, tens: string, units: string) =>
      String(
        TENS_NUMBER_WORD_VALUES[tens.toLowerCase()]! +
          UNIT_NUMBER_WORD_VALUES[units.toLowerCase()]!,
      ),
  );
}

function contentTokens(text: string): string[] {
  return (
    normalizeSpokenNumberPairs(normalizeZeroQuantifierNegation(text))
      .normalize("NFKC")
      .match(/[\p{L}\p{N}'’]+/gu)
      ?.map(normalizeContentToken) ?? []
  );
}

function compactContentSequence(text: string): string {
  const numberWords = new RegExp(`\\b(?:${NUMBER_WORD_PATTERN})\\b`, "giu");
  return normalizeSpokenNumberPairs(normalizeZeroQuantifierNegation(text))
    .normalize("NFKC")
    .toLowerCase()
    .replace(numberWords, (word) => String(NUMBER_WORD_VALUES[word] ?? word))
    .replace(/[^\p{L}\p{N}]/gu, "");
}

// Letters keep their attached marks after NFKC (sin dot is not shin dot). A
// lone mark is not a word, and a variation selector ends a word exactly as
// on base: it is neither part of the word nor erased.
const CONTENT_WORD_PATTERN = /[\p{L}\p{N}'’](?:[\p{L}\p{N}'’]|(?![\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}])\p{M})*(?:\.{3})?|[,.!?;:]/gu;

// For each "one" the text spells, in order: does it stand for a thing? Cleanup
// decides between spaces ("second-best one"), so this asks with its words.
function proseOnes(text: string): boolean[] {
  return text.split("\n").flatMap(line => {
    const words = line.split(/\s+/u).filter(Boolean);
    return words.flatMap((word, index) => (word.match(CONTENT_WORD_PATTERN) ?? [])
      .filter(token => /^one(?:\.{3})?$/iu.test(token)).map(() => isProseOne(words, index)));
  });
}

const CONSERVED_CODE_JOINS = [["brain", "layer"], ["handle", "socket", "command"]] as const;

// markOnes keeps some "one"s apart from 1: "prose" those that stand for a
// thing (for the cleaned text), "spelled" all of them (for the reply). Only the
// cleaned text is judged, so a reply that moves a comma cannot change it.
function conservedContentTokens(
  text: string,
  markOnes?: "prose" | "spelled",
  commandJoin?: "source" | "candidate",
): string[] {
  // Do not use compactContentSequence: erasing word boundaries would equate
  // "the rapist" with "therapist". contentTokens also equates "a" with "an"
  // and zero with "no". Only numeric spelling and known code joins belong here.
  // These patterns only participate in the paired comparison after the ordinary
  // lexical check fails. The source spelling must correspond to a completed
  // command in the reply at the same position in the ordered token stream.
  const joinedCommand = commandJoin === "source"
    ? /(?<!\S)\/(?:[ \t]+what(?:['’])?s[ \t]+new|whats-new)(?=\s|[.,;:!?](?:\s|$)|$)/giu
    : /(?<!\S)\/whats-new(?=\s|[.,;:!?](?:\s|$)|$)/giu;
  const tokenPattern = commandJoin
    ? new RegExp(joinedCommand.source + "|" + CONTENT_WORD_PATTERN.source, "giu")
    : CONTENT_WORD_PATTERN;
  const normalized = normalizeSpokenNumberPairs(text.normalize("NFKC"));
  const prose = markOnes === "prose" ? proseOnes(normalized) : [];
  let ones = 0;
  const tokens = normalized
    .match(tokenPattern)
    ?.map((token, index, words) => {
      if (token.startsWith("/")) return "command:whats-new";
      if (/^[,.!?;:]$/u.test(token)) return null;
      // Require the exact contraction spelling before equating it with its
      // unpunctuated variant. A curly apostrophe is the same glyph choice.
      const lower = token.toLowerCase().replace(/’/gu, "'");
      const cutoff = lower.endsWith("...");
      const spelling = cutoff ? lower.slice(0, -3) : lower;
      const base = NEGATION_TOKENS.has(spelling) ? spelling.replace(/'/gu, "") : spelling;
      // Bind the cutoff to this occurrence in the ordered stream; a later
      // identical word cannot pay for moving a fragment marker forward.
      const lexical = base === "one" && (markOnes === "spelled" ||
        (markOnes === "prose" && (prose[ones++] || isProseOne(words, index))));
      const value = lexical ? "lexical:one" : NUMBER_WORD_VALUES[base] ?? base;
      return String(value) + (cutoff ? "..." : "");
    }).filter((token): token is string => token !== null) ?? [];
  const conserved: string[] = [];
  for (let start = 0; start < tokens.length; start++) {
    let token = tokens[start];
    for (const words of CONSERVED_CODE_JOINS) {
      if (!words.every((word, index) => tokens[start + index] === word)) continue;
      token = words.join("");
      start += words.length - 1;
      break;
    }
    conserved.push(token);
  }
  return conserved;
}

function hasUngroundedContent(cleanedText: string, candidate: string): boolean {
  const source = contentTokens(cleanedText);
  const used = new Set<number>();
  // Longer candidates claim their source first. This lets BrainLayer consume
  // "brain layer" while another spoken "brain" remains available, and still
  // enforces multiplicity for every word that the model emits.
  const candidates = contentTokens(candidate).sort(
    (left, right) => right.length - left.length,
  );
  for (const token of candidates) {
    const exact = source.findIndex(
      (word, index) => !used.has(index) && word === token,
    );
    if (exact >= 0) {
      used.add(exact);
      continue;
    }
    let joined = false;
    for (let start = 0; start < source.length && !joined; start++) {
      if (used.has(start)) continue;
      let combined = "";
      for (let end = start; end < Math.min(source.length, start + 4); end++) {
        if (used.has(end)) break;
        combined += source[end];
        if (combined === token && end > start) {
          for (let index = start; index <= end; index++) used.add(index);
          joined = true;
          break;
        }
        if (!token.startsWith(combined)) break;
      }
    }
    if (!joined) return true;
  }

  return false;
}

function withTerminalPunctuation(text: string, fallback: string, openEnd = false): string {
  const trimmed = text.trim().replace(/\s+([,.?!])/gu, "$1");
  return openEnd || /[.?!](?:["')\]]*)$/u.test(trimmed)
    ? trimmed
    : `${trimmed}${fallback || "."}`;
}

function isAllowedSpokenListRewrite(
  cleanedText: string,
  candidate: string,
): boolean {
  // The exception exists only for converting spoken prose into a list. Once
  // the deterministic rules stage has already numbered the items, bypassing
  // protected-token checks would let polish merge or drop whole spoken beats.
  const spokenItems = explicitSpokenListItemCount(cleanedText);
  const markers = numberedMarkdownListMarkers(candidate);
  if (
    hasNumberedMarkdownList(cleanedText) ||
    spokenItems < 2 ||
    !hasNumberedMarkdownList(candidate) ||
    markers.length !== spokenItems ||
    markers.some((marker, index) => marker !== index + 1)
  ) {
    return false;
  }
  return normalizedSimilarity(cleanedText, candidate) >= SPOKEN_LIST_SIMILARITY_FLOOR;
}

/** This rule only preserves existing standalone commands; additions are other guards' business. */
export function standaloneDictionaryCommandsPreserved(
  cleanedText: string, candidate: string, commands: ReadonlySet<string>,
): "ok" | "lost standalone dictionary command" {
  if (!commands.size || !cleanedText.includes("/")) return "ok";
  // Count every occurrence of the name, including plain words and paths.
  // Only the same occurrence can keep its slash and its standalone form.
  const positions = (text: string) => {
    const seen = new Map<string, number>();
    const result = new Set<string>();
    for (const match of text.matchAll(/(?:(?<!\S)\/(\s*))?([A-Za-z0-9][A-Za-z0-9-]*)/gu)) {
      const command = "/" + match[2];
      const name = command.toLowerCase();
      const index = seen.get(name) ?? 0;
      seen.set(name, index + 1);
      if (match[1] === undefined || !commands.has(command)) continue;
      const after = text[match.index + match[0].length];
      if (!after || /[\s.,;:!?]/u.test(after)) result.add(`${index}:${match[1] ? "spaced" : "joined"}:${command}`);
    }
    return result;
  };
  const after = positions(candidate);
  for (const position of positions(cleanedText)) {
    if (!after.has(position)) return "lost standalone dictionary command";
  }
  return "ok";
}

function validatePolishCandidate(
  cleanedText: string,
  polishedText: string,
  env: STTPolishEnv,
  dictionaryCommands: ReadonlySet<string>,
): string | null {
  const candidate = polishedText.trim();
  const allowedSelfCorrectionRewrite = isAllowedSelfCorrectionRewrite(
    cleanedText,
    candidate,
  );
  const allowedSpokenListRewrite = isAllowedSpokenListRewrite(
    cleanedText,
    candidate,
  );
  const allowsStructuredRewrite =
    allowedSelfCorrectionRewrite || allowedSpokenListRewrite;
  const isShorterSelfCorrectionCandidate =
    hasExplicitSelfCorrectionCue(cleanedText) &&
    countWords(candidate) < countWords(cleanedText);
  const selfCorrectionHasUngroundedContent =
    isShorterSelfCorrectionCandidate && hasUngroundedContent(cleanedText, candidate);
  const isLowSimilaritySelfCorrectionRewrite =
    isShorterSelfCorrectionCandidate &&
    !allowedSelfCorrectionRewrite &&
    !allowedSpokenListRewrite;
  if (!candidate) return "empty polish response";
  const commandRule = standaloneDictionaryCommandsPreserved(cleanedText, candidate, dictionaryCommands);
  if (commandRule !== "ok") return commandRule;
  if (/Raw Whisper text:|VoiceLayer cleaned text to fix:/i.test(candidate)) {
    return "polish response echoed the prompt";
  }
  if (selfCorrectionHasUngroundedContent) {
    return POLISH_REJECTION_REASONS.SELF_CORRECTION_UNGROUNDED;
  }
  if (isLowSimilaritySelfCorrectionRewrite) {
    return "polish response self-correction rewrite changed too much text";
  }
  if (
    lineListMarkers(candidate) !== "" &&
    !hasNumberedMarkdownList(cleanedText) &&
    !allowedSpokenListRewrite &&
    // A marker the cleaned text already starts a line with, at the same place
    // in his words, is not invented (a long take's later chunk starts at "3.").
    // A positive match only: two empty lists never excuse anything.
    !(lineListMarkers(cleanedText) !== "" && lineListMarkers(candidate) === lineListMarkers(cleanedText))
  ) {
    return POLISH_REJECTION_REASONS.INVENTED_LIST_ITEM;
  }
  if (
    negationCount(cleanedText) !== negationCount(candidate) &&
    !allowedSelfCorrectionRewrite
  ) {
    return POLISH_REJECTION_REASONS.CHANGED_NEGATION;
  }
  if (removedProtectedCodePunctuation(cleanedText, candidate)) {
    return "polish response removed code punctuation";
  }
  const inventedIdentifier = introducedCodeStyleIdentifier(cleanedText, candidate);
  if (inventedIdentifier) {
    return `${POLISH_REJECTION_REASONS.INVENTED_IDENTIFIER} ${inventedIdentifier}`;
  }
  if (changedProtectedTokens(cleanedText, candidate) && !allowedSpokenListRewrite) {
    return POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED;
  }
  // Numbers now match in order. Check which occurrences start items, so
  // joining words in item 1 cannot move item 2, but "box 3." cannot become item 3.
  if (!allowedSpokenListRewrite && hasNumberedMarkdownList(cleanedText) &&
      lineListMarkers(candidate, protectedNumericTokens) !== lineListMarkers(cleanedText, protectedNumericTokens)) {
    return POLISH_REJECTION_REASONS.INVENTED_LIST_ITEM;
  }

  const cleanedChars = cleanedText.trim().length;
  const candidateChars = candidate.length;
  if (cleanedChars >= 80 && !allowsStructuredRewrite) {
    if (candidateChars < cleanedChars * 0.72) {
      return POLISH_REJECTION_REASONS.DROPPED_TOO_MUCH_TEXT;
    }
    if (candidateChars > cleanedChars * 1.35) return "polish response added too much text";
  }

  const cleanedWords = countWords(cleanedText);
  const candidateWords = countWords(candidate);
  if (cleanedWords >= 12 && !allowsStructuredRewrite) {
    if (candidateWords < cleanedWords * 0.72) {
      return POLISH_REJECTION_REASONS.DROPPED_TOO_MANY_WORDS;
    }
    if (candidateWords > cleanedWords * 1.35) return "polish response added too many words";
    if (normalizedSimilarity(cleanedText, candidate) < 0.62) {
      return "polish response changed too much text";
    }
  } else if (!allowsStructuredRewrite && normalizedSimilarity(cleanedText, candidate) < 0.72) {
    return "short polish response changed too much text";
  }

  // AIDEV-NOTE: Keep these surgical word-loss guards after the legacy checks.
  // That makes them a net for candidates that previously shipped rather than
  // reclassifying existing rejects and hiding changes in the reason table.
  // A global letter-loss threshold disables valid polish repairs; only a
  // dropped run next to the speaker's false-start marker is protected here.
  const retractionLoss = retractionContentLoss(cleanedText, candidate);
  if (retractionLoss === "unavailable") {
    return POLISH_REJECTION_REASONS.RETRACTION_CHECK_UNAVAILABLE;
  }
  if (retractionLoss === "deleted") {
    return POLISH_REJECTION_REASONS.DELETED_RETRACTION;
  }
  // AIDEV-NOTE: Counts alone let a removed "don't" be paid for by an invented
  // "no", inverting meaning while keeping the total at one. Compare the token
  // multiset so substitutions cannot balance each other. Deliberately do not
  // honor allowedSelfCorrectionRewrite here: AGENTS.md's raw-accurate law says
  // the speaker's retracted wording survives even when the rewrite is fluent.
  if (changedNegationTokens(cleanedText, candidate)) {
    return POLISH_REJECTION_REASONS.CHANGED_NEGATION_TOKENS;
  }

  // List markers are formatting only when every item has an explicit spoken
  // head. Every other candidate word must already exist in the cleaned text,
  // with the same multiplicity. A model can otherwise add a plausible clause
  // while staying under the old 35% length and similarity thresholds.
  const contentCandidate = allowedSpokenListRewrite ? withoutSpokenListMarkers(candidate) : candidate;
  if (
    isAddedContentGuardEnabled(env) &&
    hasUngroundedContent(cleanedText, contentCandidate) &&
    compactContentSequence(cleanedText) !== compactContentSequence(contentCandidate)
  ) {
    return POLISH_REJECTION_REASONS.ADDED_UNGROUNDED_CONTENT;
  }

  // Raw-accurate is the default on both transports and surfaces. Similarity,
  // token bags and retraction windows cannot prove that an ordinary word,
  // repeated beat or short fragment survived in its original position.
  // Mark cutoffs on the reply before tokenization can discard the dashes.
  const markedCandidate = canonicalDeliveryInput(contentCandidate);
  const plainTokensMatch = sameTokenSequence(
    conservedContentTokens(cleanedText), conservedContentTokens(markedCandidate),
  );
  if (!plainTokensMatch && !sameTokenSequence(
    conservedContentTokens(cleanedText, undefined, "source"),
    conservedContentTokens(markedCandidate, undefined, "candidate"),
  )) return POLISH_REJECTION_REASONS.CHANGED_LEXICAL_CONTENT;

  // Once spoken cues are accounted for, protect punctuation inside ordinary
  // numbers too (for example, 12.5 must not become 12,5).
  if (allowedSpokenListRewrite && changedProtectedTokens(cleanedText, contentCandidate)) {
    return POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED;
  }

  // By now both texts hold the same words and numbers in the same places. What
  // is left to refuse is a 1 where he said "one" for a thing.
  const protectedOnes = conservedContentTokens(cleanedText, "prose", plainTokensMatch ? undefined : "source");
  if (protectedOnes.some(token => token.startsWith("lexical:one"))) {
    const spelled = conservedContentTokens(markedCandidate, "spelled", plainTokensMatch ? undefined : "candidate");
    if (protectedOnes.some((token, index) => token.startsWith("lexical:one") && token !== spelled[index])) {
      return POLISH_REJECTION_REASONS.CHANGED_LEXICAL_CONTENT;
    }
  }

  return null;
}

const ordinalWords = [
  "", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth",
  "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth",
  "seventeenth", "eighteenth", "nineteenth",
];
const ordinalTens = ["twentieth", "thirtieth", "fortieth", "fiftieth", "sixtieth", "seventieth", "eightieth", "ninetieth"];

function ordinalForm(n: number): string {
  const unit = n % 10;
  const suffix = n >= 11 && n <= 13 ? "th" : ["th", "st", "nd", "rd"][unit] ?? "th";
  return n + suffix;
}

const numberForms = new Map<string, string>();
for (const [word, n] of Object.entries(NUMBER_WORD_VALUES)) {
  numberForms.set(word, String(n));
  if (n === 0) continue;
  numberForms.set(n < 20 ? ordinalWords[n] : ordinalTens[n / 10 - 2], ordinalForm(n));
  if (n < 20) continue;
  for (const [unit, value] of Object.entries(UNIT_NUMBER_WORD_VALUES)) {
    if (!value) continue;
    numberForms.set(word + " " + unit, String(n + value));
    numberForms.set(word + " " + ordinalWords[value], ordinalForm(n + value));
  }
}

function numberSpans(text: string, skipMarkers: boolean) {
  // Mask only for matching. All offsets refer to the original UTF-16 string.
  const input = skipMarkers ? text.replace(/^[ \t]*\d{1,2}\.([ \t]+)/gmu, m => " ".repeat(m.length)) : text;
  const words = [...input.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)];
  const spans = [];
  let fence = "";
  let end = 0;
  for (let i = 0; i < words.length; i++) {
    const start = words[i].index;
    for (const [ticks] of input.slice(end, start).matchAll(/`+/gu)) {
      if (!fence) fence = ticks;
      else if (ticks === fence) fence = "";
    }
    const word = words[i][0].toLowerCase();
    end = start + words[i][0].length;
    const next = words[i + 1];
    const pair = next && /^(?:[ \t]+|-)$/u.test(input.slice(end, next.index))
      ? numberForms.get(word + " " + next[0].toLowerCase()) : undefined;
    if (pair) {
      end = next.index + next[0].length;
      i++;
    }
    const digit = /^\d+(?:st|nd|rd|th)?$/u.test(word);
    const key = pair ?? (digit ? word : numberForms.get(word));
    if (!key) continue;
    const before = text.slice(Math.max(0, start - 2), start);
    const after = text.slice(end, end + 2);
    const protectedSpan = !!fence || /[=(\[][ \t]$/u.test(before) ||
      /[\/\\@#$=+*(\[<%-]$|\w[.:,]$/u.test(before) ||
      /^[\/\\=+*()\]<>%-]|^[.:,]\w/u.test(after) ||
      (digit && /^[ \t]*$/u.test(text.slice(text.lastIndexOf("\n", start - 1) + 1, start)) && /^\.\s/u.test(after));
    spans.push({ start, end, key, digit, protectedSpan });
  }
  return spans;
}

function startsNumberSentence(text: string, start: number): boolean {
  const prefix = text.slice(0, start).trimEnd();
  if (prefix.endsWith("...") || prefix.endsWith("…")) return false;
  if (prefix.endsWith(".")) return !endsWithAbbreviation(text, prefix.length);
  return !prefix || /[!?]$/u.test(prefix) || text.slice(prefix.length, start).includes("\n");
}

// Cleanup writes most lone "one"s as 1, pronouns included ("the first 1").
// When polish gives the word back it stays, except as a label's number or in
// a number phrase, whose other number is restored too ("step 1", "1 of 3").
function keepsProseOne(reply: string, spans: ReturnType<typeof numberSpans>, i: number): boolean {
  if (!/^one$/iu.test(reply.slice(spans[i].start, spans[i].end))) return false;
  if (/\b(?:number|step|version|tier|level|line|row|column|page|chapter|section|item|option|port|code|route)[ \t]+$/iu
    .test(reply.slice(0, spans[i].start))) return false;
  const joined = (a: number) => spans[a] && spans[a + 1] &&
    /^(?:,|,?[ \t]+(?:or|and|to|through|in|of|out of|plus|minus|by|times))[ \t]+$/iu.test(reply.slice(spans[a].end, spans[a + 1].start));
  return !joined(i - 1) && !joined(i);
}

// Project only equal values in order. Full lexical validation still runs on
// the result, including pronoun protection, and polishedText keeps the reply.
function restoreNumberForms(cleaned: string, reply: string): string {
  const source = numberSpans(cleaned, false);
  const target = numberSpans(reply, hasNumberedMarkdownList(reply) && isAllowedSpokenListRewrite(cleaned, reply));
  let result = "";
  let offset = 0;
  let uncertain = Math.max(0, source.length - target.length);
  for (let i = 0; i < target.length; i++) {
    const from = source[i];
    const to = target[i];
    if (!from) {
      uncertain++;
      continue;
    }
    if (from.digit === to.digit) continue;
    if (source.length !== target.length || from.key !== to.key || from.protectedSpan || to.protectedSpan) {
      uncertain++;
      continue;
    }
    if (keepsProseOne(reply, target, i)) continue;
    let spelling = cleaned.slice(from.start, from.end);
    if (!from.digit && startsNumberSentence(reply, to.start)) {
      spelling = spelling[0].toUpperCase() + spelling.slice(1);
    }
    result += reply.slice(offset, to.start) + spelling;
    offset = to.end;
  }
  if (uncertain) console.error(`[voicelayer] ${JSON.stringify({ event: "polish_number_form_unmapped", count: uncertain })}`);
  return result + reply.slice(offset);
}

// Exactly what the rules stage removes; all-caps forms are acronyms it keeps.
const CLEANUP_FILLER = /^(?:um|uh|er)$/iu;
const CLEANUP_FILLER_ACRONYM = /^(?:UM|UH|ER)$/u;
const SENTENCE_START = /(?:^|[.!?]["'”’)\]]*\s+|\n\s*)$/u;

// Only a whole plain lower-case token of three letters or more takes a
// sentence capital: never "mm", "mg", "foo_bar" or "mW".
function takesSentenceCapital(word: string): boolean {
  return /^\p{Ll}+(?:['’]\p{Ll}+)*$/u.test(word) && (word.match(/\p{Ll}/gu)?.length ?? 0) >= 3;
}

const CASE_TOKEN = /[\p{L}\p{M}\p{N}_]+(?:['’.\-][\p{L}\p{M}\p{N}_]+)*/gu;
// The word guard's own boundaries: a reply may join or split words at . - or _.
const CASE_PART = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
const CLEANED_WORD = /[\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*/gu;

const JOINED_CODE_WORDS = new Map(CONSERVED_CODE_JOINS.map(words => [words.join(""), words]));

// Match signs at their word boundary, including which side they attach to.
// Comparisons may gain spaces. A prose dash or a sentence stop is not a sign.
function polishSigns(text: string) {
  const marks: { mark: string; words: string[]; rawCount: number; expandedCount: number }[] = [];
  const literal = literalPositions(text);
  let words: string[] = [];
  let rawCount = 0, expandedCount = 0;
  const tokens = /([\p{L}\p{M}\p{N}_]+(?:['’][\p{L}\p{M}\p{N}_]+)*)|(`+|!=+|[<>=≤≥≠≈]+)|[+#%‰\p{Sc}±−]+|-(?=\.?\p{N})|(?<![.\p{L}\p{M}\p{N}_])\.(?=[\p{L}\p{N}_])/gu;
  let wordEnd = -1;
  for (let match; (match = tokens.exec(text));) {
    if (match[1]) {
      const key = match[1].normalize("NFKC").toLowerCase().replace(/’/gu, "'");
      // An approved prose join is still one indivisible word inside a path.
      const inLiteral = literal?.[match.index];
      const join = !inLiteral && JOINED_CODE_WORDS.get(key);
      rawCount++;
      if (join) {
        words.push(...join);
        expandedCount += join.length;
      } else {
        // Count the parts of brain_layer, but never approve it as a prose join.
        words.push(key);
        expandedCount += !inLiteral && key.includes("_") ? key.split("_").filter(Boolean).length : 1;
      }
      wordEnd = tokens.lastIndex;
      continue;
    }
    let mark = match[0];
    if (!match[2]) {
      if (match.index === wordEnd) mark += "L";
      if (/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(tokens.lastIndex, tokens.lastIndex + 2))) mark += "R";
    }
    marks.push({ mark, words, rawCount, expandedCount });
    words = [];
    rawCount = expandedCount = 0;
  }
  return marks;
}

function polishSignsChanged(cleaned: string, result: string): boolean {
  // Count word boundaries in the same content as the lexical check. Existing
  // lists keep their numbers, and literal code is checked on the original reply.
  const content = hasNumberedMarkdownList(result) && isAllowedSpokenListRewrite(cleaned, result)
    ? withoutSpokenListMarkers(result) : result;
  const before = polishSigns(cleaned), after = polishSigns(content);
  return before.length !== after.length || before.some(({ mark, words, rawCount, expandedCount }, i) => {
    const other = after[i];
    if (mark !== other.mark) return true;
    // The lexical guard allows one-for-one edits such as 1 → one. Only
    // approved joins can explain a change in the raw count between signs.
    return rawCount === other.rawCount
      ? expandedCount !== other.expandedCount
      : !sameTokenSequence(words, other.words);
  });
}

type CaseScope = "whole" | "repair";
type CleanedEdit = { start: number; end: number; text: string; next?: string; capitalize?: boolean };

export function polishMeaningChanged(cleaned: string, result: string, scope: CaseScope = "whole"): boolean {
  return polishMeaningRejection(cleaned, result, scope) !== null;
}

function polishMeaningRejection(cleaned: string, result: string, scope: CaseScope | "aligned", edits?: CleanedEdit[]): string | null {
  if (cleaned === result) return null;
  if (cleaned.includes("`") || result.includes("`")) {
    const a = inlineCodeSpans(cleaned, true)!, b = inlineCodeSpans(result, true)!;
    if (a.length !== b.length || a.some(({ start, end }, i) =>
      cleaned.slice(start, end) !== result.slice(b[i].start, b[i].end))) {
      return POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED;
    }
  }
  if (polishSignsChanged(cleaned, result)) {
    return POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED;
  }
  if (scope === "aligned") return null;
  return polishCaseRuleViolated(cleaned, result, scope, CASE_TOKEN, edits) ? POLISH_REJECTION_REASONS.CHANGED_LEXICAL_CONTENT : null;
}

// Mark the entire path or address, including parts split by "+" or by the
// word guard. A sentence-final period alone doesn't make a word a filename.
function literalPositions(text: string): Uint8Array | undefined {
  const marker = /[/\\@~]|\.[\p{L}\p{M}\p{N}_]/u;
  if (!marker.test(text)) return;
  const literal = new Uint8Array(text.length);
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_'’./\\@~+-]+/gu)) {
    if (marker.test(match[0])) literal.fill(1, match.index, match.index + match[0].length);
  }
  return literal;
}

function literalCaseWords(text: string, token: RegExp): boolean[] {
  const literal = literalPositions(text);
  return literal ? Array.from(text.matchAll(token), word => literal[word.index] === 1) : [];
}

// Both paths preserve literals, existing mixed case, digits and underscores.
// Only a whole reply may supply inner capitals to a plain prose word.
export function polishCaseRuleViolated(cleaned: string, result: string, scope: CaseScope = "repair", token = CASE_TOKEN, edits?: CleanedEdit[]): boolean {
  if (token === CASE_TOKEN && /[._-][\p{L}\p{M}\p{N}]/u.test(`${cleaned}\n${result}`) &&
      polishCaseRuleViolated(cleaned, result, scope, CASE_PART, edits) && !edits?.length) return true;
  const positions = edits && [...result.matchAll(token)];
  const a = cleaned.match(token) ?? [], b = positions?.map(m => m[0]) ?? result.match(token) ?? [];
  // Match the word guard's width folding. changed() then compares the original spellings.
  const key = (word: string) => word.normalize("NFKC").toLowerCase().replace(/’/gu, "'");
  const rest = (text: string) => text.slice(text.codePointAt(0)! > 0xffff ? 2 : 1);
  let literals: boolean[] | undefined;
  const changed = (i: number, j: number) => {
    const from = a[i], to = b[j];
    if (from === to) return false;
    const source = from.replace(/’/gu, "'"), word = to.replace(/’/gu, "'");
    const exact = /[\p{N}_]/u.test(source) || /\p{Lu}/u.test(rest(source)) ||
      (literals ??= literalCaseWords(cleaned, token))[i];
    if (!exact) return scope === "repair" && rest(word) !== rest(source);
    if (word === source) return false;
    if (!positions || !edits) return true;
    const start = positions[j].index;
    edits.push({ start, end: start + to.length, text: from });
    return false; // Collect every damaged occurrence in this alignment.
  };
  // Punctuation-only edits have a complete alignment. No quadratic table.
  if (a.length === b.length && a.every((w, i) => w === b[i] || key(w) === key(b[i]))) {
    return a.some((_, i) => changed(i, i)) || !!edits?.length;
  }
  if ((a.length + 1) * (b.length + 1) > MAX_PUNCTUATION_PROJECTION_ALIGNMENT_CELLS) {
    if (edits) edits.length = 0;
    return true;
  }
  const ids = new Map<string, number>();
  const id = (word: string) => {
    const normalized = key(word);
    let value = ids.get(normalized);
    if (value === undefined) ids.set(normalized, value = ids.size);
    return value;
  };
  const ka = Int32Array.from(a, id), kb = Int32Array.from(b, id);
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (ka[i] === kb[j]) {
      if (changed(i, j)) return true;
      i++; j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  return !!edits?.length;
}

/**
 * The cleaned forms win, as with number forms. Polish sees the raw text and
 * puts back an um/uh/er the rules stage removed: drop it again. A word polish
 * only joined or split ("e-mail" → "email") keeps the cleaned spelling. Words
 * only ever move toward the cleaned text; every guard still runs afterwards.
 */
function restoreCleanedForms(cleaned: string, reply: string): string {
  // Whole tokens: "foo_bar" and "v2" are one word each.
  const a = [...cleaned.matchAll(CLEANED_WORD)], b = [...reply.matchAll(CLEANED_WORD)];
  if ((a.length + 1) * (b.length + 1) > MAX_PUNCTUATION_PROJECTION_ALIGNMENT_CELLS) return reply;
  // Word keys once, as integers, never per cell.
  const keyOf = (match: RegExpMatchArray) => match[0].toLowerCase().replace(/’/gu, "'");
  const ids = new Map<string, number>();
  const id = (match: RegExpMatchArray) => {
    const key = keyOf(match);
    let value = ids.get(key);
    if (value === undefined) ids.set(key, value = ids.size);
    return value;
  };
  const ka = Int32Array.from(a, id), kb = Int32Array.from(b, id);
  const end = (match: RegExpMatchArray) => match.index! + match[0].length;
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  // matchedTo[j]: the cleaned word that reply word j is aligned with, or -1.
  const matchedTo = new Int32Array(b.length).fill(-1);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (ka[i] === kb[j]) { matchedTo[j] = i; i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  const atSentenceStart = (word: RegExpMatchArray) => SENTENCE_START.test(cleaned.slice(0, word.index!));
  const edits: CleanedEdit[] = [];
  const hunk = (i0: number, i1: number, j0: number, j1: number) => {
    if (j0 === j1) return;
    const inserted = b.slice(j0, j1);
    if (i0 === i1 && inserted.every(m => CLEANUP_FILLER.test(m[0]) && !CLEANUP_FILLER_ACRONYM.test(m[0]))) {
      // Take the filler's own trailing comma and space; at the very end, the space before it.
      if (j1 < b.length) {
        const start = b[j0].index!;
        // A removed filler that opened a sentence: a word the cleaned text also
        // starts a sentence with takes its cleaned spelling; otherwise only a
        // whole plain lower-case word of three letters or more gets the capital.
        const source = matchedTo[j1] >= 0 ? a[matchedTo[j1]] : undefined;
        const opens = SENTENCE_START.test(reply.slice(0, start));
        if (opens && source && atSentenceStart(source)) {
          edits.push({ start, end: b[j1].index!, text: "", next: source[0] });
        } else {
          edits.push({ start, end: b[j1].index!, text: "", capitalize: opens && takesSentenceCapital(b[j1][0]) });
        }
      } else {
        edits.push({ start: j0 > 0 ? end(b[j0 - 1]) : b[j0].index!, end: end(b[j1 - 1]), text: "" });
      }
      return;
    }
    if (i0 === i1) return;
    if (a.slice(i0, i1).map(keyOf).join("") !== inserted.map(keyOf).join("")) return;
    let text = cleaned.slice(a[i0].index!, end(a[i1 - 1]));
    // Keep polish's sentence-start capital under the same rule as a filler's.
    if (SENTENCE_START.test(reply.slice(0, b[j0].index!)) && /^\p{Lu}/u.test(inserted[0][0]) &&
        !atSentenceStart(a[i0]) && takesSentenceCapital(a[i0][0])) {
      text = text[0].toUpperCase() + text.slice(1);
    }
    edits.push({ start: b[j0].index!, end: end(b[j1 - 1]), text });
  };
  let i = 0, j = 0, i0 = 0, j0 = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && ka[i] === kb[j]) {
      hunk(i0, i, j0, j);
      i++; j++; i0 = i; j0 = j;
    } else if (j >= b.length || (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1])) i++;
    else j++;
  }
  hunk(i0, i, j0, j);
  return applyCleanedEdits(reply, edits);
}

function applyCleanedEdits(reply: string, edits: CleanedEdit[]): string {
  let result = reply;
  for (const edit of edits.reverse()) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    if (edit.next !== undefined) {
      result = result.slice(0, edit.start) + edit.next + result.slice(edit.start + edit.next.length);
    } else if (edit.capitalize) {
      result = result.slice(0, edit.start) + result.slice(edit.start).replace(/^\p{Ll}/u, c => c.toUpperCase());
    }
  }
  return result;
}

/** A projection failure leaves the reply as it was for normal validation. */
export function guardedCleanedForms(cleaned: string, candidate: string, project = restoreCleanedForms): string {
  try {
    return project(cleaned, candidate);
  } catch {
    try {
      console.error('[voicelayer] {"event":"polish_cleaned_form_guard_error"}');
    } catch {
      // A logging failure must not discard the candidate either.
    }
    return candidate;
  }
}

// A short take can have no seam for salvage. Keep every source gap and
// spelling, borrowing only the two outer edges of an aligned reply.
function shortPolishEdges(cleaned: string, reply: string): string {
  const a = cleaned.match(CLEANED_WORD) ?? [], b = reply.match(CLEANED_WORD) ?? [];
  if (a.length < 2 || a.length > 3) return cleaned;
  if (a.length !== b.length || a.some((word, i) => word.toLowerCase() !== b[i].toLowerCase())) return cleaned;
  // Leave literal, multiline and interrupted takes alone.
  const interrupted = /[`\r\n…—]|\.{3}/u;
  if (interrupted.test(cleaned) || interrupted.test(reply)) return cleaned;
  let result = cleaned;
  const first = a[0]!;
  const capital = first.replace(/^\p{Ll}/u, c => c.toUpperCase());
  if (takesSentenceCapital(first) && b[0] === capital &&
      cleaned.startsWith(first + " ") && reply.startsWith(capital) &&
      /^[.!?]? /u.test(reply.slice(capital.length))) {
    result = capital + cleaned.slice(first.length);
  }
  // A single stop after the last reply word is independent. Allow a
  // complete numeric pair or C++ at the source edge, never a loose sign.
  const mark = reply.at(-1)!;
  const bare = cleaned.replace(/\(\p{N}+\)|\[\p{N}+\]/gu, "0");
  if (/[.!?]/u.test(mark) && reply.endsWith(b.at(-1)! + mark) &&
      !/[\p{Ps}\p{Pe}\p{Pi}\p{Pf}"<>]/u.test(bare) &&
      /(?:[\p{L}\p{M}\p{N}]|\bC\+\+|\d%)$/u.test(bare)) result += mark;
  return result;
}

/**
 * Cleaned forms are a second chance, never a rewrite of accepted polish: they
 * apply only when the reply as given is refused. A refusal keeps its first reason.
 */
function validateWithCleanedForms(
  cleaned: string, candidate: string, env: STTPolishEnv, commands: ReadonlySet<string>, firstScope: CaseScope,
  originalReply = candidate,
): { projected: string; validationReason: string | null } {
  const check = (text: string, scope: CaseScope | "aligned", edits?: CleanedEdit[]) => {
    const reason = validatePolishCandidate(cleaned, text, env, commands);
    if (reason) {
      // Changing only case can itself look like an invented identifier.
      if (edits && reason.startsWith(POLISH_REJECTION_REASONS.INVENTED_IDENTIFIER)) {
        polishMeaningRejection(cleaned, text, scope, edits);
      }
      return { projected: text, validationReason: reason };
    }
    const restored = restoreSourceEllipsisMarkers(cleaned, text);
    if (restored === null) return { projected: text, validationReason: POLISH_REJECTION_REASONS.CHANGED_LEXICAL_CONTENT };
    // Repair the gap first. Check signs, literal code and case on the text we would deliver.
    const projected = guardedNegationGaps(cleaned, guardedPolishText(cleaned, restored));
    if (projected === null) return { projected: text, validationReason: POLISH_REJECTION_REASONS.CHANGED_NEGATION_PAIR };
    return { projected, validationReason: polishMeaningRejection(cleaned, projected, scope, edits) };
  };
  const edits: CleanedEdit[] | undefined = firstScope === "whole" ? [] : undefined;
  const first = check(candidate, firstScope, edits);
  if (!first.validationReason) return first;
  if (edits?.length) {
    // A whole token covers any of its parts flagged by the same check.
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    const disjoint: CleanedEdit[] = [];
    for (const edit of edits) if (edit.start >= (disjoint.at(-1)?.end ?? 0)) disjoint.push(edit);
    const fixed = guardedCleanedForms(cleaned, first.projected, (_, text) => applyCleanedEdits(text, disjoint));
    // Only aligned case changed. Revalidate without finding the words again.
    if (fixed === first.projected || fixed.trim() === cleaned.trim()) return first;
    const checked = check(fixed, "aligned");
    return checked.validationReason || checked.projected.trim() === cleaned.trim() ? first : checked;
  }
  const restored = guardedCleanedForms(cleaned, candidate);
  // Restoring every change back to the cleaned text is a refusal, not polish.
  if (restored !== candidate && restored.trim() !== cleaned.trim()) {
    const second = check(restored, "repair");
    if (!second.validationReason) return second;
  }
  if (firstScope !== "whole") return first;
  const brokenSign = first.validationReason === POLISH_REJECTION_REASONS.PROTECTED_TOKENS_CHANGED &&
    polishSignsChanged(cleaned, candidate);
  if (!brokenSign && first.validationReason !== POLISH_REJECTION_REASONS.CHANGED_NEGATION_PAIR) return first;
  const edges = shortPolishEdges(cleaned, originalReply);
  if (edges === cleaned) return first;
  const checked = check(edges, "repair");
  return checked.validationReason || checked.projected !== edges ? first : checked;
}

/** A projection failure leaves the original reply for normal validation. */
export function guardedNumberForms(
  cleaned: string,
  candidate: string,
  project = restoreNumberForms,
): string {
  try {
    return project(cleaned, candidate);
  } catch {
    try {
      console.error('[voicelayer] {"event":"polish_number_form_guard_error"}');
    } catch {
      // A logging failure must not discard the candidate either.
    }
    return candidate;
  }
}

function applyPolishCandidate(
  cleanedText: string,
  polishedText: string,
  mode: STTPolishMode,
  buildResult: (
    text: string,
    polishedText: string | null,
    status: STTPolishStatus,
    error?: string,
    retried?: boolean,
  ) => STTPolishResult,
  buildFallbackText: (rejectedCandidateText?: string) => string,
  env: STTPolishEnv,
  commands: ReadonlySet<string>,
  retried = false,
): STTPolishResult {
  const trimmedPolishedText = polishedText.trim();
  // A single-line prose reply is not a list. Remove only a dash polish
  // introduced at that boundary; supplied/commanded dashes and lists survive.
  const candidateText = !/^[ \t]*[-—][ \t]+/u.test(cleanedText) &&
    !/[\r\n]/u.test(trimmedPolishedText)
    ? trimmedPolishedText.replace(/^[-—][ \t]+(?=\S)/u, "")
    : trimmedPolishedText;
  const { projected, validationReason } = validateWithCleanedForms(
    cleanedText, guardedNumberForms(cleanedText, candidateText), env, commands, "whole", candidateText,
  );
  if (mode === "shadow") {
    return buildResult(
      cleanedText,
      candidateText,
      "shadowed",
      validationReason ?? undefined,
      retried,
    );
  }
  if (validationReason) {
    return buildResult(
      buildFallbackText(candidateText),
      candidateText,
      "rejected",
      validationReason,
      retried,
    );
  }
  return buildResult(projected, candidateText, "applied", undefined, retried);
}

/** The same acceptance path as a whole reply, for one span. */
function acceptPolishSpan(cleaned: string, candidate: string, env: STTPolishEnv, commands: ReadonlySet<string>): string | null {
  const { projected, validationReason } = validateWithCleanedForms(cleaned, guardedNumberForms(cleaned, candidate), env, commands, "repair");
  return validationReason ? null : projected;
}

// On the M4 replay a salvaged take's whole polish call took p90 56-63 ms and at
// most 105-138 ms, so 100 ms of salvage finishes nearly every take. Past it the
// cost is one span check in flight plus the whole-take check, added to a model
// reply that already took seconds; unbounded, one synthetic take took 134 ms.
export const SALVAGE_TIME_LIMIT_MS = 100;

/**
 * A rejected reply keeps every span the guards accept; only a failing span
 * falls back to its own text. The stitched take must pass the whole-take guards
 * too, or the take stays rejected. Runs after any retry decision; no model call.
 * Synchronous and before delivery, so it has its own wall-clock limit, checked
 * between spans: past it, every span not yet checked keeps his cleaned text.
 */
export function salvageRejectedPolish(
  cleanedText: string,
  result: STTPolishResult,
  env: STTPolishEnv,
  { limitMs = SALVAGE_TIME_LIMIT_MS, now = () => performance.now(), dictionaryCommands }: {
    limitMs?: number; now?: () => number; dictionaryCommands?: ReadonlySet<string>;
  } = {},
): STTPolishResult {
  if (result.status !== "rejected" || result.mode !== "on" || !result.polishedText) return result;
  const startedAt = now();
  try {
    // Only commands present in the cleaned text are checked; none without a "/".
    const commands = dictionaryCommands ?? (cleanedText.includes("/") ? getSTTDictionaryCommands(env) : new Set<string>());
    // Restore a proven statement mark before looking for matching seams.
    const reply = result.polishedText.includes("?")
      ? guardedPolishText(cleanedText, result.polishedText) : result.polishedText;
    const pieces = salvageSpans(
      cleanedText,
      reply,
      (cleaned, candidate) => acceptPolishSpan(cleaned, candidate, env, commands),
      // A span cut at his comma, semicolon or colon stops mid-sentence.
      (cleaned, candidate, last) => punctuationFloorFallbackText(cleaned, candidate, !last && /[,;:]$/u.test(cleaned)),
      () => now() - startedAt >= limitMs,
    );
    if (!pieces) return result;
    const joined = pieces.map(piece => piece.text).join("");
    const text = guardedNegationGaps(cleanedText, joined.includes("?") ? guardedPolishText(cleanedText, joined) : joined);
    // Nothing of the polish is left: its only change was a stop after a negation.
    if (text === null || text === cleanedText) return result;
    if (validatePolishCandidate(cleanedText, text, env, commands) || restoreSourceEllipsisMarkers(cleanedText, text) === null ||
        polishMeaningChanged(cleanedText, text, "repair")) {
      return result;
    }
    const count = (kind: string) => pieces.filter(piece => piece.kind === kind).length;
    return {
      ...result,
      text,
      status: "partial",
      changed: text !== cleanedText,
      polished: true,
      latencyMs: result.latencyMs + now() - startedAt,
      reason: `Polish salvage: polished=${count("polished")}, unchanged=${count("same")}, raw=${count("raw")}` +
        `${count("late") ? `, late=${count("late")}` : ""}; ${result.reason ?? "rejected"}`,
    };
  } catch {
    try {
      console.error('[voicelayer] {"event":"polish_salvage_error"}');
    } catch {
      // The rejected result is still delivered.
    }
    return result;
  }
}

/**
 * Polish may not turn a statement into a question (log lines carry no text).
 * Applied results only. Any failure delivers the accepted polish unchanged.
 * Exported for the isolation test, which injects a throwing guard.
 */
export function guardedPolishText(
  cleanedText: string,
  polishedText: string,
  guard = guardPolishQuestionMarks,
): string {
  try {
    const guarded = guard(cleanedText, polishedText);
    if (guarded.demoted > 0) {
      console.error(`[voicelayer] ${JSON.stringify({ event: "polish_question_mark_demoted", count: guarded.demoted })}`);
    }
    return guarded.text;
  } catch {
    try {
      console.error(`[voicelayer] ${JSON.stringify({ event: "polish_question_mark_guard_error" })}`);
    } catch {
      // Logging failed too; the accepted polish is still delivered.
    }
    return polishedText;
  }
}

const polishLaunches = new Map<string, string>();
let managedEndpoint: string | undefined;

// The default is a configuration value only. Resolve it again at each dispatch.
export function polishDestination(endpoint: string): string {
  if (endpoint !== DEFAULT_POLISH_ENDPOINT) return endpoint;
  if (!managedEndpoint) throw new PolishTransportError("Polish server unavailable", "connection-refused");
  return managedEndpoint;
}

// Only the exact endpoint registered by the launcher uses this credential.
export function bindPolishLaunch(endpoint: string, credential: string, exited?: Promise<number>, managed = false) {
  if (managed) managedEndpoint = endpoint;
  polishLaunches.set(endpoint, credential);
  const release = () => {
    if (polishLaunches.get(endpoint) !== credential) return;
    polishLaunches.delete(endpoint);
    if (managedEndpoint === endpoint) managedEndpoint = undefined;
  };
  void exited?.then(release, release);
  return release;
}

export function polishHttpOptions(endpoint: string, json = false): RequestInit {
  const headers: Record<string, string> = json ? { "Content-Type": "application/json" } : {};
  const credential = polishLaunches.get(endpoint === DEFAULT_POLISH_ENDPOINT ? managedEndpoint ?? "" : endpoint);
  if (!credential) return { headers };
  headers.Authorization = `Bearer ${credential}`;
  return { headers, redirect: "error" };
}

function getPolishHealthEndpoint(endpoint: string): string {
  const url = new URL(polishDestination(endpoint));
  // MLX-LM scans the download cache for /v1/models. Only our launcher
  // guarantees /health, so distinguish the configured route before dispatch.
  if (endpoint === DEFAULT_POLISH_ENDPOINT) return new URL("/health", url).href;
  const originalPathname = url.pathname;
  url.pathname = url.pathname.replace(/\/chat\/completions\/?$/u, "/models");
  if (url.pathname === originalPathname) {
    url.pathname = "/v1/models";
  }
  url.hash = "";
  return url.toString();
}

class PolishTransportError extends Error {
  constructor(message: string, readonly failureKind: STTPolishFailureKind) {
    super(message);
  }
}

export function polishFailureKind(error: unknown): STTPolishFailureKind {
  if (error instanceof PolishTransportError) return error.failureKind;
  if (error instanceof Error && error.name === "AbortError") return "timeout";
  if (error && typeof error === "object") {
    const coded = error as { code?: string; cause?: { code?: string } };
    if ([coded.code, coded.cause?.code].some((code) => code === "ECONNREFUSED" || code === "ConnectionRefused")) {
      return "connection-refused";
    }
  }
  return "transport-error";
}

async function checkPolishEndpointHealth(
  endpoint: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string; failureKind: STTPolishFailureKind }> {
  let healthEndpoint: string;
  try {
    healthEndpoint = getPolishHealthEndpoint(endpoint);
  } catch (err) {
    if (err instanceof PolishTransportError) return { ok: false, failureKind: err.failureKind, error: err.message };
    return {
      ok: false,
      failureKind: "endpoint-error",
      error: `polish health check endpoint invalid: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(healthEndpoint, {
      ...polishHttpOptions(endpoint),
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        failureKind: "endpoint-error",
        error: `polish health check failed: ${response.status} ${response.statusText}`,
      };
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return {
        ok: false,
        failureKind: "timeout",
        error: `polish health check timed out after ${timeoutMs}ms`,
      };
    }
    return {
      ok: false,
      failureKind: polishFailureKind(err),
      error: `polish health check failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function polishRequestBody(
  env: STTPolishEnv,
  rawText: string,
  cleanedText: string,
  maxTokens: number,
  retryReason?: STTPolishRetryReason,
) {
  return {
    model: getSTTPolishModel(env),
    messages: [
      {
        role: "system",
        content: buildPolishSystemPrompt(retryReason),
      },
      { role: "user", content: buildPolishUserPrompt(rawText, cleanedText) },
    ],
    temperature: 0,
    seed: 0,
    top_p: 1,
    top_k: 0,
    max_tokens: maxTokens,
    repetition_penalty: 0,
    stream: false,
    stop: ["\nRaw Whisper text:", "\nVoiceLayer cleaned text to fix:"],
  };
}

// The launcher saves the model's state only after a request that is exactly this.
export function polishWarmupMessages(env: STTPolishEnv) {
  return polishRequestBody(env, "Warm up.", "Warm up.", 1).messages;
}

// MLX retains one prompt. Only the last POST to the managed endpoint can
// supply it. Keep the synthetic prefix and launch identity, never take text.
let lastProbe: {
  signal: AbortSignal;
  body: string;
  joined?: Promise<STTPolishWarmupResult>;
} | undefined;

function requestBody(env: STTPolishEnv, raw: string, cleaned: string, retry?: STTPolishRetryReason) {
  return JSON.stringify(polishRequestBody(env, raw, cleaned, getSTTPolishMaxTokens(cleaned), retry));
}

export function pauseRequest({ rawText, cleanedText, env = processingEnv() }: STTPolishInput) {
  const endpoint = getSTTPolishEndpoint(env);
  if (!endpoint || getSTTPolishMode(env) !== "on" || !cleanedText.trim()) return;
  if (cleanedText.length > POLISH_CHUNK_CHARS * 2) {
    const first = planLongTakeChunks(cleanedText).find(part => part.eligible);
    if (!first) return;
    rawText = cleanedText = first.text.trim();
  }
  return { endpoint: polishDestination(endpoint), body: requestBody(env, rawText, cleanedText) };
}

async function requestPolishOverHttp(
  endpoint: string,
  rawText: string,
  cleanedText: string,
  env: STTPolishEnv,
  timeoutMs: number,
  options: { retryReason?: STTPolishRetryReason; attempt: number; pause?: PausePolish } = { attempt: 1 },
): Promise<string> {
  const managed = endpoint === DEFAULT_POLISH_ENDPOINT;
  const joined = managed && !lastProbe?.signal.aborted && lastProbe?.joined;
  // Only a locally completed probe can be joined here. Never wait for a
  // separate warm-up POST. Its prefill may outlive the take's deadline.
  if (joined) await joined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const reused = !!joined && lastProbe?.joined === joined && !lastProbe.signal.aborted;
    if (managed) lastProbe = undefined;
    const body = requestBody(env, rawText, cleanedText, options.retryReason);
    const early = options.pause && await options.pause.take(polishDestination(endpoint), body, controller.signal);
    controller.signal.throwIfAborted();
    const pending = early ?? fetch(polishDestination(endpoint), {
      method: "POST",
      ...polishHttpOptions(endpoint, true),
      signal: controller.signal,
      body,
    });
    // Same synchronous turn as dispatch, before any completion can run.
    if (managed && options.attempt === 1 && env.VOICELAYER_STT_POLISH_TOKEN_COUNTS === "1") {
      appendControlLayerEvent("transcription.polish.dispatch", { joined_launch: reused }, { topic: "voice.transcription" });
    }
    const response = await pending;
    if (!response.ok) {
      throw new PolishTransportError(`polish endpoint failed: ${response.status} ${response.statusText}`, "endpoint-error");
    }
    const payload = (await response.json()) as OpenAIChatCompletionResponse;
    if (payload.error) {
      throw new Error(
        `polish endpoint error: ${
          typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)
        }`,
      );
    }
    const text = extractPolishResponseText(payload);
    controller.signal.throwIfAborted();
    logPolishTokenCounts(env, payload.usage, "polish", options.attempt, options.retryReason);
    return text;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new PolishTransportError(`polish request timed out after ${timeoutMs}ms`, "timeout");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export async function requestPolishWarmupOverHttp(
  endpoint: string,
  env: STTPolishEnv,
  timeoutMs: number,
  launchSignal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // The single-entry MLX cache can reuse everything through the user
    // template header. Never send actual dictation during warm-up.
    const body = JSON.stringify(isPolishWarmPrefixEnabled(env)
      ? polishRequestBody(env, "Warm up.", "Warm up.", 1)
      : {
          model: getSTTPolishModel(env),
          messages: [
            { role: "system", content: "You are warming up for VoiceLayer dictation polish. Reply with one punctuation mark." },
            { role: "user", content: "Warm up." },
          ],
          temperature: 0,
          seed: 0,
          top_p: 1,
          top_k: 0,
          max_tokens: 1,
          stream: false,
        });
    if (endpoint === DEFAULT_POLISH_ENDPOINT) {
      lastProbe = launchSignal && isPolishWarmPrefixEnabled(env) ? { signal: launchSignal, body } : undefined;
    }
    const response = await fetch(polishDestination(endpoint), {
      method: "POST",
      ...polishHttpOptions(endpoint, true),
      signal: launchSignal ? AbortSignal.any([launchSignal, controller.signal]) : controller.signal,
      body,
    });
    if (!response.ok) {
      throw new PolishTransportError(`polish warmup failed: ${response.status} ${response.statusText}`, "endpoint-error");
    }
    const payload = (await response.json()) as OpenAIChatCompletionResponse;
    if (payload.error) {
      throw new Error(
        `polish warmup error: ${
          typeof payload.error === "string" ? payload.error : JSON.stringify(payload.error)
        }`,
      );
    }
    extractPolishResponseText(payload);
    controller.signal.throwIfAborted();
    launchSignal?.throwIfAborted();
    logPolishTokenCounts(env, payload.usage, launchSignal ? "baseline" : "warmup");
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new PolishTransportError(`polish warmup timed out after ${timeoutMs}ms`, "timeout");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export function warmPolishEndpoint(env: STTPolishEnv = process.env): Promise<STTPolishWarmupResult> {
  if (getSTTPolishMode(env) === "off" || !isSTTPolishWarmupEnabled(env) || getSTTPolishEndpoint(env) !== DEFAULT_POLISH_ENDPOINT) return warmPolishEndpointReady(env);
  const startedAt = performance.now();
  const result: Promise<STTPolishWarmupResult> = import("./stt-polish-server").then(({ withSTTPolishServer }) =>
    withSTTPolishServer<STTPolishWarmupResult>(async (confirm, probe) => {
      if (probe && !probe.aborted && lastProbe?.signal === probe && isPolishWarmPrefixEnabled(env) &&
          lastProbe.body === JSON.stringify(polishRequestBody(env, "Warm up.", "Warm up.", 1))) {
        lastProbe.joined = result;
        return { status: "warmed", latencyMs: performance.now() - startedAt };
      }
      return warmPolishEndpointReady(env, confirm);
    }, { env }));
  return result;
}

async function warmPolishEndpointReady(env: STTPolishEnv, confirmGeneration?: () => void): Promise<STTPolishWarmupResult> {
  const startedAt = performance.now();
  const buildResult = (
    status: STTPolishWarmupStatus,
    error?: string,
  ): STTPolishWarmupResult => ({
    status,
    latencyMs: performance.now() - startedAt,
    error,
  });

  // Polish off (a Settings toggle since P1) means no health check and no warm-up request.
  if (getSTTPolishMode(env) === "off" || !isSTTPolishWarmupEnabled(env)) {
    return buildResult("skipped");
  }

  const endpoint = getSTTPolishEndpoint(env);
  if (!endpoint) {
    return buildResult("skipped", "polish HTTP endpoint unavailable");
  }

  const health = await checkPolishEndpointHealth(
    endpoint,
    getSTTPolishHealthTimeoutMs(env),
  );
  if (!health.ok) {
    return buildResult("failed", health.error);
  }

  try {
    await requestPolishWarmupOverHttp(
      endpoint,
      env,
      getSTTPolishWarmupTimeoutMs(env),
    );
    confirmGeneration?.();
    return buildResult("warmed");
  } catch (err) {
    return buildResult(
      "failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function requestPolishOverSocket(
  socketPath: string,
  request: STTPolishSocketRequest,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connection: { end: () => void } | null = null;
    let writer: SocketOutboundQueue | null = null;
    const framer = new NDJSONByteFramer();

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      writer?.close();
      try {
        connection?.end?.();
      } catch {}
    };

    const finishResolve = (value: string) => {
      cleanup();
      resolve(value);
    };

    const finishReject = (error: Error) => {
      cleanup();
      reject(error);
    };

    const timer = setTimeout(() => {
      finishReject(new PolishTransportError(`polish request timed out after ${timeoutMs}ms`, "timeout"));
    }, timeoutMs);

    Bun.connect<SocketOutboundQueue>({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.data = new SocketOutboundQueue(socket, "stt-polish", undefined, () => {
            finishReject(new Error("polish socket write failed"));
          });
          writer = socket.data;
          connection = socket;
          socket.data.enqueue(`${JSON.stringify(request)}\n`);
        },
        data(_socket, raw) {
          const { lines, overflow } = framer.append(raw);
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const response = JSON.parse(line) as STTPolishSocketResponse;
              if (typeof response.error === "string" && response.error) {
                finishReject(new Error(response.error));
                return;
              }
              if (typeof response.text !== "string") {
                finishReject(new Error("polish response missing text"));
                return;
              }
              finishResolve(response.text.trim());
              return;
            } catch (err) {
              finishReject(
                new Error(
                  `invalid polish response: ${err instanceof Error ? err.message : String(err)}`,
                ),
              );
              return;
            }
          }
          if (overflow) {
            finishReject(new Error("polish response exceeded byte limit"));
          }
        },
        close() {
          writer?.close();
          if (!settled) finishReject(new Error("polish socket closed"));
        },
        error(_socket, error) {
          writer?.close();
          finishReject(error);
        },
        connectError(_socket, error) {
          finishReject(error);
        },
        drain(socket) { socket.data.drain(); },
      },
    }).catch((err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function writePolishLog(
  result: STTPolishResult,
  rawText: string,
  cleanedText: string,
  env: STTPolishEnv,
): void {
  const path = getSTTPolishLogPath(env);
  const row = `${JSON.stringify({
    created_at: new Date().toISOString(),
    mode: result.mode,
    status: result.status,
    surface: result.surface,
    raw_text: rawText,
    cleaned_text: cleanedText,
    polished_text: result.polishedText,
    final_text: result.text,
    changed: result.changed,
    retried: result.retried,
    latency_ms: result.latencyMs,
    polished: result.polished,
    reason: result.reason,
    failure_kind: result.failureKind,
    error: result.error,
  })}\n`;

  void mkdir(dirname(path), { recursive: true, mode: 0o700 })
    .then(() => appendFile(path, row, { mode: 0o600 }))
    .catch((err) => {
      console.error(
        `[voicelayer] Failed to write STT polish log: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
}

export async function polishTranscriptionText(input: STTPolishInput): Promise<STTPolishResult> {
  const env = input.env ?? processingEnv();
  // Refuse an unsafe test path before timers, chunk fallbacks or best-effort
  // logging can hide the error. Skipped takes never write a row.
  if (getSTTPolishMode(env) !== "off" && input.cleanedText.trim()) {
    requireIsolatedOverride(env, "QA_VOICE_STT_POLISH_LOG_PATH");
    input = { ...input, env, dictionaryCommands: input.dictionaryCommands ?? getSTTDictionaryCommands(env) };
  }
  // The legacy Unix transport already has its own short timeout and response contract.
  if (getSTTPolishMode(env) === "on" && getSTTPolishEndpoint(env) && input.cleanedText.length > POLISH_CHUNK_CHARS * 2) {
    // Bound wasted work, not input length. Every word in every remaining chunk survives.
    const budget = Math.min(getSTTPolishTimeoutMs(env, input.cleanedText), DEFAULT_POLISH_TIMEOUT_MS);
    return polishLongTake(input, budget, (chunk, deadline) =>
      polishTranscriptionTextWithinBudget(chunk, performance.now(), deadline, true));
  }
  return polishTranscriptionTextWithinBudget(input);
}

async function polishTranscriptionTextWithinBudget(input: STTPolishInput, startedAt = performance.now(), deadlineOverride?: number, singleAttempt = false): Promise<STTPolishResult> {
  const env = input.env ?? processingEnv();
  if (input.signal?.aborted || getSTTPolishMode(env) === "off" || !input.cleanedText.trim() || getSTTPolishEndpoint(env) !== DEFAULT_POLISH_ENDPOINT) return polishTranscriptionTextReady(input, startedAt, deadlineOverride, singleAttempt);
  const { withSTTPolishServer } = await import("./stt-polish-server");
  const budget = deadlineOverride ? Math.max(1, deadlineOverride - performance.now()) : getSTTPolishTimeoutMs(env, input.rawText.length > input.cleanedText.length ? input.rawText : input.cleanedText);
  const deadline = deadlineOverride ?? startedAt + budget;
  const waiter = new AbortController();
  const polishSignal = input.signal ? AbortSignal.any([input.signal, waiter.signal]) : waiter.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      withSTTPolishServer((confirm, _probe, launchCancelled) =>
        polishTranscriptionTextReady(input, startedAt, deadline, singleAttempt, { confirm, launchCancelled }),
        { env, polishDeadline: deadline, polishSignal }),
      new Promise<STTPolishResult>(resolve => {
        timer = setTimeout(() => {
          const mode = getSTTPolishMode(env);
          const result: STTPolishResult = {
            inputText: input.cleanedText, text: input.cleanedText, polishedText: null, mode,
            status: "failed", surface: input.surface ?? "dictation", changed: false, retried: false,
            latencyMs: performance.now() - startedAt, polished: false,
            reason: "Polish budget expired", error: "Polish budget expired", failureKind: "timeout",
          };
          writePolishLog(result, input.rawText, input.cleanedText, env);
          resolve(result);
        }, budget);
      }),
    ]);
  } finally { clearTimeout(timer); waiter.abort(); }
}

async function polishTranscriptionTextReady(input: STTPolishInput, startedAt = performance.now(), deadlineOverride?: number,
  singleAttempt = false, managed?: { confirm: () => void; launchCancelled?: boolean }): Promise<STTPolishResult> {
  const env = input.env ?? processingEnv();
  const mode = getSTTPolishMode(env);
  const surface = input.surface ?? "dictation";

  const buildResult = (
    text: string,
    polishedText: string | null,
    status: STTPolishStatus,
    error?: string,
    retried = false,
    failureKind?: STTPolishFailureKind,
  ): STTPolishResult => {
    const polished = status === "applied";
    return {
      inputText: input.cleanedText,
      text,
      polishedText,
      mode,
      status,
      surface,
      changed: text !== input.cleanedText,
      retried,
      latencyMs: performance.now() - startedAt,
      polished,
      reason: polished ? undefined : error ?? status,
      error,
      ...(failureKind ? { failureKind } : {}),
    };
  };

  const buildFallbackText = (rejectedCandidateText?: string): string =>
    mode === "shadow"
      ? input.cleanedText
      : punctuationFloorFallbackText(input.cleanedText, rejectedCandidateText);

  if (mode === "off" || !input.cleanedText.trim()) {
    return buildResult(input.cleanedText, null, "skipped");
  }
  if (input.signal?.aborted) return buildResult(input.cleanedText, null, "failed", "Polish cancelled");
  // A vetoed launch has no endpoint to probe. Keep the same text fallback
  // without reporting a transport failure that would restart the server.
  if (managed?.launchCancelled) return buildResult(buildFallbackText(), null, "failed", "Polish launch cancelled");

  const commands = input.dictionaryCommands ?? getSTTDictionaryCommands(env);
  const salvage = (result: STTPolishResult) =>
    salvageRejectedPolish(input.cleanedText, result, env, { dictionaryCommands: commands });

  const endpoint = getSTTPolishEndpoint(env);
  if (endpoint) {
    const timeoutMs = getSTTPolishTimeoutMs(
      env,
      input.rawText.length > input.cleanedText.length ? input.rawText : input.cleanedText,
    );
    const deadline = deadlineOverride ?? performance.now() + timeoutMs;
    if (performance.now() >= deadline) return buildResult(input.cleanedText, null, "failed", "Polish budget expired", false, "timeout");
    const remainingMs = () => Math.max(1, Math.floor(deadline - performance.now()));
    const health = await checkPolishEndpointHealth(
      endpoint,
      Math.min(getSTTPolishHealthTimeoutMs(env), remainingMs()),
    );
    if (input.signal?.aborted) return buildResult(input.cleanedText, null, "failed", "Polish cancelled");
    if (!health.ok) {
      const result = buildResult(
        buildFallbackText(),
        null,
        "failed",
        health.error,
        false,
        health.failureKind,
      );
      writePolishLog(result, input.rawText, input.cleanedText, env);
      return result;
    }

    try {
      const polishedText = await requestPolishOverHttp(
        endpoint,
        input.rawText,
        input.cleanedText,
        env,
        remainingMs(),
        { attempt: 1, pause: mode === "on" ? input.pause : undefined },
      );
      managed?.confirm();
      const result = applyPolishCandidate(
        input.cleanedText,
        polishedText,
        mode,
        buildResult,
        buildFallbackText,
        env,
        commands,
      );
      const retryReason =
        singleAttempt ? null : result.status === "applied" &&
        result.polishedText === input.cleanedText &&
        shouldRetryNoopPolish(input.cleanedText)
          ? "noop"
          : shouldRetryRejectedPolish(input.cleanedText, result)
            ? "rejected"
            : null;
      if (retryReason && remainingMs() < 2_000) {
        const exhausted = salvage(buildResult(buildFallbackText(result.polishedText ?? undefined), result.polishedText, result.status, result.error));
        writePolishLog(exhausted, input.rawText, input.cleanedText, env);
        return exhausted;
      }
      if (retryReason) {
        // The retry instruction changes the prompt once. Repeating it would
        // send the same body with the same temperature and seed.
        try {
          const retryPolishedText = await requestPolishOverHttp(
            endpoint,
            input.rawText,
            input.cleanedText,
            env,
            remainingMs(),
            { retryReason, attempt: 2 },
          );
          if (!retryPolishedText) throw new PolishTransportError("empty polish response", "endpoint-error");
          const retryResult = salvage(applyPolishCandidate(
            input.cleanedText,
            retryPolishedText,
            mode,
            buildResult,
            buildFallbackText,
            env,
            commands,
            true,
          ));
          const settledRetry = retryReason === "noop" &&
            retryResult.status === "applied" && retryResult.polishedText === input.cleanedText
            ? buildResult(buildFallbackText(), retryResult.polishedText, retryResult.status, retryResult.error, true)
            : retryResult;
          writePolishLog(settledRetry, input.rawText, input.cleanedText, env);
          return settledRetry;
        } catch (retryErr) {
          const rejected = retryReason === "rejected";
          const failed = buildResult(
            buildFallbackText(rejected ? result.polishedText ?? undefined : undefined),
            result.polishedText,
            rejected ? result.status : "failed",
            retryErr instanceof Error ? retryErr.message : String(retryErr),
            true,
            polishFailureKind(retryErr),
          );
          const retryFailedResult = rejected
            ? salvage(failed)
            : failed;
          writePolishLog(retryFailedResult, input.rawText, input.cleanedText, env);
          return retryFailedResult;
        }
      }
      const settled = salvage(result);
      writePolishLog(settled, input.rawText, input.cleanedText, env);
      return settled;
    } catch (err) {
      const result = buildResult(
        buildFallbackText(),
        null,
        "failed",
        err instanceof Error ? err.message : String(err),
        false,
        polishFailureKind(err),
      );
      writePolishLog(result, input.rawText, input.cleanedText, env);
      return result;
    }
  }

  const socketPath = getSTTPolishSocketPath(env);
  if (!existsSync(socketPath)) {
    const result = buildResult(buildFallbackText(), null, "unavailable");
    writePolishLog(result, input.rawText, input.cleanedText, env);
    return result;
  }

  try {
    const polishedText = await requestPolishOverSocket(
      socketPath,
      {
        id: randomUUID(),
        raw_text: input.rawText,
        cleaned_text: input.cleanedText,
        surface,
      },
      getSTTPolishSocketTimeoutMs(env),
    );
    const result = salvage(applyPolishCandidate(
      input.cleanedText,
      polishedText,
      mode,
      buildResult,
      buildFallbackText,
      env,
      commands,
    ));
    writePolishLog(result, input.rawText, input.cleanedText, env);
    return result;
  } catch (err) {
    const result = buildResult(
      buildFallbackText(),
      null,
      "failed",
      err instanceof Error ? err.message : String(err),
      false,
      polishFailureKind(err),
    );
    writePolishLog(result, input.rawText, input.cleanedText, env);
    return result;
  }
}
