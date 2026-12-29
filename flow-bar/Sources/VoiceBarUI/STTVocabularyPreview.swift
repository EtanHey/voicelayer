import Foundation

public struct STTVocabularyAliasPreview: Codable, Equatable, Hashable, Sendable {
    public var from: String
    public var to: String

    public init(from: String, to: String) {
        self.from = from
        self.to = to
    }
}

public struct STTDictionaryEntry: Codable, Equatable, Hashable, Sendable {
    public var canonical: String
    public var variants: [String]

    public init(canonical: String, variants: [String]) {
        self.canonical = canonical
        self.variants = variants
    }
}

public struct STTDictionaryDisplayEntry: Equatable, Sendable {
    public let rowID: String
    public let source: String
    public let entry: STTDictionaryEntry

    public var isPersonal: Bool {
        source == "personal"
    }

    public init?(eventRow: [String: Any]) {
        guard let rowID = eventRow["row_id"] as? String,
              let source = eventRow["source"] as? String,
              source == "personal" || source == "bundled",
              let canonical = eventRow["canonical"] as? String,
              !canonical.isEmpty,
              rowID == "\(source):\(canonical)"
        else { return nil }
        self.rowID = rowID
        self.source = source
        entry = STTDictionaryEntry(canonical: canonical, variants: eventRow["variants"] as? [String] ?? [])
    }

    public init(source: String, entry: STTDictionaryEntry) {
        self.source = source
        rowID = "\(source):\(entry.canonical)"
        self.entry = entry
    }
}

public struct STTDictionaryDisplayIndex {
    public let sortedEntries: [STTDictionaryDisplayEntry]
    public let personalCount: Int
    public let includedCount: Int
    public let bundledRowsKnown: Bool

    public init(entries: [STTDictionaryDisplayEntry], bundledRowsKnown: Bool = true) {
        self.bundledRowsKnown = bundledRowsKnown
        sortedEntries = entries.sorted {
            if $0.source != $1.source { return $0.isPersonal }
            return Self.sortsBefore($0.entry.canonical, $1.entry.canonical)
        }
        personalCount = entries.filter(\.isPersonal).count
        includedCount = entries.count - personalCount
    }

    /// The Dictionary tab's index for one provider load. Without daemon display rows every entry is the user's
    /// own: the file-backed store holds personal entries only, and the bundled list lives in TS.
    /// `bundledRowsKnown` is false until that reply has arrived: Included terms is then unknown, not empty (UXP-1).
    public init(preview: STTVocabularyPreview) {
        self.init(
            entries: preview.displayEntries ?? preview.entries.map {
                STTDictionaryDisplayEntry(source: "personal", entry: $0)
            },
            bundledRowsKnown: preview.displayEntries != nil
        )
    }

    /// Real words first (UI pass #17: "-s" and the slash-command entries led the list), then everything that
    /// starts with punctuation; each group case-insensitively. Nothing is dropped.
    static func sortsBefore(_ lhs: String, _ rhs: String) -> Bool {
        let lhsIsWord = lhs.first.map { $0.isLetter || $0.isNumber } ?? false
        let rhsIsWord = rhs.first.map { $0.isLetter || $0.isNumber } ?? false
        if lhsIsWord != rhsIsWord { return lhsIsWord }
        return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
    }

    public func entries(source: String, matching query: String) -> [STTDictionaryDisplayEntry] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sortedEntries.filter {
            $0.source == source && (term.isEmpty ||
                $0.entry.canonical.localizedCaseInsensitiveContains(term) ||
                $0.entry.variants.contains { $0.localizedCaseInsensitiveContains(term) })
        }
    }

    public func page(matching query: String, limit: Int) -> (entries: [STTDictionaryDisplayEntry], total: Int) {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = term.isEmpty ? sortedEntries : sortedEntries.filter {
            $0.entry.canonical.localizedCaseInsensitiveContains(term) ||
                $0.entry.variants.contains { $0.localizedCaseInsensitiveContains(term) }
        }
        return (Array(matches.prefix(max(0, limit))), matches.count)
    }
}

public struct STTVocabularyPreview: Codable, Equatable, Sendable {
    public var updatedAt: String?
    public var entries: [STTDictionaryEntry]
    public var displayEntries: [STTDictionaryDisplayEntry]?

    public init(updatedAt: String?, entries: [STTDictionaryEntry], displayEntries: [STTDictionaryDisplayEntry]? = nil) {
        self.updatedAt = updatedAt
        self.entries = entries
        self.displayEntries = displayEntries
    }

    public init(updatedAt: String?, promptTerms: [String], aliases: [STTVocabularyAliasPreview]) {
        self.updatedAt = updatedAt
        displayEntries = nil
        var accumulator = EntryAccumulator()
        for term in promptTerms {
            accumulator.upsertEntry(canonical: term)
        }
        for alias in aliases {
            accumulator.upsertVariant(alias.from, canonical: alias.to)
        }
        entries = accumulator.entries
    }

    public enum CodingKeys: String, CodingKey {
        case updatedAt = "updated_at"
        case entries
        case promptTerms = "prompt_terms"
        case aliases
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
        displayEntries = nil
        if let decodedEntries = try container.decodeIfPresent([STTDictionaryEntry].self, forKey: .entries) {
            entries = Self.normalizedEntries(decodedEntries)
            return
        }
        let promptTerms = try container.decodeIfPresent([String].self, forKey: .promptTerms) ?? []
        let aliases = try container.decodeIfPresent([STTVocabularyAliasPreview].self, forKey: .aliases) ?? []
        var accumulator = EntryAccumulator()
        for term in promptTerms {
            accumulator.upsertEntry(canonical: term)
        }
        for alias in aliases {
            accumulator.upsertVariant(alias.from, canonical: alias.to)
        }
        entries = accumulator.entries
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try container.encode(entries, forKey: .entries)
    }

    public var promptTerms: [String] {
        entries.map(\.canonical)
    }

    public var aliases: [STTVocabularyAliasPreview] {
        entries.flatMap { entry in
            entry.variants.map { STTVocabularyAliasPreview(from: $0, to: entry.canonical) }
        }
    }

    private static func normalizedEntries(_ input: [STTDictionaryEntry]) -> [STTDictionaryEntry] {
        var accumulator = EntryAccumulator()
        for entry in input {
            accumulator.upsertEntry(canonical: entry.canonical)
            for variant in entry.variants {
                accumulator.upsertVariant(variant, canonical: entry.canonical)
            }
        }
        return accumulator.entries
    }

    private struct EntryAccumulator {
        private(set) var entries: [STTDictionaryEntry] = []
        private var canonicalIndexes: [String: Int] = [:]

        mutating func upsertEntry(canonical: String) {
            _ = index(for: canonical)
        }

        mutating func upsertVariant(_ variant: String, canonical: String) {
            let trimmedVariant = variant.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedVariant.isEmpty, let entryIndex = index(for: canonical) else { return }
            guard !DictionaryTermEdit.sameTerm(trimmedVariant, entries[entryIndex].canonical) else { return }
            guard !entries[entryIndex].variants.contains(where: { DictionaryTermEdit.sameTerm($0, trimmedVariant) })
            else { return }
            entries[entryIndex].variants.append(trimmedVariant)
        }

        private mutating func index(for canonical: String) -> Int? {
            let trimmed = canonical.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            let key = canonicalKey(trimmed)
            if let existing = canonicalIndexes[key] {
                return existing
            }
            let index = entries.count
            entries.append(STTDictionaryEntry(canonical: trimmed, variants: []))
            canonicalIndexes[key] = index
            return index
        }

        private func canonicalKey(_ value: String) -> String {
            value.folding(options: [.caseInsensitive, .widthInsensitive], locale: .current)
        }
    }
}

public struct STTDictionaryPage: Equatable, Sendable {
    public let entries: [STTDictionaryEntry]
    public let totalMatchCount: Int

    public var hasMore: Bool {
        entries.count < totalMatchCount
    }
}

public struct STTDictionaryIndex: Equatable, Sendable {
    public let sortedEntries: [STTDictionaryEntry]

    public init(entries: [STTDictionaryEntry]) {
        sortedEntries = entries.sorted {
            $0.canonical.localizedCaseInsensitiveCompare($1.canonical) == .orderedAscending
        }
    }

    public func page(matching query: String, limit: Int) -> STTDictionaryPage {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches: [STTDictionaryEntry] = if trimmed.isEmpty {
            sortedEntries
        } else {
            sortedEntries.filter { entry in
                entry.canonical.localizedCaseInsensitiveContains(trimmed) ||
                    entry.variants.contains { $0.localizedCaseInsensitiveContains(trimmed) }
            }
        }
        return STTDictionaryPage(
            entries: Array(matches.prefix(max(0, limit))),
            totalMatchCount: matches.count
        )
    }
}

public struct STTVocabularyDraft: Equatable {
    public var correct: String
    public var wrong: String

    public init(correct: String, wrong: String) {
        self.correct = correct
        self.wrong = wrong
    }

    public var trimmedCorrect: String {
        correct.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var trimmedWrong: String {
        wrong.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var canSaveAlias: Bool {
        !trimmedCorrect.isEmpty && !trimmedWrong.isEmpty
    }

    public func addAliasPayload() -> [String: Any]? {
        guard canSaveAlias else { return nil }
        return STTVocabularyCommandPayload.addAlias(
            correct: trimmedCorrect,
            wrong: trimmedWrong
        )
    }
}

public enum STTVocabularyCommandPayload {
    public static func addAlias(
        correct: String,
        wrong: String,
        id: String? = nil
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "cmd": "vocab_add",
            "from": wrong.trimmingCharacters(in: .whitespacesAndNewlines),
            "to": correct.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        addID(id, to: &payload)
        return payload
    }

    public static func removeAlias(
        _ alias: STTVocabularyAliasPreview,
        id: String? = nil
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "cmd": "vocab_remove",
            "from": alias.from.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        addID(id, to: &payload)
        return payload
    }

    public static func renameTerm(_ edit: DictionaryTermEdit) -> [String: Any]? {
        guard let original = edit.original, !edit.trimmedCorrect.isEmpty,
              !DictionaryTermEdit.sameTerm(original.canonical, edit.trimmedCorrect) else { return nil }
        return [
            "cmd": "vocab_rename_term", "from": original.canonical, "to": edit.trimmedCorrect,
            "remove": edit.removedVariants.filter { original.variants.contains($0) },
            "add": edit.trimmedWrong,
        ]
    }

    public static func addTerm(
        _ term: String,
        id: String? = nil
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "cmd": "vocab_add_term",
            "term": term.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        addID(id, to: &payload)
        return payload
    }

    public static func removeTerm(
        _ term: String,
        id: String? = nil
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "cmd": "vocab_remove_term",
            "term": term.trimmingCharacters(in: .whitespacesAndNewlines),
        ]
        addID(id, to: &payload)
        return payload
    }

    public static func list(id: String? = nil) -> [String: Any] {
        var payload: [String: Any] = ["cmd": "vocab_list"]
        addID(id, to: &payload)
        return payload
    }

    private static func addID(_ id: String?, to payload: inout [String: Any]) {
        guard let trimmed = id?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else { return }
        payload["id"] = trimmed
    }
}

public extension STTVocabularyPreview {
    func filteredEntries(matching query: String) -> [STTDictionaryEntry] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let sortedEntries = entries.sorted {
            $0.canonical.localizedCaseInsensitiveCompare($1.canonical) == .orderedAscending
        }
        guard !trimmed.isEmpty else { return sortedEntries }
        return sortedEntries.filter { entry in
            entry.canonical.localizedCaseInsensitiveContains(trimmed) ||
                entry.variants.contains { $0.localizedCaseInsensitiveContains(trimmed) }
        }
    }

    func filteredAliases(matching query: String) -> [STTVocabularyAliasPreview] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return aliases }
        return aliases.filter {
            $0.from.localizedCaseInsensitiveContains(trimmed) ||
                $0.to.localizedCaseInsensitiveContains(trimmed)
        }
    }

    func filteredPromptTerms(matching query: String) -> [String] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return promptTerms }
        return promptTerms.filter { $0.localizedCaseInsensitiveContains(trimmed) }
    }
}

/// Reported 2.2.24 review: use one Add/Edit sheet per Dictionary term, without inline editing controls
/// under every term). `original` is nil when adding.
public struct DictionaryTermEdit: Equatable, Identifiable {
    public var original: STTDictionaryEntry?
    public var correct: String
    public var wrong: String
    public var removedVariants: [String]
    /// F2: this edit began as an Add of a term that was already there (the sheet shows why it changed).
    public private(set) var openedExisting = false

    public init(original: STTDictionaryEntry? = nil, correct: String = "", wrong: String = "",
                removedVariants: [String] = []) {
        self.original = original
        self.correct = correct.isEmpty ? original?.canonical ?? "" : correct
        self.wrong = wrong
        self.removedVariants = removedVariants
    }

    /// F2: the term an Add names when it is already in `entries`, ignoring case and extra whitespace. Nil when
    /// editing: renaming a term onto another is the edit flow's business.
    public func existingTerm(in entries: [STTDictionaryEntry]) -> STTDictionaryEntry? {
        guard !isEditing, !trimmedCorrect.isEmpty else { return nil }
        return entries.first { Self.sameTerm($0.canonical, correct) }
    }

    /// F2: this Add, reopened as an edit of `entry`. The term keeps its stored spelling, so saving never renames
    /// it; a misheard spelling already typed is kept.
    public func openingExisting(_ entry: STTDictionaryEntry) -> DictionaryTermEdit {
        var opened = DictionaryTermEdit(original: entry, wrong: wrong)
        opened.openedExisting = true
        return opened
    }

    /// The one rule for "the same term", shared by the Add sheet's match and the save path
    /// (`SettingsDictionaryMutations`): case-insensitive, with leading, trailing and repeated whitespace ignored.
    public static func sameTerm(_ lhs: String, _ rhs: String) -> Bool {
        collapsedWhitespace(lhs).lowercased() == collapsedWhitespace(rhs).lowercased()
    }

    private static func collapsedWhitespace(_ value: String) -> String {
        value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    public var id: String {
        original.map { "edit:\($0.canonical)" } ?? "add"
    }

    public var isEditing: Bool {
        original != nil
    }

    public var keptVariants: [String] {
        (original?.variants ?? []).filter { !removedVariants.contains($0) }
    }

    public var trimmedCorrect: String {
        correct.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var trimmedWrong: String {
        wrong.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var canSave: Bool {
        !trimmedCorrect.isEmpty
    }

    /// Surface equality is the rewrite identity rule. A spelling that differs
    /// by a space or punctuation can still change the transcription.
    public func variantWarning(in entries: [STTDictionaryEntry]) -> String? {
        guard !trimmedWrong.isEmpty else { return nil }
        let canonical = entries.first(where: { Self.sameTerm($0.canonical, trimmedCorrect) })?
            .canonical ?? trimmedCorrect
        if Self.sameTerm(trimmedWrong, canonical) { return "Already the same as the term" }
        let existing = entries.first(where: { Self.sameTerm($0.canonical, canonical) })?.variants ?? []
        if (existing + keptVariants)
            .contains(where: { Self.sameTerm($0, trimmedWrong) && !removedVariants.contains($0) }) {
            return "Already listed as a misheard spelling"
        }
        if let term = entries.first(where: { entry in
            if Self.sameTerm(entry.canonical, canonical) { return false }
            if let original, Self.sameTerm(entry.canonical, original.canonical) { return false }
            return Self.collisionKey(entry.canonical) == Self.collisionKey(trimmedWrong)
        }) {
            return "Already a term: \(term.canonical)"
        }
        if let owner = entries.first(where: { entry in
            if Self.sameTerm(entry.canonical, canonical) { return false }
            if let original, Self.sameTerm(entry.canonical, original.canonical) { return false }
            return entry.variants.contains(where: { Self.collisionKey($0) == Self.collisionKey(trimmedWrong) })
        }) {
            return "Already a misheard spelling of \(owner.canonical)"
        }
        return nil
    }

    func renameConflicts(in entries: [STTDictionaryEntry]) -> Bool {
        let key = Self.collisionKey(trimmedCorrect)
        return entries.contains { entry in
            guard !Self.sameTerm(entry.canonical, trimmedCorrect) else { return false }
            return entry.variants.contains { variant in
                if entry.canonical == original?.canonical {
                    return !removedVariants.contains(variant) && Self.sameTerm(variant, trimmedCorrect)
                }
                return Self.collisionKey(variant) == key
            }
        }
    }

    private static func collisionKey(_ value: String) -> String {
        value.lowercased().unicodeScalars.reduce(into: "") { result, scalar in
            if CharacterSet.alphanumerics.contains(scalar) { result.unicodeScalars.append(scalar) }
        }
    }
}

/// A thread-safe copy of VoiceState's vocabulary fields for the Dictionary's off-main load (D1-c / S1).
final class STTVocabularySnapshotMirror: @unchecked Sendable {
    struct Snapshot {
        var terms: [String] = []
        var aliases: [STTVocabularyAliasPreview] = []
        var displayEntries: [STTDictionaryDisplayEntry]?
    }

    private let lock = NSLock()
    private var snapshot = Snapshot()
    /// Publishes so far (tests: one vocabulary event must publish exactly one consistent snapshot).
    private(set) var storeCount = 0

    func store(terms: [String], aliases: [STTVocabularyAliasPreview], displayEntries: [STTDictionaryDisplayEntry]?) {
        lock.lock()
        snapshot = Snapshot(terms: terms, aliases: aliases, displayEntries: displayEntries)
        storeCount += 1
        lock.unlock()
    }

    func load() -> Snapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }
}
