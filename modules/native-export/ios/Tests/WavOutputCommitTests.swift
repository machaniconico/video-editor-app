import XCTest
@testable import NativeExportHelpers

final class WavOutputCommitTests: XCTestCase {
  private var dir: URL!

  override func setUpWithError() throws {
    dir = FileManager.default.temporaryDirectory.appendingPathComponent("wav-commit-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: dir)
  }

  private func contents() -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).sorted()
  }

  func testFailurePathRemovesTempAndKeepsExistingOutput() throws {
    let output = dir.appendingPathComponent("out.wav")
    let original = Data([1, 2, 3, 4])
    try original.write(to: output)
    let temp = WavOutputCommit.makeTempURL(for: output)
    try Data([9, 9]).write(to: temp)

    WavOutputCommit.cleanup(tempURL: temp) // failure path: no commit

    XCTAssertFalse(FileManager.default.fileExists(atPath: temp.path))
    XCTAssertEqual(try Data(contentsOf: output), original)
    XCTAssertEqual(contents(), ["out.wav"])
  }

  func testCleanupWithMissingTempIsHarmless() {
    let output = dir.appendingPathComponent("out.wav")
    WavOutputCommit.cleanup(tempURL: WavOutputCommit.makeTempURL(for: output))
    XCTAssertEqual(contents(), [])
  }

  func testCommitReplacesExistingOutput() throws {
    let output = dir.appendingPathComponent("out.wav")
    try Data([1, 2, 3]).write(to: output)
    let temp = WavOutputCommit.makeTempURL(for: output)
    let fresh = Data([7, 8, 9, 10, 11])
    try fresh.write(to: temp)

    try WavOutputCommit.commit(tempURL: temp, to: output)

    XCTAssertEqual(try Data(contentsOf: output), fresh)
    XCTAssertFalse(FileManager.default.fileExists(atPath: temp.path))
    XCTAssertEqual(contents(), ["out.wav"])
  }

  func testCommitMovesTempWhenNoExistingOutput() throws {
    let output = dir.appendingPathComponent("out.wav")
    let temp = WavOutputCommit.makeTempURL(for: output)
    let fresh = Data([5, 6])
    try fresh.write(to: temp)

    try WavOutputCommit.commit(tempURL: temp, to: output)

    XCTAssertEqual(try Data(contentsOf: output), fresh)
    XCTAssertFalse(FileManager.default.fileExists(atPath: temp.path))
  }

  func testTempLivesInOutputDirectoryAndIsUnique() {
    let output = dir.appendingPathComponent("out.wav")
    let a = WavOutputCommit.makeTempURL(for: output)
    let b = WavOutputCommit.makeTempURL(for: output)
    XCTAssertEqual(a.deletingLastPathComponent().standardizedFileURL, dir.standardizedFileURL)
    XCTAssertTrue(a.lastPathComponent.hasPrefix(".wav-extract-"))
    XCTAssertTrue(a.lastPathComponent.hasSuffix(".tmp"))
    XCTAssertNotEqual(a, b)
  }
}
