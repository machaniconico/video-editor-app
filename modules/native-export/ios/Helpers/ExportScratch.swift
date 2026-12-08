import Foundation

enum ExportScratch {
  private static let prefix = "NativeExport-"

  static func make(in directory: URL) -> URL {
    directory.appendingPathComponent(prefix + UUID().uuidString, isDirectory: true)
  }

  static func sweep(in directory: URL, keeping current: URL) {
    let files = FileManager.default
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
    guard let entries = try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) else {
      return
    }
    for entry in entries where entry.lastPathComponent.hasPrefix(prefix)
      && entry.lastPathComponent != current.lastPathComponent {
      guard UUID(uuidString: String(entry.lastPathComponent.dropFirst(prefix.count))) != nil,
            let values = try? entry.resourceValues(forKeys: keys),
            values.isDirectory == true, values.isSymbolicLink == false else { continue }
      try? files.removeItem(at: entry)
    }
  }
}
