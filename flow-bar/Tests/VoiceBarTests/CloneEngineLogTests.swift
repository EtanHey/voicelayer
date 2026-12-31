import Foundation
import XCTest
@testable import VoiceBar

final class CloneEngineLogTests: XCTestCase {
    func testOversizedLegacyLogIsReducedToABoundedTailOnRotation() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let logger = CloneEngineLog(url: root.appendingPathComponent("clone-engine.log"), maxBytes: 64)
        let legacy = Data(0 ..< 200)
        try legacy.write(to: logger.url)
        logger.append(Data([66])); logger.flush()
        XCTAssertEqual(try Data(contentsOf: logger.url), Data([66]))
        XCTAssertEqual(try Data(contentsOf: logger.url.appendingPathExtension("1")), legacy.suffix(64))
    }

    func testAppendPreservesExistingBytesAndRotatesOnEveryWrite() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let logger = CloneEngineLog(url: root.appendingPathComponent("clone-engine.log"), maxBytes: 64)
        logger.append(Data(repeating: 65, count: 40)); logger.flush()
        logger.append(Data(repeating: 66, count: 10)); logger.flush()
        XCTAssertEqual(try Data(contentsOf: logger.url), Data(repeating: 65, count: 40) + Data(repeating: 66, count: 10))
        logger.append(Data(repeating: 67, count: 40)); logger.flush()
        XCTAssertEqual(try Data(contentsOf: logger.url.appendingPathExtension("1")).count, 50)
        XCTAssertEqual(try Data(contentsOf: logger.url).count, 40)
        let oversized = Data(0 ..< 200)
        logger.append(oversized); logger.flush()
        XCTAssertEqual(try Data(contentsOf: logger.url.appendingPathExtension("1")), oversized[128 ..< 192])
        XCTAssertEqual(try Data(contentsOf: logger.url), oversized.suffix(8))
    }
}
