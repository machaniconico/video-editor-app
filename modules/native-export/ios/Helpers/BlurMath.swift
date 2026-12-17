import Foundation

enum BlurMode: String { case gaussian, mosaic }
enum BlurTarget: String { case clip, mask }

struct SegmentBlur: Equatable {
  let mode: BlurMode
  let intensity: Double
  let target: BlurTarget
}

enum BlurMath {
  static let feature = "fx.blur"
  static let gaussTaps: [Double] = [1, 6, 15, 20, 15, 6, 1]

  static func gaussianStep(intensity: Double, width: Double, height: Double) -> Double {
    intensity * min(width, height) / 10000
  }

  static func mosaicBlock(intensity: Double, width: Double, height: Double) -> Double {
    max(2, floor(intensity * min(width, height) / 1000 + 0.5))
  }

  static func mosaicSample(x: Double, y: Double, block: Double, width: Double, height: Double) -> (x: Double, y: Double) {
    func center(_ q: Double, _ size: Double) -> Double {
      min(floor(q / block) * block + floor(block / 2) + 0.5, max(0.5, size - 0.5))
    }
    return (center(x, width), center(y, height))
  }

  static func mosaic(x: Double, y: Double, block: Double, width: Double, height: Double,
                     sample: (Double, Double) -> [Double]) -> [Double] {
    let p = mosaicSample(x: x, y: y, block: block, width: width, height: height)
    return sample(p.x, p.y)
  }

  static func gaussian(x: Double, y: Double, step: Double, width: Double, height: Double,
                       sample: (Double, Double) -> [Double]) -> [Double] {
    var sum = [Double](repeating: 0, count: 4)
    for j in -3...3 {
      for i in -3...3 {
        let pixel = sample(max(0.5, min(x + Double(i) * step, width - 0.5)),
                           max(0.5, min(y + Double(j) * step, height - 0.5)))
        let weight = gaussTaps[i + 3] * gaussTaps[j + 3]
        for c in 0..<4 { sum[c] += weight * pixel[c] }
      }
    }
    return sum.map { $0 / 4096 }
  }

  static func mix(_ original: [Double], _ fx: [Double], coverage: Double) -> [Double] {
    let scale = fx[3] > 0 ? original[3] / fx[3] : 0
    var result = original
    for c in 0..<3 { result[c] = original[c] * (1 - coverage) + fx[c] * scale * coverage }
    return result
  }
}
