import AppKit
import ApplicationServices
import Carbon
import VoiceBarUI

/// The AX calls the selection preflight makes, injectable so the Electron recovery is testable.
struct SelectionFocusAX {
    enum Failure: String {
        case focusAbsent = "focus_absent", focusWrongType = "focus_wrong_type"
        case roleQueryFailed = "role_query_failed", roleAbsent = "role_absent", roleWrongType = "role_wrong_type"
    }
    struct Focus: Equatable {
        var role: String?; var subrole: String?
        var failure: Failure? = nil
        var roleStatus: AXError = .success
        var subroleStatus: AXError = .success
        var subroleValueIsValid = true
        var protectedContent = false
        /// The failed read that leaves open whether this is a password field (see SecureFieldEvidence).
        var secureReadError: AXError? = nil
        /// The process that owns the focused element; -1 if macOS did not say. Nil only in a fake that has none.
        var ownerPID: pid_t? = nil
        // Malformed successful focus responses still return .failure to preserve capture policy.
        var queryStatus: AXError? = nil
    }
    /// A PID alone can be reused; the kernel start time pins one process lifetime.
    struct AppIdentity: Equatable { var pid: pid_t; var startTime: UInt64 }
    var secureInputEnabled: () -> Bool
    var trusted: () -> Bool
    /// The system-wide focused element; `.success` always carries a focus.
    var queryFocus: () -> (AXError, Focus?)
    var frontmostApp: () -> AppIdentity?
    /// The unreadable-focus Copy policy: only a Chromium/Electron bundle qualifies, because Chromium turns on
    /// secure event input for password fields, which every preflight and the Copy shortcut still check.
    /// A successful AXManualAccessibility set alone proves nothing about how an app protects secrets.
    var isChromiumFamily: (AppIdentity) -> Bool
    var setManualAccessibility: (AppIdentity) -> AXError
    var sleep: (TimeInterval) -> Void
    // Fake AX adapters have no host policy unless they explicitly supply one.
    var bundleIdentifier: ((AppIdentity) -> String?)? = nil
    /// Reads the app element's AXRole and returns only the status. Chromium browsers turn their tree on for a
    /// client that reads it; the answer itself is not used. Nil (a fake without it) keeps the refusal final.
    var readApplicationRole: ((AppIdentity) -> AXError)? = nil
    /// `queryFocus` with a longer limit for the element's own answers. Nil uses `queryFocus`.
    var queryFocusPatiently: (() -> (AXError, Focus?))? = nil
    /// Reports the pid of every app that comes to the front, on main, until the returned closure is called; nil
    /// when macOS did not say which. Asking who is in front now misses an app that came and went.
    var watchActivations: ((_ activated: @escaping (pid_t?) -> Void) -> () -> Void)? = nil

    static let live = SelectionFocusAX(
        secureInputEnabled: { IsSecureEventInputEnabled() },
        trusted: { AXIsProcessTrusted() },
        queryFocus: { querySystemFocus(elementTimeout: 0.2) },
        frontmostApp: {
            guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
                  pid != ProcessInfo.processInfo.processIdentifier else { return nil }
            var info = kinfo_proc()
            var size = MemoryLayout<kinfo_proc>.stride
            var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
            guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
            let start = info.kp_proc.p_un.__p_starttime
            return AppIdentity(pid: pid, startTime: UInt64(start.tv_sec) * 1_000_000 + UInt64(start.tv_usec))
        },
        isChromiumFamily: { app in
            ChromiumFamilyApps.contains(bundleURL: NSRunningApplication(processIdentifier: app.pid)?.bundleURL)
        },
        setManualAccessibility: { app in
            let pid = app.pid
            // Chromium keeps its AX tree off until an assistive client asks. Prefer Manual over
            // AXEnhancedUserInterface, which also changes window animation behaviour.
            let element = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(element, 0.2)
            return AXUIElementSetAttributeValue(element, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        },
        sleep: { Thread.sleep(forTimeInterval: $0) },
        bundleIdentifier: { NSRunningApplication(processIdentifier: $0.pid)?.bundleIdentifier },
        readApplicationRole: { app in
            let element = AXUIElementCreateApplication(app.pid)
            AXUIElementSetMessagingTimeout(element, 0.2)
            return readRole(of: element)
        },
        queryFocusPatiently: { querySystemFocus(elementTimeout: SecureFieldEvidence.lastMessageTimeout) },
        watchActivations: { activated in
            let center = NSWorkspace.shared.notificationCenter
            let token = center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil,
                                           queue: nil) { note in
                activated((note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier)
            }
            return { center.removeObserver(token) }
        })

    private static func querySystemFocus(elementTimeout: Float) -> (AXError, Focus?) {
        // Set on the system-wide element, this timeout is the whole process's default, so it stays short.
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.2)
        var focused: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused)
        guard status == .success else { return (status, nil) }
        if let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() {
            AXUIElementSetMessagingTimeout(focused as! AXUIElement, elementTimeout)
        }
        return decodeFocus(focused) { key in
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(focused as! AXUIElement, key as CFString, &value)
            return (status, value)
        }
    }

    /// The process an element belongs to, without asking that process. Web content reports its browser.
    static func ownerPID(of element: AXUIElement) -> pid_t {
        var pid = pid_t()
        return AXUIElementGetPid(element, &pid) == .success ? pid : -1
    }

    /// The request itself, apart from the element, so a test can see that it is really sent.
    static func readRole(
        of element: AXUIElement,
        copy: (AXUIElement, CFString, UnsafeMutablePointer<CFTypeRef?>) -> AXError = AXUIElementCopyAttributeValue
    ) -> AXError {
        var role: CFTypeRef?
        return copy(element, kAXRoleAttribute as CFString, &role)
    }

    /// A Chromium/Electron app whose AX tree is off answers the focus query with one of these.
    static func isUnreadable(_ status: AXError) -> Bool { status == .noValue || status == .cannotComplete }

    /// An answer the app will give again. A timeout, a vanished element or a plain failure may pass; -25211 can
    /// also mean VoiceBar's own permission, so it is not blamed on the app.
    static func isLastingRefusal(_ status: AXError) -> Bool {
        [.noValue, .attributeUnsupported, .notImplemented].contains(status)
    }

    /// The result of one recovery.
    struct ManualAccessibilityRecovery {
        /// What the app answered to AXManualAccessibility. A refusal stays a refusal here, also when the
        /// role read then worked.
        var enableStatus: AXError
        /// Set only when the app's role was read because it refused the attribute.
        var appRoleStatus: AXError?
        var retries = 0
        /// The status of each re-query, as logged (a malformed successful answer logs its query status).
        var retryStatuses: [String] = []
        var status: AXError
        var focus: Focus?
        /// Extra log fields for the role read; empty when only AXManualAccessibility was asked.
        var roleReadFields: [String: String] {
            appRoleStatus.map { ["fallback_request": "app_role", "app_role_status": String($0.rawValue)] } ?? [:]
        }
    }

    /// The one recovery for an unreadable focus, shared by Option+F5 selection and dictation paste:
    /// ask `app` for its tree once, then re-query the focus every `step` until it is readable
    /// or `retryLimit` re-queries have run. Never reads values; the caller owns every admission rule.
    ///
    /// AXManualAccessibility is Electron's own attribute. Chromium browsers refuse it as unsupported, and turn
    /// their tree on when a client reads the application's role (Helium, 24 Dec 2026: text box readable 0.1 s
    /// later). A failed role read still gets the re-queries: a busy browser can act on it after the timeout.
    func enableManualAccessibility(on app: AppIdentity, status: AXError, focus: Focus?,
                                   retryLimit: Int, step: TimeInterval) -> ManualAccessibilityRecovery {
        var result = ManualAccessibilityRecovery(enableStatus: setManualAccessibility(app), status: status, focus: focus)
        if result.enableStatus == .attributeUnsupported, let readApplicationRole, isChromiumFamily(app) {
            result.appRoleStatus = readApplicationRole(app)
        }
        guard result.enableStatus == .success || result.appRoleStatus != nil else { return result }
        while result.status != .success, result.retries < retryLimit {
            self.sleep(step)
            result.retries += 1
            (result.status, result.focus) = queryFocus()
            result.retryStatuses.append(String((result.focus?.queryStatus ?? result.status).rawValue))
        }
        return result
    }

    /// Decodes the focused element through `attribute`; values are never logged.
    static func decodeFocus(_ value: CFTypeRef?, attribute: (String) -> (AXError, CFTypeRef?)) -> (AXError, Focus?) {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else {
            return (.failure, Focus(role: nil, subrole: nil,
                                    failure: value == nil ? .focusAbsent : .focusWrongType, queryStatus: .success))
        }
        let (status, roleValue) = attribute(kAXRoleAttribute)
        let (subroleStatus, subroleValue) = attribute(kAXSubroleAttribute)
        var secure = SecureFieldEvidence()
        secure.readSubrole { _ in (subroleStatus, subroleValue) }
        secure.readProtectedContent(attribute)
        let failure: Failure? = status != .success ? .roleQueryFailed
            : roleValue == nil ? .roleAbsent : roleValue is String ? nil : .roleWrongType
        return (.success, Focus(role: status == .success ? roleValue as? String : nil,
                                subrole: subroleStatus == .success ? subroleValue as? String : nil,
                                failure: failure, roleStatus: status, subroleStatus: subroleStatus,
                                subroleValueIsValid: subroleValue == nil || subroleValue is String,
                                protectedContent: secure.protectedContent, secureReadError: secure.unresolvedError,
                                ownerPID: ownerPID(of: value as! AXUIElement)))
    }
}

struct SelectionFocusPreflight {
    var blockReason: SelectionCaptureResult?
    var axEnable: SelectionCaptureResult.AXEnable?
    var retries = 0
    var details: [String: String] = [:]
    var clipboardFocusResolved = false
    /// The focus stayed unreadable in this app, which accepted AXManualAccessibility (Chromium family,
    /// whose password fields enable secure event input). Preserved-clipboard Copy may run only while
    /// this exact process is still frontmost.
    var copyExemptApp: SelectionFocusAX.AppIdentity?
    var unreadableFocusAllowsCopy: Bool { copyExemptApp != nil }
    /// The app that was in front when the shortcut was handled. The read and the Copy go only to this process:
    /// any query can take long enough to switch apps in. Nil when no other app was in front to name.
    var pinnedApp: SelectionFocusAX.AppIdentity?
}

/// One read of the selected text.
enum SelectionRead: Equatable {
    case text(String?)
    /// The focused element belongs to another process than the pinned app; nothing was asked of it.
    case otherApp
}

final class SpeakSelectionCapture {
    private static let captureQueue = DispatchQueue(label: "com.voicelayer.speak-selection", qos: .utility)
    typealias Snapshot = [[(NSPasteboard.PasteboardType, Data)]]
    private let preflight: (_ recover: Bool, _ copyExemptApp: SelectionFocusAX.AppIdentity?,
                            _ pinnedApp: SelectionFocusAX.AppIdentity?) -> SelectionFocusPreflight
    private let frontmostApp: () -> SelectionFocusAX.AppIdentity?
    private let bundleIdentifier: ((SelectionFocusAX.AppIdentity) -> String?)?
    private let snapshotReader: () -> Snapshot?
    private let writeRestoredItems: ([NSPasteboardItem]) -> Bool
    private let readSelection: (_ pinnedApp: SelectionFocusAX.AppIdentity?) -> SelectionRead
    private let pasteboard: NSPasteboard
    private let postCopy: () -> Bool
    /// Runs off main: an app can promise text and deliver it late. Throws when no answer came in time.
    private let readCopiedString: () throws -> String?
    private let clipboardChangeCount: () -> Int
    private let clipboardSecureInputEnabled: () -> Bool
    private let watchActivations: ((@escaping (pid_t?) -> Void) -> () -> Void)?
    private let schedule: (TimeInterval, @escaping () -> Void) -> Void
    private let now: () -> TimeInterval

    init(canCapture: (() -> Bool)? = nil,
         focusAX: SelectionFocusAX = .live,
         snapshotReader: (() -> Snapshot?)? = nil,
         writeRestoredItems: (([NSPasteboardItem]) -> Bool)? = nil,
         readAXSelection: (() -> String?)? = nil,
         readSelection: @escaping (SelectionFocusAX.AppIdentity?) -> SelectionRead = {
             SpeakSelectionCapture.readFocusedSelectedText(pinnedApp: $0)
         },
         pasteboard: NSPasteboard = .general,
         postCopy: @escaping () -> Bool = SpeakSelectionCapture.postCopyShortcut,
         readCopiedString: (() throws -> String?)? = nil,
         clipboardChangeCount: (() -> Int)? = nil,
         schedule: @escaping (TimeInterval, @escaping () -> Void) -> Void = {
             SpeakSelectionCapture.captureQueue.asyncAfter(deadline: .now() + $0, execute: $1)
         },
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.preflight = canCapture.map { check in { _, _, _ in
            SelectionFocusPreflight(blockReason: check() ? nil : .secureField, pinnedApp: focusAX.frontmostApp())
        } }
            ?? { SpeakSelectionCapture.preflight(focusAX, recover: $0, copyExemptApp: $1, pinnedApp: $2) }
        self.frontmostApp = focusAX.frontmostApp
        self.bundleIdentifier = focusAX.bundleIdentifier
        let pasteboardName = pasteboard.name.rawValue
        self.snapshotReader = snapshotReader ?? { SelectionPasteboardSnapshot.readInHelper(name: pasteboardName) }
        self.writeRestoredItems = writeRestoredItems ?? { pasteboard.writeObjects($0) }
        self.readSelection = readAXSelection.map { read in { _ in .text(read()) } } ?? readSelection
        self.pasteboard = pasteboard
        self.postCopy = postCopy
        self.readCopiedString = readCopiedString ?? {
            try SelectionPasteboardSnapshot.readTextInHelper(name: pasteboardName)
        }
        self.clipboardChangeCount = clipboardChangeCount ?? { pasteboard.changeCount }
        self.clipboardSecureInputEnabled = focusAX.secureInputEnabled
        self.watchActivations = focusAX.watchActivations
        self.schedule = schedule
        self.now = now
    }

    /// Wires Option+F5 and the Read Clipboard button to a new capture for each press.
    static func install(on state: VoiceState,
                        make: @escaping () -> SpeakSelectionCapture = { SpeakSelectionCapture() }) {
        state.selectionTextCaptureHandler = { [weak state] completion in
            make().capture(isCurrent: state?.selectionCaptureIsWanted ?? { false }, completion: completion)
        }
        state.clipboardTextReadHandler = { make().readClipboard(isCurrent: $0, completion: $1) }
    }

    /// Explicit user action only. No Copy, snapshot, restoration, AX recovery or trust prompt.
    /// The admission closure is rechecked on main after each asynchronous secure-focus check.
    func readClipboard(isCurrent: @escaping () -> Bool,
                       completion: @escaping (SelectionCaptureResult) -> Void) {
        Self.captureQueue.async {
            let gate = self.preflight(false, nil, nil)
            Self.onMain {
                guard isCurrent() else { completion(.captureFailed); return }
                if let reason = gate.blockReason { completion(reason); return }
                guard gate.clipboardFocusResolved else { completion(.captureFailed); return }
                guard !self.clipboardSecureInputEnabled() else { completion(.secureField); return }
                let generation = self.clipboardChangeCount()
                Self.captureQueue.async {
                    let read = Result { try self.readCopiedString() }
                    let recheck = self.preflight(false, nil, nil)
                    Self.onMain {
                        guard isCurrent() else { completion(.captureFailed); return }
                        if let reason = recheck.blockReason { completion(reason); return }
                        guard recheck.clipboardFocusResolved else { completion(.captureFailed); return }
                        guard !self.clipboardSecureInputEnabled() else { completion(.secureField); return }
                        guard self.clipboardChangeCount() == generation else { completion(.clipboardChanged); return }
                        guard case let .success(text) = read else { completion(.captureFailed); return }
                        completion(.completed(text).observed(axRead: .notAttempted, path: .clipboard))
                    }
                }
            }
        }
    }

    /// `isCurrent` turns false when the read is no longer wanted, as when F5 starts a dictation. Checked on main.
    func capture(isCurrent: @escaping () -> Bool = { true },
                 completion: @escaping (SelectionCaptureResult) -> Void) {
        Self.captureQueue.async {
            // AX IPC can take multiple messaging timeouts. Never do it on the tap's run loop.
            let preflight = self.preflight(true, nil, nil)
            let complete = { (result: SelectionCaptureResult) in
                completion(result.withPreflight(axEnable: preflight.axEnable, retries: preflight.retries)
                    .withPreflightDetails(preflight.details))
            }
            if let reason = preflight.blockReason {
                Self.onMain { complete(reason) }
                return
            }
            let sourceApp = self.frontmostApp()
            func refuseSwitch(at stage: String) {
                Self.onMain { complete(.captureFailed.withPreflightDetails(["app_changed_at": stage])) }
            }
            if let pinnedApp = preflight.pinnedApp, sourceApp != pinnedApp {
                refuseSwitch(at: "before_selection")
                return
            }
            let prefersCopy = sourceApp.flatMap { self.bundleIdentifier?($0) }.map(Self.prefersCopy) ?? false
            var selectedText: String?
            if !preflight.unreadableFocusAllowsCopy {
                // The read asks for whatever is focused now. Its element must belong to the pinned pid, and the
                // same process must still be in front afterwards: a pid alone can be reused.
                guard case let .text(text) = self.readSelection(preflight.pinnedApp),
                      preflight.pinnedApp.map({ self.frontmostApp() == $0 }) != false else {
                    refuseSwitch(at: "selection")
                    return
                }
                selectedText = text
            }
            let comparesWordBoundaries = sourceApp != nil && !prefersCopy
                && selectedText.map { Self.longestWordRun($0) >= 24 } == true
            // T27: outside T3 Code, AX text that lost its line breaks asks Copy for the structure first.
            let flattened = !prefersCopy && selectedText.map(SelectionStructureRepair.looksFlattened) == true
            let repairsStructure = flattened && sourceApp != nil
            if let text = selectedText, !text.isEmpty, !prefersCopy, !comparesWordBoundaries, !repairsStructure {
                // No frontmost app means no app to address a Copy to; only the split can repair it.
                let repaired = flattened ? SelectionStructureRepair.split(text) : text
                let decision: SelectionStructureRepair.Decision = !flattened ? .notFlattened
                    : repaired == text ? SelectionStructureRepair.Decision.none : .split
                Self.onMain {
                    complete(.completed(repaired).observed(axRead: .text, path: .ax).withStructureRepair(decision))
                }
            } else {
                let axRead: SelectionCaptureResult.AXRead = preflight.unreadableFocusAllowsCopy ? .notAttempted
                    : selectedText == nil ? .unavailable : selectedText?.isEmpty == true ? .empty : .text
                // Keep AppKit pasteboard/item access serialized with the app's other clipboard users.
                Self.onMain {
                    self.captureUsingPasteboard(copyExemptApp: preflight.copyExemptApp,
                                                pinnedApp: preflight.pinnedApp,
                                                intendedCopyApp: prefersCopy || comparesWordBoundaries || repairsStructure
                                                    ? sourceApp : nil,
                                                axSelection: selectedText, isCurrent: isCurrent) { result in
                        var observed = result.observed(axRead: axRead, path: .copy)
                        if repairsStructure, let selectedText {
                            observed = Self.resolveStructure(ax: selectedText, copy: observed,
                                                             comparesWordBoundaries: comparesWordBoundaries)
                        } else if comparesWordBoundaries, let selectedText {
                            switch result.outcome {
                            case .copyEmpty, .copyTimedOut:
                                observed = observed.usingAXText(selectedText)
                            case .completed:
                                if let copiedText = result.text,
                                   !Self.copyRestoresWordBoundaries(ax: selectedText, copy: copiedText) {
                                    observed = observed.usingAXText(selectedText)
                                }
                            default: break
                            }
                        }
                        complete(observed.resolvingEmptyAXSelection())
                    }
                }
            }
        }
    }

    private static let t3BundleIdentifier = "com.t3tools.t3code"

    private static func prefersCopy(bundle: String) -> Bool {
        bundle == t3BundleIdentifier || ChromiumFamilyApps.prefersCopy(bundleIdentifier: bundle)
    }

    /// Copy wins when it carries the line breaks over the same letters (or, as before, when it restores
    /// word boundaries). A Copy that failed or was refused before Cmd+C falls back to the AX text, split at its
    /// inline markers: before T27 that AX text was the read. Clipboard races, a failed restore and a secure
    /// field still end the read, exactly as on the word-boundary path.
    static func resolveStructure(ax: String, copy result: SelectionCaptureResult,
                                 comparesWordBoundaries: Bool) -> SelectionCaptureResult {
        switch result.outcome {
        case .completed:
            if let copied = result.text {
                if SelectionStructureRepair.copyKeepsStructure(ax: ax, copy: copied) {
                    return result.withStructureRepair(.copy)
                }
                if comparesWordBoundaries, copyRestoresWordBoundaries(ax: ax, copy: copied) {
                    return result.withStructureRepair(.none)
                }
            }
        case .copyEmpty, .copyTimedOut, .copyFailed, .captureFailed:
            break
        default:
            return result.withStructureRepair(.none)
        }
        let repaired = SelectionStructureRepair.split(ax)
        return result.usingAXText(repaired).withStructureRepair(repaired == ax ? .none : .split)
    }

    private static func longestWordRun(_ text: String) -> Int {
        text.split { !$0.isLetter && !$0.isNumber }.map(\.count).max() ?? 0
    }

    private static func copyRestoresWordBoundaries(ax: String, copy: String) -> Bool {
        ax.split { !$0.isLetter && !$0.isNumber }.contains { $0.count >= 24 && !copy.contains($0) }
            && ax.filter { !$0.isWhitespace } == copy.filter { !$0.isWhitespace }
    }

    private static func lettersAndDigits(in text: String) -> String {
        var normalized = String.UnicodeScalarView()
        for scalar in text.precomposedStringWithCanonicalMapping.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter, .decimalNumber:
                normalized.append(scalar)
            default:
                break
            }
        }
        return String(normalized)
    }

    private static let markdownTaskPrefix = #/[ \t]*(?:[-+*]|[0-9]{1,9}[.)])[ \t]+\[[ xX]\](?=[ \t]|$)/#

    private static func markdownFencePrefix(in line: Substring)
        -> (marker: Character, count: Int, rest: Substring)? {
        let content = line.drop(while: { $0 == " " })
        guard line.distance(from: line.startIndex, to: content.startIndex) <= 3,
              let marker = content.first, marker == "`" || marker == "~" else { return nil }
        let run = content.prefix(while: { $0 == marker })
        guard run.count >= 3 else { return nil }
        return (marker, run.count, content[run.endIndex...])
    }

    private static func strippingMarkdownForBurstMatch(_ text: String, axSelection: String,
                                                       keepFenceInfo: Bool) -> String {
        var stripped = ""
        var index = text.startIndex
        var labelDepth = 0
        var codeTicks: Int?
        var fence: (marker: Character, count: Int)?
        while index < text.endIndex {
            if codeTicks == nil, index == text.startIndex || text[text.index(before: index)].isNewline {
                let lineEnd = text[index...].firstIndex(where: \.isNewline) ?? text.endIndex
                let nextLine = lineEnd == text.endIndex ? lineEnd : text.index(after: lineEnd)
                let line = text[index..<lineEnd]
                let fencePrefix = markdownFencePrefix(in: line)
                if let active = fence {
                    if let fencePrefix, fencePrefix.marker == active.marker, fencePrefix.count >= active.count,
                       fencePrefix.rest.allSatisfy(\.isWhitespace) {
                        fence = nil
                    }
                    stripped.append(contentsOf: text[index..<nextLine])
                    index = nextLine
                    continue
                }
                if let fencePrefix, fencePrefix.marker == "~" || !fencePrefix.rest.contains("`") {
                    fence = (fencePrefix.marker, fencePrefix.count)
                    stripped.append(contentsOf: text[(keepFenceInfo ? index : lineEnd)..<nextLine])
                    index = nextLine
                    continue
                }
                let content = line.drop(while: { $0 == " " })
                if line.distance(from: line.startIndex, to: content.startIndex) <= 3, content.first == "[",
                   let end = endOfMarkdownLabel(in: text, openingAt: content.startIndex),
                   end < lineEnd, text[end] == ":" {
                    // Reference and footnote definitions are metadata, outside the rendered selection.
                    stripped.append(contentsOf: text[lineEnd..<nextLine])
                    index = nextLine
                    continue
                }
                if let task = line.prefixMatch(of: markdownTaskPrefix) {
                    let markerStart = text.index(task.range.upperBound, offsetBy: -3)
                    stripped.append(contentsOf: text[index..<markerStart])
                    index = task.range.upperBound
                    continue
                }
            }
            let character = text[index]
            let next = text.index(after: index)
            if character == "`" {
                let end = text[next...].firstIndex { $0 != "`" } ?? text.endIndex
                let ticks = text.distance(from: index, to: end)
                if codeTicks == ticks { codeTicks = nil }
                else if codeTicks == nil { codeTicks = ticks }
                stripped.append(contentsOf: text[index..<end])
                index = end
                continue
            }
            if codeTicks == nil {
                switch character {
                case "\\" where next < text.endIndex:
                    let end = text.index(after: next)
                    stripped.append(contentsOf: text[index..<end])
                    index = end
                    continue
                case "[":
                    if next < text.endIndex, text[next] == "^",
                       let end = endOfMarkdownLabel(in: text, openingAt: index),
                       text[text.index(after: next)] != "]" {
                        index = end
                        continue
                    }
                    labelDepth += 1
                case "]" where labelDepth > 0:
                    labelDepth -= 1
                    let end: String.Index?
                    switch next == text.endIndex ? nil : text[next] {
                    case "(": end = endOfMarkdownTarget(in: text, openingAt: next)
                    case "[": end = endOfMarkdownLabel(in: text, openingAt: next)
                    default: end = nil
                    }
                    if let end {
                        stripped.append(character)
                        index = end
                        continue
                    }
                case "<":
                    let scheme = text[next...].prefix(8).lowercased()
                    if scheme.hasPrefix("https://") || scheme.hasPrefix("http://"),
                       let close = text[next...].firstIndex(where: { $0 == ">" || $0 == "<" || $0.isWhitespace }),
                       text[close] == ">", !axSelection.contains(text[next..<close]) {
                        index = text.index(after: close)
                        continue
                    }
                default:
                    break
                }
            }
            stripped.append(character)
            index = next
        }
        return stripped
    }

    private static func endOfMarkdownLabel(in text: String, openingAt opening: String.Index) -> String.Index? {
        var escaped = false
        var index = text.index(after: opening)
        while index < text.endIndex {
            let character = text[index]
            index = text.index(after: index)
            if character.isNewline { return nil }
            if escaped {
                escaped = false
            } else if character == "\\" {
                escaped = true
            } else if character == "[" {
                return nil
            } else if character == "]" {
                return index
            }
        }
        return nil
    }

    private static func endOfMarkdownTarget(in text: String, openingAt opening: String.Index) -> String.Index? {
        var depth = 1
        var escaped = false
        var index = text.index(after: opening)
        while index < text.endIndex {
            let character = text[index]
            index = text.index(after: index)
            if character.isNewline { return nil }
            if escaped {
                escaped = false
            } else if character == "\\" {
                escaped = true
            } else if character == "(" {
                depth += 1
            } else if character == ")" {
                depth -= 1
                if depth == 0 { return index }
            }
        }
        return nil
    }

    private func captureUsingPasteboard(copyExemptApp: SelectionFocusAX.AppIdentity?,
                                        pinnedApp: SelectionFocusAX.AppIdentity?,
                                        intendedCopyApp: SelectionFocusAX.AppIdentity?,
                                        axSelection: String?, isCurrent: @escaping () -> Bool,
                                        completion: @escaping (SelectionCaptureResult) -> Void) {
        // With no app to hold on to, nothing could tell our Copy from one made in another app.
        guard let pinnedApp else {
            completion(.captureFailed.withPreflightDetails(["copy_refused": "no_front_app"]))
            return
        }
        // Unlike the transcript-paste snapshot, keep dynamic and org.nspasteboard
        // types too. Fail closed if any advertised representation cannot be saved.
        let changeCount = pasteboard.changeCount
        Self.captureQueue.async {
            let snapshot = self.snapshotReader()
            let recheck = self.preflight(false, copyExemptApp, pinnedApp)
            Self.onMain {
                let complete = { (result: SelectionCaptureResult) in
                    completion(result.withPreflightDetails(recheck.details))
                }
                guard isCurrent() else {
                    complete(.captureFailed.withPreflightDetails(["cancelled_at": "copy"]))
                    return
                }
                guard let snapshot else { complete(.captureFailed); return }
                let preCopyCount = self.pasteboard.changeCount
                guard preCopyCount == changeCount else {
                    complete(.clipboardChanged.withPreflightDetails([
                        "clipboard_changed_at": "pre_copy", "clipboard_start_count": String(changeCount),
                        "clipboard_pre_copy_count": String(preCopyCount),
                    ]))
                    return
                }
                if let blockReason = recheck.blockReason { complete(blockReason); return }
                if let intendedCopyApp, self.frontmostApp() != intendedCopyApp {
                    complete(.captureFailed)
                    return
                }
                // A separate pin: intendedCopyApp also decides which clipboard bursts are accepted.
                guard self.frontmostApp() == pinnedApp else {
                    complete(.captureFailed.withPreflightDetails(["app_changed_at": "copy"]))
                    return
                }
                self.copyAndPoll(snapshot: snapshot, changeCount: changeCount, copyExemptApp: copyExemptApp,
                                 pinnedApp: pinnedApp, intendedCopyApp: intendedCopyApp, axSelection: axSelection,
                                 isCurrent: isCurrent, completion: complete)
            }
        }
    }

    private func copyAndPoll(snapshot: Snapshot, changeCount: Int, copyExemptApp: SelectionFocusAX.AppIdentity?,
                             pinnedApp: SelectionFocusAX.AppIdentity,
                             intendedCopyApp: SelectionFocusAX.AppIdentity?, axSelection: String?,
                             isCurrent: @escaping () -> Bool,
                             completion: @escaping (SelectionCaptureResult) -> Void) {
        let deadline = now() + 0.4
        let burstApp = intendedCopyApp ?? copyExemptApp
        var pendingBurstCount: Int?
        var copyAttempted = false
        var clipboardDetails = ["clipboard_start_count": String(changeCount)]
        // Both are used on main only. An app that came to the front may have copied, also if it has left again.
        var anotherAppCameForward = false
        let stopWatching = watchActivations?({ if $0 != pinnedApp.pid { anotherAppCameForward = true } })
        func pinnedAppStayedInFront() -> Bool {
            !anotherAppCameForward && frontmostApp() == pinnedApp
        }
        func complete(_ result: SelectionCaptureResult) {
            stopWatching?()
            let observed = result.withPreflightDetails(clipboardDetails)
            completion(copyAttempted ? observed.withCopyAttempt(resolvedAs: result.outcome) : observed)
        }
        func refuseClipboardChange(at stage: String) {
            clipboardDetails["clipboard_changed_at"] = stage
            complete(.clipboardChanged)
        }
        func finish(_ result: SelectionCaptureResult, expectedChangeCount: Int) {
            guard copyAttempted else {
                let preCopyCount = pasteboard.changeCount
                clipboardDetails["clipboard_pre_copy_count"] = String(preCopyCount)
                if preCopyCount != expectedChangeCount { clipboardDetails["clipboard_changed_at"] = "pre_copy" }
                complete(preCopyCount == expectedChangeCount ? result : .clipboardChanged)
                return
            }
            let restoration = restore(snapshot, expectedChangeCount: expectedChangeCount) {
                clipboardDetails["clipboard_restore_count"] = String($0)
            }
            switch restoration {
            case .restored:
                complete(result)
            case .changed:
                if clipboardDetails["clipboard_changed_at"] == nil { clipboardDetails["clipboard_changed_at"] = "restore" }
                complete(.clipboardChanged)
            case .failed:
                NSLog("[VoiceBar] Selection capture could not restore the pasteboard")
                complete(.clipboardRestoreFailed)
            }
        }
        // An unreadable-focus Copy goes only to the exact process that earned it, checked right before Cmd+C.
        if let copyExemptApp, frontmostApp() != copyExemptApp {
            finish(.captureFailed, expectedChangeCount: changeCount)
            return
        }
        if let intendedCopyApp, frontmostApp() != intendedCopyApp {
            finish(.captureFailed, expectedChangeCount: changeCount)
            return
        }
        copyAttempted = true
        let copyPosted = postCopy()
        clipboardDetails["clipboard_after_copy_count"] = String(pasteboard.changeCount)
        guard copyPosted else { finish(.copyFailed, expectedChangeCount: changeCount); return }
        func burstAppIsFrontmost() -> Bool {
            guard let burstApp, !anotherAppCameForward else { return false }
            return frontmostApp() == burstApp
        }
        func ownerEvidence(_ text: String?) -> String? {
            // An unavailable selection leaves only the pinned foreground process as evidence.
            guard let axSelection, !axSelection.isEmpty else { return "no_ax" }
            let expected = Self.lettersAndDigits(in: axSelection)
            guard !expected.isEmpty, let text else { return nil }
            // AX can include the fence language label. Each variant must satisfy both checks on its own.
            for keepFenceInfo in [false, true] {
                let stripped = Self.strippingMarkdownForBurstMatch(text, axSelection: axSelection,
                                                                  keepFenceInfo: keepFenceInfo)
                let copied = Self.lettersAndDigits(in: stripped)
                if copied.contains(expected),
                   expected.unicodeScalars.count * 5 >= copied.unicodeScalars.count * 4 {
                    return "ax_match"
                }
            }
            return nil
        }
        /// Waiting for the text took time, so everything that made it ours is checked again.
        func use(_ read: Result<String?, Error>, changeCount observedChangeCount: Int, isBurst: Bool) {
            let copiedChangeCount = pasteboard.changeCount
            clipboardDetails["clipboard_post_read_count"] = String(copiedChangeCount)
            guard copiedChangeCount == observedChangeCount else {
                if isBurst {
                    refuseClipboardChange(at: "burst_generation_moved")
                    return
                }
                clipboardDetails["clipboard_changed_at"] = "post_read"
                finish(.clipboardChanged, expectedChangeCount: observedChangeCount)
                return
            }
            let text = try? read.get()
            let stayedInFront = isBurst ? burstAppIsFrontmost() : pinnedAppStayedInFront()
            let evidence = isBurst || !stayedInFront ? ownerEvidence(text) : nil
            // After a switch, one change is still ours if it holds the selection that was read before the Copy.
            guard stayedInFront || (!isBurst && evidence == "ax_match") else {
                refuseClipboardChange(at: isBurst ? "burst_focus_changed" : "post_read_focus_changed")
                return
            }
            guard !isBurst || evidence != nil else {
                refuseClipboardChange(at: "burst_content_mismatch")
                return
            }
            clipboardDetails["owner_evidence"] = evidence
            // From here the change is our own Copy, so the old clipboard goes back whatever the read gave.
            guard isCurrent() else {
                clipboardDetails["cancelled_at"] = "post_read"
                finish(.captureFailed, expectedChangeCount: copiedChangeCount)
                return
            }
            guard case .success = read else {
                clipboardDetails["clipboard_text_late"] = "true"
                finish(.copyTimedOut, expectedChangeCount: copiedChangeCount)
                return
            }
            finish(text?.isEmpty == false ? .completed(text) : .copyEmpty, expectedChangeCount: copiedChangeCount)
        }
        func poll() {
            Self.onMain { [self] in
                let observedChangeCount = pasteboard.changeCount
                clipboardDetails["clipboard_poll_count"] = String(observedChangeCount)
                let isBurst = pendingBurstCount != nil || observedChangeCount > changeCount + 1
                if isBurst {
                    let remaining = deadline - now()
                    guard remaining > 0 else {
                        refuseClipboardChange(at: "burst_deadline")
                        return
                    }
                    guard observedChangeCount > changeCount + 1 else {
                        refuseClipboardChange(at: "burst_generation_moved")
                        return
                    }
                    guard burstAppIsFrontmost() else {
                        refuseClipboardChange(at: "burst_focus_changed")
                        return
                    }
                    if pendingBurstCount != observedChangeCount {
                        pendingBurstCount = observedChangeCount
                        schedule(min(0.02, remaining), poll)
                        return
                    }
                }
                if observedChangeCount != changeCount {
                    guard isBurst || observedChangeCount == changeCount + 1 else {
                        refuseClipboardChange(at: "poll_delta")
                        return
                    }
                    // One change can also be the user's own copy in another app: neither read it aloud nor restore
                    // over it. Only a selection that was read before can still show it is ours, once the text is
                    // here. A burst has checked its app above.
                    guard isBurst || pinnedAppStayedInFront() || axSelection?.isEmpty == false else {
                        refuseClipboardChange(at: "poll_focus_changed")
                        return
                    }
                    clipboardDetails["clipboard_read_count"] = String(observedChangeCount)
                    Self.captureQueue.async {
                        let read = Result { try self.readCopiedString() }
                        Self.onMain { use(read, changeCount: observedChangeCount, isBurst: isBurst) }
                    }
                } else if now() >= deadline {
                    finish(.copyTimedOut, expectedChangeCount: changeCount)
                } else {
                    schedule(min(0.02, deadline - now()), poll)
                }
            }
        }
        Self.captureQueue.async { poll() }
    }

    private static func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread { work() } else { DispatchQueue.main.async(execute: work) }
    }

    private enum RestorationResult { case restored, changed, failed }

    private func restore(_ snapshot: Snapshot, expectedChangeCount: Int,
                         observeChangeCount: (Int) -> Void) -> RestorationResult {
        func currentChangeCount() -> Int {
            let count = pasteboard.changeCount
            observeChangeCount(count)
            return count
        }
        func prepareItems() -> [NSPasteboardItem]? {
            var items: [NSPasteboardItem] = []
            for values in snapshot {
                let item = NSPasteboardItem()
                for (type, data) in values {
                    guard item.setData(data, forType: type) else { return nil }
                }
                items.append(item)
            }
            return items
        }
        guard let items = prepareItems() else { return .failed }
        // Check immediately before taking ownership, after preparing every item.
        guard currentChangeCount() == expectedChangeCount else { return .changed }
        let clearedCount = pasteboard.clearContents()
        if items.isEmpty || writeRestoredItems(items) { return .restored }
        // Our data writes keep the generation; preserve a new clear/declare transaction.
        guard currentChangeCount() == clearedCount else { return .changed }
        // Reusing accepted items after clearing throws; build fresh items for the retry.
        guard let retryItems = prepareItems() else { return .failed }
        guard currentChangeCount() == clearedCount else { return .changed }
        let retryCount = pasteboard.clearContents()
        if writeRestoredItems(retryItems) { return .restored }
        return currentChangeCount() == retryCount ? .failed : .changed
    }

    static func isSecureFocus(role: String?, subrole: String?, secureInput: Bool) -> Bool {
        secureInput || role == (kAXSecureTextFieldSubrole as String) || subrole == (kAXSecureTextFieldSubrole as String)
    }

    static let focusRetryLimit = 8
    static let focusRetryStep: TimeInterval = 0.1

    /// Gates every read. A fresh Electron/Chromium app answers the focus query with kAXErrorNoValue
    /// until AXManualAccessibility is set on it, so set it once and re-query for under a second.
    static func preflight(_ ax: SelectionFocusAX, recover: Bool,
                          copyExemptApp: SelectionFocusAX.AppIdentity?,
                          pinnedApp: SelectionFocusAX.AppIdentity? = nil) -> SelectionFocusPreflight {
        var result = SelectionFocusPreflight()
        result.pinnedApp = pinnedApp
        let prefix = recover ? "preflight_initial_" : "preflight_recheck_"
        var fields = ["manual_ax_attempted": "false", "retry_statuses": ""]
        func done(_ reason: String) -> SelectionFocusPreflight {
            fields["reason"] = reason
            result.details = Dictionary(uniqueKeysWithValues: fields.map { (prefix + $0.key, $0.value) })
            result.blockReason = result.blockReason?.withPreflightDetails(result.details)
            return result
        }
        /// The refusal is the same either way; `lasting` only chooses its words, and only for the first check
        /// of an app that is still in front.
        func captureFailure(lasting: Bool) -> SelectionCaptureResult {
            guard lasting, recover, let app = result.pinnedApp, ax.frontmostApp() == app else { return .captureFailed }
            return .lastingCaptureFailure(.appTextUnreadable)
        }
        if ax.secureInputEnabled() { result.blockReason = .secureField; return done("secure_input") }
        guard ax.trusted() else {
            result.blockReason = .lastingCaptureFailure(.accessibilityOff)
            return done("ax_untrusted")
        }
        // Named before the first query: a query that times out leaves time to switch apps.
        if recover { result.pinnedApp = ax.frontmostApp() }
        var (status, focus) = ax.queryFocus()
        fields["ax_status"] = String((focus?.queryStatus ?? status).rawValue)
        fields["final_ax_status"] = fields["ax_status"]
        let unreadable = SelectionFocusAX.isUnreadable(status)
        if recover, unreadable, let app = result.pinnedApp {
            fields["manual_ax_attempted"] = "true"
            let recovery = ax.enableManualAccessibility(on: app, status: status, focus: focus,
                                                        retryLimit: focusRetryLimit, step: focusRetryStep)
            fields["manual_ax_status"] = String(recovery.enableStatus.rawValue)
            fields.merge(recovery.roleReadFields) { $1 }
            result.retries = recovery.retries
            if let last = recovery.retryStatuses.last {
                fields["retry_statuses"] = recovery.retryStatuses.joined(separator: ",")
                fields["final_ax_status"] = last
            }
            // An app that refused the attribute goes on only with a focus we can read and check. Every app
            // answers a role read, so that answer never earns the unreadable-focus Copy exemption below.
            guard recovery.enableStatus == .success || recovery.status == .success else {
                result.axEnable = .failed
                result.blockReason = captureFailure(lasting: SelectionFocusAX.isLastingRefusal(recovery.enableStatus)
                    && SelectionFocusAX.isLastingRefusal(recovery.status))
                return done("focus_query_failed")
            }
            result.axEnable = .attempted
            (status, focus) = (recovery.status, recovery.focus)
            if status == .success {
                result.axEnable = .set
            } else if ax.isChromiumFamily(app), ax.frontmostApp() == app {
                result.copyExemptApp = app
            }
        } else if !recover, let copyExemptApp {
            // The Copy recheck: the exemption belongs to the app that earned it, never to whatever is
            // frontmost after a switch during the retries or the clipboard snapshot, readable or not.
            guard ax.frontmostApp() == copyExemptApp else {
                result.blockReason = .captureFailed
                return done("app_changed")
            }
            if unreadable { result.copyExemptApp = copyExemptApp }
        }
        // An unreadable focus cannot establish permission to synthesize Copy, except in the Chromium-family
        // app that accepted AXManualAccessibility, while it stays frontmost and secure event input stays off.
        guard status == .success, var focus else {
            if result.unreadableFocusAllowsCopy, !ax.secureInputEnabled() { return done("focus_query_failed") }
            result.copyExemptApp = nil
            // An app that accepted AXManualAccessibility may still be building its tree: that can pass.
            result.blockReason = captureFailure(lasting: result.axEnable == nil && SelectionFocusAX.isLastingRefusal(status))
            return done(focus?.failure?.rawValue ?? (status == .success ? "focus_absent" : "focus_query_failed"))
        }
        if focus.secureReadError != nil {
            // The field did not say whether it holds a password. Ask again, in the same app;
            // with no app to hold on to, waiting is not safe and the refusal stands.
            if result.pinnedApp == nil { result.pinnedApp = ax.frontmostApp() }
            var statuses: [String] = []
            while result.pinnedApp != nil, let error = focus.secureReadError,
                  statuses.count < SecureFieldEvidence.retryLimit {
                statuses.append(String(error.rawValue))
                ax.sleep(SecureFieldEvidence.retryStep)
                let isLast = statuses.count == SecureFieldEvidence.retryLimit
                let (status, next) = (isLast ? ax.queryFocusPatiently : nil)?() ?? ax.queryFocus()
                if status == .success, let next { focus = next }
            }
            fields["secure_read_retry_statuses"] = statuses.joined(separator: ",")
        }
        fields["role_ax_status"] = String(focus.roleStatus.rawValue)
        let secureInput = ax.secureInputEnabled()
        let isSecure = isSecureFocus(role: focus.role, subrole: focus.subrole, secureInput: secureInput)
            || focus.protectedContent
        result.clipboardFocusResolved = focus.secureReadError == nil
        if isSecure {
            result.blockReason = .secureField
            return done(secureInput ? "secure_input" : focus.protectedContent ? "protected_content" : "secure_role")
        } else if let app = result.pinnedApp, ax.frontmostApp() != app {
            result.blockReason = .captureFailed
            return done("app_changed")
        } else if let error = focus.secureReadError {
            fields["secure_read_status"] = String(error.rawValue)
            result.blockReason = .fieldUnchecked
            return done("secure_state_unknown")
        } else if focus.role == nil {
            result.blockReason = captureFailure(
                lasting: focus.roleStatus == .success || SelectionFocusAX.isLastingRefusal(focus.roleStatus))
            return done(focus.failure?.rawValue ?? "role_absent")
        } else if let app = result.pinnedApp, let owner = focus.ownerPID, owner != app.pid {
            // Another app's field answered, though the pinned app is in front again.
            result.blockReason = .captureFailed
            return done("app_changed")
        }
        return done("allowed")
    }

    /// Reads the selected text of the element that is focused now, and only if `pinnedApp` owns it.
    /// The owner is checked on that very element before anything is asked of it: the frontmost app before and
    /// after the read can be the same while another app's field was focused in between.
    static func readFocusedSelectedText(
        pinnedApp: SelectionFocusAX.AppIdentity?,
        trusted: () -> Bool = { AXIsProcessTrusted() },
        secureInputEnabled: () -> Bool = { IsSecureEventInputEnabled() },
        focusedElement: () -> AXUIElement? = SpeakSelectionCapture.systemFocusedElement,
        attribute: (AXUIElement, String) -> (AXError, CFTypeRef?) = { element, key in
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(element, key as CFString, &value)
            return (status, value)
        }
    ) -> SelectionRead {
        guard trusted(), let element = focusedElement() else { return .text(nil) }
        if let pinnedApp, SelectionFocusAX.ownerPID(of: element) != pinnedApp.pid { return .otherApp }
        // The focus may have moved since the preflight, so this element is checked by the same rules.
        guard let focus = SelectionFocusAX.decodeFocus(element, attribute: { attribute(element, $0) }).1,
              focus.roleStatus == .success, focus.secureReadError == nil, !focus.protectedContent,
              !isSecureFocus(role: focus.role, subrole: focus.subrole, secureInput: secureInputEnabled())
        else { return .text(nil) }
        let (status, selected) = attribute(element, kAXSelectedTextAttribute)
        return .text(status == .success && !secureInputEnabled() ? selected as? String : nil)
    }

    private static func systemFocusedElement() -> AXUIElement? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.2)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        let element = focused as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.2)
        return element
    }

    private static func postCopyShortcut() -> Bool {
        guard !IsSecureEventInputEnabled(), AXIsProcessTrusted(),
              let source = CGEventSource(stateID: .privateState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: 0x08, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 0x08, keyDown: false) else { return false }
        // Option may still be held. The synthetic chord must contain only Command.
        down.flags = .maskCommand
        up.flags = .maskCommand
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return true
    }
}
