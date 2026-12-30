import SwiftUI

/// Settings › Dictionary search: "Add '<query>'" when nothing matches, and the Included terms sample.
enum DictionarySearchPresentation {
    /// The search field's accessibility identifier (tests find the field by it; it has no native placeholder).
    static let searchFieldIdentifier = "dictionary-search-field"

    /// "Add '<query>'" when a loaded dictionary has no row for the search: the trimmed query, else nil.
    static func addSuggestion(search: String, loaded: Bool, personalMatches: Int, includedMatches: Int) -> String? {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard loaded, !query.isEmpty, personalMatches == 0, includedMatches == 0 else { return nil }
        return query
    }

    static func addSuggestionTitle(_ query: String) -> String {
        "Add \u{201C}\(query)\u{201D}"
    }

    /// A few included terms shown as chips while the list is closed: the daemon's own rows, in display order.
    static func includedSample(_ entries: [STTDictionaryEntry], limit: Int = 8) -> [String] {
        Array(entries.prefix(limit).map(\.canonical))
    }

    static let includedExplanation =
        "These ship with VoiceBar and can't be edited. A term of your own wins over an included one."
}
