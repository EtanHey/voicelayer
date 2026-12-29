@testable import VoiceBarUI
import XCTest

final class DictionaryRenameAcceptanceTests: XCTestCase {
    private typealias Snapshot = [String: [String]]

    // Replay the actual wire fields against a separate store, including stale ownership.
    private func save(_ edit: DictionaryTermEdit, in rows: [STTDictionaryEntry],
                      stored: Snapshot? = nil) -> (saved: String?, local: [STTDictionaryEntry], stored: Snapshot) {
        var local = rows
        var snapshot = stored ?? Dictionary(uniqueKeysWithValues: rows.map { ($0.canonical, $0.variants) })
        var sent = 0
        let saved = SettingsDictionaryMutations.apply(
            edit, localEntries: &local,
            onAddPromptTerm: { _ in XCTFail("separate add") },
            onRenamePromptTerm: { rename in
                sent += 1
                guard let payload = STTVocabularyCommandPayload.renameTerm(rename),
                      payload["cmd"] as? String == "vocab_rename_term",
                      let from = payload["from"] as? String, let to = payload["to"] as? String,
                      let remove = payload["remove"] as? [String], let add = payload["add"] as? String,
                      let variants = snapshot[from] else { return XCTFail("invalid rename") }
                guard !snapshot.values.contains(where: { $0.contains(to) }) else { return }
                snapshot[to, default: []] += variants.filter { !remove.contains($0) }
                if !add.isEmpty { snapshot[to, default: []].append(add) }
                snapshot.removeValue(forKey: from)
            },
            onAddVocabularyAlias: { _, _ in XCTFail("separate alias") },
            onRemoveVocabularyAlias: { _ in XCTFail("separate removal") }
        )
        XCTAssertEqual(sent, saved == nil ? 0 : 1)
        if stored != nil { XCTAssertEqual(sent, 1, "the store must decide a stale edit") }
        XCTAssertEqual(local, rows, "keep the original until the store refreshes")
        return (saved, local, snapshot)
    }

    func testRefusedRenameToAnotherTermsVariantKeepsTheOriginal() {
        let beta = STTDictionaryEntry(canonical: "Beta", variants: [])
        let rows = [STTDictionaryEntry(canonical: "Alpha", variants: ["alfa"]), beta]
        var edit = DictionaryTermEdit(original: beta)
        edit.correct = "alfa"

        let result = save(edit, in: rows)

        XCTAssertNil(result.saved)
        XCTAssertEqual(result.local, rows)
        XCTAssertEqual(result.stored, ["Alpha": ["alfa"], "Beta": []])
    }

    func testRefusalAfterSheetOpenedAlsoPreservesVariantsMarkedForRemoval() {
        let beta = STTDictionaryEntry(canonical: "Beta", variants: ["bay ta", "beeta"])
        let rows = [STTDictionaryEntry(canonical: "Alpha", variants: []), beta]
        var edit = DictionaryTermEdit(original: beta)
        edit.correct = "alfa"
        edit.removedVariants = ["beeta"]
        // A second writer claimed the spelling after the sheet took its snapshot.
        let latest = ["Alpha": ["alfa"], "Beta": beta.variants]

        let result = save(edit, in: rows, stored: latest)

        XCTAssertEqual(result.stored, latest)
    }

    func testRenameTransfersAllOwnedVariantsToTheNewTerm() {
        let source = STTDictionaryEntry(canonical: "Acme", variants: ["ack me", "akmee"])
        var edit = DictionaryTermEdit(original: source)
        edit.correct = "Acme Labs"

        let result = save(edit, in: [source])

        XCTAssertEqual(result.saved, "Acme Labs")
        XCTAssertEqual(result.stored, ["Acme Labs": source.variants])
    }

    func testMergeKeepsBothTermsVariantsAndTheNewSpelling() {
        let source = STTDictionaryEntry(canonical: "Acme", variants: ["ack me"])
        let target = STTDictionaryEntry(canonical: "Acme Labs", variants: ["ak labs"])
        var edit = DictionaryTermEdit(original: source)
        edit.correct = target.canonical
        edit.wrong = "ack labs"

        let result = save(edit, in: [source, target])

        XCTAssertEqual(result.saved, target.canonical)
        XCTAssertEqual(result.stored, [target.canonical: ["ak labs", "ack me", "ack labs"]])
    }
}
