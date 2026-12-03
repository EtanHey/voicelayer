import SwiftUI
import AppKit

/// The one Settings drawer: General › Advanced's look and animation, used by every expandable section.
///
/// AIDEV-NOTE: Ported from BrainBar's `BrainBarDisclosureRow` (brainlayer d5f64052, PR #889).
/// The stock macOS `DisclosureGroup` only toggles from its tiny caret: a click on the title or
/// the rest of the row does nothing, and VoiceOver's AXPress reported success without
/// expanding it (R4 UI pass finding 11). Keep the full-width content shape, and never make the
/// row separately focusable: that is what left BrainBar's mouse-click focus ring behind.
/// Design decision 2026-10-19 (SETUI1): reuse this disclosure row throughout Settings.
struct SettingsDisclosureRow<Content: View>: View {
    let title: String
    @Binding var isExpanded: Bool
    let animation: Animation?
    @ViewBuilder let content: () -> Content

    init(_ title: String, isExpanded: Binding<Bool>, animation: Animation? = .easeInOut(duration: 0.2), @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        _isExpanded = isExpanded
        self.animation = animation
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsDisclosureHeader(title, isExpanded: $isExpanded, animation: animation)
            if isExpanded {
                content().transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The drawer's header on its own, for a list that must keep its rows lazy (the Dictionary): the caller
/// places the rows itself, directly in its `LazyVStack`, under `if isExpanded`.
/// Where a disclosure header draws its chevron: `leading` inset, a column `width`, then `spacing` before the title.
struct SettingsDisclosureGlyphColumn: Equatable {
    var leading: CGFloat = 0
    var width: CGFloat = 12
    var spacing: CGFloat = 8
}

struct SettingsDisclosureHeader<Label: View>: View {
    let title: String
    @Binding var isExpanded: Bool
    /// false: nothing to open (the chevron keeps its column but is hidden, and the row is not a button).
    let isEnabled: Bool
    let hint: String?
    let animation: Animation?
    let glyphColumn: SettingsDisclosureGlyphColumn
    @ViewBuilder let label: () -> Label

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        _ title: String,
        isExpanded: Binding<Bool>,
        isEnabled: Bool = true,
        hint: String? = nil,
        animation: Animation? = .easeInOut(duration: 0.2),
        glyphColumn: SettingsDisclosureGlyphColumn = SettingsDisclosureGlyphColumn(),
        @ViewBuilder label: @escaping () -> Label
    ) {
        self.glyphColumn = glyphColumn
        self.title = title
        _isExpanded = isExpanded
        self.isEnabled = isEnabled
        self.hint = hint
        self.animation = animation
        self.label = label
    }

    var body: some View {
        if isEnabled {
            Button {
                withAnimation(reduceMotion || NSApp.currentEvent?.type == .keyDown ? nil : animation) {
                    isExpanded.toggle()
                }
            } label: {
                row
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
            .accessibilityHint(hint ?? (isExpanded ? "Collapse" : "Expand"))
        } else {
            row.accessibilityElement(children: .combine)
        }
    }

    private var row: some View {
        HStack(spacing: glyphColumn.spacing) {
            Image(systemName: "chevron.right")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(NotchInk.note)
                .frame(width: glyphColumn.width, height: 12)
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                .opacity(isEnabled ? 1 : 0)
                .accessibilityHidden(true)
            label()
            Spacer(minLength: 0)
        }
        .padding(.leading, glyphColumn.leading)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

extension SettingsDisclosureHeader where Label == Text {
    init(_ title: String, isExpanded: Binding<Bool>, isEnabled: Bool = true, hint: String? = nil, animation: Animation? = .easeInOut(duration: 0.2),
         glyphColumn: SettingsDisclosureGlyphColumn = SettingsDisclosureGlyphColumn()) {
        self.init(title, isExpanded: isExpanded, isEnabled: isEnabled, hint: hint, animation: animation,
                  glyphColumn: glyphColumn) { Text(title) }
    }
}
