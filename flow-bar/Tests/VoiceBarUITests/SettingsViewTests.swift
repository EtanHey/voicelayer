import AppKit
import Observation
import SwiftUI
@testable import VoiceBarUI
import XCTest

/// Source-contract tests for the 2026-06-06 settings design pass
/// (Etan QA: invisible-until-hover inputs, missing term add/delete,
/// search reads as a label, stale gesture copy).
final class SettingsViewTests: XCTestCase {
    @MainActor
    func testVocabularyRevisionObserverRefreshesOnlyWhenRevisionChanges() {
        let model = VocabularyRevisionModel()
        var refreshCount = 0
        let host = NSHostingView(
            rootView: VocabularyRevisionHarness(model: model) {
                refreshCount += 1
            }
        )
        host.frame = NSRect(x: 0, y: 0, width: 40, height: 40)
        host.layoutSubtreeIfNeeded()

        XCTAssertEqual(refreshCount, 0)

        model.revision = 1
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(refreshCount, 1)

        model.revision = 1
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(refreshCount, 1)

        model.revision = 2
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(refreshCount, 2)
    }

    // MARK: - Field visibility (the invisible-until-hover class dies)

    func testDictionaryInputsUseVisibleFieldTreatmentAtRest() throws {
        let source = try settingsViewSource()
        let visibleFieldCount = source.components(separatedBy: ".dictionaryTextField(placeholder:").count - 1

        XCTAssertEqual(visibleFieldCount, 1, "the tab keeps only search; rename and variants live in the sheet (R4/D1)")
        let sheetURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/DictionaryAddSheetView.swift")
        let sheetSource = try String(contentsOf: sheetURL)
        XCTAssertEqual(sheetSource.components(separatedBy: ".dictionaryTextField(placeholder:").count - 1, 2)
    }

    func testSearchFieldReadsAsSearchInput() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(
            source.contains("magnifyingglass"),
            "search input needs the system search affordance so it reads as the input, not a label"
        )
        XCTAssertFalse(
            source.contains("Section(\"Find\")"),
            "the Find section header impersonated the control; the search field stands alone"
        )
    }

    // MARK: - Dictionary canonical cards

    /// The full list remains available for help/accessibility while the compact row previews one variant.
    func testVariantSummaryPreservesEveryVariant() {
        XCTAssertEqual(SettingsView.variantSummary(["voice lair", "voice layer"]),
                       "Also heard as voice lair, voice layer")
    }

    func testBundledDictionaryRowsHaveNoEditAffordance() throws {
        let source = try settingsViewSource()
        XCTAssertTrue(source.contains("isEditable: false"))
        XCTAssertTrue(source.contains("dictionaryRows(included.map"))
    }

    /// A built-in row can't open the editor, by pencil or by double-click, even when a personal term shares
    /// its name: the sheet is opened from the row's own entry, and only on editable rows.
    func testOnlyYourTermsOpenTheEditSheet() throws {
        let source = try settingsViewSource()
        let card = try XCTUnwrap(source.functionBody(named: "dictionaryEntryCard"))
        let header = try XCTUnwrap(source.functionBody(named: "dictionaryEntryHeader"))

        XCTAssertTrue(card.contains("if isEditable { termSheet = DictionaryTermEdit(original: entry) }"))
        let editable = try XCTUnwrap(header.range(of: "if isEditable {"))
        let pencil = try XCTUnwrap(header.range(of: "termSheet = DictionaryTermEdit(original: entry)"))
        XCTAssertLessThan(editable.lowerBound, pencil.lowerBound)
    }

    func testDictionaryDoesNotRenderOldSplitSections() throws {
        let source = try settingsViewSource()

        // AIDEV-NOTE: Settings has no stock DisclosureGroup at all: General's Advanced uses the
        // full-row SettingsDisclosureRow, and the Dictionary must not bring back the old
        // collapsible split sections.
        XCTAssertFalse(source.contains("DisclosureGroup"))
        XCTAssertFalse(source.contains("Prompt Terms"))
        XCTAssertFalse(source.contains("Corrections"))
    }

    func testAddTermUpdatesLocalEntriesImmediately() {
        var localEntries = [STTDictionaryEntry(canonical: "BrainLayer", variants: [])]
        var newTermText = "  VoiceLayer  "
        var addedTerms: [String] = []

        SettingsDictionaryMutations.commitNewTerm(
            newTermText: &newTermText,
            localEntries: &localEntries,
            onAddPromptTerm: { addedTerms.append($0) }
        )

        XCTAssertEqual(addedTerms, ["VoiceLayer"])
        XCTAssertEqual(
            localEntries,
            [
                STTDictionaryEntry(canonical: "BrainLayer", variants: []),
                STTDictionaryEntry(canonical: "VoiceLayer", variants: []),
            ]
        )
        XCTAssertEqual(newTermText, "")
    }

    func testRenameTermUpdatesLocalEntriesImmediatelyAndPreservesVariants() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair", "voice layer"]),
        ]
        var editText = "  VoiceBar  "
        var removedTerms: [String] = []
        var addedTerms: [String] = []
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.renameTerm(
            "VoiceLayer",
            editText: &editText,
            localEntries: &localEntries,
            onAddPromptTerm: { addedTerms.append($0) },
            onRemovePromptTerm: { removedTerms.append($0) },
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertEqual(addedTerms, ["VoiceBar"])
        XCTAssertEqual(removedTerms, ["VoiceLayer"])
        XCTAssertEqual(addedAliases.map(\.correct), ["VoiceBar", "VoiceBar"])
        XCTAssertEqual(addedAliases.map(\.wrong), ["voice lair", "voice layer"])
        XCTAssertEqual(
            localEntries,
            [STTDictionaryEntry(canonical: "VoiceBar", variants: ["voice lair", "voice layer"])]
        )
        XCTAssertEqual(editText, "")
    }

    func testRenameTermUnchangedDoesNotRemoveEntry() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"]),
        ]
        var editText = "  VoiceLayer  "
        var removedTerms: [String] = []
        var addedTerms: [String] = []
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.renameTerm(
            "VoiceLayer",
            editText: &editText,
            localEntries: &localEntries,
            onAddPromptTerm: { addedTerms.append($0) },
            onRemovePromptTerm: { removedTerms.append($0) },
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertTrue(addedTerms.isEmpty)
        XCTAssertTrue(removedTerms.isEmpty)
        XCTAssertTrue(addedAliases.isEmpty)
        XCTAssertEqual(localEntries, [STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"])])
        XCTAssertEqual(editText, "")
    }

    func testRenameTermCaseOnlyDoesNotRemoveEntry() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"]),
        ]
        var editText = "voicelayer"
        var removedTerms: [String] = []
        var addedTerms: [String] = []

        SettingsDictionaryMutations.renameTerm(
            "VoiceLayer",
            editText: &editText,
            localEntries: &localEntries,
            onAddPromptTerm: { addedTerms.append($0) },
            onRemovePromptTerm: { removedTerms.append($0) },
            onAddVocabularyAlias: { _, _ in }
        )

        XCTAssertTrue(addedTerms.isEmpty)
        XCTAssertTrue(removedTerms.isEmpty)
        XCTAssertEqual(localEntries, [STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"])])
        XCTAssertEqual(editText, "")
    }

    func testRenameTermToExistingCanonicalMergesVariants() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair", "voice layer"]),
            STTDictionaryEntry(canonical: "VoiceBar", variants: ["voice bar"]),
        ]
        var editText = "VoiceBar"
        var removedTerms: [String] = []
        var addedTerms: [String] = []
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.renameTerm(
            "VoiceLayer",
            editText: &editText,
            localEntries: &localEntries,
            onAddPromptTerm: { addedTerms.append($0) },
            onRemovePromptTerm: { removedTerms.append($0) },
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertTrue(addedTerms.isEmpty)
        XCTAssertEqual(removedTerms, ["VoiceLayer"])
        XCTAssertEqual(addedAliases.map(\.correct), ["VoiceBar", "VoiceBar"])
        XCTAssertEqual(addedAliases.map(\.wrong), ["voice lair", "voice layer"])
        XCTAssertEqual(
            localEntries,
            [STTDictionaryEntry(canonical: "VoiceBar", variants: ["voice bar", "voice lair", "voice layer"])]
        )
        XCTAssertEqual(editText, "")
    }

    func testDictionaryReconcilesIdleLocalEntriesFromVocabularySnapshot() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(
            source.contains("SettingsVocabularyRevisionObserver("),
            "Dictionary cards should observe later daemon vocabulary revisions"
        )
        XCTAssertTrue(
            source.contains("onRefresh: { loadDictionaryPreview() }"),
            "A revision change should project the new snapshot into local dictionary cards"
        )
        XCTAssertTrue(
            source
                .contains(
                    "guard dictionaryReloadGate.loadFinished(duringEdit: hasPendingDictionaryEdit) else { return }"
                ),
            "Snapshot reconciliation must not clobber an open edit (it is deferred until the edit ends)"
        )
    }

    /// U3 spec: Delete hides the term at once, but the daemon removal waits for the 4 s Undo window to close.
    func testDeleteHidesTermAndCommitsOnlyAfterTheUndoWindow() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"]),
        ]
        var pending: DictionaryPendingDeletion?
        var removedTerms: [String] = []
        let start = Date(timeIntervalSinceReferenceDate: 1_000)

        DictionaryDeletion.begin("VoiceLayer", localEntries: &localEntries, pending: &pending, now: start,
                                 commit: { removedTerms.append($0.canonical) })

        XCTAssertEqual(localEntries, [])
        XCTAssertEqual(pending?.deadline, start.addingTimeInterval(4))
        XCTAssertTrue(removedTerms.isEmpty, "nothing reaches the daemon inside the Undo window")

        XCTAssertFalse(DictionaryDeletion.commitIfExpired(now: start.addingTimeInterval(3.9), pending: &pending,
                                                          commit: { removedTerms.append($0.canonical) }))
        XCTAssertTrue(DictionaryDeletion.commitIfExpired(now: start.addingTimeInterval(4), pending: &pending,
                                                         commit: { removedTerms.append($0.canonical) }))
        XCTAssertNil(pending)
        XCTAssertEqual(removedTerms, ["VoiceLayer"])
        XCTAssertEqual(localEntries, [])
    }

    func testAddVariantUpdatesLocalEntryImmediately() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair"]),
        ]
        var variantText = " voice later "
        var addingVariantFor: String? = "VoiceLayer"
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.addVariant(
            canonical: "VoiceLayer",
            variantText: &variantText,
            addingVariantFor: &addingVariantFor,
            localEntries: &localEntries,
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertEqual(addedAliases.map(\.correct), ["VoiceLayer"])
        XCTAssertEqual(addedAliases.map(\.wrong), ["voice later"])
        XCTAssertEqual(
            localEntries,
            [STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair", "voice later"])]
        )
        XCTAssertEqual(variantText, "")
        XCTAssertNil(addingVariantFor)
    }

    /// Fold 3 review M1: "swiftui" + "swift you eye" against an existing "SwiftUI" used to add nothing, leave
    /// addingVariantFor set to a canonical no row has, and jam every later dictionary reload.
    func testAddVariantWithCaseDifferentCanonicalLandsOnTheExistingTerm() {
        var localEntries = [STTDictionaryEntry(canonical: "SwiftUI", variants: [])]
        var variantText = "swift you eye"
        var addingVariantFor: String? = "swiftui"
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.addVariant(
            canonical: "swiftui",
            variantText: &variantText,
            addingVariantFor: &addingVariantFor,
            localEntries: &localEntries,
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertEqual(addedAliases.map(\.correct), ["SwiftUI"], "the alias goes to the existing spelling")
        XCTAssertEqual(addedAliases.map(\.wrong), ["swift you eye"])
        XCTAssertEqual(localEntries, [STTDictionaryEntry(canonical: "SwiftUI", variants: ["swift you eye"])])
        XCTAssertEqual(variantText, "")
        XCTAssertNil(addingVariantFor, "no pending edit may be left behind")
    }

    /// Fold 3 review M2: until the first async load lands, the Dictionary must not claim "No terms yet" or "(0)".
    func testDictionaryShowsLoadingNotEmptyBeforeTheFirstLoad() {
        XCTAssertEqual(
            SettingsView.dictionaryPlaceholder(loaded: false, personalIsEmpty: true, searching: false), .loading
        )
        XCTAssertEqual(
            SettingsView.dictionaryPlaceholder(loaded: true, personalIsEmpty: true, searching: false),
            .empty
        )
        XCTAssertNil(SettingsView.dictionaryPlaceholder(loaded: true, personalIsEmpty: false, searching: false))
        XCTAssertNil(SettingsView.dictionaryPlaceholder(loaded: true, personalIsEmpty: true, searching: true))
        XCTAssertEqual(SettingsView.dictionarySectionTitle("Your terms", count: 0, loaded: false), "Your terms")
        XCTAssertEqual(SettingsView.dictionarySectionTitle("Your terms", count: 296, loaded: true), "Your terms (296)")
    }

    /// Fold 3 review N1: while a search is active the header counts matches, so "1 of 3", never a bare "(3)".
    func testDictionarySectionTitleCountsMatchesWhileSearching() {
        XCTAssertEqual(
            SettingsView.dictionarySectionTitle("Your terms", count: 3, matches: 1, loaded: true), "Your terms (1 of 3)"
        )
        XCTAssertEqual(
            SettingsView.dictionarySectionTitle("Your terms", count: 3, matches: nil, loaded: true), "Your terms (3)"
        )
    }

    /// Fold 3 review A2/A3/N2/N4: the Included toggle announces its state, Esc cancels the inline editor, the
    /// chevron has a fixed width so the row does not shift, and the header rhythm matches the other tabs.
    func testDictionaryAccessibilityAndRhythmPins() throws {
        let source = try settingsViewSource()
        // The header is the shared Settings drawer, which announces Expanded/Collapsed (SETUI1).
        XCTAssertTrue(source.contains("includedHeader.title, isExpanded: $includedTermsExpanded,"))
        // Esc closes the Add/Edit sheet (its Cancel is the cancel action); there is no inline editor any more.
        let sheet = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/DictionaryAddSheetView.swift"))
        XCTAssertTrue(sheet.contains(".keyboardShortcut(.cancelAction)"))
        // The chevron keeps a fixed column even with nothing to open, so the row does not shift (shared drawer).
        XCTAssertTrue(source.contains("isEnabled: includedHeader.showsChevron, hint: \"Built-in terms are read-only\""))
        // U3b: the title block sits beside the header's Add term button now; its 3 pt rhythm is what is pinned.
        XCTAssertNotNil(source.range(of: #"VStack\(alignment: \.leading, spacing: 3\) \{\s*Text\("Dictionary"\)"#,
                                     options: .regularExpression))
    }

    /// Fold 3 review M3 + A1: the Add-term sheet reads as an editor (chrome on both fields) and names its
    /// fields for VoiceOver instead of reading placeholders.
    func testAddTermSheetFieldsHaveChromeAndAccessibilityLabels() throws {
        let sheetURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/DictionaryAddSheetView.swift")
        let sheet = try String(contentsOf: sheetURL)
        XCTAssertEqual(sheet.components(separatedBy: ".dictionaryFieldContainer()").count - 1, 2)
        XCTAssertTrue(sheet.contains(".accessibilityLabel(\"Correct spelling\")"))
        XCTAssertTrue(sheet.contains(".accessibilityLabel(\"Misheard as\")"))
        XCTAssertTrue(sheet.contains(".help(\"Swap correct and misheard\")"))
        XCTAssertFalse(sheet.contains("transcribed text"))
    }

    func testAddVariantWithDifferentSurfaceIsKeptDespiteSameAliasKey() {
        var localEntries = [
            STTDictionaryEntry(canonical: "La La", variants: ["la law"]),
        ]
        var variantText = " lala "
        var addingVariantFor: String? = "La La"
        var addedAliases: [(correct: String, wrong: String)] = []

        SettingsDictionaryMutations.addVariant(
            canonical: "La La",
            variantText: &variantText,
            addingVariantFor: &addingVariantFor,
            localEntries: &localEntries,
            onAddVocabularyAlias: { correct, wrong in addedAliases.append((correct, wrong)) }
        )

        XCTAssertEqual(addedAliases.map(\.wrong), ["lala"])
        XCTAssertEqual(localEntries, [STTDictionaryEntry(canonical: "La La", variants: ["la law", "lala"])])
        XCTAssertEqual(variantText, "")
        XCTAssertNil(addingVariantFor)
    }

    func testRemoveVariantUpdatesLocalEntryImmediately() {
        var localEntries = [
            STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice lair", "voice layer"]),
        ]
        var removedAliases: [STTVocabularyAliasPreview] = []

        SettingsDictionaryMutations.removeVariant(
            canonical: "VoiceLayer",
            variant: "voice lair",
            localEntries: &localEntries,
            onRemoveVocabularyAlias: { removedAliases.append($0) }
        )

        XCTAssertEqual(removedAliases, [STTVocabularyAliasPreview(from: "voice lair", to: "VoiceLayer")])
        XCTAssertEqual(localEntries, [STTDictionaryEntry(canonical: "VoiceLayer", variants: ["voice layer"])])
    }

    // MARK: - Gesture copy tells the truth (HotkeyManager wiring)

    func testGestureCopyMatchesActualHandlerBehavior() {
        XCTAssertTrue(
            VoiceBarHotkeyContract.doubleTapDescription.localizedCaseInsensitiveContains("lock"),
            "double-tap locks the active recording (GestureStateMachine.onDoubleTap); copy said 'Not assigned'"
        )
        XCTAssertTrue(
            VoiceBarHotkeyContract.singleTapDescription.localizedCaseInsensitiveContains("stop"),
            "single tap stops active recording/speech (CommandRouter.handleHotkeySingleTap); copy said 'No action'"
        )
    }

    // MARK: - Hotkey chain display

    func testShortcutChainLabelReflectsRemapDetection() {
        XCTAssertEqual(
            VoiceBarHotkeyContract.shortcutChainLabel(remapDetected: true),
            "F5  ·  🎤 → F18"
        )
        XCTAssertEqual(
            VoiceBarHotkeyContract.shortcutChainLabel(remapDetected: false),
            "F5"
        )
    }

    func testShortcutCheckReportsObservedStatusWithoutChangingSettings() throws {
        XCTAssertEqual(
            SettingsShortcutCheck.message(
                hotkeyEnabled: true, missingPermissions: [], relayReady: true,
                relaySummary: "Relay ready", observedPress: true
            ),
            "Shortcut ready: F5 listener and relay are active."
        )
        XCTAssertTrue(SettingsShortcutCheck.message(
            hotkeyEnabled: false, missingPermissions: [.inputMonitoring], relayReady: false,
            relaySummary: "Relay needs attention"
        ).contains("Relay needs attention"))
        let source = try settingsViewSource()
        // U3a (R2): Check is the F5 key step's fix in General › Setup.
        let perform = try XCTUnwrap(source.functionBody(named: "perform(_ fix: SettingsSetupFix)"))
        let checkCase = try XCTUnwrap(perform.range(of: "case .checkF5:"))
        let nextCase = try XCTUnwrap(perform[checkCase.upperBound...].range(of: "case .restartF5Listener:"))
        let check = perform[checkCase.upperBound..<nextCase.lowerBound]
        let start = try XCTUnwrap(check.range(of: "shortcutCheck.start(for: generation)"))
        let invoke = try XCTUnwrap(check.range(of: "onCheckShortcut {"))
        XCTAssertLessThan(start.lowerBound, invoke.lowerBound)
        let bindingGuard = try XCTUnwrap(check.range(of: "guard hotkeyBindings?.isApplying != true else { return }"))
        XCTAssertLessThan(bindingGuard.lowerBound, start.lowerBound)
    }

    @MainActor
    func testWindowCheckStateAcrossDictionaryAndNotchKeyEdits() throws {
        let bindings = HotkeyBindingsModel(bindings: .defaults, apply: { _, done in done(nil) })
        for completedBeforeLeaving in [false, true] {
            var window = SettingsShortcutCheckState()
            let before = bindings.keyGeneration
            window.start(for: before)
            if completedBeforeLeaving {
                window.finish("Old result", for: before, current: before)
                XCTAssertEqual(window.feedback(for: before)?.message, "Old result")
            } else {
                XCTAssertTrue(window.isRunning(for: before))
            }

            // The Settings window remains alive on Dictionary while the notch edits its shared model.
            bindings.update { $0.key = $0.key == .f5 ? .f6 : .f5 }
            let returned = bindings.keyGeneration
            XCTAssertFalse(window.isRunning(for: returned))
            XCTAssertNil(window.feedback(for: returned))
            window.start(for: returned)
            window.finish("Late old result", for: before, current: returned)
            XCTAssertTrue(window.isRunning(for: returned))
            XCTAssertNil(window.feedback(for: returned))
            window.finish("Current result", for: returned, current: returned)
            XCTAssertEqual(window.feedback(for: returned)?.message, "Current result")
        }

        let source = try settingsViewSource()
        XCTAssertTrue(source.contains("shortcutCheck.isRunning(for: shortcutCheckGeneration)"))
        XCTAssertTrue(source.contains("shortcutCheck.feedback(for: shortcutCheckGeneration)"))
    }

    @MainActor
    func testConfirmingKeyClearsPendingShortcutCheckFeedback() {
        let bindings = HotkeyBindingsModel(bindings: .defaults, apply: { _, done in done(nil) })
        bindings.update { $0.key = .f6 }
        let pending = bindings.keyGeneration
        let waiting = SettingsShortcutCheck.waitingMessage(key: "F6")
        var completed = SettingsShortcutCheckState()
        var inFlight = SettingsShortcutCheckState()
        completed.start(for: pending)
        completed.finish(waiting, for: pending, current: pending)
        inFlight.start(for: pending)
        XCTAssertEqual(completed.feedback(for: pending)?.message, waiting)

        bindings.observe(.f6)
        let confirmed = bindings.keyGeneration
        inFlight.finish(waiting, for: pending, current: confirmed)
        XCTAssertNil(completed.feedback(for: confirmed))
        XCTAssertNil(inFlight.feedback(for: confirmed))

        bindings.observe(.f6)
        XCTAssertEqual(bindings.keyGeneration, confirmed)
    }

    @MainActor
    func testListenerReplacementInvalidatesShortcutFeedbackOnMouseOnlyRebind() {
        let bindings = HotkeyBindingsModel(bindings: .init(key: .f6), apply: { _, done in done(nil) })
        bindings.observe(.f6)
        let previous = bindings.keyGeneration
        var completed = SettingsShortcutCheckState()
        var pending = SettingsShortcutCheckState()
        completed.start(for: previous)
        completed.finish("Shortcut ready: F6 listener is active.", for: previous, current: previous)
        pending.start(for: previous)

        bindings.update { $0.back = .dictation }
        bindings.clearObservation()
        let replacement = bindings.keyGeneration
        pending.finish("Old listener is ready", for: previous, current: replacement)

        XCTAssertEqual(bindings.confirmedKey, .f6)
        XCTAssertNil(bindings.observedKey)
        XCTAssertNil(completed.feedback(for: replacement))
        XCTAssertNil(pending.feedback(for: replacement))
        XCTAssertFalse(pending.isRunning(for: replacement))
    }

    /// Fold 2 review S2: the visible-first fix goes through the same reorder path as the arrows.
    func testHiddenNextMicrophoneOffersVisibleFirstThroughTheReorderPath() throws {
        let source = try settingsViewSource()
        XCTAssertTrue(source.contains("if let visibleFirst = microphoneSnapshot.visibleFirstUIDs {"))
        XCTAssertTrue(source.contains("onReorderPriority(visibleFirst)"))
    }

    func testTranscriptionNoLongerLoadsHistoricalProvenanceOrWritesEffort() throws {
        let source = try settingsViewSource()
        XCTAssertFalse(source.contains("lastDictationProvenanceLabel"))
        XCTAssertFalse(source.contains("selectedPerformanceEffort"))
        XCTAssertFalse(source.contains("onSelectEffort: onSelectPerformanceEffort"))
    }

    /// Bugbot PR #261: the apply script remaps ONLY the dictation key; physical
    /// F5 reaches the event tap directly (keycode 96). The copy must not claim
    /// F5 itself is remapped.
    func testRemapExplanationDoesNotClaimF5IsRemapped() {
        XCTAssertTrue(
            VoiceBarHotkeyContract.remapExplanation.contains("com.voicelayer.f5-to-f18-hidutil")
        )
        XCTAssertTrue(
            VoiceBarHotkeyContract.remapExplanation.contains("listens for F5 directly")
        )
        XCTAssertFalse(
            VoiceBarHotkeyContract.remapExplanation.contains("F5 and the dictation key")
        )
    }

    // MARK: - Helpers

    private func settingsViewSource() throws -> String {
        let settingsURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBarUI")
            .appendingPathComponent("SettingsView.swift")
        return try String(contentsOf: settingsURL)
    }
}

@MainActor
@Observable
private final class VocabularyRevisionModel {
    var revision: UInt64 = 0
}

@MainActor
private struct VocabularyRevisionHarness: View {
    let model: VocabularyRevisionModel
    let onRefresh: () -> Void

    var body: some View {
        Color.clear.modifier(
            SettingsVocabularyRevisionObserver(
                revision: model.revision,
                onRefresh: onRefresh
            )
        )
    }
}

private extension String {
    func functionBody(named functionName: String) -> String? {
        guard let start = range(of: "private func \(functionName)") else { return nil }
        let suffix = self[start.lowerBound...]
        guard let nextFunction = suffix.dropFirst().range(of: "\n    private func ") else {
            return String(suffix)
        }
        return String(suffix[..<nextFunction.lowerBound])
    }
}
