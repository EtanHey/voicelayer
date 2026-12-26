import Foundation

/// Dictations no daemon came for (w99): a queued second take he cancelled, a refused `record`, a take nobody fetched
/// in time, or the rest of one whose daemon went away. Each becomes a WAV in the state directory, for this user only.
/// The daemon archives it and removes the file (`src/kept-takes.ts`), at once or when it next connects.
struct KeptTake {
    var takeID: String
    var startedAt: Date
    var cancelled: Bool
    var format: PressRecorderFormat
    var chunks: [[Int16]]

    static func directory(in stateDirectory: String) -> String { "\(stateDirectory)/kept-takes" }

    /// Only a complete file gets the name the daemon looks for.
    func write(to directory: String) throws {
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let id = takeID.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }.prefix(64)
        let name = "kept-\(Int(startedAt.timeIntervalSince1970 * 1000))-\(cancelled ? "cancelled" : "captured")-\(id.isEmpty ? "take" : id).wav"
        let partial = "\(directory)/\(name).partial"
        guard FileManager.default.createFile(atPath: partial, contents: nil, attributes: [.posixPermissions: 0o600]),
              let file = FileHandle(forWritingAtPath: partial) else { throw CocoaError(.fileWriteUnknown) }
        defer { try? file.close() }
        try file.write(contentsOf: header)
        for chunk in chunks { try file.write(contentsOf: chunk.withUnsafeBytes { Data($0) }) }
        try file.synchronize()
        try FileManager.default.moveItem(atPath: partial, toPath: "\(directory)/\(name)")
    }

    private var header: Data {
        let bytes = UInt32(clamping: chunks.reduce(0) { $0 + $1.count } * 2), frame = format.channels * 2
        var data = Data()
        func put(_ text: String) { data.append(contentsOf: text.utf8) }
        func put(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        func put(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        put("RIFF"); put(36 &+ bytes); put("WAVEfmt "); put(UInt32(16)); put(UInt16(1)); put(UInt16(format.channels))
        put(UInt32(format.sampleRate)); put(UInt32(format.sampleRate * frame)); put(UInt16(frame)); put(UInt16(16))
        put("data"); put(bytes)
        return data
    }
}
