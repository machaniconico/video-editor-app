package expo.modules.nativeexport

internal object MaskPolyGlsl {
  const val FRAGMENT_UNIFORM_BUDGET = 64
  const val BASE_UNIFORM_VECTORS = 12
  const val BOX_UNIFORM_VECTORS = 3

  fun uniformVectors(counts: List<Int>): Int = counts.sumOf { (it + 1) / 2 + 1 }

  // Keep each pair individually addressable on ES 2.0, including the odd final vertex.
  fun functions(counts: List<Int>): String = buildString {
    appendLine("""
      void polyEdge(highp vec2 p, highp vec2 a, highp vec2 b, inout bool inside, inout highp float d) {
        highp vec2 e = b - a;
        highp vec2 w = p - a;
        if ((a.y > p.y) != (b.y > p.y) && p.x < a.x + w.y / e.y * e.x) inside = !inside;
        highp float l = dot(e, e);
        highp float h = l > 0.0 ? clamp(dot(w, e) / l, 0.0, 1.0) : 0.0;
        d = min(d, length(w - e * h));
      }
    """)
    counts.forEachIndexed { i, n ->
      appendLine("uniform highp vec3 uPolyOpt$i;")
      repeat((n + 1) / 2) { appendLine("uniform highp vec4 uPoly${i}_$it;") }
      appendLine("highp float polyCoverage$i(highp vec2 uv) {")
      appendLine("  highp vec3 opt = uPolyOpt$i;")
      appendLine("  highp vec2 p = vec2(uv.x * opt.z, uv.y);")
      appendLine("  highp float d = opt.x;")
      appendLine("  bool inside = false;")
      fun point(j: Int) = "uPoly${i}_${j / 2}." + if (j % 2 == 0) "xy" else "zw"
      repeat(n) { j -> appendLine("  polyEdge(p, ${point(j)}, ${point((j + 1) % n)}, inside, d);") }
      appendLine("  highp float t = opt.x > 0.0 ? d / opt.x : 1.0;")
      appendLine("  highp float s = inside ? t * t * (3.0 - 2.0 * t) : 0.0;")
      appendLine("  return opt.y > 0.5 ? 1.0 - s : s;")
      appendLine("}")
    }
  }

  fun fragment(base: String, counts: List<Int>, hasBoxes: Boolean): String {
    val uv = "highp vec2 uv = (pixel - uDest.xy) / uDest.zw;"
    val sample = base.lineSequence().single { it.startsWith("  vec4 picture = texture2D(") }
    val product = counts.indices.joinToString(" * ") { "polyCoverage$it(maskUv)" }
    val source = base.replace("void main() {", functions(counts) + "void main() {")
    return if (hasBoxes) source.replace("picture *= ", "picture *= $product * ")
    else source.replace(uv, "$uv\n  highp vec2 maskUv = uv;").replace(sample, "$sample\n  picture *= $product;")
  }
}
