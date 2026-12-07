import AudioToolbox
import AVFoundation

private struct Clip: Decodable {
    let id: Int
    let path: String
}

private struct AudioError: Error {
    let operation: String
    let status: OSStatus
}

private func check(_ status: OSStatus, _ operation: String) throws {
    if status != noErr { throw AudioError(operation: operation, status: status) }
}

/// The engine's connection stays stable even when adjacent engines/seek slices use different PCM formats.
private func decode(_ path: String, as format: AVAudioFormat) throws -> AVAudioPCMBuffer {
    var input: ExtAudioFileRef?
    try check(ExtAudioFileOpenURL(URL(fileURLWithPath: path) as CFURL, &input), "open")
    let file = input!
    defer { ExtAudioFileDispose(file) }

    var source = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout.size(ofValue: source))
    try check(ExtAudioFileGetProperty(file, kExtAudioFileProperty_FileDataFormat, &size, &source), "format")
    var client = format.streamDescription.pointee
    try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, size, &client), "client format")

    var frames: Int64 = 0
    size = UInt32(MemoryLayout.size(ofValue: frames))
    try check(ExtAudioFileGetProperty(file, kExtAudioFileProperty_FileLengthFrames, &size, &frames), "length")
    let capacity = ceil(Double(frames) * format.sampleRate / source.mSampleRate) + 4096
    guard frames > 0, capacity.isFinite, capacity <= Double(UInt32.max),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(capacity)) else {
        throw AudioError(operation: "allocate samples", status: -1)
    }
    buffer.frameLength = buffer.frameCapacity
    var read = buffer.frameCapacity
    try check(ExtAudioFileRead(file, &read, buffer.mutableAudioBufferList), "decode")
    guard read > 0, read < buffer.frameCapacity else { throw AudioError(operation: "decode extent", status: -1) }
    buffer.frameLength = read
    return buffer
}

private let reports = DispatchQueue(label: "voiceplayer.reports")
private func report(_ phase: String, _ id: Int, whileRunning engine: AVAudioEngine? = nil) {
    let timeMs = Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
    reports.async {
        // Core Audio also calls the buffer completions when a configuration
        // change flushes the stopped engine. Those buffers did not play.
        guard engine?.isRunning != false else { return }
        print("\(phase) \(id) \(timeMs)")
        fflush(stdout)
    }
}

private func run() throws {
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    engine.attach(player)
    let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    engine.connect(player, to: engine.mainMixerNode, format: format)
    player.volume = CommandLine.arguments.contains("--muted") ? 0 : 1
    // A route change invalidates the old sample timeline. The daemon reaps this
    // helper and resumes the affected clip through its ordinary seek and player path.
    let observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in
        exit(75)
    }
    defer { NotificationCenter.default.removeObserver(observer) }
    try engine.start()
    while let line = readLine() {
        let clip = try JSONDecoder().decode(Clip.self, from: Data(line.utf8))
        let audio: AVAudioPCMBuffer
        do {
            audio = try decode(clip.path, as: format)
        } catch {
            // This clip has no frames in the device queue. Earlier fences still own their audio.
            fputs("VoiceLayerReadPlayer: clip \(clip.id): \(error)\n", stderr)
            report("failed", clip.id)
            continue
        }
        let fence = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
        fence.frameLength = 1
        for channel in 0..<Int(format.channelCount) { fence.floatChannelData![channel][0] = 0 }
        // One frame gives us a second callback for the physical drain fence. The daemon can submit
        // a ready successor after render without letting a mic or another player past this fence.
        report("started", clip.id)
        player.scheduleBuffer(audio, completionCallbackType: .dataRendered) { _ in report("rendered", clip.id, whileRunning: engine) }
        player.scheduleBuffer(fence, completionCallbackType: .dataPlayedBack) { _ in report("drained", clip.id, whileRunning: engine) }
        if !player.isPlaying { player.play() }
    }
}

if CommandLine.arguments == [CommandLine.arguments[0], "--check-output"] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout.size(ofValue: device))
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
    if status != noErr {
        fputs("VoiceLayerReadPlayer: default output query failed (\(status))\n", stderr)
        exit(EXIT_FAILURE)
    }
    exit(device == kAudioObjectUnknown ? 77 : EXIT_SUCCESS)
}

do { try run() }
catch {
    fputs("VoiceLayerReadPlayer: \(error)\n", stderr)
    exit(EXIT_FAILURE)
}
