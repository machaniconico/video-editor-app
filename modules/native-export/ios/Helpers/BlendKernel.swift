import CoreImage
import Foundation

// fx.blend on the GPU: SPEC 4.1 / 4.2 transcribed into one Core Image colour kernel, built at run time
// (the same mechanism as ChromaKeyKernel). Built-in Core Image blend filters are not used (SPEC D10).
enum BlendKernel {
  private static let metalSource = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  static float blendChannel(int mode, float cb, float cs) {
    switch (mode) {
      case 0: return cb * cs;
      case 1: return cb + cs - cb * cs;
      case 2: return cb <= 0.5f ? 2.0f * cb * cs : cs + (2.0f * cb - 1.0f) - cs * (2.0f * cb - 1.0f);
      case 3: return min(cb, cs);
      case 4: return max(cb, cs);
      case 5:
        if (cb <= 0.0f) return 0.0f;
        if (cs >= 1.0f) return 1.0f;
        return min(1.0f, cb / (1.0f - cs));
      case 6:
        if (cb >= 1.0f) return 1.0f;
        if (cs <= 0.0f) return 0.0f;
        return 1.0f - min(1.0f, (1.0f - cb) / cs);
      case 7: return cs <= 0.5f ? 2.0f * cb * cs : cb + (2.0f * cs - 1.0f) - cb * (2.0f * cs - 1.0f);
      case 8: {
        if (cs <= 0.5f) return cb - (1.0f - 2.0f * cs) * cb * (1.0f - cb);
        float d = cb <= 0.25f ? ((16.0f * cb - 12.0f) * cb + 4.0f) * cb : sqrt(cb);
        return cb + (2.0f * cs - 1.0f) * (d - cb);
      }
      case 9: return fabs(cb - cs);
      default: return cb + cs - 2.0f * cb * cs;
    }
  }

  // s = premultiplied source, d = opaque backdrop, mode = index into LayerBlend.allCases.
  [[stitchable]] float4 layerBlend(coreimage::sample_t s, coreimage::sample_t d, float mode) {
    int m = int(mode + 0.5f);
    float a = s.a;
    float3 cb = clamp(d.rgb, 0.0f, 1.0f);
    float3 cs = a > 0.0f ? clamp(s.rgb / a, 0.0f, 1.0f) : float3(0.0f);
    float3 b = float3(blendChannel(m, cb.r, cs.r), blendChannel(m, cb.g, cs.g), blendChannel(m, cb.b, cs.b));
    return float4(clamp(d.rgb * (1.0f - a) + a * b, 0.0f, 1.0f), 1.0f);
  }
  """

  // Built once. nil when Core Image cannot compile the kernel; the export then fails (SPEC D17).
  private static let kernel: CIColorKernel? = {
    guard let all = try? CIKernel.kernels(withMetalString: metalSource) else { return nil }
    return all.first { $0.name == "layerBlend" } as? CIColorKernel
  }()

  /// `source` premultiplied, `backdrop` opaque. The opaque result cut to `extent`; outside the source
  /// extent the source reads as clear, so the backdrop shows through. nil when the kernel cannot be built.
  static func blended(_ source: CIImage, over backdrop: CIImage, mode: LayerBlend, extent: CGRect) -> CIImage? {
    guard let kernel, let index = LayerBlend.allCases.firstIndex(of: mode) else { return nil }
    return kernel.apply(extent: extent, arguments: [source, backdrop, Double(index)])?.cropped(to: extent)
  }
}
