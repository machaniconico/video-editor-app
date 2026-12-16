import CoreImage
import Foundation

enum MaskKernel {
  private static let metalSource = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  [[stitchable]] float4 clipMask(coreimage::sample_t s, float4 rect, float4 box, float3 opt,
                                 coreimage::destination dest) {
    float2 uv = (dest.coord() - rect.xy) / rect.zw;
    uv.y = 1.0f - uv.y;
    float coverage = 0.0f;
    if (box.z > 0.0f && box.w > 0.0f) {
      float2 q = abs(uv - box.xy) / box.zw;
      float d = opt.y > 0.5f ? sqrt(dot(q, q)) : max(q.x, q.y);
      if (opt.x > 0.0f) {
        float t = clamp((1.0f - d) / opt.x, 0.0f, 1.0f);
        coverage = t * t * (3.0f - 2.0f * t);
      } else {
        coverage = d < 1.0f ? 1.0f : 0.0f;
      }
    }
    return s * (opt.z > 0.5f ? 1.0f - coverage : coverage);
  }
  """

  private static let kernel: CIColorKernel? = {
    guard let kernels = try? CIKernel.kernels(withMetalString: metalSource) else { return nil }
    return kernels.first { $0.name == "clipMask" } as? CIColorKernel
  }()

  private static let rotatedSource = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  [[stitchable]] float4 clipMaskRotated(coreimage::sample_t s, float4 rect, float4 box, float3 opt, float3 rot,
                                 coreimage::destination dest) {
    float2 uv = (dest.coord() - rect.xy) / rect.zw;
    uv.y = 1.0f - uv.y;
    float coverage = 0.0f;
    if (box.z > 0.0f && box.w > 0.0f) {
      float2 delta = uv - box.xy;
      float2 local = float2(delta.x * rot.x + delta.y * rot.y, delta.y * rot.x - delta.x * rot.z);
      float2 q = abs(local) / box.zw;
      float d = opt.y > 0.5f ? sqrt(dot(q, q)) : max(q.x, q.y);
      if (opt.x > 0.0f) {
        float t = clamp((1.0f - d) / opt.x, 0.0f, 1.0f);
        coverage = t * t * (3.0f - 2.0f * t);
      } else {
        coverage = d < 1.0f ? 1.0f : 0.0f;
      }
    }
    return s * (opt.z > 0.5f ? 1.0f - coverage : coverage);
  }
  """

  private static let rotatedKernel: CIColorKernel? = {
    guard let kernels = try? CIKernel.kernels(withMetalString: rotatedSource) else { return nil }
    return kernels.first { $0.name == "clipMaskRotated" } as? CIColorKernel
  }()

  // Each pass multiplies all four premultiplied channels at the same fitted picture coordinates.
  static func masked(_ picture: CIImage, masks: [SegmentMask], rect: CGRect, time: Double = 0) -> CIImage? {
    guard !masks.isEmpty else { return picture }
    guard let kernel, rect.width > 0, rect.height > 0 else { return nil }
    let bounds = CIVector(cgRect: rect)
    var result = picture
    for mask in masks {
      if MaskMath.usesKey(mask) {
        let u = MaskMath.uniforms(mask, at: time, aspect: Double(rect.width / rect.height))
        let box = CIVector(x: CGFloat(Float(u.cx)), y: CGFloat(Float(u.cy)),
                           z: CGFloat(Float(u.hw)), w: CGFloat(Float(u.hh)))
        let options = CIVector(x: CGFloat(Float(u.feather)), y: u.ellipse ? 1 : 0, z: u.inverted ? 1 : 0)
        let rotation = CIVector(x: CGFloat(Float(u.rc)), y: CGFloat(Float(u.rx)), z: CGFloat(Float(u.ry)))
        guard let next = rotatedKernel?.apply(extent: picture.extent, arguments: [result, bounds, box, options, rotation])
        else { return nil }
        result = next
        continue
      }
      let u = MaskMath.uniforms(mask)
      let box = CIVector(x: CGFloat(Float(u.cx)), y: CGFloat(Float(u.cy)),
                         z: CGFloat(Float(u.hw)), w: CGFloat(Float(u.hh)))
      let options = CIVector(x: CGFloat(Float(u.feather)), y: u.ellipse ? 1 : 0, z: u.inverted ? 1 : 0)
      guard let next = kernel.apply(extent: picture.extent, arguments: [result, bounds, box, options])
      else { return nil }
      result = next
    }
    return result.cropped(to: picture.extent)
  }
}
