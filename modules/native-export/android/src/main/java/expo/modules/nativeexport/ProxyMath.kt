package expo.modules.nativeexport

internal object ProxyMath {
  const val VERSION = 1
  const val MIN_EDGE = 16
  const val MAX_SOURCE_EDGE = 16384
  const val MAX_LONG_EDGE = 1920
  const val AUDIO_BITRATE = 128000
  const val KEYFRAME_INTERVAL_SEC = 1
  data class Size(val width: Int, val height: Int)

  private fun edge(n: Double) = n in MIN_EDGE.toDouble()..MAX_SOURCE_EDGE.toDouble() && n % 1 == 0.0
  fun orientedSize(codedWidth: Double, codedHeight: Double, rotationDegrees: Double): Size? {
    if (!edge(codedWidth) || !edge(codedHeight) || rotationDegrees % 90 != 0.0) return null
    return if (rotationDegrees % 180 == 0.0) Size(codedWidth.toInt(), codedHeight.toInt())
      else Size(codedHeight.toInt(), codedWidth.toInt())
  }

  fun computeProxyDimensions(srcWidth: Double, srcHeight: Double, maxResolution: Double): Size? {
    if (!edge(srcWidth) || !edge(srcHeight) || maxResolution != 480.0 && maxResolution != 720.0) return null
    val s = minOf(srcWidth, srcHeight).toLong()
    val l = maxOf(srcWidth, srcHeight).toLong()
    val c = MAX_LONG_EDGE.toLong()
    val m = maxResolution.toLong()
    val (short, long) = when {
      s <= m && l <= c -> (s - s%2) to (l - l%2)
      c*s < m*l -> 2*((s*c+l)/(2*l)) to c
      else -> m to 2*((l*m+s)/(2*s))
    }
    if (short < MIN_EDGE) return null
    return if (srcWidth >= srcHeight) Size(long.toInt(), short.toInt()) else Size(short.toInt(), long.toInt())
  }

  fun computeProxyBitrate(maxResolution: Double, quality: String): Int? {
    if (quality != "fast" && quality != "balanced") return null
    return when (maxResolution) {
      480.0 -> if (quality == "fast") 1000000 else 1800000
      720.0 -> if (quality == "fast") 2000000 else 3500000
      else -> null
    }
  }

  private val unsafe = Regex("""\.\.|%2e|%00|%5c""")
  private val filename = Regex("""proxy_[a-z0-9_]{1,80}\.mp4""")
  private fun path(uri: String) = buildString {
    for (ch in uri) {
      if (ch == '?' || ch == '#') break
      if (ch != '/' || lastOrNull() != '/') append(if (ch in 'A'..'Z') ch.lowercaseChar() else ch)
    }
  }
  private fun valid(uri: String) = uri.length in 1..4096 && uri.first() != ' ' && uri.last() != ' ' &&
    uri.none { it.code < 32 || it.code == 127 || it == '\\' } && !unsafe.containsMatchIn(path(uri))

  fun validateProxyParams(sourceUri: String, outputUri: String, maxResolution: Double, quality: String): String? {
    if (maxResolution != 480.0 && maxResolution != 720.0) return "max-resolution"
    if (quality != "fast" && quality != "balanced") return "quality"
    if (!valid(sourceUri) || !(sourceUri.startsWith("file:///") && sourceUri.length >= 9 ||
        sourceUri.startsWith("content://") && sourceUri.length >= 11)) return "source-uri"
    if (!valid(outputUri) || !outputUri.startsWith("file:///") || '?' in outputUri || '#' in outputUri ||
        !filename.matches(outputUri.substringAfterLast('/'))) return "output-uri"
    return if (path(sourceUri) == path(outputUri)) "same-path" else null
  }
}
