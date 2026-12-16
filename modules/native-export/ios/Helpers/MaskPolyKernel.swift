import CoreImage
import Foundation

enum MaskPolyKernel {
  // Two corrected vertices per argument. opt holds band, inversion, aspect and vertex count.
  private static let source = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  [[stitchable]] float4 clipPolygon(coreimage::sample_t s, float4 rect, float4 opt,
      float4 ab, float4 cd, float4 ef, float4 gh, float4 ij, float4 kl, float4 mn, float4 op,
      coreimage::destination dest) {
    float2 uv = (dest.coord() - rect.xy) / rect.zw;
    if (any(uv < 0.0f) || any(uv > 1.0f)) return s;
    float2 p = float2(uv.x * opt.z, 1.0f - uv.y);
    float2 points[16] = {ab.xy, ab.zw, cd.xy, cd.zw, ef.xy, ef.zw, gh.xy, gh.zw,
                         ij.xy, ij.zw, kl.xy, kl.zw, mn.xy, mn.zw, op.xy, op.zw};
    int n = int(opt.w);
    bool inside = false;
    float d = opt.x;
    for (int i = 0; i < n; ++i) {
      float2 a = points[i], b = points[i + 1 == n ? 0 : i + 1];
      float2 e = b - a, w = p - a;
      if ((a.y > p.y) != (b.y > p.y) && p.x < a.x + w.y / e.y * e.x) inside = !inside;
      float l = dot(e, e);
      float h = l > 0.0f ? clamp(dot(w, e) / l, 0.0f, 1.0f) : 0.0f;
      d = min(d, length(w - e * h));
    }
    float t = opt.x > 0.0f ? d / opt.x : 1.0f;
    float coverage = inside ? t * t * (3.0f - 2.0f * t) : 0.0f;
    return s * (opt.y > 0.5f ? 1.0f - coverage : coverage);
  }
  """

  private static let kernel: CIColorKernel? = {
    guard let kernels = try? CIKernel.kernels(withMetalString: source) else { return nil }
    return kernels.first { $0.name == "clipPolygon" } as? CIColorKernel
  }()

  static func masked(_ picture: CIImage, masks: [PolyMask], rect: CGRect) -> CIImage? {
    guard !masks.isEmpty else { return picture }
    guard let kernel, rect.size.width > 0, rect.size.height > 0 else { return nil }
    var result = picture
    for mask in masks {
      let u = MaskPolyMath.uniforms(mask, aspect: Double(rect.width / rect.height))
      let options = CIVector(x: CGFloat(Float(u.band)), y: u.inverted ? 1 : 0,
                             z: CGFloat(Float(u.aspect)), w: CGFloat(u.points.count))
      var args: [Any] = [result, CIVector(cgRect: rect), options]
      let padded = u.points + Array(repeating: MaskPoint(x: 0, y: 0), count: MaskPolyMath.maxPoints - u.points.count)
      for i in stride(from: 0, to: padded.count, by: 2) {
        let a = padded[i], b = padded[i + 1]
        args.append(CIVector(x: CGFloat(Float(a.x)), y: CGFloat(Float(a.y)),
                             z: CGFloat(Float(b.x)), w: CGFloat(Float(b.y))))
      }
      guard let next = kernel.apply(extent: picture.extent, arguments: args) else { return nil }
      result = next
    }
    return result.cropped(to: picture.extent)
  }
}
