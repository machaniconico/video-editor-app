package expo.modules.nativeexport

import androidx.media3.common.util.UnstableApi
import org.junit.Assert.assertEquals
import org.junit.Test

// AP-J-30: the AAC priming change must not touch the plan wire contract. PlanParser.capabilities stays at the
// 14 names of the current build (section 1.2 froze them for the AAC priming slice; audio.duck added the 14th).
// Source of truth: .omc/plans/android-aac-priming-spec.md (sections 1.2 and 9.3).
@UnstableApi
class AacPrimingInvariantsTest {
  @Test fun ap_j_30_capabilitiesAreUnchanged() {
    val expected = listOf(
      "audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform",
      LayerMath.FEATURE,
      "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
    )
    assertEquals("layer.multi", LayerMath.FEATURE)
    assertEquals(20, PlanParser.capabilities.size)
    assertEquals(20, PlanParser.capabilities.toSet().size)
    assertEquals(expected, PlanParser.capabilities)
  }
}
