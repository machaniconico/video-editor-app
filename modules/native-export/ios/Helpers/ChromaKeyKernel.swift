import CoreImage
import Foundation

// fx.chroma on the GPU: a transcription of ChromaKeyMath.shade as Core Image colour kernels, built at run time.
// The matte comes from the source code values before any grade (SPEC D6); the result is premultiplied (D7).
enum ChromaKeyKernel {
  private static let metalSource = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  static float3 chromaYcc(float3 c) {
    float y = c.g + 0.299f * (c.r - c.g) + 0.114f * (c.b - c.g);
    return float3(y, (c.b - y) / 1.772f, (c.r - y) / 1.402f);
  }

  static float chromaLimit(float c, float o) {
    return o > 0.0f ? c / o : (o < 0.0f ? (1.0f - c) / (-o) : 1.0e30f);
  }

  // key = (keyY, keyCb, keyCr, chromaScale), offsets = (red, green, blue), spill = (spill, inverseChromaSquared).
  [[stitchable]] float4 chromaDespill(coreimage::sample_t s, float4 key, float3 offsets, float2 spill) {
    float3 c = s.rgb;
    float3 v = chromaYcc(c);
    float along = v.y * key.y + v.z * key.z;
    float across = fabs(v.y * key.z - v.z * key.y);
    float amount = max(0.0f, along - across) * spill.y * spill.x;
    float scale = min(min(amount, chromaLimit(c.r, offsets.x)), min(chromaLimit(c.g, offsets.y), chromaLimit(c.b, offsets.z)));
    return float4(clamp(c - scale * offsets, 0.0f, 1.0f), 1.0f);
  }

  // weights = (achromaticWeight, lumaWeight, similarity, smoothness).
  [[stitchable]] float4 chromaMatte(coreimage::sample_t graded, coreimage::sample_t s, float4 key, float4 weights) {
    float3 v = chromaYcc(s.rgb);
    float delta = v.x - key.x;
    float side = max(delta < 0.0f ? key.x : 1.0f - key.x, 0.05f);
    float gain = min(2.5f, weights.x + (1.0f - weights.x) / side);
    float luma = delta * gain * weights.y;
    float2 dc = (v.yz - key.yz) * key.w;
    float d = clamp(sqrt(dot(dc, dc) + luma * luma), 0.0f, 1.0f);
    float a;
    if (d <= weights.z) {
      a = 0.0f;
    } else if (weights.w == 0.0f) {
      a = 1.0f;
    } else {
      float t = clamp((d - weights.z) / weights.w, 0.0f, 1.0f);
      a = t * t * (3.0f - 2.0f * t);
    }
    return float4(graded.rgb * a, a);
  }
  """

  private struct Kernels {
    let despill: CIColorKernel
    let matte: CIColorKernel
  }

  // Built once. nil when Core Image cannot compile the kernels; the export then fails (D15).
  private static let kernels: Kernels? = {
    guard let all = try? CIKernel.kernels(withMetalString: metalSource) else { return nil }
    let named = Dictionary(all.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
    guard let despill = named["chromaDespill"] as? CIColorKernel,
          let matte = named["chromaMatte"] as? CIColorKernel else { return nil }
    return Kernels(despill: despill, matte: matte)
  }()

  /// Keyed, premultiplied picture of an opaque source, cut to `source.extent`. `grade` (the look) sees the
  /// straight, despilled colour. nil when the kernels cannot be built or the grade fails.
  static func keyed(_ source: CIImage, key: ChromaKey, grade: ((CIImage) -> CIImage?)? = nil) -> CIImage? {
    guard let kernels else { return nil }
    let u = ChromaKeyMath.uniforms(key)
    let extent = source.extent
    let keyVector = CIVector(x: CGFloat(Float(u.keyY)), y: CGFloat(Float(u.keyCb)), z: CGFloat(Float(u.keyCr)),
                             w: CGFloat(Float(u.chromaScale)))
    var straight = source
    if u.spill > 0 {
      let offsets = CIVector(x: CGFloat(Float(u.redOffset)), y: CGFloat(Float(u.greenOffset)),
                             z: CGFloat(Float(u.blueOffset)))
      let spill = CIVector(x: CGFloat(Float(u.spill)), y: CGFloat(Float(u.inverseChromaSquared)))
      guard let despilled = kernels.despill.apply(extent: extent, arguments: [source, keyVector, offsets, spill])
      else { return nil }
      straight = despilled
    }
    if let grade {
      guard let graded = grade(straight) else { return nil }
      straight = graded
    }
    let weights = CIVector(x: CGFloat(Float(u.achromaticWeight)), y: CGFloat(Float(u.lumaWeight)),
                           z: CGFloat(Float(u.similarity)), w: CGFloat(Float(u.smoothness)))
    return kernels.matte.apply(extent: extent, arguments: [straight, source, keyVector, weights])?.cropped(to: extent)
  }
}
