import Foundation

// Stacked video layers (layer.multi, SPEC section 4). Layer 0 is the bottom; each layer above is
// composited source-over onto the result below it.
enum LayerMath {
  static let feature = "layer.multi"
  static let maxLayers = 4

  // A premultiplied `src` over an opaque `dst`, with `opacity` scaling the whole source:
  // out = src.rgb * opacity + dst * (1 - src.a * opacity). Code values in 0...1.
  static func over(src: (r: Double, g: Double, b: Double, a: Double),
                   dst: (r: Double, g: Double, b: Double), opacity: Double) -> (r: Double, g: Double, b: Double) {
    let keep = 1 - src.a * opacity
    return (r: src.r * opacity + dst.r * keep,
            g: src.g * opacity + dst.g * keep,
            b: src.b * opacity + dst.b * keep)
  }

  // One piece of the common timeline, with the interval of each layer that covers it.
  struct Slice: Equatable {
    let range: Range<Int64>
    let indices: [Int]
  }

  // Each layer runs from 0 to the same end without gaps. The result cuts the timeline at every
  // boundary of every layer, ascending, and names for each piece the covering interval per layer.
  static func merge(_ layers: [[Range<Int64>]]) -> [Slice] {
    guard let first = layers.first, let start = first.first?.lowerBound, let end = first.last?.upperBound,
          layers.allSatisfy({ !$0.isEmpty }) else { return [] }
    var cuts = Set<Int64>([start, end])
    for layer in layers {
      for range in layer where range.lowerBound > start && range.lowerBound < end { cuts.insert(range.lowerBound) }
    }
    let points = cuts.sorted()
    var cursors = Array(repeating: 0, count: layers.count)
    var slices: [Slice] = []
    for (lower, upper) in zip(points, points.dropFirst()) {
      for layer in layers.indices {
        while cursors[layer] + 1 < layers[layer].count, layers[layer][cursors[layer]].upperBound <= lower {
          cursors[layer] += 1
        }
      }
      slices.append(Slice(range: lower..<upper, indices: cursors))
    }
    return slices
  }

  // The composition track of each segment of one layer, by whether its source needs frame reordering.
  // On iOS, AVAssetReader keeps decoding the first H.264 source of a track that switches between
  // sources with and without reordering, so each kind gets its own track. Slot 0 is the first kind.
  static func trackSlots(_ reorders: [Bool]) -> [Int] {
    guard let first = reorders.first else { return [] }
    return reorders.map { $0 == first ? 0 : 1 }
  }
}
