@testable import VoiceBarUI
import XCTest

final class SettingsViewContractTests: XCTestCase {
    func testModelsStatusIsRequiredAndUsesTheProductionModelsView() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("modelsStatus: @escaping () -> ModelsSettingsState,"))
        XCTAssertFalse(source.contains("modelsStatus: @escaping () -> ModelsSettingsState ="))
        XCTAssertTrue(source.contains("ModelsSettingsView("))
        XCTAssertTrue(source.contains("state: modelsStatus()"))
        XCTAssertFalse(source.contains("selectedPerformanceEffort"))
        XCTAssertFalse(source.contains("onSelectEffort: onSelectPerformanceEffort"))
        XCTAssertTrue(source.contains("onRefreshModelsStatus()"))
        XCTAssertFalse(source.contains("Model information unavailable"))
    }

    func testVocabularyRevisionIsAnExplicitInitializerContract() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("vocabularyRevision: @escaping () -> UInt64,"))
        XCTAssertFalse(source.contains("vocabularyRevision: @escaping () -> UInt64 = { 0 }"))
    }

    @MainActor
    func testReturningToRecordingSupersedesADeferredOlderLoad() async {
        var fence = SettingsHistoryLoadFence()
        let recordingA = fence.begin()
        let deferredA = Task {
            try? await Task.sleep(for: .milliseconds(40))
            return "recording A"
        }

        // Recording A -> Ask -> archive changes -> Recording B.
        let recordingB = fence.begin()
        var applied: [String] = []
        if fence.accepts(recordingB) {
            applied.append("recording B")
        }

        let oldPage = await deferredA.value
        if fence.accepts(recordingA) {
            applied.append(oldPage)
        }

        XCTAssertEqual(applied, ["recording B"])
    }

    func testSettingsSourceDoesNotExposeStandalonePositionLock() throws {
        let source = try settingsViewSource()

        XCTAssertFalse(source.contains("Lock position"))
        XCTAssertFalse(source.contains("isPositionLocked"))
        XCTAssertFalse(source.contains("onSetPositionLocked"))
    }

    func testDictionaryTabUsesCanonicalCardSurface() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("dictionaryEntryCard"))
        XCTAssertTrue(source.contains("variantSummary"))
        XCTAssertFalse(source.contains("Section(\"Find\")"))
        XCTAssertFalse(source.contains("Section(\"Prompt Terms\")"))
    }

    /// U3 spec (Dictionary), lane S PR 3: the search and "Add term" share one toolbar row, both above the term rows.
    func testDictionaryHeaderAddThenSearchAppearBeforeCanonicalCards() throws {
        let source = try settingsViewSource()
        let tab = try XCTUnwrap(source.components(separatedBy: "private var dictionaryTab: some View {")
            .dropFirst().first?.components(separatedBy: "private func includedTermsHeaderLabel(").first)
        let addRange = try XCTUnwrap(tab.range(of: "NotchDrawerButton(title: \"Add term\""))
        let searchRange = try XCTUnwrap(tab.range(of: "searchRow"))
        let cardRange = try XCTUnwrap(tab.range(of: "dictionaryEntryCard"))

        XCTAssertLessThan(searchRange.lowerBound, addRange.lowerBound, "search first, Add term beside it")
        XCTAssertLessThan(addRange.lowerBound, cardRange.lowerBound)
    }

    func testSettingsDoesNotExposePositionControls() throws {
        let source = try settingsViewSource()

        XCTAssertFalse(source.contains("Toggle(\"Anchor\""))
        XCTAssertFalse(source.contains("Picker(\"Position\""))
        XCTAssertFalse(source.contains("Picker(\"Anchor\""))
    }

    /// History · Narration · Dictionary · Transcription · General.
    func testSettingsUsesFiveDestinationOrder() {
        XCTAssertEqual(
            SettingsTab.allCases,
            [.history, .speech, .dictionary, .transcription, .general]
        )
        XCTAssertEqual(SettingsTab.allCases.map(\.title), [
            "History", "Narration", "Dictionary", "Transcription", "General",
        ])
    }

    func testTranscriptionLabelsAndSymbol() throws {
        XCTAssertEqual(SettingsTab.transcription.systemImage, "waveform")
        XCTAssertTrue(try settingsViewSource().contains("settingsPage(title: \"Transcription\")"))
        let modelSource = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/VoiceBarUI/ModelsSettingsView.swift"), encoding: .utf8)
        XCTAssertTrue(modelSource.contains("RecognizerPickerView("))
        XCTAssertFalse(modelSource.contains("LabeledContent(\"Speech model\")"))
    }

    /// `speech`, `dictation` and `models` stay permanent aliases of the renamed tabs; the new titles route too.
    func testNarrationTitlesAndURLRouting() throws {
        XCTAssertEqual(SettingsTab.speech.title, "Narration")
        XCTAssertEqual(SettingsHistoryScope.speech.title, "Narration")
        XCTAssertTrue(try settingsViewSource().contains("settingsPage(title: SettingsTab.speech.title)"))
        XCTAssertEqual(SettingsTab(urlComponent: "SpEeCh"), .speech)
        XCTAssertEqual(SettingsTab(urlComponent: "narration"), .speech)
        XCTAssertEqual(SettingsTab(urlComponent: "NARRATION"), .speech)
        XCTAssertEqual(SettingsTab(urlComponent: "HiStOrY"), .history)
        XCTAssertNil(SettingsTab.urlAliases["history"], "History routes by its canonical title")
        XCTAssertEqual(SettingsTab.urlAliases["dictation"], .history)
        XCTAssertEqual(SettingsTab(urlComponent: "Dictation"), .history)
        XCTAssertEqual(SettingsTab(urlComponent: "models"), .transcription)
        XCTAssertEqual(SettingsTab(urlComponent: "transcription"), .transcription)
        XCTAssertEqual(SettingsTab(urlComponent: "general"), .general)
        XCTAssertEqual(SettingsTab(urlComponent: "dictionary"), .dictionary)
        XCTAssertNil(SettingsTab(urlComponent: "speak"))
    }

    func testDictionarySourceLabelsStayTypedAndPlainLanguage() {
        XCTAssertEqual(SettingsDictionarySource.user.title, "Your terms")
        XCTAssertEqual(SettingsDictionarySource.included.title, "Included terms")
        XCTAssertEqual(SettingsDictionarySource.unknown.title, "Terms")
    }

    func testSettingsKeepsMicrophonePriorityWithoutEffortPicker() throws {
        let source = try settingsViewSource()

        XCTAssertFalse(source.contains("case .audio:"))
        XCTAssertFalse(source.contains("private var audioTab"))
        XCTAssertTrue(source.contains("microphonePrioritySection"))
        XCTAssertTrue(source.contains("ModelsSettingsView("))
    }

    func testSettingsIncludesFullHistoryTabWithEntryActions() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("case history"))
        XCTAssertTrue(source.contains("title: SettingsTab.history.title"))
        XCTAssertTrue(source.contains("historyTab"))
        XCTAssertTrue(source.contains("historyGroups"))
        XCTAssertTrue(source.contains("SettingsArchiveIndex.shared.dictationPage"))
        XCTAssertTrue(source.contains("onCopyHistoryTranscript"))
        XCTAssertTrue(source.contains("onPasteHistoryTranscript"))
        XCTAssertTrue(source.contains("onRetranscribeHistoryEntry"))
        XCTAssertTrue(source.contains("ScrollViewReader"))
        XCTAssertTrue(source.contains("latestHistoryAnchorID"))
        XCTAssertTrue(source.contains("historyMediaPartActions"))
        XCTAssertTrue(source.contains("voiceBarHistoryArchiveDidChange"))
    }

    func testSettingsHistoryLoadsPagedDataOffMainThreadWithLatestAtTop() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("historyPage"))
        XCTAssertTrue(source.contains("SettingsArchiveIndex.shared.dictationPage"))
        XCTAssertTrue(source.contains("isHistoryLoading"))
        XCTAssertTrue(source.contains("historyLoadedEntryLimit"))
        XCTAssertTrue(source.contains("loadOlderHistory"))
        XCTAssertTrue(source.contains("Task.detached"))
        XCTAssertTrue(source.contains("scrollTo(latestHistoryAnchorID, anchor: .top)"))
        XCTAssertFalse(source
            .contains(
                "_historyDayGroups = State(initialValue: Self.chronologicallySortedHistoryGroups(historyGroups()))"
            ))
        XCTAssertFalse(source.contains("latestHistoryAnchorID, anchor: .bottom"))
    }

    func testVoiceStateUsesSingleHistoryRetranscriptionRequest() throws {
        let source = try voiceStateSource()

        XCTAssertTrue(source.contains("HistoryRetranscriptionRequest"))
        XCTAssertTrue(source.contains("historyRetranscriptionRequest"))
        XCTAssertFalse(source.contains("pendingHistoryRetranscriptionPath"))
        XCTAssertFalse(source.contains("pendingHistoryRetranscriptionIntentID"))
        XCTAssertFalse(source.contains("pendingHistoryRetranscriptionIntentPath"))
        XCTAssertFalse(source.contains("historyRetranscriptionPasteSuppressionPaths"))
    }

    func testHistoryRowsUseOnlyTheSpinningButtonForInFlightFeedback() throws {
        let settingsSource = try settingsViewSource()
        let barSource = try barViewSource()
        let appSource = try voiceBarAppSource()

        XCTAssertTrue(settingsSource.contains("isHistoryRetranscribing"))
        XCTAssertFalse(settingsSource.contains("Text(\"Re-transcribing...\")"))
        XCTAssertFalse(settingsSource.contains(".opacity(isRetranscribing ?"))
        XCTAssertTrue(settingsSource.contains("isRetranscribing: isRetranscribing,"))
        XCTAssertTrue(settingsSource.contains("isSpinning: isRetranscribing"))
        // QA 2.2.25 C7/C8/C9: the icon turns off the clock; an implicit repeatForever animation only started on a
        // state flip and then animated every later layout move.
        XCTAssertTrue(settingsSource.contains("HistorySpinningSymbol(systemName: systemImage)"))
        XCTAssertFalse(settingsSource.contains(".repeatForever("))
        XCTAssertTrue(settingsSource.contains("isRetranscribing ? \"Re-transcribing stored audio\""))
        XCTAssertTrue(barSource.contains("activeHistoryRetranscriptionPath"))
        // Spec §4: the notch History panel (its own file) says so while a row re-transcribes.
        let panelSource = try String(
            contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().appendingPathComponent("Sources/VoiceBarUI/NotchHistoryPanel.swift"),
            encoding: .utf8
        )
        XCTAssertTrue(panelSource.contains("HistoryRetranscribingBadge("))
        XCTAssertEqual(HistoryRetranscribingBadge<ProcessingSpinner>.title, "Re-transcribing…")
        XCTAssertTrue(appSource.contains("voiceState.activeHistoryRetranscriptionPath == recordingPath"))
        XCTAssertTrue(settingsSource.contains("isTranscribingActive: () -> Bool"))
        XCTAssertTrue(appSource.contains("isTranscribingActive: { [weak self] in"))
        XCTAssertTrue(appSource.contains("self?.voiceState.mode == .transcribing"))
    }

    func testHistoryTabExposesRecordingAndAskScopesWithRecordingFirst() {
        XCTAssertEqual(SettingsHistoryScope.allCases, [.recording, .ask, .speech])
        XCTAssertEqual(SettingsHistoryScope.allCases.first, .recording)
        XCTAssertEqual(SettingsHistoryScope.recording.title, "Dictations")
        XCTAssertEqual(SettingsHistoryScope.ask.title, "Ask")
        XCTAssertEqual(SettingsHistoryScope.speech.title, "Narration")
    }

    func testHistoryTabRendersASegmentedScopePickerDefaultingToRecording() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("historyScopePicker"))
        XCTAssertTrue(source.contains("SettingsHistoryScopePicker(selection: $selectedHistoryScope)"))
        let picker = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/VoiceBarUI/SettingsHistoryScopePicker.swift"))
        XCTAssertTrue(picker.contains("Picker(\"History scope\""))
        XCTAssertTrue(picker.contains(".pickerStyle(.segmented)"))
        XCTAssertTrue(source.contains("initialHistoryScope: SettingsHistoryScope = .recording"))
        XCTAssertTrue(source.contains("case .recording:"))
        XCTAssertTrue(source.contains("case .ask:"))
    }

    func testAskScopeRendersBothSidesOfTheExchangeWithPlayableAudio() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("SettingsHistoryRowModel.ask(entry)"))
        XCTAssertTrue(source.contains("historyEntryRow"))
        XCTAssertTrue(source.contains("historyMediaPartRow"))
        XCTAssertTrue(source.contains("historyPlayback.toggle"))
        XCTAssertTrue(source.contains("historyPlayback.isPlaying"))
        XCTAssertTrue(source.contains("onRevealHistoryFile(audioPath)"))
    }

    func testAskKeepsPinnedDayCardsWhileRecordingUsesListAndDetail() throws {
        let source = try settingsViewSource()

        XCTAssertEqual(
            source.components(separatedBy: "pinnedViews: [.sectionHeaders]").count - 1,
            2
        )
        XCTAssertTrue(source.contains("recordingHistoryListRow(entry)"))
        XCTAssertTrue(source.contains("recordingHistoryDetail(displayedEntry)"))
        XCTAssertTrue(source.contains("private func historyDaySection"))
        XCTAssertTrue(source.contains("private func historyDayHeader"))
        XCTAssertTrue(source.contains("private func historyEntryRow"))
        XCTAssertTrue(source.contains("private func historyMediaPartRow"))
        XCTAssertFalse(source.contains("askHistoryDaySection"))
        XCTAssertFalse(source.contains("askEntryRow"))
        XCTAssertFalse(source.contains("askSideRow"))
        XCTAssertFalse(source.contains("historyEntryActions"))
    }

    func testSharedHistoryPresentationPreservesOrderedPartsAndCapabilities() {
        let recordingURL = URL(fileURLWithPath: "/tmp/recording/audio.wav")
        let recording = SettingsHistoryEntry(
            id: recordingURL.path,
            dayKey: "2026-08-21",
            recordingID: "recording",
            createdAt: Date(timeIntervalSince1970: 0),
            transcript: "Recorded words",
            audioPath: recordingURL
        )
        let recordingRow = SettingsHistoryRowModel.recording(recording)

        XCTAssertEqual(recordingRow.parts.map(\.role), [.recording])
        XCTAssertNil(recordingRow.parts[0].label)
        XCTAssertEqual(
            recordingRow.parts[0].actions,
            [.play, .copy, .paste, .retranscribe, .finder]
        )

        let ask = SettingsAskHistoryEntry(
            id: "/tmp/ask",
            dayKey: "2026-08-21",
            askID: "ask",
            createdAt: Date(timeIntervalSince1970: 0),
            questionText: "Question",
            questionAudioPath: URL(fileURLWithPath: "/tmp/ask/agent-audio.mp3"),
            responseTranscript: "Response",
            responseAudioPath: URL(fileURLWithPath: "/tmp/ask/audio.wav")
        )
        let askRow = SettingsHistoryRowModel.ask(ask)

        XCTAssertEqual(askRow.parts.map(\.role), [.question, .response])
        XCTAssertEqual(askRow.parts.map(\.label), ["Question", "Response"])
        XCTAssertFalse(askRow.parts[0].isPlaceholder)
        XCTAssertEqual(askRow.parts[0].actions, [.play])
        XCTAssertEqual(askRow.parts[1].actions, [.play, .copy, .paste, .finder])
    }

    func testSharedHistoryCapabilitiesDisableActionsFromTheActualPart() {
        let retainedResponseURL = URL(fileURLWithPath: "/tmp/ask-missing/audio.wav")
        let ask = SettingsAskHistoryEntry(
            id: "/tmp/ask-missing",
            dayKey: "2026-08-21",
            askID: "ask-missing",
            createdAt: Date(timeIntervalSince1970: 0),
            questionText: "Question without audio",
            questionAudioPath: nil,
            responseTranscript: "",
            responseAudioPath: retainedResponseURL
        )
        let parts = SettingsHistoryRowModel.ask(ask).parts

        XCTAssertFalse(parts[0].isPlaceholder)
        XCTAssertTrue(parts[1].isPlaceholder)
        XCTAssertFalse(parts[0].isEnabled(.play))
        XCTAssertFalse(parts[0].actions.contains(.copy))
        XCTAssertFalse(parts[0].actions.contains(.finder))
        XCTAssertTrue(parts[1].isEnabled(.play))
        XCTAssertFalse(parts[1].isEnabled(.copy))
        XCTAssertFalse(parts[1].isEnabled(.paste))
        XCTAssertTrue(parts[1].isEnabled(.finder))
        XCTAssertEqual(parts[1].audioPath, retainedResponseURL)
    }

    func testHistoryActionEnablementMatchesIndependentRetranscribingRecordingAndTranscribingStates() {
        let part = SettingsHistoryMediaPart(
            role: .recording,
            displayText: "Stored transcript",
            isPlaceholder: false,
            actionableText: "Stored transcript",
            audioPath: URL(fileURLWithPath: "/tmp/recording/audio.wav"),
            durationLabel: nil,
            transcribedDurationLabel: nil
        )
        let cases: [(
            retranscribing: Bool,
            recording: Bool,
            transcribing: Bool,
            enabled: Set<SettingsHistoryAction>
        )] = [
            (false, false, false, [.play, .copy, .paste, .retranscribe, .finder]),
            (true, false, false, [.play, .finder]),
            (false, true, false, [.copy, .paste, .finder]),
            (false, false, true, [.copy, .paste, .finder]),
            (true, true, true, [.finder]),
        ]

        for testCase in cases {
            let enablement = SettingsHistoryActionEnablement(
                isRetranscribing: testCase.retranscribing,
                isRecording: testCase.recording,
                isTranscribing: testCase.transcribing
            )
            let enabled = Set(part.actions.filter { enablement.isEnabled($0, for: part) })

            XCTAssertEqual(
                enabled,
                testCase.enabled,
                "Unexpected actions for retranscribing=\(testCase.retranscribing), recording=\(testCase.recording), transcribing=\(testCase.transcribing)"
            )
        }
    }

    func testHistoryActionEnablementAlwaysAndsWithPartCapabilities() {
        let unavailablePart = SettingsHistoryMediaPart(
            role: .recording,
            displayText: "No retained media",
            isPlaceholder: true,
            actionableText: nil,
            audioPath: nil,
            durationLabel: nil,
            transcribedDurationLabel: nil
        )

        for isRetranscribing in [false, true] {
            for isRecording in [false, true] {
                let enablement = SettingsHistoryActionEnablement(
                    isRetranscribing: isRetranscribing,
                    isRecording: isRecording,
                    isTranscribing: false
                )

                XCTAssertTrue(
                    unavailablePart.actions.allSatisfy {
                        !enablement.isEnabled($0, for: unavailablePart)
                    }
                )
            }
        }
    }

    func testHistoryActionsAreIconOnlyWithTooltipsAndAccessibleNames() throws {
        let source = try settingsViewSource()
        let actionsStart = try XCTUnwrap(source.range(of: "private func historyMediaPartActions"))
        let actionsEnd = try XCTUnwrap(source.range(of: "// MARK: - Dictionary Tab"))
        let actions = source[actionsStart.lowerBound ..< actionsEnd.lowerBound]

        XCTAssertTrue(actions.contains(".labelStyle(.iconOnly)"))
        XCTAssertTrue(actions.contains(".frame(width: 28, height: 28)"))
        // H1-d (UI pass #10): a blocked action's tooltip is its reason; otherwise the action's name.
        XCTAssertTrue(actions.contains(".help(reason ?? (isPlaying ? \"Stop\" : \"Play\"))"))
        XCTAssertTrue(actions.contains(".help(reason ?? \"Copy transcript\")"), "QA-03: the tooltip names what is copied")
        XCTAssertTrue(actions.contains(".help(reason ?? \"Paste\")"))
        XCTAssertTrue(actions.contains(".help(reason ?? \"Re-transcribe\")"))
        XCTAssertTrue(actions.contains(".help(reason ?? \"Open in Finder\")"))
        XCTAssertEqual(actions.components(separatedBy: ".accessibilityHint(reason ?? \"\")").count - 1, 5)

        for accessibleName in [
            "\\(isPlaying ? \"Stop\" : \"Play\") \\(part.accessibilityNoun)",
            "Copy transcript",
            "Paste transcript",
            "Open stored audio in Finder",
        ] {
            XCTAssertTrue(
                actions.contains(".accessibilityLabel(\"\(accessibleName)\")"),
                "Missing explicit accessible name: \(accessibleName)"
            )
        }
        XCTAssertTrue(actions.contains("isRetranscribing ? \"Re-transcribing stored audio\""))
        XCTAssertTrue(actions.contains(": \"Re-transcribe stored audio\""))
    }

    func testSharedHistoryUsesRecordingDurationRuleForAskResponse() {
        let ask = SettingsAskHistoryEntry(
            id: "/tmp/ask-duration",
            dayKey: "2026-08-21",
            askID: "ask-duration",
            createdAt: Date(timeIntervalSince1970: 0),
            questionText: "How long?",
            questionAudioPath: nil,
            responseTranscript: "Long enough",
            responseAudioPath: URL(fileURLWithPath: "/tmp/ask-duration/audio.wav"),
            responseDurationMs: 43400,
            responseTranscribedDurationMs: 40100
        )

        let response = SettingsHistoryRowModel.ask(ask).parts[1]

        XCTAssertEqual(response.durationLabel, "0:43")
        XCTAssertEqual(response.transcribedDurationLabel, "0:40")
    }

    func testSharedHistoryDurationDifferenceDoesNotOverflow() {
        let ask = SettingsAskHistoryEntry(
            id: "/tmp/ask-duration-overflow",
            dayKey: "2026-08-21",
            askID: "ask-duration-overflow",
            createdAt: Date(timeIntervalSince1970: 0),
            questionText: "How long?",
            questionAudioPath: nil,
            responseTranscript: "Long enough",
            responseAudioPath: URL(fileURLWithPath: "/tmp/ask-duration-overflow/audio.wav"),
            responseDurationMs: 2000,
            responseTranscribedDurationMs: .min
        )

        let response = SettingsHistoryRowModel.ask(ask).parts[1]

        XCTAssertEqual(response.durationLabel, "0:02")
        XCTAssertNil(response.transcribedDurationLabel)
    }

    func testAskScopeLoadsItsOwnPagedArchiveOffMainThread() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("askHistoryPage"))
        // R4/H1-a: through the shared History index (identical pages, decoded once).
        XCTAssertTrue(source.contains("SettingsArchiveIndex.shared.askPage"))
        XCTAssertTrue(source.contains("isAskHistoryLoading"))
        XCTAssertTrue(source.contains("askHistoryLoadedEntryLimit"))
        XCTAssertTrue(source.contains("loadOlderAskHistory"))
    }

    func testRecordingScopeStillReadsOnlyTheRecordingArchive() throws {
        let source = try settingsViewSource()
        let recordingLoad = try XCTUnwrap(source.range(of: "SettingsArchiveIndex.shared.dictationPage"))

        XCTAssertNotNil(recordingLoad)
        XCTAssertFalse(source.contains("SettingsHistoryArchive.loadAskPage"))
        XCTAssertFalse(source.contains("historyDayGroups = Self.newestFirstAskHistoryGroups"))
    }

    func testRecentTranscriptsDropdownNeverReadsTheAskArchive() throws {
        for file in ["PillContextMenuController.swift", "VoiceState.swift", "VoiceBarPresentation.swift"] {
            let source = try uiSource(named: file)
            XCTAssertFalse(
                source.contains("SettingsAskHistoryArchive"),
                "\(file) must not surface voice_ask exchanges in the recent-transcripts dropdown"
            )
            XCTAssertFalse(
                source.contains("SettingsAskHistoryEntry"),
                "\(file) must not surface voice_ask exchanges in the recent-transcripts dropdown"
            )
        }
    }

    func testCancellingHistoryLoadsAlsoClearsTheirLoadingFlags() throws {
        let source = try settingsViewSource()

        // A stranded `true` leaves the spinner up and "Load older" disabled for the session,
        // because a scope with entries reopens without reloading.
        XCTAssertTrue(source.contains("private func cancelHistoryLoads()"))
        XCTAssertTrue(source.contains("cancelHistoryLoads()"))
        XCTAssertFalse(source
            .contains(
                "historyRefreshTask?.cancel()\n            askHistoryRefreshTask?.cancel()\n            askPlayback.stop()"
            ))

        let helper = try XCTUnwrap(source.range(of: "private func cancelHistoryLoads() {"))
        let helperBody = source[helper.upperBound...].prefix(400)
        XCTAssertTrue(helperBody.contains("isHistoryLoading = false"))
        XCTAssertTrue(helperBody.contains("isAskHistoryLoading = false"))
    }

    func testSwitchingScopeReloadsTheScopeBeingShown() throws {
        let source = try settingsViewSource()
        let onChange = try XCTUnwrap(source.range(of: "onChange(of: selectedHistoryScope)"))
        let handler = source[onChange.upperBound...].prefix(900)

        // An unmounted scope misses voiceBarHistoryArchiveDidChange, so the first time it is shown in a History
        // visit it reloads (not only when empty). Lane E: once mounted it stays mounted and current, so only that
        // first showing reloads — HistoryScopeKeepAliveTests pins the behaviour.
        XCTAssertTrue(handler.contains("guard mountedHistoryScopes.insert(scope).inserted else { return }"))
        XCTAssertTrue(handler.contains("requestHistoryReload()"))
        XCTAssertTrue(handler.contains("requestAskHistoryReload()"))
        XCTAssertFalse(handler.contains("askHistoryDayGroups.isEmpty"))
        XCTAssertFalse(handler.contains("if !isHistoryLoading"))
        XCTAssertFalse(handler.contains("if !isAskHistoryLoading"))
    }

    func testGeneralTabProvidesVoiceBarHideAndUnhideAffordance() throws {
        let source = try settingsViewSource()

        XCTAssertTrue(source.contains("Section(\"VoiceBar\")"))
        XCTAssertTrue(source.contains("isVoiceBarHidden"))
        XCTAssertTrue(source.contains("onHideVoiceBar"))
        XCTAssertTrue(source.contains("onShowVoiceBar"))
        XCTAssertTrue(source.contains("Show VoiceBar"))
        XCTAssertTrue(source.contains("Hide for 1 hour"))
    }

    func testGeneralTabShowsPermissionsAndAdvancedF5Helper() throws {
        let source = try settingsViewSource()

        // U3a (R2): permissions and the F5 key are General › Setup steps.
        XCTAssertTrue(source.contains("permissionRowModels"))
        XCTAssertTrue(source.contains("Microphone"))
        XCTAssertTrue(source.contains("Privacy_Microphone"))
        XCTAssertTrue(source.contains("private var setupSection: some View"))
        // 2.3 U2's gear badge target now carries Setup (its first broken step); permission health shows the section
        // while a step needs attention or briefly after a repair.
        XCTAssertTrue(source.contains("Text(setup.header ?? \"Setup\")\n                    .id(SettingsFocus.permissions)"))
        XCTAssertTrue(source.contains("if !visibleSteps.isEmpty {"))
        XCTAssertTrue(source.contains("setup.visibleRestartLine(hotkeyListenerRestartLine)"))
        XCTAssertFalse(source.contains("All permissions granted"))
        XCTAssertTrue(source.contains("SettingsDisclosureRow(\"Advanced\", isExpanded:"))
        XCTAssertEqual(SettingsGeneralCopy.relayTitle, "F5 key helper")
        XCTAssertTrue(source.contains("SettingsRow(title: SettingsGeneralCopy.relayTitle"))
        XCTAssertFalse(source.contains("Relay (hidutil LaunchAgent)"))
        XCTAssertTrue(source.contains("runRelaySetup"))
        XCTAssertTrue(source.contains(".disabled(relaySetupRunning)"))
        XCTAssertFalse(source.contains("Section(\"Karabiner\")"))
    }

    func testDictionaryTextFieldsUseVisibleDictionaryFieldTreatment() throws {
        // Search in the tab, Correct and Misheard as in the one Add/Edit sheet (R4/D1).
        let source = try settingsViewSource() + uiSource(named: "DictionaryAddSheetView.swift")
        let visibleFieldCount = source.components(separatedBy: ".dictionaryTextField(placeholder:").count - 1

        XCTAssertGreaterThanOrEqual(visibleFieldCount, 3)
    }

    private func uiSource(named fileName: String) throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let url = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBarUI")
            .appendingPathComponent(fileName)
        return try String(contentsOf: url)
    }

    private func settingsViewSource() throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let settingsURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBarUI")
            .appendingPathComponent("SettingsView.swift")
        return try String(contentsOf: settingsURL)
    }

    private func voiceStateSource() throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let voiceStateURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBarUI")
            .appendingPathComponent("VoiceState.swift")
        return try String(contentsOf: voiceStateURL)
    }

    private func barViewSource() throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let barViewURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBarUI")
            .appendingPathComponent("BarView.swift")
        return try String(contentsOf: barViewURL)
    }

    private func voiceBarAppSource() throws -> String {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let appURL = repoRoot
            .appendingPathComponent("flow-bar")
            .appendingPathComponent("Sources")
            .appendingPathComponent("VoiceBar")
            .appendingPathComponent("VoiceBarApp.swift")
        return try String(contentsOf: appURL)
    }
}
