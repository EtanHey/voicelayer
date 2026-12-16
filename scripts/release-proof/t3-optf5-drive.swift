#!/usr/bin/env swift
// Verify one rendered selection before posting exactly one HID Option+F5 pair.
import AppKit
import ApplicationServices
import CryptoKit

let t3BundleID = "com.t3tools.t3code"
var keyWasPosted = false
var optionReleaseEvent: CGEvent?

func releaseOption() {
    guard keyWasPosted, let event = optionReleaseEvent else { return }
    optionReleaseEvent = nil
    event.flags = []
    event.type = .flagsChanged
    event.post(tap: .cghidEventTap)
    let flags = CGEventSource.flagsState(.hidSystemState)
    print("Option key-up posted; alternateCleared=\(!flags.contains(.maskAlternate))")
}

func refuse(_ reason: String) -> Never {
    releaseOption()
    let state = keyWasPosted ? "Option+F5 was posted; cleanup attempted" : "no Option+F5 posted"
    fputs("[t3-optf5-drive] REFUSED: \(reason); \(state)\n", stderr)
    exit(1)
}

struct T3Runtime: Codable {
    let pid: pid_t
    let launchedAt: Double
    let bundlePath: String
    let executableInode: UInt64
    let plistChangedAt: Double
    let build: String

    func matchesAdmission(_ other: T3Runtime) -> Bool {
        pid == other.pid && launchedAt == other.launchedAt && bundlePath == other.bundlePath
            && executableInode == other.executableInode
    }
}

func canonical(_ url: URL) -> URL { url.resolvingSymlinksInPath().standardizedFileURL }

func configuredT3(_ path: String) -> (app: NSRunningApplication, disk: T3Runtime, executable: URL) {
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: t3BundleID)
    guard running.count == 1, let app = running.first, !app.isTerminated else {
        refuse("expected exactly one running T3 Code process")
    }

    let configured = canonical(URL(fileURLWithPath: path))
    guard let bundle = Bundle(url: configured), bundle.bundleIdentifier == t3BundleID,
          let bundleURL = app.bundleURL, canonical(bundleURL).path == configured.path,
          let executable = bundle.executableURL.map(canonical),
          app.executableURL.map(canonical)?.path == executable.path,
          let launchDate = app.launchDate else {
        refuse("running T3 does not match the configured T3 bundle")
    }

    var binary = stat(), plist = stat()
    let plistPath = configured.appendingPathComponent("Contents/Info.plist").path
    guard stat(executable.path, &binary) == 0, stat(plistPath, &plist) == 0 else {
        refuse("cannot identify the configured T3 executable and Info.plist")
    }
    let launchedAt = launchDate.timeIntervalSince1970 * 1000
    let changedAt = Double(plist.st_ctimespec.tv_sec) * 1000 + Double(plist.st_ctimespec.tv_nsec) / 1_000_000

    // Nightly can update the plist while the admitted process keeps running.
    let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as? String ?? configured.deletingPathExtension().lastPathComponent
    let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    guard !version.isEmpty || !build.isEmpty else { refuse("configured T3 bundle has no version") }
    return (app, T3Runtime(pid: app.processIdentifier, launchedAt: launchedAt,
                           bundlePath: configured.path, executableInode: binary.st_ino,
                           plistChangedAt: changedAt, build: "\(name) \(version) (\(build))"), executable)
}

// Bind every admission check to the process mapping. A Nightly update can
// replace the executable on disk without changing the running process.
func matchingT3(_ path: String) -> (app: NSRunningApplication, runtime: T3Runtime) {
    let (_, before, executable) = configuredT3(path)
    let probe = Process(), output = Pipe()
    probe.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
    probe.arguments = ["-a", "-p", String(before.pid), "-d", "txt", "-F", "in"]
    probe.standardOutput = output
    probe.standardError = FileHandle.nullDevice
    do { try probe.run() } catch { refuse("cannot inspect the running T3 executable") }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    probe.waitUntilExit()
    let (app, disk, currentExecutable) = configuredT3(path)
    guard probe.terminationStatus == 0, before.pid == disk.pid, before.launchedAt == disk.launchedAt,
          before.bundlePath == disk.bundlePath, executable.path == currentExecutable.path else {
        refuse("T3 process changed or executable inspection failed")
    }
    return (app, matchLsof(data, disk, executable))
}

func matchLsof(_ data: Data, _ disk: T3Runtime, _ executable: URL) -> T3Runtime {
    var expectedProcess = false, textFile = false
    var inode: UInt64?, mapped: UInt64?
    for field in String(decoding: data, as: UTF8.self).split(separator: "\n") {
        switch field.first {
        case "p":
            expectedProcess = field == "p\(disk.pid)"
            textFile = false
            inode = nil
        case "f":
            textFile = expectedProcess && field == "ftxt"
            inode = nil
        case "i": inode = UInt64(field.dropFirst())
        case "n" where textFile:
            let path = field.dropFirst()
            guard path == executable.path || path == executable.path + " (deleted)" else { continue }
            guard let inode, inode > 0, mapped == nil || mapped == inode else {
                refuse("ambiguous or missing T3 executable inode")
            }
            mapped = inode
        default: break
        }
    }
    guard let mapped else { refuse("configured T3 executable is not mapped by the unique running process") }
    let updated = mapped != disk.executableInode || disk.plistChangedAt >= disk.launchedAt
    return T3Runtime(pid: disk.pid, launchedAt: disk.launchedAt, bundlePath: disk.bundlePath,
                     executableInode: mapped, plistChangedAt: disk.plistChangedAt,
                     build: updated ? "unknown (self-updated since launch)" : disk.build)
}

func printRuntime(_ identity: T3Runtime) {
    guard let data = try? JSONEncoder().encode(identity) else { refuse("cannot encode runtime") }
    print(String(decoding: data, as: UTF8.self))
}

struct Admission: Decodable {
    let collectorPid: pid_t
    let issuedAt: Double
    let receipt: String
    let expectedTextSha256: String
    let runtime: T3Runtime
}

struct ProofHost: Decodable, Equatable {
    let model: String
    let chip: String
}

struct ProofHosts: Decodable { let hosts: [ProofHost] }

func sysctlString(_ key: String) -> String? {
    var size = 0
    guard sysctlbyname(key, nil, &size, nil, 0) == 0, size > 0 else { return nil }
    var bytes = [CChar](repeating: 0, count: size)
    guard sysctlbyname(key, &bytes, &size, nil, 0) == 0 else { return nil }
    return String(cString: bytes)
}

func requireProofHost() {
    let hostsURL = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("release-proofs/proof-hosts.json")
    guard let model = sysctlString("hw.model"), let chip = sysctlString("machdep.cpu.brand_string"),
          let data = try? Data(contentsOf: hostsURL),
          let allowed = try? JSONDecoder().decode(ProofHosts.self, from: data),
          allowed.hosts.contains(ProofHost(model: model, chip: chip)) else { refuse("input requires an accepted proof host") }
}

let args = Array(CommandLine.arguments.dropFirst())
if args == ["--help"] {
    print("For a proof, use scripts/release-proof/run-try.sh RELEASE_DIR TRY_NUMBER.")
    print("--check-selection EXPECTED ACTUAL compares two strings without screen access.")
    exit(0)
}
if args.first == "--check-selection", args.count == 3 {
    guard !args[1].isEmpty, args[1].utf8.elementsEqual(args[2].utf8) else { refuse("selection does not exactly match expected text") }
    print("selection matches; check only, no input posted")
    exit(0)
}
// Offline parser check only. No app lookup, admission or input.
if args.first == "--match-lsof", args.count == 3 {
    let disk = try JSONDecoder().decode(T3Runtime.self, from: Data(args[1].utf8))
    printRuntime(matchLsof(FileHandle.standardInput.readDataToEndOfFile(), disk, URL(fileURLWithPath: args[2])))
    exit(0)
}
if args.first == "--runtime-identity", args.count == 2 {
    printRuntime(matchingT3(args[1]).runtime)
    exit(0)
}
guard args.count == 8, args[0] == "--expected-text-file", args[2] == "--t3-app",
      args[4] == "--admission", args[6] == "--collector-pid", let collectorPid = pid_t(args[7]), collectorPid > 1 else {
    refuse("input requires fresh collector admission from run-try.sh")
}
requireProofHost()
let admissionURL = URL(fileURLWithPath: args[5])
guard let data = try? Data(contentsOf: admissionURL),
      let admission = try? JSONDecoder().decode(Admission.self, from: data) else { refuse("collector admission is unavailable") }
func requireAdmission() {
    let age = Date().timeIntervalSince1970 * 1000 - admission.issuedAt
    guard admission.receipt == "release", admission.collectorPid == collectorPid,
          age >= 0, age < 120_000, kill(collectorPid, 0) == 0 else { refuse("collector admission is stale or no longer live") }
}
requireAdmission()
let configuredApp = args[3]
let (app, runtime) = matchingT3(configuredApp)
guard runtime.matchesAdmission(admission.runtime) else { refuse("T3 runtime changed since collector admission") }
guard let contents = try? String(contentsOfFile: args[1], encoding: .utf8) else { refuse("cannot read expected file") }
let expected = contents.hasSuffix("\n") || contents.hasSuffix("\r\n") ? String(contents.dropLast()) : contents
let expectedHash = SHA256.hash(data: Data(expected.utf8)).map { String(format: "%02x", $0) }.joined()
guard !expected.isEmpty, expectedHash == admission.expectedTextSha256, AXIsProcessTrusted() else {
    refuse("text differs from collector admission or Accessibility permission is unavailable")
}
func requireSameRuntime() {
    guard matchingT3(configuredApp).runtime.matchesAdmission(runtime) else { refuse("T3 runtime changed since collector admission") }
}

requireAdmission()
app.activate(options: [])
Thread.sleep(forTimeInterval: 0.5)
func frontmost() -> Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == runtime.pid && !app.isTerminated }
guard frontmost() else { refuse("T3 Code did not become frontmost") }
let root = AXUIElementCreateApplication(runtime.pid)
func value(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, name as CFString, &result) == .success else { return nil }
    return result
}
func axElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
let manual = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
let enhanced = manual == .success ? nil : AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
print("AXManualAccessibility=\(manual.rawValue); AXEnhancedUserInterface=\(enhanced.map { String($0.rawValue) } ?? "not needed")")
Thread.sleep(forTimeInterval: 1.5)
func focusedWindow() -> AXUIElement? { axElement(value(root, kAXFocusedWindowAttribute)) }
guard frontmost(), let window = focusedWindow() else { refuse("T3 has no accessible focused window") }
func requireSameFocus() {
    guard frontmost(), let focused = focusedWindow(), CFEqual(window, focused), frontmost() else {
        refuse("T3 focused window changed")
    }
}
func nodes(in window: AXUIElement) -> [AXUIElement] {
    var result: [AXUIElement] = [], pending = [window]
    while let node = pending.popLast() {
        result.append(node)
        guard result.count < 50_000 else { refuse("AX traversal bound exceeded") }
        pending.append(contentsOf: value(node, kAXChildrenAttribute) as? [AXUIElement] ?? [])
    }
    return result
}

func frame(_ node: AXUIElement) -> CGRect? {
    guard let position = value(node, kAXPositionAttribute), let size = value(node, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
          dimensions.width > 0, dimensions.height > 0 else { return nil }
    return CGRect(origin: point, size: dimensions)
}
func role(_ node: AXUIElement) -> String? { value(node, kAXRoleAttribute) as? String }

// Candidates must be rendered DOM text, with one unambiguous literal occurrence.
func webAncestry(of node: AXUIElement) -> [AXUIElement]? {
    var path = [node], current = node
    for _ in 0..<64 {
        if role(current) == "AXWebArea" { return path }
        if [kAXTextFieldRole, kAXTextAreaRole, kAXWindowRole].contains(role(current) ?? "") { return nil }
        guard let parent = axElement(value(current, kAXParentAttribute)) else { return nil }
        path.append(parent)
        current = parent
    }
    return nil
}
func renderedSentence(in tree: [AXUIElement]) -> (AXUIElement, NSRange, [AXUIElement])? {
    for targetRole in [kAXStaticTextRole, kAXGroupRole] {
        var match: (AXUIElement, NSRange, [AXUIElement])?
        for node in tree {
            guard role(node) == targetRole, let text = value(node, kAXValueAttribute) as? String,
                  let ancestry = webAncestry(of: node) else { continue }
            let string = text as NSString
            let range = string.range(of: expected, options: .literal)
            guard range.location != NSNotFound else { continue }
            let end = NSMaxRange(range)
            let tail = NSRange(location: end, length: string.length - end)
            guard match == nil, string.range(of: expected, options: .literal, range: tail).location == NSNotFound else {
                refuse("rendered sentence is ambiguous in the focused T3 window")
            }
            match = (node, range, ancestry)
        }
        if let match { return match }
    }
    return nil
}

let source = CGEventSource(stateID: .hidSystemState)
func mouseEvent(_ type: CGEventType, at point: CGPoint) -> CGEvent {
    guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
        refuse("cannot create mouse event")
    }
    return event
}

func openSidebarRow(in tree: [AXUIElement]) {
    let rows = tree.filter {
        guard role($0) == kAXStaticTextRole, let title = value($0, kAXValueAttribute) as? String else { return false }
        return title.lowercased().contains("dictation") && title.lowercased().contains("lead")
    }
    guard rows.count == 1, let title = rows.first else { refuse("dictation lead sidebar title missing or ambiguous") }
    var target = title
    for _ in 0..<5 {
        var actions: CFArray?
        if [kAXButtonRole, kAXRowRole, kAXStaticTextRole].contains(role(target) ?? ""),
           AXUIElementCopyActionNames(target, &actions) == .success,
           (actions as? [String] ?? []).contains(kAXPressAction) {
            requireAdmission()
            requireSameFocus()
            guard AXUIElementPerformAction(target, kAXPressAction as CFString) == .success else { refuse("sidebar AXPress failed") }
            print("opened proof sidebar row by AXPress")
            return
        }
        guard let parent = axElement(value(target, kAXParentAttribute)), !CFEqual(parent, window) else { break }
        target = parent
    }
    guard let rowFrame = frame(title), let windowFrame = frame(window) else { refuse("sidebar frame unavailable") }
    let point = CGPoint(x: rowFrame.midX, y: rowFrame.midY)
    guard windowFrame.contains(point) else { refuse("sidebar row is outside the focused window") }
    let down = mouseEvent(.leftMouseDown, at: point), up = mouseEvent(.leftMouseUp, at: point)
    requireAdmission()
    requireSameFocus()
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    print("opened proof sidebar row by one HID click")
}

var tree = nodes(in: window)
var sentence = renderedSentence(in: tree)
if sentence == nil {
    openSidebarRow(in: tree)
    Thread.sleep(forTimeInterval: 2)
    requireSameFocus()
    tree = nodes(in: window)
    sentence = renderedSentence(in: tree)
}
guard let (element, range, ancestry) = sentence else { refuse("sentence not found in the focused T3 window") }
func selectedText() -> String? {
    // Read from the rendered node's web area or its ancestors within that area.
    for node in ancestry.reversed() {
        if let text = value(node, kAXSelectedTextAttribute) as? String, !text.isEmpty { return text }
        if let marker = value(node, "AXSelectedTextMarkerRange") {
            var output: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(node, "AXStringForTextMarkerRange" as CFString, marker, &output) == .success,
               let text = output as? String, !text.isEmpty { return text }
        }
    }
    return nil
}
func bounds(_ offset: Int) -> CGRect? {
    var character = CFRange(location: offset, length: 1)
    var output: CFTypeRef?
    guard let parameter = AXValueCreate(.cfRange, &character),
          AXUIElementCopyParameterizedAttributeValue(element, kAXBoundsForRangeParameterizedAttribute as CFString, parameter, &output) == .success,
          let output, CFGetTypeID(output) == AXValueGetTypeID() else { return nil }
    var rect = CGRect.zero
    guard AXValueGetValue(output as! AXValue, .cgRect, &rect), rect.width > 0, rect.height > 0 else { return nil }
    return rect
}
guard let first = bounds(range.location), let last = bounds(NSMaxRange(range) - 1), let windowFrame = frame(window) else {
    refuse("exact character frames unavailable for HID drag")
}
let start = CGPoint(x: first.minX, y: first.midY), end = CGPoint(x: last.maxX, y: last.midY)
guard windowFrame.contains(start), windowFrame.contains(end) else { refuse("selection is outside the focused window") }
let moved = mouseEvent(.mouseMoved, at: start), mouseDown = mouseEvent(.leftMouseDown, at: start)
let drag = (1...20).map { step in
    let fraction = CGFloat(step) / 20
    let point = CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction)
    return mouseEvent(.leftMouseDragged, at: point)
}
let mouseUp = mouseEvent(.leftMouseUp, at: end)
requireAdmission()
requireSameFocus()
moved.post(tap: .cghidEventTap)
mouseDown.post(tap: .cghidEventTap)
for event in drag {
    event.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.01)
}
mouseUp.post(tap: .cghidEventTap)

let selectionDeadline = ProcessInfo.processInfo.systemUptime + 3
func exactSelection(_ selection: String?) -> Bool { selection?.utf8.elementsEqual(expected.utf8) == true }
while true {
    requireSameFocus()
    if exactSelection(selectedText()) { break }
    guard ProcessInfo.processInfo.systemUptime < selectionDeadline else {
        refuse("AX cannot report the exact HID-selected text within 3 seconds")
    }
    Thread.sleep(forTimeInterval: 0.1)
}
print("verified selection text through AX")

// Read only. VoiceBar owns the pasteboard during its own Copy.
let board = NSPasteboard.general
func uptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
var previousCount = board.changeCount, stableSince = uptime()
let stabilityDeadline = uptime() + 10
while uptime() - stableSince < 1.5 {
    guard uptime() < stabilityDeadline else { refuse("pasteboard did not remain stable for 1.5 seconds") }
    Thread.sleep(forTimeInterval: 0.05)
    let count = board.changeCount
    if count != previousCount {
        previousCount = count
        stableSince = uptime()
    }
}
print("pasteboard changeCount stable for 1.5 seconds; no writes performed")
guard let down = CGEvent(keyboardEventSource: source, virtualKey: 96, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: 96, keyDown: false),
      let optionUp = CGEvent(keyboardEventSource: source, virtualKey: 58, keyDown: false) else {
    refuse("cannot create Option+F5 and Option cleanup")
}
optionReleaseEvent = optionUp
defer { releaseOption() }
down.flags = .maskAlternate
up.flags = .maskAlternate

// Exclusive to this attempt. An empty marker never authorizes Option cleanup.
let markerURL = admissionURL.deletingLastPathComponent().appendingPathComponent("key-started")
let marker = open(markerURL.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
guard marker >= 0 else { refuse("cannot claim the attempt's input marker") }
defer { close(marker) }
requireSameRuntime()
requireSameFocus()
guard exactSelection(selectedText()) else { refuse("selection changed before Option+F5") }
requireSameFocus()
guard board.changeCount == previousCount else { refuse("pasteboard changed before Option+F5") }
requireAdmission()
var enteredKeyboard: UInt8 = 1
guard write(marker, &enteredKeyboard, 1) == 1 else { refuse("cannot mark the keyboard boundary") }
keyWasPosted = true
down.post(tap: .cghidEventTap)
Thread.sleep(forTimeInterval: 0.05)
up.post(tap: .cghidEventTap)
releaseOption()
print("selection admitted; posted ONE Option+F5 down/up at cghidEventTap")

let watchStart = uptime()
while uptime() - watchStart < 3 {
    let count = board.changeCount
    if count != previousCount {
        print("pasteboard t=\(Int((uptime() - watchStart) * 1000))ms count=\(count) step=\(count - previousCount)")
        previousCount = count
    }
    Thread.sleep(forTimeInterval: 0.01)
}
