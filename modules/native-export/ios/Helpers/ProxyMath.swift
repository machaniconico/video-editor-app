import Foundation

enum ProxyMath {
  static let version = 1, minEdge = 16, maxSourceEdge = 16384, maxLongEdge = 1920
  static let audioBitrate = 128000, keyframeIntervalSec = 1
  struct Size: Equatable {
    let width: Int
    let height: Int
  }

  private static func edge(_ n: Double) -> Bool {
    n >= Double(minEdge) && n <= Double(maxSourceEdge) && n.rounded() == n
  }

  static func orientedSize(codedWidth: Double, codedHeight: Double, rotationDegrees: Double) -> Size? {
    guard edge(codedWidth), edge(codedHeight), rotationDegrees.truncatingRemainder(dividingBy: 90) == 0 else { return nil }
    return rotationDegrees.truncatingRemainder(dividingBy: 180) == 0
      ? Size(width: Int(codedWidth), height: Int(codedHeight))
      : Size(width: Int(codedHeight), height: Int(codedWidth))
  }

  static func computeProxyDimensions(srcWidth: Double, srcHeight: Double, maxResolution: Double) -> Size? {
    guard edge(srcWidth), edge(srcHeight), maxResolution == 480 || maxResolution == 720 else { return nil }
    let s = Int(min(srcWidth, srcHeight)), l = Int(max(srcWidth, srcHeight))
    let c = maxLongEdge, m = Int(maxResolution)
    let short: Int, long: Int
    if s <= m && l <= c {
      short = s - s % 2
      long = l - l % 2
    } else if c*s < m*l {
      long = c
      short = 2*((s*c+l)/(2*l))
    } else {
      short = m
      long = 2*((l*m+s)/(2*s))
    }
    guard short >= minEdge else { return nil }
    return srcWidth >= srcHeight ? Size(width: long, height: short) : Size(width: short, height: long)
  }

  static func computeProxyBitrate(maxResolution: Double, quality: String) -> Int? {
    guard quality == "fast" || quality == "balanced" else { return nil }
    switch maxResolution {
    case 480: return quality == "fast" ? 1000000 : 1800000
    case 720: return quality == "fast" ? 2000000 : 3500000
    default: return nil
    }
  }

  private static func path(_ uri: String) -> [UInt8]? {
    guard (1...4096).contains(uri.utf16.count), uri.utf8.first != 32, uri.utf8.last != 32,
          !uri.utf8.contains(where: { $0 < 32 || $0 == 127 || $0 == 92 }) else { return nil }
    var bytes = [UInt8]()
    for b in uri.utf8.prefix(while: { $0 != 63 && $0 != 35 }) {
      if b != 47 || bytes.last != 47 { bytes.append((65...90).contains(b) ? b + 32 : b) }
    }
    let string = String(decoding: bytes, as: UTF8.self)
    return ["..", "%2e", "%00", "%5c"].contains(where: { string.range(of: $0, options: .literal) != nil }) ? nil : bytes
  }

  static func validateProxyParams(sourceUri: String, outputUri: String, maxResolution: Double, quality: String) -> String? {
    guard maxResolution == 480 || maxResolution == 720 else { return "max-resolution" }
    guard quality == "fast" || quality == "balanced" else { return "quality" }
    guard let source = path(sourceUri),
          (sourceUri.utf8.starts(with: "file:///".utf8) && sourceUri.utf16.count >= 9) ||
          (sourceUri.utf8.starts(with: "content://".utf8) && sourceUri.utf16.count >= 11) else { return "source-uri" }
    guard let output = path(outputUri), outputUri.utf8.starts(with: "file:///".utf8),
          !outputUri.utf8.contains(63), !outputUri.utf8.contains(35),
          outputUri.range(of: #"/proxy_[a-z0-9_]{1,80}\.mp4\z"#, options: .regularExpression) != nil else { return "output-uri" }
    return source == output ? "same-path" : nil
  }
}
