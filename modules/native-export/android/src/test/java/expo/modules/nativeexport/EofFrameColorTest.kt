package expo.modules.nativeexport

import org.junit.Assert.assertEquals
import org.junit.Test

class EofFrameColorTest {
  @Test fun mapsVideoMidGrayToItsSrgbEncoding() {
    assertEquals(0xff8c8c8c.toInt(), EofFrameColor.asSrgb(0xff808080.toInt()))
  }

  @Test fun mapsChannelsIndependentlyAndPreservesAlpha() {
    assertEquals(0x7fff8c00, EofFrameColor.asSrgb(0x7fff8000))
    assertEquals(0xff0000ff.toInt(), EofFrameColor.asSrgb(0xff0000ff.toInt()))
  }

  @Test fun preservesBlackWhiteAndExpandsValuesNearBlack() {
    assertEquals(0xff000000.toInt(), EofFrameColor.asSrgb(0xff000000.toInt()))
    assertEquals(0xffffffff.toInt(), EofFrameColor.asSrgb(0xffffffff.toInt()))
    assertEquals(0xff030303.toInt(), EofFrameColor.asSrgb(0xff010101.toInt()))
  }
}
