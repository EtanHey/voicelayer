import CoreGraphics
// Post one Option (kVK_Option = 58) key-up with no flags at the HID tap, to clear a stuck Option flag left by the
// proof driver's flagged F5 events. Prints the HID flags before and after.
let src = CGEventSource(stateID: .hidSystemState)
print("before hid=\(String(CGEventSource.flagsState(.hidSystemState).rawValue, radix: 16))")
if let up = CGEvent(keyboardEventSource: src, virtualKey: 58, keyDown: false) { up.flags = []; up.type = .flagsChanged; up.post(tap: .cghidEventTap) }
usleep(200_000)
print("after hid=\(String(CGEventSource.flagsState(.hidSystemState).rawValue, radix: 16)) alt=\(CGEventSource.flagsState(.hidSystemState).contains(.maskAlternate))")
