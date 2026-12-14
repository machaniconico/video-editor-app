package expo.modules.nativeexport

// The pure decision table and arithmetic of the AAC priming compensation (.omc/plans/android-aac-priming-spec.md §5).
// Media3 1.8.0 lets the AAC encoder's priming frames start at PTS 0, so the decoded audio plays late by the encoder
// delay. Shifting the audio sample PTS down by that delay makes MediaMuxer write an audio `elst` instead.
// No android.* or Media3 types here, so every branch is fixed by plain JVM tests.
internal object AacPrimingMath {
  const val SUPPORTED_MEDIA3_VERSION = "1.8.0"
  const val MIN_SDK = 30
  const val C2_AAC_ENCODER = "c2.android.aac.encoder"
  const val C2_AAC_PRIMING_SAMPLES = 2048
  const val MAX_PRIMING_SAMPLES = 8192
  const val MIN_SAMPLE_RATE = 8000
  const val MAX_SAMPLE_RATE = 96000
  const val FLAG_CODEC_CONFIG = 2 // MediaCodec.BUFFER_FLAG_CODEC_CONFIG

  private const val AAC_MIME = "audio/mp4a-latm"
  private const val AAC_LC_CODECS = "mp4a.40.2"

  // §5.1: the first matching rule decides. 0 means "no compensation", the output of the current build.
  fun primingSamples(
    encoderName: String?,
    sampleMimeType: String?,
    codecs: String?,
    sdkInt: Int,
    media3Version: String?
  ): Int {
    if (media3Version != SUPPORTED_MEDIA3_VERSION) return 0
    if (sdkInt < MIN_SDK) return 0
    if (sampleMimeType != AAC_MIME) return 0
    if (codecs != null && codecs != AAC_LC_CODECS) return 0
    if (encoderName == C2_AAC_ENCODER) return C2_AAC_PRIMING_SAMPLES
    return 0
  }

  // §5.3: round(primingSamples * 1e6 / sampleRate), half up, in Long integer arithmetic.
  fun delayUs(primingSamples: Int, sampleRate: Int): Long {
    if (primingSamples < 1 || primingSamples > MAX_PRIMING_SAMPLES) return 0L
    if (sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) return 0L
    val rate = sampleRate.toLong()
    return (primingSamples.toLong() * 1_000_000L * 2L + rate) / (2L * rate)
  }

  // §6.2: pts - delayUs, except C.TIME_END_OF_SOURCE, C.TIME_UNSET and anything that would underflow.
  fun shiftedTimeUs(presentationTimeUs: Long, delayUs: Long): Long {
    if (delayUs == 0L) return presentationTimeUs
    if (presentationTimeUs < Long.MIN_VALUE + 2 + delayUs) return presentationTimeUs
    return presentationTimeUs - delayUs
  }

  // §5.4: read MediaLibraryInfo.VERSION by reflection so the runtime classpath answers, not the inlined constant (F17).
  fun runtimeMedia3Version(): String? = try {
    Class.forName("androidx.media3.common.MediaLibraryInfo").getField("VERSION").get(null) as? String
  } catch (_: Throwable) {
    null
  }
}
