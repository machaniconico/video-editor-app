package expo.modules.nativeexport

import java.io.File

internal object ExportTempImages {
  private const val prefix = "native-export-frame-"
  private const val suffix = ".png"

  // A reloaded React runtime can create a second native module before the first settles.
  private val inUse = mutableSetOf<File>()

  @Synchronized
  fun create(cache: File): File = File.createTempFile(prefix, suffix, cache).also { inUse.add(it) }

  @Synchronized
  fun release(file: File): Boolean {
    inUse.remove(file)
    return file.delete() || !file.exists()
  }

  @Synchronized
  fun sweep(cache: File) {
    val entries = try { cache.listFiles() } catch (_: SecurityException) { null }
    entries?.forEach { file ->
      try {
        if (file.name.startsWith(prefix) && file.name.endsWith(suffix) && file !in inUse && file.isFile) {
          file.delete()
        }
      } catch (_: SecurityException) {
        // A failed cache cleanup must not interrupt export.
      }
    }
  }
}
