import { TRACK_COLOR_PALETTE } from "./track-meta";

export interface EditorShortcutActions {
  togglePlay: () => void;
  shuttleReverse?: () => void;
  shuttleStop?: () => void;
  shuttleForward?: () => void;
  markIn?: () => void;
  markOut?: () => void;
  jumpWorkAreaIn?: () => void;
  jumpWorkAreaOut?: () => void;
  jumpWorkAreaMidpoint?: () => void;
  jumpSelectedClipStart?: () => void;
  jumpSelectedClipEnd?: () => void;
  jumpSelectedClipMidpoint?: () => void;
  copySelectedClips?: () => void;
  cutSelectedClips?: () => void;
  pasteClipsAtPlayhead?: () => void;
  copyClipAttributes?: () => void;
  pasteClipAttributes?: () => void;
  resetClipAttributes?: () => void;
  resetClipTransform?: () => void;
  resetClipCrop?: () => void;
  resetClipAudio?: () => void;
  resetClipEffects?: () => void;
  resetClipTransition?: () => void;
  resetClipMasks?: () => void;
  clearWorkArea?: () => void;
  markSelection?: () => void;
  markBetweenMarkers?: () => void;
  markEntireTimeline?: () => void;
  shiftWorkAreaBackward?: () => void;
  shiftWorkAreaForward?: () => void;
  nudgeWorkAreaFrameBackward?: () => void;
  nudgeWorkAreaFrameForward?: () => void;
  nudgeWorkAreaFiveFramesBackward?: () => void;
  nudgeWorkAreaFiveFramesForward?: () => void;
  moveWorkAreaToPlayhead?: () => void;
  centerWorkAreaAtPlayhead?: () => void;
  moveWorkAreaEndToPlayhead?: () => void;
  toggleWorkAreaLoop?: () => void;
  playWorkAreaOrSelection?: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  stepBackward?: () => void;
  stepForward?: () => void;
  stepFrameBackward?: () => void;
  stepFrameForward?: () => void;
  stepCoarseBackward?: () => void;
  stepCoarseForward?: () => void;
  stepFiveFramesBackward?: () => void;
  stepFiveFramesForward?: () => void;
  jumpPrevEditPoint?: () => void;
  jumpNextEditPoint?: () => void;
  jumpPrevGap?: () => void;
  jumpNextGap?: () => void;
  jumpPrevMarker?: () => void;
  jumpNextMarker?: () => void;
  jumpPrevKeyframe?: () => void;
  jumpNextKeyframe?: () => void;
  goToTimecode?: () => void;
  jumpTimelineStart?: () => void;
  jumpTimelineEnd?: () => void;
  applyDefaultTransitionAll?: () => void;
  clearAllTransitions?: () => void;
  toggleSelectedClipTransition?: () => void;
  cycleSelectedClipTransitionType?: () => void;
  cycleSelectedClipTransitionDuration?: () => void;
  toggleFreezeFrame?: () => void;
  toggleClipFlipH?: () => void;
  toggleClipFlipV?: () => void;
  toggleClipStabilize?: () => void;
  toggleClipReverse?: () => void;
  resetClipSpeed?: () => void;
  decreaseClipSpeed?: () => void;
  increaseClipSpeed?: () => void;
  decreaseClipSpeedFine?: () => void;
  increaseClipSpeedFine?: () => void;
  clearClipLabelColor?: () => void;
  clearSelectedClipNotes?: () => void;
  setClipLabelColor1?: () => void;
  setClipLabelColor2?: () => void;
  setClipLabelColor3?: () => void;
  setClipLabelColor4?: () => void;
  setClipLabelColor5?: () => void;
  setClipLabelColor6?: () => void;
  setClipLabelColor7?: () => void;
  setClipLabelColor8?: () => void;
  unmuteAllTracks?: () => void;
  clearAllTrackSolo?: () => void;
  unlockAllTracks?: () => void;
  showAllTracks?: () => void;
  enableAllClips?: () => void;
  unmuteAllClips?: () => void;
  resetAllClipSpeeds?: () => void;
  clearAllClipLabelColors?: () => void;
  clearAllClipNotes?: () => void;
  clearAllClipKeyframes?: () => void;
  clearAllClipMasks?: () => void;
  clearAllClipEffects?: () => void;
  clearAllClipTransforms?: () => void;
  clearAllClipAudioProcessing?: () => void;
  clearAllClipAttributes?: () => void;
  addVideoTrack?: () => void;
  addAudioTrack?: () => void;
  duplicateSelectedTrack?: () => void;
  deleteSelectedTrack?: () => void;
  toggleSelectedTrackMute?: () => void;
  toggleSelectedTrackSolo?: () => void;
  panSelectedTrackLeft?: () => void;
  panSelectedTrackRight?: () => void;
  panSelectedTrackFineLeft?: () => void;
  panSelectedTrackFineRight?: () => void;
  resetSelectedTrackPan?: () => void;
  resetAllTrackPans?: () => void;
  resetAllTrackVolumes?: () => void;
  trackVolumeUp?: () => void;
  trackVolumeDown?: () => void;
  trackVolumeFineUp?: () => void;
  trackVolumeFineDown?: () => void;
  resetSelectedTrackMixer?: () => void;
  resetAllTrackMixers?: () => void;
  toggleSelectedTrackLock?: () => void;
  toggleSelectedTrackVisibility?: () => void;
  soloExclusiveSelectedTrack?: () => void;
  toggleMuteOtherTracks?: () => void;
  toggleHideOtherTracks?: () => void;
  toggleLockOtherTracks?: () => void;
  captureStillFrame?: () => void;
  splitAtPlayhead?: () => void;
  splitAllAtPlayhead?: () => void;
  joinThroughEdit?: () => void;
  selectForwardFromPlayhead?: () => void;
  selectBackwardFromPlayhead?: () => void;
  selectClipsInWorkArea?: () => void;
  selectClipAtPlayhead?: () => void;
  selectAllClips?: () => void;
  selectActiveTrackClips?: () => void;
  invertClipSelection?: () => void;
  selectSameLabelColorClips?: () => void;
  selectSameSourceClips?: () => void;
  selectDisabledClips?: () => void;
  selectMutedClips?: () => void;
  selectClipsWithTransitions?: () => void;
  selectSpeedModifiedClips?: () => void;
  selectClipsWithKeyframes?: () => void;
  selectCompoundClips?: () => void;
  selectClipsWithEffects?: () => void;
  selectClipsWithMasks?: () => void;
  selectClipsWithAudioProcessing?: () => void;
  selectClipsWithNotes?: () => void;
  selectClipsWithTransform?: () => void;
  selectLabeledClips?: () => void;
  rippleTrimStart?: () => void;
  rippleTrimEnd?: () => void;
  trimStartToPlayhead?: () => void;
  trimEndToPlayhead?: () => void;
  extendClipStartToPlayhead?: () => void;
  extendClipEndToPlayhead?: () => void;
  addMarker?: () => void;
  deleteMarkerAtPlayhead?: () => void;
  deleteMarkersInWorkArea?: () => void;
  deleteMarkersOutsideWorkArea?: () => void;
  addMarkersAtSelectedClips?: () => void;
  addMarkersAtWorkArea?: () => void;
  clearAllMarkers?: () => void;
  cycleMarkerColorAtPlayhead?: () => void;
  nudgeMarkerFrameBackward?: () => void;
  nudgeMarkerFrameForward?: () => void;
  nudgeMarkerCoarseBackward?: () => void;
  nudgeMarkerCoarseForward?: () => void;
  addAdjustmentLayer?: () => void;
  toggleTransformKeyframeAtPlayhead?: () => void;
  toggleVolumeKeyframeAtPlayhead?: () => void;
  clearSelectedClipKeyframes?: () => void;
  moveClipTrackUp?: () => void;
  moveClipTrackDown?: () => void;
  moveClipToTopTrack?: () => void;
  moveClipToBottomTrack?: () => void;
  moveSelectedTrackUp?: () => void;
  moveSelectedTrackDown?: () => void;
  moveSelectedTrackToTop?: () => void;
  moveSelectedTrackToBottom?: () => void;
  swapClipPrev?: () => void;
  swapClipNext?: () => void;
  alignClipStartToPlayhead?: () => void;
  alignClipEndToPlayhead?: () => void;
  alignClipMidpointToPlayhead?: () => void;
  slipClipFrameBackward?: () => void;
  slipClipFrameForward?: () => void;
  slipClipCoarseBackward?: () => void;
  slipClipCoarseForward?: () => void;
  slideClipFrameBackward?: () => void;
  slideClipFrameForward?: () => void;
  slideClipCoarseBackward?: () => void;
  slideClipCoarseForward?: () => void;
  rollEditFrameBackward?: () => void;
  rollEditFrameForward?: () => void;
  rollEditCoarseBackward?: () => void;
  rollEditCoarseForward?: () => void;
  nudgeClipFrameBackward?: () => void;
  nudgeClipFrameForward?: () => void;
  nudgeClipCoarseBackward?: () => void;
  nudgeClipCoarseForward?: () => void;
  toggleClipMute?: () => void;
  toggleClipDisabled?: () => void;
  toggleClipAudioFade?: () => void;
  cycleSelectedClipAudioFadeDuration?: () => void;
  toggleClipAutoDuck?: () => void;
  cycleSelectedClipAutoDuckAmount?: () => void;
  cycleSelectedClipBlendMode?: () => void;
  toggleSelectedClipChromaKey?: () => void;
  cycleSelectedClipChromaKeyColor?: () => void;
  cycleSelectedClipBlur?: () => void;
  cycleSelectedClipBlurIntensity?: () => void;
  toggleSelectedClipBlurTarget?: () => void;
  cycleSelectedClipNoiseReduction?: () => void;
  cycleSelectedClipAudioFinishingPreset?: () => void;
  nudgeClipVolumeUp?: () => void;
  nudgeClipVolumeDown?: () => void;
  nudgeClipVolumeCoarseUp?: () => void;
  nudgeClipVolumeCoarseDown?: () => void;
  nudgeClipVolumeMicroDown?: () => void;
  nudgeClipVolumeMicroUp?: () => void;
  resetClipVolume?: () => void;
  duplicateSelected?: () => void;
  nestSelectedClips?: () => void;
  unnestSelectedClip?: () => void;
  deleteSelected?: () => void;
  rippleDeleteSelected?: () => void;
  closeAllGaps?: () => void;
  closeGapAtPlayhead?: () => void;
  closeSelectedTrackGaps?: () => void;
  closeGapsInWorkArea?: () => void;
  cleanEmptyTracks?: () => void;
  liftWorkArea?: () => void;
  extractWorkArea?: () => void;
  openTimelineIndex?: () => void;
  openExport?: () => void;
  toggleTextPanel?: () => void;
  toggleFilterPanel?: () => void;
  toggleSpeedPanel?: () => void;
  toggleAudioToolsPanel?: () => void;
  toggleMarkersPanel?: () => void;
  toggleAdjustmentPanel?: () => void;
  toggleMusicPanel?: () => void;
  toggleTrimPanel?: () => void;
  toggleFramePanel?: () => void;
  toggleTemplatePanel?: () => void;
  cyclePreviewGuide?: () => void;
  cycleColorCompare?: () => void;
  cycleProjectFilter?: () => void;
  resetProjectLook?: () => void;
  toggleFullscreenPreview?: () => void;
  zoomTimelineIn?: () => void;
  zoomTimelineOut?: () => void;
  resetTimelineZoom?: () => void;
  centerPlayhead?: () => void;
  selectPrevClip?: () => void;
  selectNextClip?: () => void;
  selectFirstClip?: () => void;
  selectLastClip?: () => void;
  selectPrevTrack?: () => void;
  selectNextTrack?: () => void;
  selectFirstTrack?: () => void;
  selectLastTrack?: () => void;
  zoomToSelection?: () => void;
  fitTimelineZoom?: () => void;
  zoomToWorkArea?: () => void;
  toggleSnap?: () => void;
  dismissOrDeselect?: () => void;
  toggleShortcutsHelp?: () => void;
}

export function isApplePlatform(platform: string) {
  return /^(Mac|iPhone|iPad|iPod)/.test(platform);
}

type ActionId = Exclude<keyof EditorShortcutActions, "canUndo" | "canRedo">;
const keyNames: Record<string, string> = {
  " ": "Space", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Home: "Home", End: "End",
  PageUp: "PgUp", PageDown: "PgDn", Escape: "Esc",
};

function binding(id: ActionId, label: string, keys: string[], modifier = false, shift = false, alt = false) {
  const display = (apple: boolean) => keys.map(key =>
    (modifier ? (apple ? "⌘" : "Ctrl+") : "") +
    (alt ? (apple ? "⌥" : "Alt+") : "") +
    (shift ? (apple ? "⇧" : "Shift+") : "") + (keyNames[key] ?? key));
  return { id, label, keysApple: display(true), keysOther: display(false),
    keys: keys.map(key => key.toLowerCase()), modifier, shift, alt };
}

export const EDITOR_SHORTCUT_GROUPS = [
  { id: "playback", title: "再生・シーク", items: [
    binding("togglePlay", "再生・一時停止", [" "]),
    binding("shuttleReverse", "逆方向シャトル再生", ["J"]),
    binding("shuttleStop", "シャトル停止", ["K"]),
    binding("shuttleForward", "順方向シャトル再生", ["L"]),
    binding("stepBackward", "1秒戻る", ["ArrowLeft"]),
    binding("stepForward", "1秒進む", ["ArrowRight"]),
    binding("stepFrameBackward", "1フレーム戻る", ["ArrowLeft"], false, true),
    binding("stepFrameForward", "1フレーム進む", ["ArrowRight"], false, true),
    binding("stepCoarseBackward", "5秒戻る", ["PageUp"]),
    binding("stepCoarseForward", "5秒進む", ["PageDown"]),
    binding("stepFiveFramesBackward", "5フレーム戻る", ["PageUp"], false, true),
    binding("stepFiveFramesForward", "5フレーム進む", ["PageDown"], false, true),
    binding("jumpPrevEditPoint", "前の編集点へ移動", ["ArrowUp"]),
    binding("jumpNextEditPoint", "次の編集点へ移動", ["ArrowDown"]),
    binding("jumpPrevGap", "前の空白（ギャップ）へ移動", [";"], false, false, true),
    binding("jumpNextGap", "次の空白（ギャップ）へ移動", ["'"], false, false, true),
    binding("jumpPrevMarker", "前のマーカーへ移動", ["ArrowUp"], false, true),
    binding("jumpNextMarker", "次のマーカーへ移動", ["ArrowDown"], false, true),
    binding("jumpPrevKeyframe", "前のキーフレームへ移動", ["ArrowUp"], false, true, true),
    binding("jumpNextKeyframe", "次のキーフレームへ移動", ["ArrowDown"], false, true, true),
    binding("goToTimecode", "タイムコードへ移動", ["G"], true),
    binding("jumpTimelineStart", "先頭へ移動", ["Home"]),
    binding("jumpTimelineEnd", "末尾へ移動", ["End"]),
    binding("markIn", "イン点を設定", ["I"]),
    binding("markOut", "アウト点を設定", ["O"]),
    binding("jumpWorkAreaIn", "イン点へ移動", ["I"], false, true),
    binding("jumpWorkAreaOut", "アウト点へ移動", ["O"], false, true),
    binding("jumpWorkAreaMidpoint", "イン／アウト範囲の中央へ移動", ["W"], false, true, true),
    binding("jumpSelectedClipStart", "選択クリップの先頭へ移動", ["{"]),
    binding("jumpSelectedClipEnd", "選択クリップの末尾へ移動", ["}"]),
    binding("jumpSelectedClipMidpoint", "選択クリップの中央へ移動", ["/"], false, false, true),
    binding("clearWorkArea", "イン／アウト範囲を解除", ["X"]),
    binding("markSelection", "選択クリップ範囲をイン／アウトに設定", ["X"], false, true),
    binding("markBetweenMarkers", "前後のマーカー間をイン／アウトに設定", ["/"], true, false, true),
    binding("markEntireTimeline", "タイムライン全体をイン／アウトに設定", ["0"], true, false, true),
    binding("shiftWorkAreaBackward", "イン／アウト範囲を1秒左へ移動", ["Home"], false, true, true),
    binding("shiftWorkAreaForward", "イン／アウト範囲を1秒右へ移動", ["End"], false, true, true),
    binding("nudgeWorkAreaFrameBackward", "イン／アウト範囲を1フレーム左へ移動", ["Home"], true, false, true),
    binding("nudgeWorkAreaFrameForward", "イン／アウト範囲を1フレーム右へ移動", ["End"], true, false, true),
    binding("nudgeWorkAreaFiveFramesBackward", "イン／アウト範囲を5フレーム左へ移動", ["Home"], true, true, true),
    binding("nudgeWorkAreaFiveFramesForward", "イン／アウト範囲を5フレーム右へ移動", ["End"], true, true, true),
    binding("moveWorkAreaToPlayhead", "イン／アウト範囲を再生位置へ移動", ["X"], false, false, true),
    binding("centerWorkAreaAtPlayhead", "イン／アウト範囲の中央を再生位置へ移動", ["Z"], false, true, true),
    binding("moveWorkAreaEndToPlayhead", "イン／アウト範囲の末尾を再生位置へ移動", ["Q"], false, true, true),
    binding("toggleWorkAreaLoop", "範囲ループ再生を切替", ["L"], false, true),
    binding("playWorkAreaOrSelection", "イン／アウトまたは選択クリップの先頭から再生", ["/"]),
  ] },
  { id: "editing", title: "編集・履歴", items: [
    binding("copySelectedClips", "選択クリップをコピー", ["C"], true),
    binding("cutSelectedClips", "選択クリップを切り取り", ["X"], true),
    binding("pasteClipsAtPlayhead", "再生位置にクリップをペースト", ["V"], true),
    binding("copyClipAttributes", "選択クリップの属性をコピー", ["C"], true, true),
    binding("pasteClipAttributes", "コピーした属性をペースト", ["V"], true, true),
    binding("resetClipAttributes", "選択クリップの属性をリセット", ["X"], true, false, true),
    binding("resetClipTransform", "選択クリップの変形・反転・クロップをリセット", ["X"], false, true, true),
    binding("resetClipCrop", "選択クリップのクロップを解除", ["O"], true, true),
    binding("resetClipAudio", "選択クリップの音声属性をリセット", ["A"], false, true, true),
    binding("resetClipEffects", "選択クリップのエフェクト・合成をリセット", ["E"], false, true, true),
    binding("resetClipTransition", "選択クリップのトランジションをリセット", ["T"], false, true, true),
    binding("resetClipMasks", "選択クリップのマスクをリセット", ["F"], false, true, true),
    binding("selectForwardFromPlayhead", "再生位置以降を一括選択", ["A"]),
    binding("selectBackwardFromPlayhead", "再生位置以前を一括選択", ["A"], false, false, true),
    binding("selectClipsInWorkArea", "イン／アウト範囲内のクリップを選択", ["A"], false, true),
    binding("selectClipAtPlayhead", "再生位置のクリップを選択", ["V"]),
    binding("selectAllClips", "すべてのクリップを選択", ["A"], true),
    binding("selectActiveTrackClips", "選択中トラックのクリップを全選択", ["A"], true, true),
    binding("invertClipSelection", "クリップの選択を反転", ["I"], true, true),
    binding("selectSameLabelColorClips", "同じ色ラベルのクリップを一括選択", ["C"], false, true, true),
    binding("selectSameSourceClips", "同じ素材のクリップを一括選択", ["S"], true, true, true),
    binding("selectDisabledClips", "無効化されたクリップを一括選択", ["D"], true, true, true),
    binding("selectMutedClips", "ミュートされたクリップを一括選択", ["A"], true, true, true),
    binding("selectClipsWithTransitions", "トランジション付きクリップを一括選択", ["F"], true, true, true),
    binding("selectSpeedModifiedClips", "速度変更・逆再生クリップを一括選択", ["R"], true, true, true),
    binding("selectClipsWithKeyframes", "キーフレーム付きクリップを一括選択", ["K"], true, true, true),
    binding("selectCompoundClips", "複合クリップを一括選択", ["G"], true, true, true),
    binding("selectClipsWithEffects", "エフェクト・合成付きクリップを一括選択", ["B"], true, true, true),
    binding("selectClipsWithMasks", "マスク付きクリップを一括選択", ["O"], true, true, true),
    binding("selectClipsWithAudioProcessing", "音声処理・音量変更付きクリップを一括選択", ["P"], true, true, true),
    binding("selectClipsWithNotes", "メモ付きクリップを一括選択", ["L"], true, true, true),
    binding("selectClipsWithTransform", "変形・反転・クロップ付きクリップを一括選択", ["J"], true, true, true),
    binding("selectLabeledClips", "色ラベル付きクリップを一括選択", ["C"], true, true, true),
    binding("applyDefaultTransitionAll", "全カット点にトランジション適用", ["T"], false, true),
    binding("clearAllTransitions", "全トランジションを一括解除", ["X"], true, true),
    binding("toggleSelectedClipTransition", "選択クリップの標準トランジションを切替", ["T"], true, false, true),
    binding("cycleSelectedClipTransitionType", "選択クリップのトランジション種類を切替", ["T"], true, true, true),
    binding("cycleSelectedClipTransitionDuration", "選択クリップのトランジション長を切替", ["D"], true, true),
    binding("toggleFreezeFrame", "選択クリップのフリーズフレーム切替", ["F"]),
    binding("toggleClipFlipH", "選択クリップを左右反転", ["H"]),
    binding("toggleClipFlipV", "選択クリップを上下反転", ["H"], false, true),
    binding("toggleClipStabilize", "選択クリップの手ブレ補正を切替", ["U"], false, true),
    binding("toggleClipReverse", "選択クリップの逆再生を切替", ["R"], false, true),
    binding("resetClipSpeed", "選択クリップの速度を1.0xにリセット", ["R"], false, false, true),
    binding("decreaseClipSpeed", "選択クリップの速度を0.25x遅くする", ["<"]),
    binding("increaseClipSpeed", "選択クリップの速度を0.25x速くする", [">"]),
    binding("decreaseClipSpeedFine", "選択クリップの速度を0.1x遅くする", ["1"], true, false, true),
    binding("increaseClipSpeedFine", "選択クリップの速度を0.1x速くする", ["2"], true, false, true),
    binding("clearClipLabelColor", "選択クリップの色ラベルを解除", ["0"], false, false, true),
    binding("clearSelectedClipNotes", "選択クリップのメモを解除", ["L"], true, true),
    binding("setClipLabelColor1", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[0].label}`, ["1"], false, false, true),
    binding("setClipLabelColor2", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[1].label}`, ["2"], false, false, true),
    binding("setClipLabelColor3", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[2].label}`, ["3"], false, false, true),
    binding("setClipLabelColor4", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[3].label}`, ["4"], false, false, true),
    binding("setClipLabelColor5", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[4].label}`, ["5"], false, false, true),
    binding("setClipLabelColor6", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[5].label}`, ["6"], false, false, true),
    binding("setClipLabelColor7", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[6].label}`, ["7"], false, false, true),
    binding("setClipLabelColor8", `選択クリップの色ラベル: ${TRACK_COLOR_PALETTE[7].label}`, ["8"], false, false, true),
    binding("unmuteAllTracks", "全トラックのミュートを解除", ["M"], false, false, true),
    binding("clearAllTrackSolo", "全トラックのソロを解除", ["S"], false, false, true),
    binding("unlockAllTracks", "全トラックのロックを解除", ["L"], false, false, true),
    binding("showAllTracks", "非表示トラックを全表示に戻す", ["V"], false, false, true),
    binding("enableAllClips", "無効化した全クリップを有効に戻す", ["D"], false, false, true),
    binding("unmuteAllClips", "ミュートした全クリップのミュートを解除", ["U"], true, true),
    binding("resetAllClipSpeeds", "全クリップの速度を1.0xにリセット", ["E"], true, true),
    binding("clearAllClipLabelColors", "全クリップの色ラベルを一括解除", ["Y"], true, true),
    binding("clearAllClipNotes", "全クリップのメモを一括削除", ["L"], true, false, true),
    binding("clearAllClipKeyframes", "全クリップのキーフレームを一括解除", ["K"], true, false, true),
    binding("clearAllClipMasks", "全クリップのマスクを一括解除", ["O"], true, false, true),
    binding("clearAllClipEffects", "全クリップのエフェクト・合成を一括リセット", ["B"], true, false, true),
    binding("clearAllClipTransforms", "全クリップの変形・クロップを一括リセット", ["G"], true, false, true),
    binding("clearAllClipAudioProcessing", "全クリップの音量・音声処理を一括リセット", ["P"], true, false, true),
    binding("clearAllClipAttributes", "全クリップの属性を一括リセット", ["X"], true, true, true),
    binding("addVideoTrack", "ビデオトラックを追加", ["V"], true, false, true),
    binding("addAudioTrack", "オーディオトラックを追加", ["A"], true, false, true),
    binding("duplicateSelectedTrack", "選択トラックを複製", ["D"], false, true, true),
    binding("deleteSelectedTrack", "選択トラックを削除", ["Backspace"], false, true, true),
    binding("moveSelectedTrackUp", "選択トラックを上へ移動", ["ArrowUp"], true, false, true),
    binding("moveSelectedTrackDown", "選択トラックを下へ移動", ["ArrowDown"], true, false, true),
    binding("moveSelectedTrackToTop", "選択トラックを最上段へ移動", ["PageUp"], true, true, true),
    binding("moveSelectedTrackToBottom", "選択トラックを最下段へ移動", ["PageDown"], true, true, true),
    binding("toggleSelectedTrackMute", "選択トラックのミュート切替", ["M"], false, true, true),
    binding("toggleSelectedTrackSolo", "選択トラックのソロ切替", ["S"], false, true, true),
    binding("panSelectedTrackLeft", "選択トラックのパンを左へ10%", [","], false, true, true),
    binding("panSelectedTrackRight", "選択トラックのパンを右へ10%", ["."], false, true, true),
    binding("panSelectedTrackFineLeft", "選択トラックのパンを左へ2%", ["5"], true, false, true),
    binding("panSelectedTrackFineRight", "選択トラックのパンを右へ2%", ["6"], true, false, true),
    binding("resetSelectedTrackPan", "選択トラックのパンを中央にリセット", ["0"], false, true, true),
    binding("resetAllTrackPans", "全トラックのパンを中央にリセット", ["Y"], false, true, true),
    binding("resetAllTrackVolumes", "全トラックの音量を100%にリセット", ["Y"], true, true, true),
    binding("trackVolumeUp", "選択トラックの音量を10%上げる", ["PageUp"], false, true, true),
    binding("trackVolumeDown", "選択トラックの音量を10%下げる", ["PageDown"], false, true, true),
    binding("trackVolumeFineUp", "選択トラックの音量を2%上げる", ["PageUp"], true, false, true),
    binding("trackVolumeFineDown", "選択トラックの音量を2%下げる", ["PageDown"], true, false, true),
    binding("resetSelectedTrackMixer", "選択トラックのミキサーをリセット", ["R"], false, true, true),
    binding("resetAllTrackMixers", "全トラックのミキサーをリセット", ["R"], true, false, true),
    binding("toggleSelectedTrackLock", "選択トラックのロック切替", ["L"], false, true, true),
    binding("toggleSelectedTrackVisibility", "選択トラックの表示／非表示切替", ["V"], false, true, true),
    binding("soloExclusiveSelectedTrack", "選択トラックのみソロ（排他）", ["S"], true, false, true),
    binding("toggleMuteOtherTracks", "他トラックのミュート一括切替", ["M"], true, false, true),
    binding("toggleHideOtherTracks", "他ビデオトラックの表示一括切替", ["V"], true, true, true),
    binding("toggleLockOtherTracks", "他トラックのロック一括切替", ["H"], true, true, true),
    binding("captureStillFrame", "現在フレームを静止画保存", ["S"], false, true),
    binding("splitAtPlayhead", "選択クリップを再生位置で分割", ["S"]),
    binding("splitAllAtPlayhead", "全トラックを再生位置で分割", ["B"]),
    binding("joinThroughEdit", "分割点（スルーエディット）を結合", ["J"], true),
    binding("rippleTrimStart", "再生位置まで前方をリップルトリム", ["Q"]),
    binding("rippleTrimEnd", "再生位置まで後方をリップルトリム", ["W"]),
    binding("trimStartToPlayhead", "再生位置まで前方をトリム（空白を残す）", ["Q"], false, false, true),
    binding("trimEndToPlayhead", "再生位置まで後方をトリム（空白を残す）", ["W"], false, false, true),
    binding("extendClipStartToPlayhead", "選択クリップの先頭を再生位置まで延長", ["Q"], false, true),
    binding("extendClipEndToPlayhead", "選択クリップの末尾を再生位置まで延長", ["W"], false, true),
    binding("addMarker", "再生位置にマーカーを追加", ["M"]),
    binding("deleteMarkerAtPlayhead", "再生位置のマーカーを削除", ["M"], true, true),
    binding("deleteMarkersInWorkArea", "イン／アウト範囲内のマーカーを一括削除", ["M"], true, true, true),
    binding("deleteMarkersOutsideWorkArea", "イン／アウト範囲外のマーカーを一括削除", ["Backspace"], true, true, true),
    binding("addMarkersAtSelectedClips", "選択クリップの先頭にマーカーを追加", ["K"], true, true),
    binding("addMarkersAtWorkArea", "イン／アウト点にマーカーを追加", ["0"], true, true, true),
    binding("clearAllMarkers", "全マーカーを一括削除", ["G"], true, true),
    binding("cycleMarkerColorAtPlayhead", "再生位置のマーカー色を切替", ["H"], false, false, true),
    binding("nudgeMarkerFrameBackward", "再生位置のマーカーを1フレーム左へ移動", ["ArrowLeft"], true, false, true),
    binding("nudgeMarkerFrameForward", "再生位置のマーカーを1フレーム右へ移動", ["ArrowRight"], true, false, true),
    binding("nudgeMarkerCoarseBackward", "再生位置のマーカーを0.5秒左へ移動", ["ArrowLeft"], true, true, true),
    binding("nudgeMarkerCoarseForward", "再生位置のマーカーを0.5秒右へ移動", ["ArrowRight"], true, true, true),
    binding("addAdjustmentLayer", "調整レイヤーを追加", ["Y"]),
    binding("toggleTransformKeyframeAtPlayhead", "再生位置のキーフレームを追加／削除", ["K"], false, false, true),
    binding("toggleVolumeKeyframeAtPlayhead", "再生位置の音量キーフレームを追加／削除", ["K"], false, true, true),
    binding("clearSelectedClipKeyframes", "選択クリップのキーフレームを解除", ["J"], true, true),
    binding("moveClipTrackUp", "選択クリップを上トラックへ移動", ["ArrowUp"], false, false, true),
    binding("moveClipTrackDown", "選択クリップを下トラックへ移動", ["ArrowDown"], false, false, true),
    binding("moveClipToTopTrack", "選択クリップを最上トラックへ移動", ["ArrowUp"], true, true, true),
    binding("moveClipToBottomTrack", "選択クリップを最下トラックへ移動", ["ArrowDown"], true, true, true),
    binding("swapClipPrev", "選択クリップを前のクリップと入替", [","], false, false, true),
    binding("swapClipNext", "選択クリップを次のクリップと入替", ["."], false, false, true),
    binding("alignClipStartToPlayhead", "選択クリップの先頭を再生位置へ", ["["]),
    binding("alignClipEndToPlayhead", "選択クリップの末尾を再生位置へ", ["]"]),
    binding("alignClipMidpointToPlayhead", "選択クリップの中央を再生位置へ", ["H"], false, true, true),
    binding("slipClipFrameBackward", "選択クリップを1フレーム前へスリップ", ["["], false, false, true),
    binding("slipClipFrameForward", "選択クリップを1フレーム後へスリップ", ["]"], false, false, true),
    binding("slipClipCoarseBackward", "選択クリップを0.5秒前へスリップ", ["["], false, true, true),
    binding("slipClipCoarseForward", "選択クリップを0.5秒後へスリップ", ["]"], false, true, true),
    binding("slideClipFrameBackward", "選択クリップを1フレーム左へスライド", ["["], true, false, true),
    binding("slideClipFrameForward", "選択クリップを1フレーム右へスライド", ["]"], true, false, true),
    binding("slideClipCoarseBackward", "選択クリップを0.5秒左へスライド", ["["], true, true, true),
    binding("slideClipCoarseForward", "選択クリップを0.5秒右へスライド", ["]"], true, true, true),
    binding("rollEditFrameBackward", "選択クリップの編集点を1フレーム左へロール", [","], true, false, true),
    binding("rollEditFrameForward", "選択クリップの編集点を1フレーム右へロール", ["."], true, false, true),
    binding("rollEditCoarseBackward", "選択クリップの編集点を0.5秒左へロール", [","], true, true, true),
    binding("rollEditCoarseForward", "選択クリップの編集点を0.5秒右へロール", ["."], true, true, true),
    binding("nudgeClipFrameBackward", "選択クリップを1フレーム左へ移動", ["ArrowLeft"], false, false, true),
    binding("nudgeClipFrameForward", "選択クリップを1フレーム右へ移動", ["ArrowRight"], false, false, true),
    binding("nudgeClipCoarseBackward", "選択クリップを0.5秒左へ移動", ["ArrowLeft"], false, true, true),
    binding("nudgeClipCoarseForward", "選択クリップを0.5秒右へ移動", ["ArrowRight"], false, true, true),
    binding("toggleClipMute", "選択クリップの音声をミュート切替", ["M"], false, true, false),
    binding("toggleClipDisabled", "選択クリップを有効／無効切替", ["D"]),
    binding("toggleClipAudioFade", "選択クリップの音声フェードを切替", ["D"], false, true),
    binding("cycleSelectedClipAudioFadeDuration", "選択クリップの音声フェード長を切替", ["F"], true, true),
    binding("toggleClipAutoDuck", "選択クリップのオートダッキングを切替", ["B"], false, false, true),
    binding("cycleSelectedClipAutoDuckAmount", "選択クリップのオートダッキング量を切替", ["B"], true, true),
    binding("cycleSelectedClipBlendMode", "選択クリップの合成モードを切替", ["B"], false, true, true),
    binding("toggleSelectedClipChromaKey", "選択クリップのクロマキーを切替", ["O"], false, false, true),
    binding("cycleSelectedClipChromaKeyColor", "選択クリップのクロマキー色を切替", ["O"], false, true, true),
    binding("cycleSelectedClipBlur", "選択クリップのぼかし・モザイクを切替", ["J"], false, false, true),
    binding("cycleSelectedClipBlurIntensity", "選択クリップのぼかし・モザイク強度を切替", ["J"], false, true, true),
    binding("toggleSelectedClipBlurTarget", "選択クリップのぼかし範囲（全体／マスク）を切替", ["J"], true, false, true),
    binding("cycleSelectedClipNoiseReduction", "選択クリップのノイズ除去強度を切替", ["P"], false, false, true),
    binding("cycleSelectedClipAudioFinishingPreset", "選択クリップの音声仕上げプリセットを切替", ["P"], false, true, true),
    binding("nudgeClipVolumeUp", "選択クリップの音量を5%上げる", ["="], false, false, true),
    binding("nudgeClipVolumeDown", "選択クリップの音量を5%下げる", ["-"], false, false, true),
    binding("nudgeClipVolumeCoarseUp", "選択クリップの音量を20%上げる", ["="], false, true, true),
    binding("nudgeClipVolumeCoarseDown", "選択クリップの音量を20%下げる", ["-"], false, true, true),
    binding("nudgeClipVolumeMicroDown", "選択クリップの音量を1%下げる", ["7"], true, false, true),
    binding("nudgeClipVolumeMicroUp", "選択クリップの音量を1%上げる", ["8"], true, false, true),
    binding("resetClipVolume", "選択クリップの音量を100%にリセット", ["P"], true, true),
    binding("duplicateSelected", "選択クリップを複製", ["D"], true),
    binding("nestSelectedClips", "選択クリップをコンパウンドクリップにまとめる", ["G"], false, false, true),
    binding("unnestSelectedClip", "選択コンパウンドクリップを展開", ["G"], false, true, true),
    binding("deleteSelected", "選択クリップを削除", ["Backspace", "Delete"]),
    binding("rippleDeleteSelected", "選択クリップをリップル削除", ["Backspace", "Delete"], false, true),
    binding("closeAllGaps", "タイムラインの空白をすべて詰める", ["Backspace", "Delete"], false, false, true),
    binding("closeGapAtPlayhead", "再生位置の空白（ギャップ）を詰める", [";"], true),
    binding("closeSelectedTrackGaps", "選択トラックの空白をすべて詰める", [";"], true, false, true),
    binding("closeGapsInWorkArea", "イン／アウト範囲内の空白をすべて詰める", ["'"], true, false, true),
    binding("cleanEmptyTracks", "空トラックを一括削除", ["Backspace"], true, false, true),
    binding("liftWorkArea", "イン／アウト範囲をリフト（空白を残して削除）", [";"]),
    binding("extractWorkArea", "イン／アウト範囲を抽出（詰めて削除）", ["'"]),
    binding("undo", "元に戻す", ["Z"], true),
    binding("redo", "やり直す", ["Z"], true, true),
  ] },
  { id: "navigation", title: "ナビゲーション", items: [
    binding("openTimelineIndex", "タイムライン索引", ["K"], true),
    binding("openExport", "書き出し画面を開く", ["E"], true),
    binding("toggleTextPanel", "テキストパネルを開閉", ["T"]),
    binding("toggleFilterPanel", "フィルターパネルを開閉", ["C"], false, true),
    binding("toggleSpeedPanel", "速度パネルを開閉", ["E"]),
    binding("toggleAudioToolsPanel", "オーディオツールを開閉", ["U"]),
    binding("toggleMarkersPanel", "マーカーパネルを開閉", ["K"], false, true),
    binding("toggleAdjustmentPanel", "調整レイヤーパネルを開閉", ["Y"], false, true),
    binding("toggleMusicPanel", "BGM・音楽パネルを開閉", ["B"], false, true),
    binding("toggleTrimPanel", "トリムパネルを開閉", ["T"], false, false, true),
    binding("toggleFramePanel", "フレームパネルを開閉", ["F"], false, false, true),
    binding("toggleTemplatePanel", "テンプレートパネルを開閉", ["P"], false, true),
    binding("cyclePreviewGuide", "プレビューガイドを切替", ["G"]),
    binding("cycleColorCompare", "カラー比較（適用前／分割）を切替", ["\\"]),
    binding("cycleProjectFilter", "フィルタープリセットを切替", ["\\"], false, false, true),
    binding("resetProjectLook", "フィルター・カラー調整をリセット", ["\\"], true, false, true),
    binding("toggleFullscreenPreview", "プレビュー全画面を切替", ["P"]),
    binding("zoomTimelineIn", "タイムラインを拡大", ["=", "+"]),
    binding("zoomTimelineOut", "タイムラインを縮小", ["-"]),
    binding("resetTimelineZoom", "タイムラインのズームを標準に戻す", ["0"]),
    binding("centerPlayhead", "再生位置を中央に表示", ["C"]),
    binding("selectPrevClip", "前のクリップを選択", [","]),
    binding("selectNextClip", "次のクリップを選択", ["."]),
    binding("selectFirstClip", "先頭のクリップを選択", ["Home"], false, false, true),
    binding("selectLastClip", "末尾のクリップを選択", ["End"], false, false, true),
    binding("selectPrevTrack", "上のトラックを選択", ["PageUp"], false, false, true),
    binding("selectNextTrack", "下のトラックを選択", ["PageDown"], false, false, true),
    binding("selectFirstTrack", "最上のトラックを選択", ["3"], true, false, true),
    binding("selectLastTrack", "最下のトラックを選択", ["4"], true, false, true),
    binding("zoomToSelection", "選択クリップにズームフィット", ["F"], false, true),
    binding("fitTimelineZoom", "タイムライン全体を表示", ["Z"], false, true),
    binding("zoomToWorkArea", "イン／アウト範囲にズームフィット", ["Z"], false, false, true),
    binding("toggleSnap", "スナップを切替", ["N"]),
    binding("dismissOrDeselect", "全画面・パネルを閉じる／選択解除", ["Escape"]),
    binding("toggleShortcutsHelp", "ショートカット一覧", ["?"]),
  ] },
];

export type EditorShortcutGroup = Readonly<{
  id: string;
  title: string;
  items: readonly Readonly<{
    id: string;
    label: string;
    keysApple: readonly string[];
    keysOther: readonly string[];
  }>[];
}>;

const normalizeSearchText = (text: string) => text.normalize("NFKC").toLowerCase();

function normalizeSearchKeys(text: string, isApple: boolean) {
  if (isApple) {
    return text.replace(/\b(?:cmd|command)(?:\+|$)/g, "⌘")
      .replace(/\b(?:opt|option|alt)(?:\+|$)/g, "⌥")
      .replace(/\bshift(?:\+|$)/g, "⇧");
  }
  return text.replace(/\b(?:opt|option)(?=\+|$)/g, "alt")
    .replace(/\bcontrol(?=\+|$)/g, "ctrl");
}

export function filterShortcutGroups(
  groups: readonly EditorShortcutGroup[],
  query: string,
  isApple: boolean,
): readonly EditorShortcutGroup[] {
  const normalizedQuery = normalizeSearchText(query).trim();
  if (!normalizedQuery) return groups;

  const searchQuery = isApple ? normalizedQuery.replace(/([⌘⌥⇧])\s*\+\s*/g, "$1") : normalizedQuery;
  const tokens = searchQuery.split(/\s+/).map(text => ({ text, keys: normalizeSearchKeys(text, isApple) }));
  return groups.flatMap(group => {
    const title = normalizeSearchText(group.title);
    const remaining = tokens.filter(token => !title.includes(token.text));
    const items = group.items.filter(item => {
      const label = normalizeSearchText(item.label);
      const keys = (isApple ? item.keysApple : item.keysOther).map(normalizeSearchText);
      // Several zoom actions use Japanese labels such as 拡大 or 全体を表示.
      const isZoom = /zoom/i.test(item.id);
      return remaining.every(token => label.includes(token.text)
        || (isZoom && (token.text === "zoom" || token.text === "ズーム"))
        || keys.some(key => key.includes(token.keys)));
    });
    return items.length ? [{ ...group, items }] : [];
  });
}

export function suppressComposingEscapeKeyup(win: Window): () => void {
  let suppressNextEscapeKeyup = false;
  const reset = () => { suppressNextEscapeKeyup = false; };
  const onKeyDown = (event: KeyboardEvent) => {
    const isEscapeKey = event.key === "Escape" || (event.key === "Process" && event.code === "Escape");
    if (!isEscapeKey) return;
    if (event.isComposing || event.keyCode === 229) suppressNextEscapeKeyup = true;
    else if (!event.repeat) reset();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    const suppress = suppressNextEscapeKeyup || event.isComposing;
    reset();
    if (suppress) {
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    }
  };

  // Composition can end before Escape is released. RNW closes its modal on document keyup.
  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("blur", reset);
  return () => {
    win.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("keyup", onKeyUp, true);
    win.removeEventListener("blur", reset);
  };
}

const bindings = EDITOR_SHORTCUT_GROUPS.flatMap(group => group.items);
// Keyboard layouts differ in whether typing these characters requires Shift.
const shiftTolerantPunctuation = new Set(["?", "+", "{", "}", "<", ">", "/", "\\"]);
const shiftedAltPunctuation = new Map([["{", "["], ["}", "]"], ["<", ","], [">", "."], ["+", "="], ["_", "-"], [")", "0"]]);

const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function hasVisibleDialog(win: Window): boolean {
  return Array.from(win.document.querySelectorAll(DIALOG_SELECTOR)).some(
    (el) => el.getClientRects().length > 0 && win.getComputedStyle(el).visibility !== "hidden",
  );
}

/**
 * Listens in the bubble phase, so element handlers run first and can claim a key with
 * preventDefault. `getActions` returns null while there is nothing to edit.
 * Returns the unsubscribe function.
 */
export function listenForEditorShortcuts(win: Window, getActions: () => EditorShortcutActions | null): () => void {
  const isApple = isApplePlatform(win.navigator.platform);
  // Keys whose current press ran a shortcut. Only their repeats are consumed.
  const ownedKeys = new Set<string>();

  // Option and Option+Shift can produce alternate characters on macOS.
  const appleAltKeyMap: Record<string, string> = {
    "©": "g", "˝": "g", "∂": "d", "Î": "d", "∫": "b", "ı": "b", "Ω": "z", "¸": "z", "˙": "h", "Ó": "h",
    "†": "t", "ƒ": "f", "ˇ": "t", "Ï": "f", "Ç": "c", "´": "e", "œ": "q", "Œ": "q", "∑": "w", "„": "w",
    "µ": "m", "ß": "s", "¬": "l", "√": "v", "å": "a", "≈": "x", "®": "r", "‰": "r", "˚": "k",
    "Â": "m", "Í": "s", "Ò": "l", "◊": "v", "Å": "a", "˛": "x", "\uF8FF": "k", "≤": ",", "≥": ".", "¯": ",", "˘": ".",
    "“": "[", "‘": "]", "”": "[", "’": "]",
    "…": ";", "æ": "'", "÷": "/", "«": "\\",
    "ø": "o", "Ø": "o", "∆": "j", "Ô": "j", "π": "p", "∏": "p",
    "Á": "y",
    "≠": "=", "–": "-", "±": "=", "—": "-",
    "º": "0", "‚": "0", "¡": "1", "™": "2", "£": "3", "¢": "4", "∞": "5", "§": "6", "¶": "7", "•": "8",
  };
  // JIS keyboards can report "=" for Shift on the physical minus key.
  const isJisMinus = (event: KeyboardEvent) => !isApple && event.code === "Minus" && event.key === "=";
  const shortcutKey = (event: KeyboardEvent) => {
    // JIS may report a yen sign for backslash. On macOS, Option+Y also produces a yen sign.
    if (event.key === "¥") {
      const plain = !event.altKey && !event.ctrlKey && !event.metaKey;
      const jisAlt = event.altKey && (event.code === "IntlYen" || event.code === "IntlRo") &&
        !(isApple ? event.ctrlKey : event.metaKey);
      if (plain || jisAlt) return "\\";
    }
    if (event.altKey && isJisMinus(event)) return "-";
    if (isApple && event.altKey && event.key in appleAltKeyMap) return appleAltKeyMap[event.key];
    // Shift+0 can report an unidentified key on JIS or a bound symbol on other layouts.
    if (event.altKey && event.shiftKey && event.code === "Digit0" &&
      (event.key === "0" || event.key === ")" || event.key === "Unidentified" || event.key === "")) return "0";
    const key = event.key.toLowerCase();
    return event.altKey && event.shiftKey ? shiftedAltPunctuation.get(key) ?? key : key;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const key = shortcutKey(event);
    // A new press starts unowned, even if the previous keyup never arrived (macOS drops it
    // while Cmd is held).
    if (!event.repeat) ownedKeys.delete(key);

    // keyCode 229: some browsers report IME keys this way without setting isComposing.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;

    if (isApple ? event.ctrlKey : event.metaKey) return;
    const modifier = isApple ? event.metaKey : event.ctrlKey;
    // Some layouts require Shift to type punctuation, including an apostrophe with Alt on JIS.
    const allowEitherShift = shiftTolerantPunctuation.has(key) ||
      (!modifier && key === ";") || (key === "'" && (!modifier || event.altKey));
    const item = bindings.find(b => b.keys.includes(key) && b.modifier === modifier && b.alt === event.altKey &&
      (allowEitherShift || b.shift === event.shiftKey));
    if (!item) return;

    // A focused element owns its keys (inputs, editable content, pressables with or without
    // a role, dialog controls), so only act when the page itself is the target.
    const target = event.target as HTMLElement | null;
    if (target !== win.document.body && target !== win.document.documentElement) return;
    if (target?.isContentEditable || hasVisibleDialog(win)) return;
    if (item.id === "copySelectedClips" && win.getSelection?.()?.toString()) return;

    const actions = getActions();
    if (!actions) return;
    const action = actions[item.id];
    if (!action) return;

    // Repeats never run an action. An owned press stays consumed so that holding it neither
    // scrolls the page nor reaches the browser's own undo once history runs out.
    if (event.repeat) {
      if (ownedKeys.has(key)) event.preventDefault();
      return;
    }

    if ((item.id === "undo" && !actions.canUndo) || (item.id === "redo" && !actions.canRedo)) return;
    ownedKeys.add(key);
    event.preventDefault();
    action();
  };

  // Ownership follows the physical key, so releasing only Cmd/Ctrl keeps a held Z owned.
  const onKeyUp = (event: KeyboardEvent) => {
    // Option may already be up while keyup still reports the alternate symbol.
    const letter = isApple && appleAltKeyMap[event.key];
    ownedKeys.delete(letter || event.key.toLowerCase());
    if (event.key === "¥") {
      ownedKeys.delete("\\");
      if (isApple) ownedKeys.delete("y");
    }
    // Alt may already be up while the key still reports shifted punctuation.
    const unshifted = isJisMinus(event) ? "-" : shiftedAltPunctuation.get(event.key);
    if (unshifted) ownedKeys.delete(unshifted);
    if (event.code === "Digit0") ownedKeys.delete("0");
  };
  // Keys released while the window is in the background send no keyup.
  const onBlur = () => ownedKeys.clear();

  win.addEventListener("keydown", onKeyDown);
  // Capture phase: see the release even if an element stops propagation.
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("blur", onBlur);
  return () => {
    win.removeEventListener("keydown", onKeyDown);
    win.removeEventListener("keyup", onKeyUp, true);
    win.removeEventListener("blur", onBlur);
  };
}
