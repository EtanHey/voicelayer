import CoreGraphics
// Read-only: report modifier flags currently held at the HID state. Posts nothing.
let f = CGEventSource.flagsState(.hidSystemState), c = CGEventSource.flagsState(.combinedSessionState)
print("hid=\(String(f.rawValue, radix: 16)) combined=\(String(c.rawValue, radix: 16)) alt_hid=\(f.contains(.maskAlternate)) alt_combined=\(c.contains(.maskAlternate))")
