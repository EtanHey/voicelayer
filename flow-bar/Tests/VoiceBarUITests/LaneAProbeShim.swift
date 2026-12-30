import AppKit
@testable import VoiceBarUI

/// Lane head: the dismissal is NotchDrawerDismissal (every reason closes the drawer).
@MainActor
enum LaneAProbeShim {
    /// Local monitors run synchronously in sendEvent. Global callbacks use the same
    /// main thread, so never pump the run loop while collecting dismissals.
    static func dismissals(
        for event: NSEvent, beforeDispatch: (NotchDrawerDismissal) -> Void
    ) -> [NotchDismissReason] {
        var reasons: [NotchDismissReason] = []
        let dismissal = NotchDrawerDismissal { reasons.append($0) }
        dismissal.start()
        defer { dismissal.stop() }
        beforeDispatch(dismissal)
        reasons.removeAll()
        NSApp.sendEvent(event)
        return reasons
    }

    static func recentEntryLimit() -> Int {
        let state = VoiceState(
            recentTranscriptionsLoader: { [] }, recentTranscriptionsSaver: { _ in },
            recentTranscriptionEntriesLoader: { (0 ..< 30).map { RecentTranscriptionEntry(text: "row \($0)") } },
            recentTranscriptionEntriesSaver: { _ in },
            transcriptionVocabularyLoader: { [] }, transcriptionVocabularyAliasLoader: { [] },
            keepsExpandedInDevState: false
        )
        return state.recentTranscriptionEntries.count
    }
}
