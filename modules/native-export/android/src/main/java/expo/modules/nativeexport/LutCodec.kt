package expo.modules.nativeexport

import com.google.common.io.BaseEncoding
import java.security.MessageDigest

// A `luts` entry is a 33x33x33 table of RGB bytes, R fastest, as unpadded Base64. Its id is the
// lowercase SHA-256 hex of those bytes.
internal object LutCodec {
  const val DIMENSION = 33
  private const val NODES = DIMENSION * DIMENSION * DIMENSION
  private const val BYTES = NODES * 3
  // The byte count is a multiple of 3, so the Base64 text needs no padding.
  const val CHARACTERS = BYTES / 3 * 4

  private val idPattern = Regex("[0-9a-f]{64}")

  fun isId(value: String): Boolean = idPattern.matches(value)

  // The length and alphabet are checked first, so nothing larger than one table is ever decoded.
  fun decode(id: String, data: String): ByteArray {
    if (data.length != CHARACTERS || !data.all(::isBase64)) throw invalid()
    // Guava ships with Media3. java.util.Base64 would need API 26.
    val bytes = BaseEncoding.base64().decode(data)
    if (bytes.size != BYTES || sha256Hex(bytes) != id) throw invalid()
    return bytes
  }

  // Opaque ARGB pixels in the order of Media3's LUT bitmap: red plane, green row, blue column.
  fun media3Pixels(bytes: ByteArray): IntArray {
    val pixels = IntArray(NODES)
    fun channel(offset: Int) = bytes[offset].toInt() and 0xFF
    var offset = 0
    for (b in 0 until DIMENSION) {
      for (g in 0 until DIMENSION) {
        for (r in 0 until DIMENSION) {
          pixels[(r * DIMENSION + g) * DIMENSION + b] =
            (0xFF shl 24) or (channel(offset) shl 16) or (channel(offset + 1) shl 8) or channel(offset + 2)
          offset += 3
        }
      }
    }
    return pixels
  }

  // A-Z a-z 0-9 + / only: no padding, whitespace or URL-safe characters.
  private fun isBase64(c: Char) = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '+' || c == '/'

  private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes)
      .joinToString("") { (it.toInt() and 0xFF).toString(16).padStart(2, '0') }

  private fun invalid() = ExportFailure("E_PLAN_INVALID", "Invalid render plan")
}
