package expo.modules.nativeexport

import java.io.File
import java.io.IOException

internal object ReverseTempFiles {
  private const val prefix = "native-reverse-"
  private const val suffix = ".tmp"

  // A reloaded React runtime can create a second native module before the first settles.
  private val inUse = mutableSetOf<File>()

  @Synchronized
  fun create(cache: File): File =
    File.createTempFile(prefix, suffix, cache.canonicalFile).also { inUse.add(it) }

  @Synchronized
  fun release(file: File): Boolean {
    inUse.remove(file)
    return file.delete() || !file.exists()
  }

  @Synchronized
  fun sweep(cache: File) {
    val entries = try {
      cache.canonicalFile.listFiles()
    } catch (_: IOException) {
      return
    } catch (_: SecurityException) {
      return
    }
    entries?.forEach { file ->
      try {
        if (file.name.startsWith(prefix) && file.name.endsWith(suffix) &&
          file !in inUse && file.isFile && file.canonicalFile == file) {
          file.delete()
        }
      } catch (_: IOException) {
        // A failed cache cleanup must not interrupt export.
      } catch (_: SecurityException) {
        // Continue scanning other cache files.
      }
    }
  }
}
