import CoreImage
import Foundation

enum BlurKernel {
  private static let source = """
  #include <CoreImage/CoreImage.h>
  using namespace metal;

  [[stitchable]] float4 blurPicture(coreimage::sampler image, float4 rect, float amount,
                                   float mosaic, coreimage::destination dest) {
    float2 origin = float2(rect.x, rect.y + rect.w);
    float2 axis = float2(1.0f, -1.0f);
    float2 q = (dest.coord() - origin) * axis;
    if (any(q < 0.0f) || any(q > rect.zw)) return image.sample(image.transform(dest.coord()));
    float2 hi = max(float2(0.5f), rect.zw - 0.5f);
    if (mosaic > 0.5f) {
      float2 center = floor(q / amount) * amount + floor(amount / 2.0f) + 0.5f;
      float2 point = clamp(center, float2(0.5f), hi);
      return image.sample(image.transform(origin + axis * point));
    }
    float taps[7] = {1, 6, 15, 20, 15, 6, 1};
    float4 acc = float4(0.0f);
    for (int j = -3; j <= 3; ++j) {
      for (int i = -3; i <= 3; ++i) {
        float2 point = clamp(q + amount * float2(i, j), float2(0.5f), hi);
        acc += (taps[i+3] * taps[j+3]) * image.sample(image.transform(origin + axis * point));
      }
    }
    return acc / 4096.0f;
  }

  [[stitchable]] float4 blurRegion(coreimage::sample_t original, coreimage::sample_t fx,
                                  coreimage::sample_t coverage, float4 rect, coreimage::destination dest) {
    float2 q = dest.coord() - rect.xy;
    if (any(q < 0.0f) || any(q > rect.zw) || coverage.a == 0.0f) return original;
    float3 color = fx.a > 0.0f ? fx.rgb * (original.a / fx.a) : float3(0.0f);
    return float4(mix(original.rgb, color, coverage.a), original.a);
  }
  """

  private static let kernels = try? CIKernel.kernels(withMetalString: source)

  static func applied(_ picture: CIImage, blur: SegmentBlur, rect: CGRect) -> CIImage? {
    guard rect.size.width > 0, rect.size.height > 0,
          let kernel = kernels?.first(where: { $0.name == "blurPicture" }) else { return nil }
    let mosaic = blur.mode == .mosaic
    let amount = mosaic
      ? BlurMath.mosaicBlock(intensity: blur.intensity, width: rect.width, height: rect.height)
      : BlurMath.gaussianStep(intensity: blur.intensity, width: rect.width, height: rect.height)
    let margin = CGFloat((mosaic ? amount : 3 * amount) + 1)
    let args: [Any] = [picture, CIVector(cgRect: rect), CGFloat(Float(amount)), CGFloat(mosaic ? 1 : 0)]
    return kernel.apply(extent: picture.extent, roiCallback: { _, tile in
      tile.insetBy(dx: -margin, dy: -margin)
    }, arguments: args)?.cropped(to: picture.extent)
  }

  static func coverage(masks: [SegmentMask]?, polyMasks: [PolyMask]?, rect: CGRect, time: Double) -> CIImage? {
    guard rect.size.width > 0, rect.size.height > 0 else { return nil }
    let white = CIImage(color: CIColor(red: 1, green: 1, blue: 1, alpha: 1)).cropped(to: rect)
    guard let boxes = MaskKernel.masked(white, masks: masks ?? [], rect: rect, time: time) else { return nil }
    return MaskPolyKernel.masked(boxes, masks: polyMasks ?? [], rect: rect)
  }

  static func region(_ picture: CIImage, blur: SegmentBlur, coverage: CIImage, rect: CGRect) -> CIImage? {
    guard let fx = applied(picture, blur: blur, rect: rect),
          let kernel = kernels?.first(where: { $0.name == "blurRegion" }) as? CIColorKernel else { return nil }
    let result = kernel.apply(extent: picture.extent, arguments: [picture, fx, coverage, CIVector(cgRect: rect)])
    return result?.cropped(to: picture.extent)
  }
}
