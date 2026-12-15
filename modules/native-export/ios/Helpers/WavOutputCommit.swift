import Foundation

// Crash-safe output for the WAV extractor: decode into a sibling temp file, then swap it in only
// after success. A pre-existing output file is never deleted on a failure path.
enum WavOutputCommit {
  // Same directory as the output so the final move/replace stays on one volume (atomic).
  static func makeTempURL(for outputURL: URL) -> URL {
    outputURL.deletingLastPathComponent()
      .appendingPathComponent(".wav-extract-\(UUID().uuidString).tmp")
  }

  // Replaces an existing output atomically, otherwise moves the temp into place.
  static func commit(tempURL: URL, to outputURL: URL) throws {
    let manager = FileManager.default
    if manager.fileExists(atPath: outputURL.path) {
      _ = try manager.replaceItemAt(outputURL, withItemAt: tempURL)
    } else {
      try manager.moveItem(at: tempURL, to: outputURL)
    }
  }

  // Removes only the temp file; callers never pass the real output path.
  static func cleanup(tempURL: URL) {
    if FileManager.default.fileExists(atPath: tempURL.path) {
      try? FileManager.default.removeItem(at: tempURL)
    }
  }
}
