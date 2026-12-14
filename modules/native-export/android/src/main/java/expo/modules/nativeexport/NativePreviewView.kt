package expo.modules.nativeexport

import android.content.Context
import android.view.SurfaceView
import android.view.ViewGroup
import androidx.media3.common.util.UnstableApi
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

// Shows the frames of one preview session (SPEC realtime-gpu-preview-3a sections 6 and 9.2).
// Detaching from the window only clears the surface; the session stays alive until previewRelease.
@UnstableApi
class NativePreviewView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  internal val surfaceView = SurfaceView(context)
  internal var sessionId: String? = null
    private set
  private var manager: PreviewSessionManager? = null

  init {
    addView(surfaceView, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  internal fun bind(id: String, owner: PreviewSessionManager?) {
    if (sessionId == id && manager === owner) return
    manager?.unregister(this)
    sessionId = id
    manager = owner
    owner?.register(this)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    surfaceView.layout(0, 0, right - left, bottom - top)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (sessionId != null) manager?.register(this)
  }

  override fun onDetachedFromWindow() {
    manager?.unregister(this)
    super.onDetachedFromWindow()
  }
}
