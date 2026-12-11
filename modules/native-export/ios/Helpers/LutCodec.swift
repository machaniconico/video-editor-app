import CommonCrypto
import Foundation

// A `luts` entry is a 33x33x33 table of RGB bytes, R fastest, as unpadded Base64. Its id is the
// lowercase SHA-256 hex of those bytes.
enum LutCodec {
  static let dimension = 33
  static let byteCount = dimension * dimension * dimension * 3
  // The byte count is a multiple of 3, so the Base64 text needs no padding.
  static let characterCount = byteCount / 3 * 4

  static func isId(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  // The length and alphabet are checked first, so nothing larger than one table is ever decoded.
  static func decode(_ id: String, _ data: String) throws -> Data {
    guard data.utf8.count == characterCount, data.utf8.allSatisfy(isBase64),
          let bytes = Data(base64Encoded: data), bytes.count == byteCount,
          sha256Hex(bytes) == id else {
      throw ExportFailure("E_PLAN_INVALID", "Invalid render plan")
    }
    return bytes
  }

  // RGBA Float32 for CIColorCube, in the table's own order (R fastest), with alpha 1.
  static func cubeData(_ bytes: Data) -> Data {
    let table = [UInt8](bytes)
    var values = [Float](repeating: 1, count: table.count / 3 * 4)
    for node in 0..<(table.count / 3) {
      for channel in 0..<3 {
        values[node * 4 + channel] = Float(table[node * 3 + channel]) / 255
      }
    }
    return values.withUnsafeBufferPointer { Data(buffer: $0) }
  }

  // A-Z a-z 0-9 + / only: no padding, whitespace or URL-safe characters.
  private static func isBase64(_ byte: UInt8) -> Bool {
    switch byte {
    case 65...90, 97...122, 48...57, 43, 47: return true
    default: return false
    }
  }

  private static func sha256Hex(_ data: Data) -> String {
    var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
    data.withUnsafeBytes { _ = CC_SHA256($0.baseAddress, CC_LONG($0.count), &digest) }
    return digest.map { String(format: "%02x", $0) }.joined()
  }
}
