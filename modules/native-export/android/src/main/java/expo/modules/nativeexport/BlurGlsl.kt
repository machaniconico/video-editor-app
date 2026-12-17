package expo.modules.nativeexport

internal object BlurGlsl {
  const val UNIFORM_VECTORS = 1

  fun functions(mode: BlurMode): String = buildString {
    append("""
uniform highp float uBlur;
vec4 blurSource(highp vec2 q) {
  highp vec2 uv = clamp(q, vec2(0.5), max(vec2(0.5), uDest.zw - 0.5)) / uDest.zw;
  if (uFlip.x > 0.5) uv.x = 1.0 - uv.x;
  if (uFlip.y > 0.5) uv.y = 1.0 - uv.y;
  highp vec2 source = uCrop.xy + uv * uCrop.zw;
  return texture2D(uTexSampler, vec2(source.x / uInputSize.x, 1.0 - source.y / uInputSize.y));
}
vec4 blurMix(vec4 o, vec4 fx, highp float m) {
  highp vec3 color = fx.a > 0.0 ? fx.rgb * (o.a / fx.a) : vec3(0.0);
  return vec4(mix(o.rgb, color, m), o.a);
}
vec4 blurEffect(highp vec2 q) {
""")
    when (mode) {
      BlurMode.MOSAIC -> appendLine("  return blurSource(floor(q / uBlur) * uBlur + floor(uBlur / 2.0) + 0.5);")
      BlurMode.GAUSSIAN -> {
        appendLine("  highp vec4 acc = vec4(0.0);")
        val taps = BlurMath.GAUSS_TAPS
        for (j in -3..3) for (i in -3..3) {
          val weight = taps[i + 3] * taps[j + 3]
          appendLine("  acc += $weight * blurSource(q + uBlur * vec2($i.0, $j.0));")
        }
        appendLine("  return acc / 4096.0;")
      }
    }
    appendLine("}")
  }

  fun fragment(base: String, mode: BlurMode, region: Boolean): String {
    val main = "void main() {"
    val uv = "  highp vec2 uv = (pixel - uDest.xy) / uDest.zw;"
    val lines = base.lines()
    require(lines.count { it == main } == 1 && lines.count { it == uv } == 1)
    val sample = requireNotNull(lines.singleOrNull { it.startsWith("  vec4 picture = texture2D(") })
    val source = base.replace(main, functions(mode) + main).replace(uv, "$uv\n  highp vec2 blurQ = pixel - uDest.xy;")
    if (!region) return source.replace(sample, "$sample\n  picture = blurEffect(blurQ);")
    val prefix = "  picture *= "
    val cut = requireNotNull(lines.singleOrNull { it.startsWith(prefix) && it.endsWith(";") })
    val product = cut.removePrefix(prefix).removeSuffix(";")
    return source.replace(cut, "  picture = blurMix(picture, blurEffect(blurQ), $product);")
  }
}
