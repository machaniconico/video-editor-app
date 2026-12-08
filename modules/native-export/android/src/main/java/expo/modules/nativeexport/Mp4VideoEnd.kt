package expo.modules.nativeexport

import android.content.Context
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.extractor.DefaultExtractorInput
import androidx.media3.extractor.DiscardingTrackOutput
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.mp4.Mp4Extractor
import androidx.media3.extractor.text.DefaultSubtitleParserFactory

// Use the first video track's duration in Media3's edited timeline, including empty edits.
@UnstableApi
internal fun readMp4VideoEndUs(context: Context, uri: Uri, checkCancelled: () -> Unit): Long? {
  val extractor = Mp4Extractor(DefaultSubtitleParserFactory())
  val source = DefaultDataSource(context, false)
  val reader = DataReader { buffer, offset, length ->
    checkCancelled()
    source.read(buffer, offset, length)
  }
  val discard = DiscardingTrackOutput()
  var videoFound = false
  var videoEndUs: Long? = null
  var tracksRead = false
  val video = object : TrackOutput by discard {
    override fun durationUs(durationUs: Long) {
      videoEndUs = durationUs.takeIf { it > 0 }
    }
  }
  val output = object : ExtractorOutput {
    override fun track(id: Int, type: Int): TrackOutput {
      if (type != C.TRACK_TYPE_VIDEO || videoFound) return discard
      videoFound = true
      return video
    }

    override fun endTracks() { tracksRead = true }
    override fun seekMap(seekMap: SeekMap) = Unit
  }
  val seek = PositionHolder()
  try {
    extractor.init(output)
    do {
      checkCancelled()
      val position = seek.position
      val result = try {
        val remaining = source.open(DataSpec.Builder().setUri(uri).setPosition(position).build())
        val length = if (remaining == C.LENGTH_UNSET.toLong()) remaining else position + remaining
        val input = DefaultExtractorInput(reader, position, length)
        if (position == 0L) {
          if (!extractor.sniff(input)) return null
          input.resetPeekPosition()
        }
        var status: Int
        do {
          checkCancelled()
          status = extractor.read(input, seek)
        } while (!tracksRead && status == Extractor.RESULT_CONTINUE)
        status
      } finally {
        source.close()
      }
    } while (!tracksRead && result == Extractor.RESULT_SEEK)
    return videoEndUs
  } finally {
    extractor.release()
  }
}
