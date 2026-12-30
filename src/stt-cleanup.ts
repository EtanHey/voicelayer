import { dictionarySurfacePattern, isWholeDictionarySurface } from "./stt-dictionary-matching";
import { requireIsolatedOverride } from "./test-isolation";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { applyRules, type RulesConfig } from "./rules-engine";
import {
  BUILTIN_STT_DICTIONARY_ENTRIES,
  canonicalTermsFromEntries,
  getSTTVocabularyPath,
  isUnsafeDynamicAliasSource,
  tryMigrateVocabularySeed,
  promptPolicyFields,
  vocabularyAliasesFromEntries,
  type STTDictionaryEntry,
} from "./stt-vocabulary-store";

export interface STTCleanupEnv {
  [key: string]: string | undefined;
  VOICELAYER_STT_AGGRESSIVE_FILLERS?: string;
  QA_VOICE_STT_AGGRESSIVE_FILLERS?: string;
  QA_VOICE_STT_VOCABULARY_PATH?: string;
  QA_VOICE_STT_VOCABULARY_DISABLED?: string;
  QA_VOICE_STT_COMMANDS_DIR?: string;
}

interface STTVocabularySnapshot {
  entries?: unknown;
  prompt_terms?: unknown;
  aliases?: unknown;
}

type CanonicalTermPattern = [string, RegExp, string];

const POST_DECODE_ONLY_CANONICAL_TERMS = new Set(
  canonicalTermsFromEntries(BUILTIN_STT_DICTIONARY_ENTRIES),
);
const BUILTIN_HEBREW_LATIN_ALIASES = vocabularyAliasesFromEntries(
  BUILTIN_STT_DICTIONARY_ENTRIES,
);
const BUILTIN_HEBREW_LATIN_ALIAS_SOURCES = new Set(
  BUILTIN_HEBREW_LATIN_ALIASES.map(({ from }) => from),
);
const CONTEXTUAL_HEBREW_TECH_ALIAS_SOURCES = new Set(["פרונט", "בק", "בבל"]);
const HEBREW_TECH_CONTEXT_PATTERN =
  /(?:פול סטאק|פרונט-אנד|בקאנד|בק'אנד|גאו|פיגמה|ריאקט נייטיב|סו ולט|קוברנטיס|Full Stack|Front-end|Back-end|Figma|React Native|Svelte|Next\.js|Kubernetes|\b(?:UX|API)\b)/iu;

function shouldApplySTTAlias(source: string, text: string): boolean {
  return !CONTEXTUAL_HEBREW_TECH_ALIAS_SOURCES.has(source) ||
    HEBREW_TECH_CONTEXT_PATTERN.test(text);
}

const BUILTIN_STT_ALIASES: Record<string, string> = {
  ...Object.fromEntries(
    BUILTIN_HEBREW_LATIN_ALIASES.map(({ from, to }) => [from, to]),
  ),
  // Constitution-gated Phase-0 aliases mined from the retranscription corpus.
  // Keep this block longest-first so the intended phrase wins even before the
  // runtime sort below. `tailscale` is omitted because it already exists.
  "if they eyes bg large": "Ivrit AI's BG Large",
  "clawed desktop": "Claude Desktop",
  "notebook l m": "NotebookLM",
  "claw desktop": "Claude Desktop",
  "notebook lm": "NotebookLM",
  "notebook-lm": "NotebookLM",
  "gwen engine": "Qwen engine",
  "claw dot md": "CLAUDE.md",
  "quen 3 tts": "Qwen3 TTS",
  "qwen 3 tts": "Qwen3 TTS",
  "chroma db": "ChromaDB",
  "comfy ui": "ComfyUI",
  carpathy: "Karpathy",
  esculite: "SQLite",
  "sq lite": "SQLite",
  "claw.md": "CLAUDE.md",
  "quen 3": "Qwen3",
  "qwen 3": "Qwen3",
  olama: "Ollama",
  "fts 5": "FTS5",
  cmuxs: "cmux",
  fts5: "FTS5",
  rrf: "RRF",
  "sessions of codecs": "sessions of Codex",
  "session of codecs": "session of Codex",
  "פול ריקווסט": "Pull Request",
  לבראנץ: "ל-branch",
  "לבראנץ'": "ל-branch",
  לברנץ: "ל-branch",
  "לברנץ'": "ל-branch",
  בראנץ: "branch",
  "בראנץ'": "branch",
  ברנץ: "branch",
  "ברנץ'": "branch",
  קומיט: "commit",
  פוש: "push",
  whisperflow: "Wispr Flow",
  "whisper flow": "Wispr Flow",
  "wisper flow": "Wispr Flow",
  "voice bar": "VoiceBar",
  "voice layer": "VoiceLayer",
  "pending cue is working": "pending queue is working",
  "pending cues are working": "pending queues are working",
  "c mux": "cmux",
  "cee mux": "cmux",
  "c max": "cmux",
  "see mux": "cmux",
  seamux: "cmux",
  "t 3 code": "T3 Code",
  "t three code": "T3 Code",
  "tee three code": "T3 Code",
  "apple container": "Apple Container",
  tailscale: "Tailscale",
  "tail scale": "Tailscale",
  tailnet: "tailnet",
  "tail net": "tailnet",
  docker: "Docker",
  telegram: "Telegram",
  "whats app": "WhatsApp",
  whatsapp: "WhatsApp",
  carabiner: "Karabiner",
  "claude md": "CLAUDE.md",
  "claude dot md": "CLAUDE.md",
  "gpt 5.5": "GPT-5.5",
  "gpt 5 5": "GPT-5.5",
  "still accept voicelayer to keep": "still expect VoiceLayer to keep",
  "still accept voice layer to keep": "still expect VoiceLayer to keep",
  "real tale of the sentence": "real tail of the sentence",
  bun: "bun",
};

function sortAliasesBySourceLength(
  aliases: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(aliases).sort((a, b) => b[0].length - a[0].length),
  );
}

const ORDERED_BUILTIN_STT_ALIASES =
  sortAliasesBySourceLength(BUILTIN_STT_ALIASES);
const CLEANUP_ONLY_ALIAS_VALUES = new Set([
  "still expect VoiceLayer to keep",
  "real tail of the sentence",
  // Phase-0 was mined and approved as a cleanup-alias batch, not as an
  // expansion of the tightly capped Whisper decode prompt. Keeping the new
  // canonical values out of the seed tier prevents them from evicting existing
  // prompt terms such as Docker while the aliases still apply at cleanup time.
  "Ivrit AI's BG Large",
  "Claude Desktop",
  "NotebookLM",
  "Qwen engine",
  "Qwen3 TTS",
  "ChromaDB",
  "ComfyUI",
  "Karpathy",
  "SQLite",
  "Qwen3",
  "Ollama",
  "FTS5",
  "RRF",
  ...canonicalTermsFromEntries(BUILTIN_STT_DICTIONARY_ENTRIES),
]);

function buildCanonicalTermPatterns(
  aliases: Record<string, string>,
): CanonicalTermPattern[] {
  return [...new Set(Object.values(aliases))]
    .filter((term) => !POST_DECODE_ONLY_CANONICAL_TERMS.has(term))
    .map((term) => {
      return [
        term.toLowerCase(),
        dictionarySurfacePattern(term),
        term,
      ] as [string, RegExp, string];
    });
}

const BUILTIN_CANONICAL_TERM_PATTERNS = buildCanonicalTermPatterns(
  ORDERED_BUILTIN_STT_ALIASES,
);

interface LoadedVocabularySnapshot {
  path: string;
  mtimeMs: number;
  promptTerms: string[];
  entries?: STTDictionaryEntry[];
  aliases: Record<string, string>;
}

function getVocabularySnapshotPath(env: STTCleanupEnv): string | null {
  if (
    env.QA_VOICE_STT_VOCABULARY_PATH === "" ||
    env.QA_VOICE_STT_VOCABULARY_DISABLED
  ) {
    return null;
  }
  return getSTTVocabularyPath({ env });
}

function parseVocabularySnapshot(
  snapshot: STTVocabularySnapshot,
): Pick<LoadedVocabularySnapshot, "promptTerms" | "aliases" | "entries"> {
  if (Array.isArray(snapshot.entries)) {
    const entries = parseDictionaryEntries(snapshot.entries);
    const aliases = Object.fromEntries(
      vocabularyAliasesFromEntries(entries)
        .filter((alias) => !isUnsafeDynamicAliasSource(alias.from))
        .map((alias) => [alias.from, alias.to]),
    );
    return {
      entries,
      promptTerms: canonicalTermsFromEntries(entries),
      aliases,
    };
  }

  const promptTerms = Array.isArray(snapshot.prompt_terms)
    ? snapshot.prompt_terms.filter(
        (term): term is string =>
          typeof term === "string" && term.trim() !== "",
      )
    : [];
  const aliases: Record<string, string> = {};
  if (Array.isArray(snapshot.aliases)) {
    for (const alias of snapshot.aliases) {
      if (
        alias &&
        typeof alias === "object" &&
        "from" in alias &&
        "to" in alias
      ) {
        const { from, to } = alias as Partial<{ from: string; to: string }>;
        if (typeof from === "string" && typeof to === "string") {
          const trimmedFrom = from.trim();
          const trimmedTo = to.trim();
          if (
            trimmedFrom &&
            trimmedTo &&
            !isUnsafeDynamicAliasSource(trimmedFrom)
          ) {
            aliases[trimmedFrom] = trimmedTo;
          }
        }
      }
    }
  }
  return { promptTerms, aliases };
}

function parseDictionaryEntries(values: unknown[]): STTDictionaryEntry[] {
  const entries: STTDictionaryEntry[] = [];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const { canonical, variants } = value as Partial<STTDictionaryEntry>;
    if (typeof canonical !== "string" || canonical.trim() === "") continue;
    entries.push({
      canonical: canonical.trim(),
      ...(typeof (value as STTDictionaryEntry).cleanup_spelling === "string"
        ? { cleanup_spelling: (value as STTDictionaryEntry).cleanup_spelling!.trim() } : {}),
      ...promptPolicyFields(value),
      variants: Array.isArray(variants)
        ? variants
            .filter(
              (variant): variant is string =>
                typeof variant === "string" && variant.trim() !== "",
            )
            .map((variant) => variant.trim())
        : [],
    });
  }
  return entries;
}

function buildLoadedVocabularySnapshot(
  path: string,
  mtimeMs: number,
  snapshot: Pick<LoadedVocabularySnapshot, "promptTerms" | "aliases" | "entries">,
): LoadedVocabularySnapshot {
  return {
    path,
    mtimeMs,
    ...snapshot,
  };
}

function getSlashCommandRoots(env: STTCleanupEnv): string[] {
  if (env.QA_VOICE_STT_COMMANDS_DIR !== undefined) {
    return env.QA_VOICE_STT_COMMANDS_DIR.split(":")
      .map((part) => part.trim())
      .filter(Boolean);
  }
  requireIsolatedOverride(env, "QA_VOICE_STT_COMMANDS_DIR");
  return [join(homedir(), ".claude", "commands")];
}

function commandNameFromMarkdownEntry(name: string): string | null {
  if (!name || name.startsWith(".")) return null;
  if (!name.endsWith(".md")) return null;
  if (name.toLowerCase() === "readme.md") return null;
  const commandName = name.endsWith(".md") ? name.slice(0, -3) : name;
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(commandName)) return null;
  if (commandName.toLowerCase() === "skill") return null;
  return commandName;
}

function commandNameFromDirectoryEntry(name: string): string | null {
  if (!name || name.startsWith(".")) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) return null;
  if (name.toLowerCase() === "skill") return null;
  return name;
}

type SlashCommandCacheEntry = {
  key: string;
  loadedAtMs: number;
  commands: string[];
};

const SLASH_COMMAND_CACHE_TTL_MS = 1000;
const SLASH_COMMAND_SUPPORT_DIRS = new Set(["assets", "references"]);
let slashCommandCache: SlashCommandCacheEntry | null = null;

function loadInstalledSlashCommands(env: STTCleanupEnv): string[] {
  const roots = getSlashCommandRoots(env);
  const key = roots.join("\0");
  if (
    slashCommandCache &&
    slashCommandCache.key === key &&
    Date.now() - slashCommandCache.loadedAtMs < SLASH_COMMAND_CACHE_TTL_MS
  ) {
    return slashCommandCache.commands;
  }

  const commands: string[] = [];
  const seen = new Set<string>();

  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const entryPath = join(dir, entry.name);
      const isDirectory =
        entry.isDirectory() ||
        (entry.isSymbolicLink() &&
          (() => {
            try {
              return statSync(entryPath).isDirectory();
            } catch {
              return false;
            }
          })());

      if (isDirectory) {
        if (entry.name.startsWith(".")) continue;
        if (SLASH_COMMAND_SUPPORT_DIRS.has(entry.name.toLowerCase())) continue;
        const commandName = existsSync(join(entryPath, "SKILL.md"))
          ? commandNameFromDirectoryEntry(entry.name)
          : null;
        if (commandName) {
          const command = `/${commandName}`;
          if (!seen.has(command)) {
            seen.add(command);
            commands.push(command);
          }
          continue;
        }
        visit(entryPath);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;

      const commandName = commandNameFromMarkdownEntry(entry.name);
      if (!commandName) continue;

      const command = `/${commandName}`;
      if (!seen.has(command)) {
        seen.add(command);
        commands.push(command);
      }
    }
  };

  for (const root of roots) {
    if (!existsSync(root)) continue;
    visit(root);
  }

  slashCommandCache = { key, loadedAtMs: Date.now(), commands };
  return commands;
}

function spokenSlashCommandForms(command: string): string[] {
  const commandName = command.replace(/^\/+/, "");
  if (!commandName) return [];

  const baseWords = commandName.replace(/[-_]+/g, " ").trim();
  const variants = new Set<string>([baseWords]);
  if (/\bwhats\b/i.test(baseWords)) {
    variants.add(baseWords.replace(/\bwhats\b/gi, "what's"));
    variants.add(baseWords.replace(/\bwhats\b/gi, "what s"));
    variants.add(baseWords.replace(/\bwhats\b/gi, "what is"));
  }

  return [...variants].flatMap((variant) => [
    `/ ${variant}`,
    `slash ${variant}`,
  ]);
}

function buildSlashCommandAliases(commands: string[]): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const command of commands) {
    if (!/^\/[A-Za-z0-9][A-Za-z0-9-]*$/.test(command)) continue;
    for (const spoken of spokenSlashCommandForms(command)) {
      aliases[spoken] = command;
    }
  }
  return sortAliasesBySourceLength(aliases);
}

function collectSlashCommands(
  env: STTCleanupEnv,
  promptTerms: string[] = [],
): string[] {
  const commands = new Set<string>();
  for (const term of promptTerms) {
    const trimmed = term.trim();
    if (/^\/[A-Za-z0-9][A-Za-z0-9-]*$/.test(trimmed)) {
      commands.add(trimmed);
    }
  }
  for (const command of loadInstalledSlashCommands(env)) {
    commands.add(command);
  }
  return [...commands].sort();
}

type RuntimeAliasesCacheEntry = {
  key: string;
  aliases: Record<string, string>;
};

let runtimeAliasesCache: RuntimeAliasesCacheEntry | null = null;

function buildRuntimeAliases(
  env: STTCleanupEnv,
  snapshot: LoadedVocabularySnapshot | null,
): Record<string, string> {
  const slashCommands = collectSlashCommands(env, snapshot?.promptTerms);
  const snapshotAliases = snapshot?.aliases ?? {};
  const key = JSON.stringify({
    slashCommands,
    snapshotAliases: Object.entries(snapshotAliases).sort(([a], [b]) =>
      a.localeCompare(b),
    ),
  });

  if (runtimeAliasesCache?.key === key) {
    return runtimeAliasesCache.aliases;
  }

  const aliases = sortAliasesBySourceLength({
    ...ORDERED_BUILTIN_STT_ALIASES,
    ...buildSlashCommandAliases(slashCommands),
    ...snapshotAliases,
  });
  runtimeAliasesCache = { key, aliases };
  return aliases;
}

function loadVocabularySnapshot(
  env: STTCleanupEnv = process.env,
): LoadedVocabularySnapshot | null {
  const path = getVocabularySnapshotPath(env);
  if (!path) return null;

  tryMigrateVocabularySeed({ path });
  if (!existsSync(path)) return null;

  try {
    const { mtimeMs } = statSync(path);
    const parsed = JSON.parse(
      readFileSync(path, "utf8"),
    ) as STTVocabularySnapshot;
    const snapshot = parseVocabularySnapshot(parsed);
    return buildLoadedVocabularySnapshot(path, mtimeMs, snapshot);
  } catch {
    return null;
  }
}

// Whisper's initial-prompt budget is ~224 tokens / ~900 chars (Constitution
// DNV#12). An oversized prompt is silently truncated AND degrades decode
// quality. getSTTVocabularyPrompt is hard-capped here.
const STT_VOCABULARY_PROMPT_MAX_CHARS = 900;
const STT_VOCABULARY_PROMPT_MAX_TOKENS = 224;
// Conservative whisper-tokenizer estimate (~4 chars/token) used to keep the
// joined prompt under the token budget even when the char budget is generous.
const STT_VOCABULARY_PROMPT_CHARS_PER_TOKEN = 4;

// High-value PROPER NOUNS / system terms whisper mishears. These are
// prioritized (kept first when over budget) ahead of the broader builtin
// canonical set so the scarce decode-bias budget is spent where it matters:
// agent names, product names, and Hebrew-script terms whisper cannot guess.
const STT_VOCABULARY_PRIORITY_TERMS: string[] = [
  "VoiceLayer",
  "VoiceBar",
  "Tailscale",
  "tailnet",
  "cmux",
  "Wispr Flow",
  "Karabiner",
  "CLAUDE.md"
];

// Budget (chars) reserved for the load-bearing high-value proper nouns so a
// runaway/huge user vocabulary snapshot can never starve the agent/product
// names whisper mishears. User prompt_terms get first claim on the REMAINING
// budget; the priority proper nouns are then guaranteed to fit.
const STT_VOCABULARY_PRIORITY_RESERVE_CHARS = 450;

// Deterministically fill the prompt with priority-ordered, deduplicated terms,
// dropping the lowest-priority entries first when over the char/token budget.
// `maxChars` lets a higher tier leave headroom for a guaranteed lower tier.
function appendCappedVocabularyTerms(
  state: { kept: string[]; seen: Set<string>; length: number },
  terms: string[],
  maxChars: number,
): void {
  for (const rawTerm of terms) {
    const term = typeof rawTerm === "string" ? rawTerm.trim() : "";
    if (!term) continue;
    // Drop slash-command entries entirely — they remain cleanup aliases but
    // must not consume the scarce decode-bias budget.
    if (term.startsWith("/")) continue;
    const key = term.toLowerCase();
    if (state.seen.has(key)) continue;

    const separatorLength = state.kept.length === 0 ? 0 : 2; // ", "
    const projected = state.length + separatorLength + term.length;
    if (projected > maxChars) {
      // Skip oversized term but keep trying shorter lower-priority terms.
      continue;
    }
    const projectedTokens = Math.ceil(
      projected / STT_VOCABULARY_PROMPT_CHARS_PER_TOKEN,
    );
    if (projectedTokens > STT_VOCABULARY_PROMPT_MAX_TOKENS) {
      continue;
    }

    state.seen.add(key);
    state.kept.push(term);
    state.length = projected;
  }
}

function priorityTermsWithPolicy(entries: STTDictionaryEntry[], excluded: Set<string>): string[] {
  const reserved = entries.filter((entry) => entry.prompt === "reserve")
    .sort((left, right) => (left.prompt_order ?? 0) - (right.prompt_order ?? 0));
  const replaced = new Set(reserved.map((entry) => entry.canonical.toLowerCase()));
  const terms: string[] = [];
  const inserted = new Set<STTDictionaryEntry>();
  // Unanchored reserve entries supply a user-owned ordered priority tier.
  const priority = [
    ...reserved.filter((entry) => !entry.prompt_after).map((entry) => entry.cleanup_spelling ?? entry.canonical),
    ...STT_VOCABULARY_PRIORITY_TERMS.filter((term) => !replaced.has(term.toLowerCase())),
  ];
  for (const term of priority) {
    if (!excluded.has(term.toLowerCase())) terms.push(term);
    for (const entry of reserved) if (entry.canonical.toLowerCase() === term.toLowerCase()) inserted.add(entry);
    for (const entry of reserved) {
      if (entry.prompt_after?.toLowerCase() === term.toLowerCase()) {
        terms.push(entry.canonical);
        inserted.add(entry);
      }
    }
  }
  for (const entry of reserved) if (!inserted.has(entry)) terms.push(entry.canonical);
  return terms;
}

export function getSTTVocabularyPrompt(
  env: STTCleanupEnv = process.env,
): string {
  const snapshot = loadVocabularySnapshot(env);
  const entries = snapshot?.entries ?? [];
  const excluded = new Set(entries.filter((entry) => entry.prompt === "exclude").map((entry) => entry.canonical.toLowerCase()));
  const allowed = (term: string) => !excluded.has(term.toLowerCase());
  const userTerms = snapshot?.entries
    ? entries.filter((entry) => entry.prompt !== "exclude" && (entry.prompt !== "reserve" || entry.prompt_user)).map((entry) => entry.canonical)
    : snapshot?.promptTerms ?? [];
  // The remaining builtin canonical VALUES (the seed set), minus the cleanup-
  // only phrases. Lowest priority — dropped first when over budget.
  const seedTerms = Object.values(ORDERED_BUILTIN_STT_ALIASES).filter(
    (term) => !CLEANUP_ONLY_ALIAS_VALUES.has(term) && allowed(term),
  );

  const state = { kept: [] as string[], seen: new Set<string>(), length: 0 };

  // Tier 1 — user prompt_terms get first claim, but capped so they leave
  // RESERVE headroom for the load-bearing proper nouns (Tier 2). Slash-command
  // entries are dropped from the prompt entirely (they stay cleanup aliases).
  appendCappedVocabularyTerms(
    state,
    userTerms,
    STT_VOCABULARY_PROMPT_MAX_CHARS - STT_VOCABULARY_PRIORITY_RESERVE_CHARS,
  );
  // Tier 2 — high-value proper nouns / system terms whisper mishears (agent
  // names, product names, Hebrew-script preserved terms). Guaranteed to fit
  // within the reserved headroom.
  appendCappedVocabularyTerms(
    state,
    priorityTermsWithPolicy(entries, excluded).filter(allowed),
    STT_VOCABULARY_PROMPT_MAX_CHARS,
  );
  // Tier 3 — remaining builtin canonical seed set, fills whatever budget is
  // left, dropped first when over budget.
  appendCappedVocabularyTerms(
    state,
    seedTerms,
    STT_VOCABULARY_PROMPT_MAX_CHARS,
  );

  return state.kept.join(", ");
}

/** One finalization owns these values, including when the vocabulary file was absent. */
export function captureSTTDictionary(env: STTCleanupEnv = process.env) {
  const snapshot = loadVocabularySnapshot(env);
  const aliases = buildRuntimeAliases(env, snapshot);
  const commands: ReadonlySet<string> = new Set(Object.values(aliases)
    .filter((value) => /^\/[A-Za-z0-9][A-Za-z0-9-]*$/.test(value)));
  return { snapshot, aliases, commands };
}

export type STTDictionary = ReturnType<typeof captureSTTDictionary>;

export function matchesPersonalSTTVocabulary(text: string, env: STTCleanupEnv = process.env, dictionary?: STTDictionary): boolean {
  const snapshot = dictionary ? dictionary.snapshot : loadVocabularySnapshot(env);
  const surfaces = [...Object.keys(snapshot?.aliases ?? {}), ...(snapshot?.promptTerms ?? [])];
  const patterns = buildCanonicalTermPatterns(Object.fromEntries(surfaces.map((surface) => [surface, surface])));
  return patterns.some(([, pattern]) => pattern.test(text));
}

export function cleanupTranscriptionText(
  text: string,
  env: STTCleanupEnv = process.env,
  dictionary?: STTDictionary,
): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  const { snapshot, aliases, commands } = dictionary ?? captureSTTDictionary(env);
  const rulesConfig: RulesConfig = {
    aliases,
    possessiveAliasSources: new Set(Object.keys(snapshot?.aliases ?? {}).map((source) => source.toLowerCase())),
    hebrewLatinAliasSources: BUILTIN_HEBREW_LATIN_ALIAS_SOURCES,
    shouldApplyAlias: shouldApplySTTAlias,
    aggressiveFillerRemoval: isAggressiveFillerRemovalEnabled(env),
    // Pure acoustic fillers retain the documented default removal policy.
    // Speech repetitions, stutters and retractions remain preserved.
  };
  // A text-only duplicate can be a real restart ("I I", "the the").
  const terms = buildCanonicalTermPatterns({
    ...aliases,
    ...Object.fromEntries((snapshot?.entries ?? []).filter((entry) => entry.cleanup_spelling).map((entry) => [entry.canonical, entry.cleanup_spelling!])),
  });
  return applyRules(trimmed, rulesConfig,
    cleaned => normalizeCanonicalTerms(normalizeConversationalOne(cleaned), terms),
    normalized => {
      // Resolve paths and agent flags before even a verified filler comma can go.
      const sentenceCased = normalizeSentenceStarts(normalizePathTokens(normalized, commands));
      const flags = normalizeAgentSpawnFlags(sentenceCased);
      return isMeaningfulTranscription(flags) ? flags : "";
    });
}

function isAggressiveFillerRemovalEnabled(env: STTCleanupEnv): boolean {
  // Canonical VOICELAYER_* configuration wins when explicitly present; the
  // QA_VOICE_* alias preserves the existing repository configuration style.
  const canonical = env.VOICELAYER_STT_AGGRESSIVE_FILLERS?.trim();
  const raw = (canonical || env.QA_VOICE_STT_AGGRESSIVE_FILLERS)
    ?.trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

// Whisper renders dictated repoGolem spawn flags ("-s -c") as an upper-cased,
// space-collapsed suffix glued to the camelCase agent identifier
// (e.g. "sampleAgent-S-C"). The already-spaced form "sampleAgent -s -c"
// passes through cleanly,
// so this is gated to the glued/loosely-spaced cluster that immediately follows
// a camelCase agent-spawn token — ordinary prose flags ("the -s flag") and
// stand-alone letters ("plan A or plan C") are never touched.
const AGENT_SPAWN_FLAG_PATTERN =
  /(\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)((?:\s*-\s*[A-Za-z]\b)+)/gu;

function normalizeAgentSpawnFlags(text: string): string {
  return text.replace(
    AGENT_SPAWN_FLAG_PATTERN,
    (_match, agent: string, cluster: string) => {
      const flags = cluster.match(/-\s*([A-Za-z])\b/gu);
      if (!flags) return _match;
      const normalized = flags
        .map((flag) => ` -${flag.replace(/[^A-Za-z]/g, "").toLowerCase()}`)
        .join("");
      return `${agent}${normalized}`;
    },
  );
}


function normalizeConversationalOne(text: string): string {
  return text
    .replace(/(?<!\d\.)\b1(?=\s+more\b)/giu, "one")
    .replace(/\b(other)\s+1\b/giu, "$1 one");
}

export function getSTTDictionaryCommands(env: STTCleanupEnv = process.env): ReadonlySet<string> {
  return captureSTTDictionary(env).commands;
}

// Sticky scanning consumes each command once per join, without suffix slicing.
function joinPathSeparators(text: string, commands: ReadonlySet<string>): string {
  const command = /\/[A-Za-z0-9][A-Za-z0-9-]*/uy;
  const isCommand = (index: number): boolean => {
    if (!commands.size || (index > 0 && !/\s/u.test(text[index - 1]))) return false;
    command.lastIndex = index;
    const match = command.exec(text);
    return !!match && commands.has(match[0]) &&
      (command.lastIndex === text.length || /[\s.,;:!?]/u.test(text[command.lastIndex]));
  };
  text = text.replace(/\s*\/\s*/gu, (match, offset: number) =>
    isCommand(offset + match.indexOf("/")) ? match : "/");
  text = text.replace(/\s*-\s*/gu, (match, offset: number) => {
    // A hyphen may own the whitespace before the next slash in this same join.
    const trailing = match.match(/\s+$/u)?.[0] ?? "";
    return "-" + (trailing && isCommand(offset + match.length) ? trailing : "");
  });
  // A retained command boundary becomes a path join if a later separator
  // has joined onto the command itself.
  const boundaries = [...text.matchAll(/\s+(\/[A-Za-z0-9][A-Za-z0-9-]*)/gu)];
  const joins = new Set<number>();
  // Work backwards so a chain ending in a path joins all its segments. Match
  // the whole token: backtracking at a hyphen would split a valid command.
  for (let i = boundaries.length - 1; i >= 0; i--) {
    const boundary = boundaries[i];
    const end = boundary.index + boundary[0].length;
    if (text[end] === "/" || (!commands.has(boundary[1]) && boundary[1].includes("-")) ||
        (boundaries[i + 1]?.index === end && joins.has(end))) joins.add(boundary.index);
  }
  return text.replace(/\s+(\/[A-Za-z0-9][A-Za-z0-9-]*)/gu, (match, _token: string, offset: number) =>
    joins.has(offset) ? match.trimStart() : match);
}

export function normalizePathTokens(text: string, commands: ReadonlySet<string> = new Set()): string {
  let result = text.replace(
    /\b(in|at|under|inside)\s+-\s*,\s+is it\s+(?=~\s*\/)/giu,
    (_match, preposition: string) => `${preposition} `,
  );

  result = result.replace(/~\s*\/[^,;!?]*/gu, (match) => {
    // A dash alone may still be a path join. Require a command cue and
    // a following option before protecting the prose and command verbatim.
    const cue = match.search(/\s(?:run|execute|git|rg|grep)\s/iu);
    if (cue >= 0 && /\s--?[A-Za-z]/u.test(match.slice(cue))) {
      const end = match.search(/(?<![\/\s-])\s+(?=[^\s\/-])/u);
      if (end >= 0) return joinPathSeparators(match.slice(0, end), commands).toLowerCase() + match.slice(end);
    }
    return joinPathSeparators(match, commands).toLowerCase();
  });

  result = replacePathTokenSpans(result, (match) => {
      if (/^\/[A-Za-z0-9-]+$/u.test(match.trim())) return match;
      if (/^[A-Za-z]+\s+\/\s*[A-Za-z0-9-]+$/u.test(match.trim())) {
        return match;
      }
      const joined = joinPathSeparators(match, commands);
      const parts: string[] = [];
      let cursor = 0;
      let originalCursor = 0;
      // Only path portions are case-normalized around kept command boundaries.
      // Keep each command and its preceding whitespace exactly as joined above.
      const boundaries = /\s+\/([A-Za-z0-9][A-Za-z0-9-]*)(?=[\s.,;:!?]|$)/gu;
      // Joining only deletes whitespace. Map retained characters back to the
      // original span once, so vanished command boundaries cannot shift slices.
      const toOriginal = new Int32Array(joined.length + 1);
      for (let j = 0, i = 0; j <= joined.length; j++, i++) {
        while (i < match.length && j < joined.length && joined[j] !== match[i]) i++;
        toOriginal[j] = j === joined.length ? match.length : i;
      }
      for (const boundary of joined.matchAll(boundaries)) {
        if (!commands.has(`/${boundary[1]}`)) continue;
        const before = joined.slice(cursor, boundary.index);
        parts.push(before.includes("/") ? before.toLowerCase() : match.slice(originalCursor, toOriginal[boundary.index]), boundary[0]);
        cursor = boundary.index + boundary[0].length;
        originalCursor = toOriginal[cursor];
      }
      if (cursor === 0) return joined.toLowerCase();
      const tail = joined.slice(cursor);
      parts.push(tail.includes("/") ? tail.toLowerCase() : match.slice(originalCursor));
      return parts.join("");
  });

  return result;
}

/** Match the existing path grammar in O(n), including hyphens in both roles.
 * Each state records the greedy accepted suffix end; 0 means no match.
 * This avoids exploring every partition of a run of hyphens on a near miss.
 */
function replacePathTokenSpans(text: string, replace: (match: string) => string): string {
  const size = text.length;
  const segment = new Int32Array(size + 1);
  const beforeSeparator = new Int32Array(size + 1);
  const afterSeparator = new Int32Array(size + 1);
  const firstSegment = new Int32Array(size + 1);
  const leadingSlash = new Uint8Array(size + 1);
  let slashAfterSpaces = false;
  for (let i = size - 1; i >= 0; i--) {
    const isSegment = /[A-Za-z0-9._~-]/u.test(text[i]);
    const isSpace = /\s/u.test(text[i]);
    slashAfterSpaces = isSpace ? slashAfterSpaces : text[i] === "/";
    leadingSlash[i] = isSegment ? leadingSlash[i + 1] : Number(slashAfterSpaces);
    if (isSegment) {
      const boundaryEnd = i + 1 === size || /\s/u.test(text[i + 1]) ? i + 1 : 0;
      segment[i] = segment[i + 1] || beforeSeparator[i + 1] || boundaryEnd;
      firstSegment[i] = firstSegment[i + 1] || beforeSeparator[i + 1];
    }
    afterSeparator[i] = isSpace ? afterSeparator[i + 1] : segment[i];
    beforeSeparator[i] = isSpace
      ? beforeSeparator[i + 1]
      : text[i] === "/" || text[i] === "-" ? afterSeparator[i + 1] : 0;
  }
  const parts: string[] = [];
  let cursor = 0;
  for (let index = 0; index < size; index++) {
    const end = firstSegment[index];
    if (index < cursor || end === 0 || !leadingSlash[index]) continue;
    if (index > 0 && !/\s/u.test(text[index - 1])) continue;
    parts.push(text.slice(cursor, index), replace(text.slice(index, end)));
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

function isMeaningfulTranscription(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (trimmed === "?" || /^[/@]\S/.test(trimmed)) {
    return true;
  }

  // An unbracketed phrase can be real speech; text is not silence evidence.

  const nonSpeechCue =
    "\\s*(?:blank[_\\s-]*audio|music|music playing|sad music|applause|laughter|laughs|noise|silence|inaudible)\\s*";
  const bracketedCuePattern = new RegExp(
    `^(?:\\(${nonSpeechCue}\\)|\\[${nonSpeechCue}\\]|\\{${nonSpeechCue}\\}|<${nonSpeechCue}>)$`,
    "iu",
  );
  if (bracketedCuePattern.test(trimmed)) {
    return false;
  }

  if (/^[\p{P}\p{S}\s]+$/u.test(trimmed)) {
    return false;
  }

  if (/^-\s+\S/.test(trimmed)) {
    return true;
  }

  return true;
}

function normalizeCanonicalTerms(
  text: string,
  patterns = BUILTIN_CANONICAL_TERM_PATTERNS,
): string {
  let result = text;
  const lowerResult = result.toLowerCase();
  for (const [termLower, pattern, term] of patterns) {
    if (!lowerResult.includes(termLower)) continue;
    result = result.replace(pattern, (match: string, offset: number) =>
      isWholeDictionarySurface(result, offset, offset + match.length, term)
        ? term : match);

  }
  return result;
}

function normalizeSentenceStarts(text: string): string {
  if (!text) return text;
  let result = text.replace(
    /(^|[.!?]\s+)(ask|tell|message) ([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)\b/gu,
    (_match, prefix: string, verb: string, agent: string) => {
      return `${prefix}${verb[0].toUpperCase()}${verb.slice(1).toLowerCase()} ${agent}`;
    },
  );
  result = result.replace(
    /(^|[.!?]\s+)pending queue(s?) (is|are) working\b/giu,
    (_match, prefix: string, plural: string, verb: string) => {
      return `${prefix}Pending queue${plural.toLowerCase()} ${verb.toLowerCase()} working`;
    },
  );
  result = result.replace(
    /(^|[.!?]\s+)still expect VoiceLayer to keep\b/giu,
    "$1Still expect VoiceLayer to keep",
  );
  result = result.replace(
    /(^|[.!?]\s+)real tail of the sentence\b/giu,
    "$1Real tail of the sentence",
  );
  result = result.replace(/(^|[.!?]\s+)one more\b/giu, "$1One more");
  return result;
}

// Importing cleanup is part of installed app/CLI startup. Consume a privately
// provisioned seed before the first transcription, with retries on later reads.
try {
  loadVocabularySnapshot();
} catch {
  console.error("[voicelayer] vocabulary startup failed; retrying on next read");
}
