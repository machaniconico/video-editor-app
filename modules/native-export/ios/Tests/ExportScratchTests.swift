import Foundation
import XCTest
@testable import NativeExportHelpers

final class ExportScratchTests: XCTestCase {
  func testSweepOnlyRemovesNativeScratchDirectories() throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: root) }

    let old = ExportScratch.make(in: root)
    let unrelated = root.appendingPathComponent("user-NativeExport-old", isDirectory: true)
    let matchingFile = ExportScratch.make(in: root)
    let output = root.appendingPathComponent("export_123.partial.mp4")
    let link = ExportScratch.make(in: root)
    for directory in [old, unrelated] {
      try files.createDirectory(at: directory, withIntermediateDirectories: false)
    }
    try Data().write(to: old.appendingPathComponent("silence.caf"))
    try Data().write(to: matchingFile)
    try Data().write(to: output)
    try files.createSymbolicLink(at: link, withDestinationURL: unrelated)

    ExportScratch.sweep(in: root, keeping: ExportScratch.make(in: root))

    XCTAssertFalse(files.fileExists(atPath: old.path))
    for entry in [unrelated, matchingFile, output, link] {
      XCTAssertTrue(files.fileExists(atPath: entry.path), entry.lastPathComponent)
    }
  }

  func testSweepKeepsDirectoriesWithoutUUIDSuffix() throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try files.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? files.removeItem(at: root) }

    let directories = ["NativeExport-notauuid", "NativeExport-backup", "NativeExport-\(UUID())-backup"].map {
      root.appendingPathComponent($0, isDirectory: true)
    }
    let contents = Data([1])
    for directory in directories {
      try files.createDirectory(at: directory, withIntermediateDirectories: false)
      try contents.write(to: directory.appendingPathComponent("keep.txt"))
    }

    ExportScratch.sweep(in: root, keeping: ExportScratch.make(in: root))

    for directory in directories {
      let file = directory.appendingPathComponent("keep.txt")
      XCTAssertEqual(try Data(contentsOf: file), contents, directory.lastPathComponent)
    }
  }

  func testSweepKeepsCurrentJobScratch() throws {
    let files = FileManager.default
    let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let current = ExportScratch.make(in: root)
    let old = ExportScratch.make(in: root)
    try files.createDirectory(at: current, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: root) }
    try files.createDirectory(at: old, withIntermediateDirectories: false)

    ExportScratch.sweep(in: root, keeping: current)

    XCTAssertTrue(files.fileExists(atPath: current.path))
    XCTAssertFalse(files.fileExists(atPath: old.path))
  }
}
