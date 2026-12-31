import AppKit
import ApplicationServices
import VoiceBarUI

/// Read values and check password attributes on the worker. Main compares focus at the actual post.
final class ListDeliveryAXWorker {
    private static let queue = DispatchQueue(label: "com.voicelayer.list-delivery.ax", qos: .userInitiated)
    private let pid: pid_t
    private let eligibility: DictationFocusedTargetEligibility?
    private var checkedSegment = false // Main only. A queued plain batch skips the worker.
    private var target: AXUIElement?
    private var enabledManualAccessibility = false
    private let focusReader: (() -> AXUIElement?)?
    private let subroleReader: ((AXUIElement) -> String?)?
    private let roleReader: ((AXUIElement) -> String?)?
    private let protectedReader: ((AXUIElement) -> Bool)?
    private let valueReader: ((AXUIElement) -> String?)?
    private let enableManualAccessibility: (() -> Void)?
    private let chromium: () -> Bool
    init(pid: pid_t, eligibility: DictationFocusedTargetEligibility? = nil,
         focusReader: (() -> AXUIElement?)? = nil,
         subroleReader: ((AXUIElement) -> String?)? = nil, valueReader: ((AXUIElement) -> String?)? = nil,
         chromium: (() -> Bool)? = nil, enableManualAccessibility: (() -> Void)? = nil,
         roleReader: ((AXUIElement) -> String?)? = nil, protectedReader: ((AXUIElement) -> Bool)? = nil) {
        self.eligibility = eligibility
        self.pid = pid; self.focusReader = focusReader; self.subroleReader = subroleReader
        self.roleReader = roleReader; self.protectedReader = protectedReader
        self.valueReader = valueReader; self.enableManualAccessibility = enableManualAccessibility
        self.chromium = chromium ?? { ChromiumFamilyApps.contains(bundleURL: NSRunningApplication(processIdentifier: pid)?.bundleURL) }
    }

    /// Invoked on main after the event batch has been built, including queued single batches.
    func matchesForPost() -> Bool {
        if checkedSegment, let pin = eligibility?.listTarget { return pin.isFocused() }
        return eligibility?.matchesCurrentFocus() ?? true
    }

    private func focused() -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var value: CFTypeRef?
        let element: AXUIElement?
        if let focusReader { element = focusReader() }
        else if AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .success,
                let value, CFGetTypeID(value) == AXUIElementGetTypeID() { element = (value as! AXUIElement) }
        else { element = nil }
        guard let element else {
            if !enabledManualAccessibility,
               chromium() {
                enabledManualAccessibility = true
                if let enableManualAccessibility { enableManualAccessibility() }
                else { AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) }
                return focused()
            }
            return nil
        }
        if focusReader == nil { AXUIElementSetMessagingTimeout(element, 0.25) }
        return element
    }
    private func read(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        return (status, value)
    }
    /// The same secure predicate as typing eligibility (subrole or AXProtectedContent)
    /// plus a secure role: the value of such a field is never read, nor is the value of a field that
    /// did not answer. List delivery then declines and plain typing makes its own check.
    private func isSecure(_ element: AXUIElement) -> Bool {
        let secure = kAXSecureTextFieldSubrole as String
        var evidence = SecureFieldEvidence()
        if let subroleReader { evidence.subrole = subroleReader(element) }
        else { evidence.readSubrole { read(element, $0) } }
        if let protectedReader { evidence.protectedContent = protectedReader(element) }
        else { evidence.readProtectedContent { read(element, $0) } }
        let role = roleReader.map { $0(element) } ?? read(element, kAXRoleAttribute).1 as? String
        return role == secure || evidence.isSecure || evidence.unresolvedError != nil
    }
    private func read(_ element: AXUIElement) -> String? {
        guard !isSecure(element) else { return nil }
        if let valueReader { return valueReader(element) }
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value) == .success else { return nil }
        return value as? String
    }
    func request(_ request: ListDeliveryMachine.Request, completion: @escaping (ListDeliveryMachine.Reply) -> Void) {
        Self.queue.async { [self] in
            var same = false
            var value: String?
            switch request.kind {
            case .capture:
                if let element = focused(), eligibility?.listTarget?.accepts(element) != false,
                   let text = read(element) {
                    target = element; same = true; value = text
                }
            case .read:
                // Read the captured element, never the newly focused element.
                if let target { value = read(target); same = value != nil }
            case .check:
                if let target, eligibility?.listTarget != nil {
                    same = !isSecure(target)
                } else if let target, let current = focused() { same = CFEqual(target, current) }
            }
            let reply = ListDeliveryMachine.Reply(request: request, same: same, value: value,
                                                   completed: ProcessInfo.processInfo.systemUptime)
            DispatchQueue.main.async { [self] in
                if request.kind == .check { checkedSegment = reply.same }
                completion(reply)
            }
        }
    }
}

/// A main-local activation epoch catches change-and-change-back during an AX request.
final class ListDeliveryActivationEpoch {
    private(set) var value: UInt64 = 0
    private var observer: NSObjectProtocol?
    init() {
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.value += 1 }
    }
    deinit { if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) } }
}
