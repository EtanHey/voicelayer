import Foundation

/// Chromium-family hosts (Chrome, Electron, CEF), recognised from the app bundle.
///
/// One detector serves both Speak Selection's AX preflight (whose unreadable-focus Copy
/// exemption relies on Chromium's secure-input behaviour) and dictation delivery.
/// An Electron app may rename its framework (ChatGPT.app, `com.openai.codex`, ships
/// "Codex Framework.framework"), and so may a browser (Helium ships "Helium Framework.framework").
/// Such a bundle counts only when one framework carries Chromium's own runtime data, plus either
/// that framework's V8 startup snapshot or a regular-file `Resources/app.asar`; an archive
/// resource alone is not evidence of Chromium (PASTE2 R1).
///
/// Being in this family does not mean the app accepts AXManualAccessibility. That attribute is
/// Electron's: Chrome and Helium answer kAXErrorAttributeUnsupported (-25205) and need the app-role
/// read in `SelectionFocusAX.enableManualAccessibility` instead.
public enum ChromiumFamilyApps {
    private static let copyPreferredBrowserBundleIDs = [
        "net.imput.helium", "com.google.Chrome", "company.thebrowser.Browser",
        "com.brave.Browser", "com.microsoft.edgemac", "org.chromium.Chromium",
    ]

    public static func prefersCopy(bundleIdentifier: String) -> Bool {
        copyPreferredBrowserBundleIDs.contains {
            bundleIdentifier == $0 || bundleIdentifier.hasPrefix($0 + ".")
        }
    }

    public static let frameworks = [
        "Electron Framework.framework", "Chromium Embedded Framework.framework", "Chromium Framework.framework",
        "Google Chrome Framework.framework", "Microsoft Edge Framework.framework", "Brave Browser Framework.framework",
    ]

    /// Files every Chromium runtime loads from its framework's Resources.
    static let chromiumRuntimeData = ["icudtl.dat", "resources.pak"]

    public static func contains(bundleURL: URL?) -> Bool {
        guard let contents = bundleURL?.appendingPathComponent("Contents") else { return false }
        let fileManager = FileManager.default
        let frameworkDirectory = contents.appendingPathComponent("Frameworks")
        if frameworks.contains(where: {
            fileManager.fileExists(atPath: frameworkDirectory.appendingPathComponent($0).path)
        }) {
            return true
        }
        guard let embedded = try? fileManager.contentsOfDirectory(atPath: frameworkDirectory.path) else {
            return false
        }
        let hasArchive = isRegularFile(contents.appendingPathComponent("Resources/app.asar"))
        return embedded.contains { name in
            guard name.hasSuffix(" Framework.framework") else { return false }
            let resources = frameworkDirectory.appendingPathComponent("\(name)/Resources")
            return chromiumRuntimeData.allSatisfy { isRegularFile(resources.appendingPathComponent($0)) }
                && (hasArchive || hasV8Snapshot(in: resources))
        }
    }

    /// `v8_context_snapshot.arm64.bin`, `v8_context_snapshot.x86_64.bin` or the unsuffixed name.
    private static func hasV8Snapshot(in resources: URL) -> Bool {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: resources.path)) ?? []
        return names.contains {
            $0.hasPrefix("v8_context_snapshot") && $0.hasSuffix(".bin")
                && isRegularFile(resources.appendingPathComponent($0))
        }
    }

    private static func isRegularFile(_ url: URL) -> Bool {
        (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true
    }
}
