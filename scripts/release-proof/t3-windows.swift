import CoreGraphics
import Foundation
// Read-only: list T3 windows and the session lock state. Posts no events.
let ws = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
for w in ws where ((w[kCGWindowOwnerName as String] as? String) ?? "").contains("T3") {
  print(w[kCGWindowOwnerName as String] ?? "", "layer", w[kCGWindowLayer as String] ?? "", "onscreen", w[kCGWindowIsOnscreen as String] ?? "-", w[kCGWindowBounds as String] ?? "")
}
if let d = CGSessionCopyCurrentDictionary() as? [String: Any] { print("locked", d["CGSSessionScreenIsLocked"] ?? "no-key", "console", d["kCGSSessionOnConsoleKey"] ?? "") }
