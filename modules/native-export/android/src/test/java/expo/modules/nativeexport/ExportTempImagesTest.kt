package expo.modules.nativeexport

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ExportTempImagesTest {
  @get:Rule val temporary = TemporaryFolder()

  @Test
  fun sweepOnlyRemovesNativeFrameFiles() {
    val stale = temporary.newFile("native-export-frame-123.png")
    val preserved = listOf(
      temporary.newFile("export_456.partial.mp4"),
      temporary.newFile("native-export-frame-123.png.bak"),
      temporary.newFile("user-native-export-frame-123.png"),
      temporary.newFile("native-export-frame-123.jpg"),
      temporary.newFolder("native-export-frame-456.png")
    )

    ExportTempImages.sweep(temporary.root)

    assertFalse(stale.exists())
    preserved.forEach { assertTrue(it.name, it.exists()) }
  }

  @Test
  fun sweepKeepsImagesOwnedByRunningJob() {
    val current = ExportTempImages.create(temporary.root)
    val stale = File(temporary.root, "native-export-frame-older.png").apply { writeText("old") }
    try {
      ExportTempImages.sweep(temporary.root)

      assertTrue(current.exists())
      assertFalse(stale.exists())
    } finally {
      ExportTempImages.release(current)
    }
    assertFalse(current.exists())
  }
}
