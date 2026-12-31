import { requireIsolatedOverride } from "./test-isolation";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { homedir, uptime } from "os";
import { basename, dirname, join } from "path";

const VOCABULARY_PATH_ENV = "QA_VOICE_STT_VOCABULARY_PATH";
const DEFAULT_LOCK_TIMEOUT_MS = 3000;
const DEFAULT_STALE_LOCK_MS = 30_000;

export const UNSAFE_DYNAMIC_ALIAS_SOURCES = new Set([
  // Wispr-derived history can include broad aliases that are correct in a
  // session-mining context but corrupt ordinary audio vocabulary.
  "codecs",
]);

export interface STTVocabularyAlias {
  from: string;
  to: string;
}

export type STTPromptPolicy = "include" | "exclude" | "reserve";

export interface STTDictionaryEntry {
  canonical: string;
  variants: string[];
  /** Former bundled spelling, without changing a pre-existing user canonical. */
  cleanup_spelling?: string;
  prompt?: STTPromptPolicy;
  /** Builtin priority term after which this reserve slot is inserted. */
  prompt_after?: string;
  /** Retain an existing user-tier position as well as a reserve fallback. */
  prompt_user?: boolean;
  /** Stable order among reserve slots sharing the same anchor. */
  prompt_order?: number;
}

/** Unknown policy fields retain the legacy include behavior. */
export function promptPolicyFields(value: unknown): Pick<STTDictionaryEntry, "prompt" | "prompt_after" | "prompt_user" | "prompt_order"> {
  if (!value || typeof value !== "object") return {};
  const raw = value as STTDictionaryEntry;
  if (!["include", "exclude", "reserve"].includes(raw.prompt ?? "")) return {};
  return {
    prompt: raw.prompt,
    ...(raw.prompt === "reserve" && typeof raw.prompt_after === "string" && raw.prompt_after.trim()
      ? { prompt_after: raw.prompt_after.trim() } : {}),
    ...(raw.prompt === "reserve" && Number.isSafeInteger(raw.prompt_order) && raw.prompt_order! >= 0
      ? { prompt_order: raw.prompt_order } : {}),
    ...(raw.prompt === "reserve" && typeof raw.prompt_user === "boolean"
      ? { prompt_user: raw.prompt_user } : {}),
  };
}

export type STTDictionaryEntrySource = "bundled" | "personal";

export interface STTDictionaryDisplayEntry extends STTDictionaryEntry {
  row_id: string;
  source: STTDictionaryEntrySource;
}

// Built-in post-decode vocabulary uses the same canonical-entry shape as the
// persisted VoiceBar store. These Hebrew phonetic forms are cleanup aliases,
// not decoder prompt seeds: auto mode must remain free of vocabulary bias.
export const BUILTIN_STT_DICTIONARY_ENTRIES: readonly STTDictionaryEntry[] = [
  { canonical: "Full Stack", variants: ["פול סטאק"] },
  { canonical: "Front-end", variants: ["פרונט-אנד"] },
  { canonical: "Front", variants: ["פרונט"] },
  { canonical: "Back-end", variants: ["בקאנד", "בק'אנד"] },
  { canonical: "Back", variants: ["בק"] },
  { canonical: "Go", variants: ["גאו"] },
  { canonical: "Figma", variants: ["פיגמה"] },
  { canonical: "React Native", variants: ["ריאקט נייטיב"] },
  // The observed form is ל + a split phonetic rendering. The rules engine
  // preserves that proclitic as a separate token so 2 input words stay 2.
  { canonical: "Svelte", variants: ["סו ולט"] },
  { canonical: "Bubble", variants: ["בבל"] },
  { canonical: "Kubernetes", variants: ["קוברנטיס"] },
];

export interface STTVocabularySnapshot {
  updated_at: string | null;
  entries: STTDictionaryEntry[];
  applied_migrations?: string[];
}

export interface STTVocabularyWarning {
  code: "near_duplicate_canonical" | "dictionary_alias_collision" | "dictionary_variant_collision"
    | "dictionary_target_variant_collision" | "same_as_canonical" | "duplicate_variant";
  canonical: string;
  existing: string;
}

export interface STTVocabularyStoreOptions {
  path?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  promptPolicy?: Pick<STTDictionaryEntry, "prompt" | "prompt_after" | "prompt_user" | "prompt_order">;
}

export type STTVocabularyMutationResult = STTVocabularySnapshot & {
  changed: boolean;
  removed?: boolean;
  warnings?: STTVocabularyWarning[];
};

interface RawVocabularySnapshot {
  updated_at?: unknown;
  entries?: unknown;
  prompt_terms?: unknown;
  aliases?: unknown;
  applied_migrations?: unknown;
}

export function getSTTVocabularyPath(
  options: STTVocabularyStoreOptions = {},
): string {
  if (options.path) return options.path;
  const env = options.env ?? process.env;
  requireIsolatedOverride(env, VOCABULARY_PATH_ENV);
  const override = env[VOCABULARY_PATH_ENV]?.trim();
  if (!override && process.env.VOICELAYER_TEST_ISOLATED === "1") {
    const isolatedPath = process.env[VOCABULARY_PATH_ENV]?.trim();
    if (!isolatedPath) throw new Error("isolated vocabulary path is required");
    return isolatedPath;
  }
  return (
    override ||
    join(homedir(), ".local", "state", "voicelayer", "stt-vocabulary.json")
  );
}

export function isUnsafeDynamicAliasSource(source: string): boolean {
  return UNSAFE_DYNAMIC_ALIAS_SOURCES.has(source.trim().toLowerCase());
}

export function listVocabulary(
  options: STTVocabularyStoreOptions = {},
): STTVocabularySnapshot {
  tryMigrateVocabularySeed(options);
  return readSnapshot(getSTTVocabularyPath(options));
}

/** Consume an optional, privately provisioned sibling file; never bundle seeds. */
export function migrateVocabularySeed(options: STTVocabularyStoreOptions = {}): void {
  const path = getSTTVocabularyPath(options);
  const seedPath = `${path}.seed.json`;
  if (!existsSync(seedPath)) return;
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  if (!seed || typeof seed.id !== "string" || !seed.id.trim() || !Array.isArray(seed.entries) ||
      seed.entries.some((entry: STTDictionaryEntry) => !entry || !isNonEmptyString(entry.canonical) ||
        !Array.isArray(entry.variants) || !entry.variants.every(isNonEmptyString))) {
    throw new Error("invalid vocabulary seed");
  }
  // Already-applied reads must not create and fsync a lock on the STT hot path.
  if (readSnapshot(path).applied_migrations?.includes(seed.id)) return;
  withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    if (snapshot.applied_migrations?.includes(seed.id)) return;
    const incoming = normalizeEntries(seed.entries);
    // Reserve all canonical names first, so a seed variant cannot take another
    // entry's name. Existing policies and alias owners win; the private seed
    // supplies the spelling formerly enforced by the bundled cleanup tier.
    const previous = new Set(snapshot.entries.map((entry) => entry.canonical.toLowerCase()));
    for (const entry of incoming) {
      if (variantAliasCollisionWarning(snapshot.entries, entry.canonical)) continue;
      upsertEntry(snapshot.entries, entry.canonical);
    }
    for (const entry of incoming) {
      const target = snapshot.entries.find((item) => sameSurface(item.canonical, entry.canonical));
      if (!target) continue;
      target.cleanup_spelling = previous.has(target.canonical.toLowerCase())
        ? entry.cleanup_spelling ?? entry.canonical : entry.canonical;
      for (const variant of entry.variants) {
        if (canonicalAliasCollisionWarning(snapshot.entries, variant, target.canonical)) continue;
        if (snapshot.entries.some((other) => other !== target && other.variants.some((item) => aliasKey(item) === aliasKey(variant)))) continue;
        upsertEntryVariant(snapshot.entries, target.canonical, variant);
      }
      if (!target.prompt && entry.prompt) {
        Object.assign(target, promptPolicyFields(entry));
        if (entry.prompt === "reserve" && previous.has(target.canonical.toLowerCase())) target.prompt_user = true;
      }
    }
    snapshot.applied_migrations = [...(snapshot.applied_migrations ?? []), seed.id];
    // The entries and receipt commit together. A crash cannot mark a partial
    // import complete, and later CLI edits retain the receipt after deletion.
    writeSnapshot(path, stampSnapshot(snapshot, options), lock);
  });
}

export function tryMigrateVocabularySeed(options: STTVocabularyStoreOptions = {}): void {
  try { migrateVocabularySeed(options); }
  catch { console.error("[voicelayer] personal vocabulary migration failed; seed retained"); }
}

/**
 * Additive UI projection. Provenance comes from the owning collection, never
 * from canonical-name matching, so same-name bundled and personal rows remain
 * independently addressable.
 */
export function buildDictionaryDisplayEntries(
  personalEntries: readonly STTDictionaryEntry[],
): STTDictionaryDisplayEntry[] {
  const project = (
    source: STTDictionaryEntrySource,
    entries: readonly STTDictionaryEntry[],
  ): STTDictionaryDisplayEntry[] => entries.map((entry) => ({
    row_id: `${source}:${entry.canonical}`,
    source,
    canonical: entry.canonical,
    variants: [...entry.variants],
    ...promptPolicyFields(entry),
  }));

  return [
    ...project("bundled", BUILTIN_STT_DICTIONARY_ENTRIES),
    ...project("personal", personalEntries),
  ];
}

export function addAlias(
  alias: STTVocabularyAlias,
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const normalized = validateAlias(alias);
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    const collision = canonicalAliasCollisionWarning(
      snapshot.entries,
      normalized.from,
      normalized.to,
    );
    if (collision) {
      return withWarnings({ ...snapshot, changed: false }, [collision]);
    }
    const ownEntry = snapshot.entries.find((entry) => sameSurface(entry.canonical, normalized.to));
    if (sameSurface(normalized.from, ownEntry?.canonical ?? normalized.to)) {
      return withWarnings({ ...snapshot, changed: false }, [{
        code: "same_as_canonical", canonical: normalized.to, existing: ownEntry?.canonical ?? normalized.to,
      }]);
    }
    const existingVariant = ownEntry?.variants.find((variant) => sameSurface(variant, normalized.from));
    if (existingVariant) {
      return withWarnings({ ...snapshot, changed: false }, [{
        code: "duplicate_variant", canonical: normalized.to, existing: existingVariant,
      }]);
    }
    const otherOwner = snapshot.entries.find((entry) =>
      !sameSurface(entry.canonical, normalized.to) &&
      entry.variants.some((variant) => aliasKey(variant) === aliasKey(normalized.from)),
    );
    if (otherOwner) {
      return withWarnings({ ...snapshot, changed: false }, [{
        code: "dictionary_variant_collision", canonical: normalized.to, existing: otherOwner.canonical,
      }]);
    }
    // A new canonical shadows another entry's variant during runtime lookup.
    const targetOwner = variantAliasCollisionWarning(snapshot.entries, normalized.to);
    if (targetOwner) {
      return withWarnings({ ...snapshot, changed: false }, [{
        ...targetOwner, code: "dictionary_target_variant_collision",
      }]);
    }
    const warnings = nearDuplicateWarnings(snapshot.entries, normalized.to);
    upsertEntryVariant(snapshot.entries, ownEntry?.canonical ?? normalized.to, normalized.from);
    if (options.promptPolicy) applyPromptPolicy(snapshot.entries.find((entry) => sameSurface(entry.canonical, normalized.to))!, options.promptPolicy);
    return withWarnings(
      writeSnapshot(path, stampSnapshot(snapshot, options), lock),
      warnings,
    );
  });
}

/** Resolve ownership against one locked snapshot. No intermediate deletion is published. */
export function renamePromptTerm(
  edit: { from: string; to: string; remove: string[]; add: string },
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const from = validateText(edit.from, "from");
  const to = validateText(edit.to, "to");
  const add = edit.add ? validateAliasSource(edit.add) : undefined;
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    const { entries } = snapshot;
    const source = entries.find((entry) => entry.canonical === from);
    if (!source || sameSurface(from, to)) throw new Error("invalid rename source");
    const target = entries.find((entry) => sameSurface(entry.canonical, to));
    const canonical = target?.canonical ?? to;
    const kept = source.variants.filter((variant) => !edit.remove.includes(variant));
    const others = entries.filter((entry) => entry !== source && entry !== target);
    // A spelling like "voice layer" can still rewrite to "VoiceLayer" under its new owner.
    if (variantAliasCollisionWarning(others, canonical)) {
      throw new Error("term is already a variant");
    }
    const variants = [...(target?.variants ?? [])];
    for (const variant of add ? [...kept, add] : kept) {
      if (sameSurface(variant, canonical) ||
          canonicalAliasCollisionWarning(others, variant, canonical) ||
          variantAliasCollisionWarning(others, variant)) {
        throw new Error("variant already in use");
      }
      if (!variants.some((existing) => sameSurface(existing, variant))) variants.push(variant);
    }
    if (target) {
      target.variants = variants;
      snapshot.entries = entries.filter((entry) => entry !== source);
    } else {
      source.canonical = canonical;
      source.variants = variants;
      delete source.cleanup_spelling;
    }
    return writeSnapshot(path, stampSnapshot(snapshot, options), lock);
  });
}

export function addPromptTerm(
  term: string,
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const normalized = validateText(term, "term");
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    const collision = variantAliasCollisionWarning(
      snapshot.entries,
      normalized,
    );
    if (collision) {
      return withWarnings({ ...snapshot, changed: false }, [collision]);
    }
    const warnings = nearDuplicateWarnings(snapshot.entries, normalized);
    const storedCanonical = snapshot.entries.find((entry) => sameSurface(entry.canonical, normalized))?.canonical;
    upsertEntry(snapshot.entries, storedCanonical ?? normalized);
    if (options.promptPolicy) applyPromptPolicy(snapshot.entries.find((entry) => sameSurface(entry.canonical, normalized))!, options.promptPolicy);
    return withWarnings(
      writeSnapshot(path, stampSnapshot(snapshot, options), lock),
      warnings,
    );
  });
}

function applyPromptPolicy(entry: STTDictionaryEntry, policy: STTVocabularyStoreOptions["promptPolicy"]): void {
  if (!policy || !["include", "exclude", "reserve"].includes(policy.prompt ?? "")) throw new Error("invalid prompt policy");
  delete entry.prompt;
  delete entry.prompt_after;
  delete entry.prompt_user;
  delete entry.prompt_order;
  Object.assign(entry, promptPolicyFields(policy));
}

export function setPromptPolicy(
  term: string,
  policy: Pick<STTDictionaryEntry, "prompt" | "prompt_after" | "prompt_user" | "prompt_order">,
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const canonical = validateText(term, "term");
  if (!["include", "exclude", "reserve"].includes(policy.prompt ?? "")) throw new Error("invalid prompt policy");
  const fields = promptPolicyFields(policy);
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    const entry = snapshot.entries.find((entry) => sameSurface(entry.canonical, canonical));
    if (!entry) throw new Error("prompt policy term not found");
    if (JSON.stringify(promptPolicyFields(entry)) === JSON.stringify(fields)) return { ...snapshot, changed: false };
    applyPromptPolicy(entry, fields);
    return writeSnapshot(path, stampSnapshot(snapshot, options), lock);
  });
}

export function removePromptTerm(
  term: string,
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const normalized = validateText(term, "term");
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    const entries = snapshot.entries.filter(
      (entry) => entry.canonical.toLowerCase() !== normalized.toLowerCase(),
    );
    const removed = entries.length !== snapshot.entries.length;
    if (!removed) {
      return { ...snapshot, changed: false, removed: false };
    }
    snapshot.entries = entries;
    return {
      ...writeSnapshot(path, stampSnapshot(snapshot, options), lock),
      removed,
    };
  });
}

export function removeAlias(
  from: string,
  options: STTVocabularyStoreOptions = {},
): STTVocabularyMutationResult {
  const normalizedFrom = validateAliasSource(from);
  const path = getSTTVocabularyPath(options);
  tryMigrateVocabularySeed(options);
  return withVocabularyLock(path, options, lock => {
    const snapshot = readSnapshot(path);
    let removed = false;
    for (const entry of snapshot.entries) {
      const nextVariants = entry.variants.filter(
        (variant) => !sameSurface(variant, normalizedFrom),
      );
      if (nextVariants.length !== entry.variants.length) {
        removed = true;
        entry.variants = nextVariants;
      }
    }
    if (!removed) {
      return { ...snapshot, changed: false, removed: false };
    }
    return {
      ...writeSnapshot(path, stampSnapshot(snapshot, options), lock),
      removed,
    };
  });
}

function validateAlias(alias: STTVocabularyAlias): STTVocabularyAlias {
  const from = validateAliasSource(alias.from);
  const to = validateText(alias.to, "to");
  return { from, to };
}

function validateAliasSource(value: string): string {
  const from = validateText(value, "from");
  if (isUnsafeDynamicAliasSource(from)) {
    throw new Error("unsafe alias source");
  }
  return from;
}

function validateText(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required`);
  }
  return trimmed;
}

function readSnapshot(path: string): STTVocabularySnapshot {
  if (!existsSync(path)) {
    return { updated_at: null, entries: [] };
  }

  const parsed = JSON.parse(
    readFileSync(path, "utf8"),
  ) as RawVocabularySnapshot;
  return normalizeSnapshot(parsed);
}

function normalizeSnapshot(
  parsed: RawVocabularySnapshot,
): STTVocabularySnapshot {
  const entries = Array.isArray(parsed.entries)
    ? normalizeEntries(parsed.entries)
    : migrateLegacySnapshot(parsed);
  return {
    updated_at:
      typeof parsed.updated_at === "string" && parsed.updated_at.trim()
        ? parsed.updated_at
        : null,
    entries,
    ...(Array.isArray(parsed.applied_migrations)
      ? { applied_migrations: parsed.applied_migrations.filter(isNonEmptyString) } : {}),
  };
}

function migrateLegacySnapshot(parsed: RawVocabularySnapshot): STTDictionaryEntry[] {
  const entries: STTDictionaryEntry[] = [];
  if (Array.isArray(parsed.prompt_terms)) {
    for (const term of parsed.prompt_terms) {
      if (isNonEmptyString(term)) {
        upsertEntry(entries, term.trim());
      }
    }
  }
  if (Array.isArray(parsed.aliases)) {
    for (const entry of parsed.aliases) {
      if (!entry || typeof entry !== "object") continue;
      const { from, to } = entry as Partial<STTVocabularyAlias>;
      if (!isNonEmptyString(from) || !isNonEmptyString(to)) continue;
      const normalizedFrom = from.trim();
      if (isUnsafeDynamicAliasSource(normalizedFrom)) continue;
      appendEntryVariant(entries, to.trim(), normalizedFrom);
    }
  }
  return entries;
}

function normalizeEntries(values: unknown[]): STTDictionaryEntry[] {
  const entries: STTDictionaryEntry[] = [];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const { canonical, variants } = value as Partial<STTDictionaryEntry>;
    if (!isNonEmptyString(canonical)) continue;
    upsertEntry(entries, canonical.trim());
    const entry = entries.find((entry) => entry.canonical.toLowerCase() === canonical.trim().toLowerCase())!;
    const spelling = (value as STTDictionaryEntry).cleanup_spelling;
    if (isNonEmptyString(spelling)) entry.cleanup_spelling = spelling.trim();
    if (!entry.prompt) Object.assign(entry, promptPolicyFields(value));
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      if (!isNonEmptyString(variant)) continue;
      const normalizedVariant = variant.trim();
      if (isUnsafeDynamicAliasSource(normalizedVariant)) continue;
      appendEntryVariant(entries, canonical.trim(), normalizedVariant);
    }
  }
  return entries;
}

function upsertEntry(entries: STTDictionaryEntry[], canonical: string): void {
  const existing = entries.find(
    (entry) => entry.canonical.toLowerCase() === canonical.toLowerCase(),
  );
  if (existing) return;
  entries.push({ canonical, variants: [] });
}

function upsertEntryVariant(
  entries: STTDictionaryEntry[],
  canonical: string,
  variant: string,
): void {
  upsertEntry(entries, canonical);
  const entry = entries.find(
    (candidate) => candidate.canonical.toLowerCase() === canonical.toLowerCase(),
  );
  if (!entry) return;

  if (sameSurface(variant, entry.canonical)) return;
  if (entry.variants.some((item) => sameSurface(item, variant))) return;
  entry.variants.push(variant);
}

function appendEntryVariant(
  entries: STTDictionaryEntry[],
  canonical: string,
  variant: string,
): void {
  upsertEntry(entries, canonical);
  const entry = entries.find(
    (candidate) => candidate.canonical.toLowerCase() === canonical.toLowerCase(),
  );
  if (!entry) return;
  if (sameSurface(variant, entry.canonical)) return;
  if (entry.variants.some((item) => sameSurface(item, variant))) return;
  entry.variants.push(variant);
}

export function vocabularyAliasesFromEntries(
  entries: readonly STTDictionaryEntry[],
): STTVocabularyAlias[] {
  const canonicalKeyCounts = new Map<string, number>();
  for (const entry of entries) {
    const key = aliasKey(entry.canonical);
    canonicalKeyCounts.set(key, (canonicalKeyCounts.get(key) ?? 0) + 1);
  }
  return entries.flatMap((entry) =>
    entry.variants
      .filter((variant) => {
        if (sameSurface(entry.canonical, variant)) return false;
        const key = aliasKey(variant);
        return !canonicalKeyCounts.has(key) ||
          (key === aliasKey(entry.canonical) && canonicalKeyCounts.get(key) === 1);
      })
      .map((variant) => ({
        from: variant,
        to: entry.canonical,
      })),
  );
}

export function canonicalTermsFromEntries(
  entries: readonly STTDictionaryEntry[],
): string[] {
  return entries.map((entry) => entry.canonical);
}

export function aliasKey(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function sameSurface(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\s+/gu, " ").toLowerCase();
  return normalize(left) === normalize(right);
}

export function sameOrNearDuplicate(left: string, right: string): boolean {
  if (left === right) return true;
  if (aliasKey(left) === aliasKey(right)) return true;
  if (Math.min(left.length, right.length) < 5) return false;
  const leftKey = aliasKey(left);
  const rightKey = aliasKey(right);
  const denominator = Math.max(leftKey.length, rightKey.length, 1);
  return levenshtein(leftKey, rightKey) / denominator <= 0.16;
}

function nearDuplicateWarnings(
  entries: STTDictionaryEntry[],
  canonical: string,
): STTVocabularyWarning[] {
  const existing = entries.find(
    (entry) =>
      !sameSurface(entry.canonical, canonical) &&
      sameOrNearDuplicate(entry.canonical, canonical),
  );
  return existing
    ? [
        {
          code: "near_duplicate_canonical",
          canonical,
          existing: existing.canonical,
        },
      ]
    : [];
}

function canonicalAliasCollisionWarning(
  entries: STTDictionaryEntry[],
  variant: string,
  canonical: string,
): STTVocabularyWarning | null {
  const variantKey = aliasKey(variant);
  const existing = entries.find(
    (entry) =>
      aliasKey(entry.canonical) === variantKey &&
      !sameSurface(entry.canonical, canonical),
  );
  return existing
    ? {
        code: "dictionary_alias_collision",
        canonical,
        existing: existing.canonical,
      }
    : null;
}

function variantAliasCollisionWarning(
  entries: STTDictionaryEntry[],
  canonical: string,
): STTVocabularyWarning | null {
  const canonicalKey = aliasKey(canonical);
  const existing = entries.find((entry) =>
    !sameSurface(entry.canonical, canonical) &&
    entry.variants.some((variant) => aliasKey(variant) === canonicalKey),
  );
  return existing
    ? {
        code: "dictionary_alias_collision",
        canonical,
        existing: existing.canonical,
      }
    : null;
}

function withWarnings<T extends STTVocabularyMutationResult>(
  result: T,
  warnings: STTVocabularyWarning[],
): T {
  if (warnings.length === 0) return result;
  return { ...result, warnings };
}

function levenshtein(left: string, right: string): number {
  if (left === right) return 0;
  if (!left) return right.length;
  if (!right) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex++) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex++) {
      const insertCost = current[rightIndex] + 1;
      const deleteCost = previous[rightIndex + 1] + 1;
      const replaceCost =
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1);
      current.push(Math.min(insertCost, deleteCost, replaceCost));
    }
    previous = current;
  }
  return previous[previous.length - 1];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function stampSnapshot(
  snapshot: STTVocabularySnapshot,
  options: STTVocabularyStoreOptions,
): STTVocabularySnapshot {
  return {
    ...snapshot,
    updated_at: (options.now?.() ?? new Date()).toISOString(),
    entries: snapshot.entries,
  };
}

function writeSnapshot(
  path: string,
  snapshot: STTVocabularySnapshot,
  lock: VocabularyLock,
): STTVocabularyMutationResult {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(16)
      .slice(2)}.tmp`,
  );
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY,
      0o600,
    );
    writeFileSync(fd, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (!ownsLock(lock)) throw new LostVocabularyLock();
    renameSync(tmpPath, path);
    fsyncDirectory(dir);
    return { ...snapshot, changed: true };
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

type VocabularyLock = { path: string; fd: number; record: string };
class LostVocabularyLock extends Error {}

function sameFile(fd: number, path: string): boolean {
  const held = fstatSync(fd, { bigint: true });
  const current = lstatSync(path, { bigint: true });
  return held.dev === current.dev && held.ino === current.ino;
}

function ownsLock(lock: VocabularyLock): boolean {
  try {
    return sameFile(lock.fd, lock.path) && readFileSync(lock.path, "utf8") === lock.record;
  } catch { return false; }
}

function withVocabularyLock<T>(
  path: string,
  options: STTVocabularyStoreOptions,
  fn: (lock: VocabularyLock) => T,
): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + (options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  for (;;) {
    const lock = acquireLock(path + ".lock", options, deadline);
    try {
      return fn(lock);
    } catch (error) {
      // Re-enter the whole mutation, including its read and collision checks.
      if (!(error instanceof LostVocabularyLock)) throw error;
      if (performance.now() >= deadline) throw Error("timed out waiting for vocabulary lock");
    } finally {
      try { if (ownsLock(lock)) unlinkSync(lock.path); }
      finally { closeSync(lock.fd); }
    }
  }
}

function acquireLock(path: string, options: STTVocabularyStoreOptions, deadline: number): VocabularyLock {
  const token = crypto.randomUUID();
  const record = JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() });
  // Publish a complete owner atomically, so a crash cannot leave an empty lock.
  const staged = path + "." + token;
  const fd = openSync(staged, "wx", 0o600);
  try {
    writeFileSync(fd, record);
    fsyncSync(fd);
    for (;;) {
      try {
        linkSync(staged, path);
        return { path, fd, record };
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
      if (reapAbandonedLock(path, options.staleLockMs ?? DEFAULT_STALE_LOCK_MS)) continue;
      if (performance.now() >= deadline) throw Error("timed out waiting for vocabulary lock");
      sleepSync(25);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  } finally {
    try { unlinkSync(staged); } catch { /* private staging name only */ }
  }
}

function abandonedOwner(fd: number, mtimeMs: number): boolean {
  // A PID from an earlier boot can identify an unrelated live process today.
  if (mtimeMs < Date.now() - uptime() * 1000) return true;
  let pid: number;
  try {
    pid = JSON.parse(readFileSync(fd, "utf8"))?.pid;
  } catch {
    // Legacy writers could die between exclusive creation and writing the PID.
    return true;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return true;
  try { process.kill(pid, 0); return false; }
  catch (error) { return isErrno(error, "ESRCH"); }
}

// Serialize competing reapers on the old inode. A delayed reaper must never
// unlink a new owner that acquired the pathname after the first reaper.
let flock: ((fd: number, flags: number) => number) | undefined;
function reapAbandonedLock(path: string, staleMs: number): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || Date.now() - stat.mtimeMs <= staleMs) return false;
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    flock ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: ["i32", "i32"], returns: "i32" },
    }).symbols.flock;
    if (flock(fd, 2 | 4 /* LOCK_EX | LOCK_NB */) !== 0) return false;
    const { mtimeMs } = fstatSync(fd);
    if (Date.now() - mtimeMs <= staleMs || !abandonedOwner(fd, mtimeMs)) return false;
    if (fstatSync(fd).mtimeMs !== mtimeMs || !sameFile(fd, path)) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function fsyncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { code?: string }).code === code
  );
}
