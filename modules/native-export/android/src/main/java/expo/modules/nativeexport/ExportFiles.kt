package expo.modules.nativeexport

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.annotation.Keep
import java.io.File
import java.io.IOException

internal const val RENAME_EXCLUSIVE_UNSUPPORTED = -1

internal fun publishWithFallback(
  renameExclusive: () -> Int,
  destinationExists: () -> Boolean,
  rename: () -> Unit
) {
  when (val errno = renameExclusive()) {
    0 -> return
    RENAME_EXCLUSIVE_UNSUPPORTED -> {
      // The app-private export directory has one publisher. SELinux can deny
      // hard links here, so check for any directory entry before renaming.
      if (destinationExists()) throw IOException("Export destination already exists")
      rename()
    }
    else -> throw ErrnoException("renameat2", errno)
  }
}

@Keep
internal object ExportFiles {
  val libraryLoad = runCatching { System.loadLibrary("native_export_files") }

  fun entryExists(file: File): Boolean = try {
    Os.lstat(file.absolutePath)
    true
  } catch (failure: ErrnoException) {
    if (failure.errno != OsConstants.ENOENT) throw failure
    false
  }

  fun publish(partial: File, output: File) {
    libraryLoad.getOrThrow()
    publishWithFallback(
      renameExclusive = {
        renameExclusive(
          (partial.absolutePath + '\u0000').toByteArray(),
          (output.absolutePath + '\u0000').toByteArray()
        )
      },
      destinationExists = { entryExists(output) },
      rename = { Os.rename(partial.absolutePath, output.absolutePath) }
    )
  }

  private external fun renameExclusive(source: ByteArray, destination: ByteArray): Int
}
