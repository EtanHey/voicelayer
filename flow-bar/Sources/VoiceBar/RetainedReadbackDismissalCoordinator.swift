import Foundation
import VoiceBarUI

enum RetainedReadbackPointerPolicy {
    static func isInsideVisibleSurface(
        screenPoint: CGPoint,
        panelFrame: CGRect,
        convertFromScreen: (CGPoint) -> CGPoint,
        containsLocalPoint: (CGPoint) -> Bool
    ) -> Bool {
        guard panelFrame.contains(screenPoint) else { return false }
        return containsLocalPoint(convertFromScreen(screenPoint))
    }
}

final class RetainedReadbackDismissalCoordinator {
    typealias Sleep = @Sendable (Duration) async throws -> Void
    typealias Now = () -> ContinuousClock.Instant

    private let delay: Duration
    private let idleLimit: Duration
    private let sleep: Sleep
    private let now: Now
    private var dismissalTask: Task<Void, Never>?
    /// The last time someone used the finished read; its arrival counts as the first.
    private var lastInteraction: ContinuousClock.Instant?

    /// `sleep` is the polling clock and `now` the idle clock. Production uses
    /// `Task.sleep` and `ContinuousClock`; tests pass a manual ticker and clock
    /// so grace-window and idle assertions do not race wall-clock time.
    init(
        delay: Duration = VoiceBarRetainedReadbackPolicy.dismissDelay,
        idleLimit: Duration = VoiceBarRetainedReadbackPolicy.idleDismissAfter,
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        now: @escaping Now = { ContinuousClock.now }
    ) {
        self.delay = delay
        self.idleLimit = idleLimit
        self.sleep = sleep
        self.now = now
    }

    deinit {
        dismissalTask?.cancel()
    }

    /// `beforeIdleDismiss` runs only when the idle limit closes the read under a resting pointer, before
    /// `onDismiss`: the pointer is still inside, so the host's hover must be forgotten for the next movement
    /// over the core to expand again.
    func synchronize(
        isReadback: Bool,
        isPointerInsideVisibleSurface: @escaping @MainActor @Sendable () -> Bool,
        beforeIdleDismiss: (@MainActor @Sendable () -> Void)? = nil,
        onDismiss: @escaping @MainActor @Sendable () -> Void
    ) {
        guard isReadback else {
            cancel()
            return
        }
        guard dismissalTask == nil else { return }
        lastInteraction = now()
        schedulePointerAwareDismissal(
            isPointerInsideVisibleSurface: isPointerInsideVisibleSurface,
            beforeIdleDismiss: beforeIdleDismiss,
            onDismiss: onDismiss
        )
    }

    func cancel() {
        dismissalTask?.cancel()
        dismissalTask = nil
        lastInteraction = nil
    }

    /// Hover movement, a click, a scroll or a key press on the finished read. Without one for
    /// `idleLimit`, a resting pointer no longer keeps the read on screen. No-op with no read shown.
    func noteInteraction() {
        guard dismissalTask != nil else { return }
        lastInteraction = now()
    }

    private var isIdleLimitReached: Bool {
        guard let lastInteraction else { return false }
        return now() - lastInteraction >= idleLimit
    }

    private func schedulePointerAwareDismissal(
        isPointerInsideVisibleSurface: @escaping @MainActor @Sendable () -> Bool,
        beforeIdleDismiss: (@MainActor @Sendable () -> Void)?,
        onDismiss: @escaping @MainActor @Sendable () -> Void
    ) {
        let delay = delay
        let sleep = sleep
        dismissalTask = Task { @MainActor [weak self] in
            var requiresFreshGraceAfterExit = isPointerInsideVisibleSurface()
            while !Task.isCancelled {
                try? await sleep(delay)
                guard !Task.isCancelled else { return }
                if isPointerInsideVisibleSurface() {
                    if self?.isIdleLimitReached == true {
                        self?.dismissalTask = nil
                        self?.lastInteraction = nil
                        beforeIdleDismiss?()
                        onDismiss()
                        return
                    }
                    requiresFreshGraceAfterExit = true
                    continue
                }
                if requiresFreshGraceAfterExit {
                    requiresFreshGraceAfterExit = false
                    continue
                }
                self?.dismissalTask = nil
                self?.lastInteraction = nil
                onDismiss()
                return
            }
        }
    }
}
