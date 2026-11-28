import AppKit
import SwiftUI

/// Native settings navigation shared by the production app and the isolated development host.
struct SettingsNavigationShell<Detail: View>: View {
    @Binding var selection: SettingsTab
    @State private var isFooterHovered = false
    @State private var showsErrorDetails = false
    let footer: VoiceBarFooterPresentation
    let installedVersion: VoiceBarInstalledVersion
    let versionStatus: VoiceBarVersionStatus?
    @ViewBuilder let detail: Detail

    init(
        selection: Binding<SettingsTab>,
        footer: VoiceBarFooterPresentation,
        installedVersion: VoiceBarInstalledVersion = .current(),
        versionStatus: VoiceBarVersionStatus? = nil,
        @ViewBuilder detail: () -> Detail
    ) {
        _selection = selection
        self.footer = footer
        self.installedVersion = installedVersion
        self.versionStatus = versionStatus
        self.detail = detail()
    }

    var body: some View {
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                // AIDEV-NOTE: Native List(selection:) owns ↑/↓ and the AX selected row; the label keeps P07's
                // explicit white-on-accent pill so the selected icon stays readable (R5) in every focus state.
                List(SettingsTab.allCases, selection: Binding<SettingsTab?>(
                    get: { selection },
                    set: { if let tab = $0 { selection = tab } }
                )) { tab in
                    HStack(spacing: 10) {
                        Image(systemName: tab.systemImage)
                            .symbolRenderingMode(.monochrome)
                            .foregroundColor(selection == tab ? .white : .secondary)
                            .frame(width: 20)
                        Text(tab.title)
                            .foregroundColor(selection == tab ? .white : .primary)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 32)
                    .background(selection == tab ? Color.accentColor : Color.clear,
                                in: RoundedRectangle(cornerRadius: 8))
                    .background(SidebarNativeHighlightSuppressor())
                    .tag(tab)
                    .listRowSeparator(.hidden)
                }
                .listStyle(.sidebar)

                Divider()
                Button {
                    if footer.errorDetails != nil {
                        showsErrorDetails = true
                    } else {
                        selection = .general
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        VoiceBarStatusIndicator(presentation: footer)
                        SettingsVersionFooter(installed: installedVersion, status: versionStatus)
                    }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(isFooterHovered ? AnyShapeStyle(.quaternary) : AnyShapeStyle(Color.clear),
                                    in: RoundedRectangle(cornerRadius: 8))
                        .padding(4)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { isFooterHovered = $0 }
                .accessibilityLabel(footer.errorDetails != nil ? "Show error details" : "Open General settings")
                .accessibilityValue("\(footer.status). VoiceBar \(installedVersion.label). \(versionStatus?.message ?? "")")
                .help("VoiceBar \(installedVersion.label). \(versionStatus?.message ?? "")\n" +
                      (footer.errorDetails != nil ? "Show full current error details" : "Open General settings for permissions and setup"))
                .popover(isPresented: $showsErrorDetails) {
                    if let details = footer.errorDetails {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text("Error details").font(.headline)
                                Spacer()
                                SettingsCopyButton(text: details, label: "error details")
                            }
                            ScrollView {
                                Text(verbatim: details)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(maxHeight: 280)
                        }
                        .padding(16)
                        .frame(width: 380)
                    }
                }
                .onChange(of: footer.errorDetails) { _, _ in showsErrorDetails = false }
            }
            .frame(width: 172)

            Divider()

            detail
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

/// Keeps the native table selection (arrow keys, the AX selected row) but stops the table drawing its own
/// highlight, which would ring the row's white-on-accent pill (P07 R5) with a second, darker one.
private struct SidebarNativeHighlightSuppressor: NSViewRepresentable {
    final class Probe: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            var ancestor = superview
            while let view = ancestor, !(view is NSTableView) {
                ancestor = view.superview
            }
            (ancestor as? NSTableView)?.selectionHighlightStyle = .none
        }
    }

    func makeNSView(context: Context) -> Probe {
        Probe()
    }

    func updateNSView(_ nsView: Probe, context: Context) {}
}

public enum SettingsDictionarySource: Hashable, Sendable {
    case user
    case included
    case unknown

    var title: String {
        switch self {
        case .user:
            "Your terms"
        case .included:
            "Included terms"
        case .unknown:
            "Terms"
        }
    }
}

/// Reported 2026-11-02: keep version and update status together. Lane A shows the full
/// version, short SHA and status without truncation.
struct SettingsVersionFooter: View {
    let installed: VoiceBarInstalledVersion
    let status: VoiceBarVersionStatus?
    var describe: VoiceBarGitDescribe? = .current()

    static func line(installed: VoiceBarInstalledVersion, status: VoiceBarVersionStatus?,
                     describe: VoiceBarGitDescribe? = nil) -> String {
        let version = "VoiceBar \(installed.version ?? "Unknown")"
        let build = VoiceBarBuildLine.isRelease(installed: installed, describe: describe) ? nil : describe
        guard let text = statusText(status, describe: build) else { return version }
        return "\(version) · \(text)"
    }

    /// Sentence case for the sidebar: "Up to date", "Ahead of release by 14 commits", "Update available".
    static func statusText(_ status: VoiceBarVersionStatus?, describe: VoiceBarGitDescribe?) -> String? {
        if let describe, describe.commitsAhead > 0 || describe.isDirty, let status, !status.isUpdateAvailable,
           let text = VoiceBarBuildLine.status(status, describe: describe) {
            return text.prefix(1).uppercased() + text.dropFirst()
        }
        return status?.sidebarMessage
    }

    var body: some View {
        let isRelease = VoiceBarBuildLine.isRelease(installed: installed, describe: describe)
        VStack(alignment: .leading, spacing: 1) {
            Text(Self.identity(installed: installed, describe: describe))
                .monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
            if let status, let text = Self.statusText(status, describe: isRelease ? nil : describe) {
                Text(text)
                    .foregroundStyle(tint(status))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.system(size: 10))
        .foregroundStyle(.secondary)
        .help(isRelease ? "\(Self.identity(installed: installed, describe: describe)). \(status?.message ?? "")"
            : "VoiceBar \(installed.label). \(status?.message ?? "")")
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isRelease ? Self.identity(installed: installed, describe: describe)
            : "VoiceBar \(installed.label)")
        .accessibilityValue(status?.message ?? "")
    }

    static func identity(installed: VoiceBarInstalledVersion, describe: VoiceBarGitDescribe?) -> String {
        let commit = VoiceBarBuildLine.isRelease(installed: installed, describe: describe) ? nil : installed.shortCommit
        return ["VoiceBar \(installed.version ?? "Unknown")", commit]
            .compactMap { $0 }.joined(separator: " · ")
    }

    /// Quiet unless there is something to do: only an available update takes the accent colour.
    private func tint(_ status: VoiceBarVersionStatus) -> Color {
        switch status {
        case .available: .accentColor
        case .checking, .latest, .ahead, .couldNotCheck: .secondary
        }
    }
}

extension VoiceBarVersionStatus {
    var isUpdateAvailable: Bool {
        if case .available = self { return true }
        return false
    }

    var sidebarMessage: String {
        switch self {
        case .checking: "Checking…"
        case .latest: "Up to date"
        case .ahead: "Ahead of release"
        case .available: "Update available"
        case .couldNotCheck: "Check failed"
        }
    }
}
