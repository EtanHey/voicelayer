import ApplicationServices
import Foundation

/// What one focused field says about holding a password: its subrole and AXProtectedContent.
///
/// A field that lacks an attribute (noValue, attributeUnsupported) has answered, and most text boxes lack
/// AXProtectedContent. A read that failed (a timeout, an error, a malformed value) has not: the field may be a
/// password box, so nothing may be read from it, copied out of it or typed into it.
struct SecureFieldEvidence: Equatable {
    static let protectedAttribute = "AXProtectedContent"
    /// Further reads after a failed one, and the wait before each.
    static let retryLimit = 3
    static let retryStep: TimeInterval = 0.1
    /// The message timeout of the synchronous read below, which runs on the main thread.
    static let messageTimeout: Float = 0.25
    /// The last round waits longer, so an app that is only slow is not refused.
    static let lastMessageTimeout: Float = 1

    var subrole: String?
    var protectedContent = false
    /// Set when the attribute's last read failed; nil when it was answered or is absent.
    var subroleError: AXError?
    var protectedError: AXError?

    var isSecure: Bool { subrole == (kAXSecureTextFieldSubrole as String) || protectedContent }
    /// The failed read that leaves the question open. Positive evidence settles it whatever else failed.
    var unresolvedError: AXError? { isSecure ? nil : subroleError ?? protectedError }

    static func failure(status: AXError, value: CFTypeRef?, isValid: (CFTypeRef) -> Bool) -> AXError? {
        switch status {
        case .noValue, .attributeUnsupported: return nil
        case .success: return value.map(isValid) == false ? .failure : nil
        default: return status
        }
    }

    mutating func readSubrole(_ attribute: (String) -> (AXError, CFTypeRef?)) {
        let (status, value) = attribute(kAXSubroleAttribute)
        subrole = status == .success ? value as? String : nil
        subroleError = Self.failure(status: status, value: value) { $0 is String }
    }

    mutating func readProtectedContent(_ attribute: (String) -> (AXError, CFTypeRef?)) {
        let (status, value) = attribute(Self.protectedAttribute)
        protectedContent = status == .success && value as? Bool == true
        protectedError = Self.failure(status: status, value: value) { $0 as? Bool != nil }
    }

    /// Reads both, and reads a failed one again up to `retryLimit` times. Each round stops at its first failure.
    /// A field that answers costs two reads and no wait. An app that never answers costs 3 × 0.25 s, 3 × 0.1 s
    /// of waiting and the last 1 s: about 2.1 s. The worst case is an app that needs almost all of the last
    /// second for the first attribute and then as long for the second: about 3.1 s.
    static func read(attribute: (_ name: String, _ timeout: Float) -> (AXError, CFTypeRef?),
                     sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }) -> SecureFieldEvidence {
        var evidence = SecureFieldEvidence()
        var needsSubrole = true
        for round in 0...retryLimit {
            if round > 0 { sleep(retryStep) }
            let timeout = round == retryLimit ? lastMessageTimeout : messageTimeout
            if needsSubrole {
                evidence.readSubrole { attribute($0, timeout) }
                if evidence.isSecure { return evidence }
                if evidence.subroleError != nil { continue }
                needsSubrole = false
            }
            evidence.readProtectedContent { attribute($0, timeout) }
            if evidence.protectedError == nil { return evidence }
        }
        return evidence
    }

    static func read(_ element: AXUIElement) -> SecureFieldEvidence {
        // Zero returns this element to the default timeout for the reads that follow.
        defer { AXUIElementSetMessagingTimeout(element, 0) }
        return read(attribute: { name, timeout in
            AXUIElementSetMessagingTimeout(element, timeout)
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
            return (status, value)
        })
    }
}
