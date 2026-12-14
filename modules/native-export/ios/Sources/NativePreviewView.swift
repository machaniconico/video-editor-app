import AVFoundation
import ExpoModulesCore
import UIKit

// Shows the frames of one preview session (SPEC realtime-gpu-preview-3a sections 6 and 8.3).
// Unmounting only detaches the layer; the session stays alive until previewRelease.
final class NativePreviewView: ExpoView {
  let playerLayer = AVPlayerLayer()
  private(set) var sessionId: String?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .black
    playerLayer.videoGravity = .resizeAspect
    layer.addSublayer(playerLayer)
  }

  func setSessionId(_ id: String?) {
    guard sessionId != id else { return }
    sessionId = id
    PreviewSessionManager.shared.register(self)
  }

  func attach(player: AVPlayer?) {
    if playerLayer.player !== player { playerLayer.player = player }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    playerLayer.frame = bounds
    CATransaction.commit()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      attach(player: nil)
      PreviewSessionManager.shared.unregister(self)
    } else if sessionId != nil {
      PreviewSessionManager.shared.register(self)
    }
  }
}
