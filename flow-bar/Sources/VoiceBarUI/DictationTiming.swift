import Foundation

public struct DictationTiming {
    enum Trigger: String { case release, press, button }
    enum Method: String { case cursor, pasted, typed }
    struct Stop: Sendable {
        let trigger: Trigger
        let time: UInt64

        init(_ trigger: Trigger, timestamp: UInt64 = 0, observed: UInt64 = DispatchTime.now().uptimeNanoseconds) {
            self.trigger = trigger
            // Key event timestamps are uptime nanoseconds. Apply the Return poster's freshness bound
            // at the tap, before the event waits on the main queue.
            time = timestamp > 0 && timestamp <= observed && observed - timestamp <= 250_000_000
                ? timestamp : observed
        }
    }
    @TaskLocal static var hotkey: Stop?
    public static func hotkeyAction(release: Bool, timestamp: UInt64, perform: @escaping () -> Void) -> () -> Void {
        let stop = Stop(release ? .release : .press, timestamp: timestamp)
        return { $hotkey.withValue(stop, operation: perform) }
    }

    struct Sample: Sendable {
        let id: String
        let stop: Stop
        let sent, final, start, end: UInt64

        func line(_ method: Method, characters: Int) -> String {
            func ms(_ time: UInt64) -> UInt64 { (time - stop.time) / 1_000_000 }
            return "dictation_latency take_id=\(id) trigger=\(stop.trigger.rawValue) stop_sent_ms=\(ms(sent))"
                + " final_ms=\(ms(final)) insert_start_ms=\(ms(start)) insert_return_ms=\(ms(end))"
                + " method=\(method.rawValue) chars=\(characters)"
        }
    }
    private struct Pending {
        let stop: Stop
        var sent, final, start: UInt64?
    }
    private var pending: [String: Pending] = [:]

    mutating func begin(_ id: String, _ stop: Stop) {
        guard UUID(uuidString: id)?.uuidString == id, pending[id] == nil else { return }
        pending[id] = Pending(stop: stop)
    }
    mutating func retain(_ ids: Set<String>) { pending = pending.filter { ids.contains($0.key) } }
    mutating func sent(_ id: String, _ time: UInt64) {
        if pending[id]?.sent == nil { pending[id]?.sent = time }
    }
    mutating func finalReceived(_ id: String, _ time: UInt64) { pending[id]?.final = time }
    mutating func inserting(_ id: String, _ time: UInt64) { pending[id]?.start = time }
    mutating func finish(_ id: String, _ end: UInt64) -> Sample? {
        guard let p = pending.removeValue(forKey: id), let sent = p.sent, let final = p.final,
              let start = p.start, p.stop.time <= sent, sent <= final, final <= start, start <= end else { return nil }
        return Sample(id: id, stop: p.stop, sent: sent, final: final, start: start, end: end)
    }
}
