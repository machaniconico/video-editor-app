import { StyleSheet } from "react-native";

/**
 * Colours drawn directly over the video frame. They are intentionally theme-independent:
 * the frame is black/arbitrary in every scheme, so contrast is guaranteed by the scrim,
 * not by `colors.*` (which can be light in one scheme and dark in the other).
 */
export const PREVIEW_ON_VIDEO = {
  foreground: "#FFFFFF",
  hiddenIcon: "#9CA3AF",
  hiddenText: "#D1D5DB",
  scrim: "rgba(0,0,0,0.6)",
  badgeSpeed: "rgba(67,56,202,0.92)",
  badgeHidden: "rgba(55,65,81,0.92)",
  badgeMuted: "rgba(185,28,28,0.92)",
  badgeVolume: "rgba(146,64,14,0.92)",
} as const;

export const editorStyles = StyleSheet.create({
  editorContainer: {
    flex: 1,
  },
  // ---- Top Bar (Portrait) ----
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 0.5,
  },
  topBarBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  undoRedoGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  topBarTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
    marginHorizontal: 12,
  },
  // ---- Top Bar (Landscape) ----
  topBarLandscape: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 0.5,
  },
  topBarTitleLandscape: {
    flex: 1,
    fontSize: 15,
    fontWeight: "600",
    marginHorizontal: 10,
  },
  exportBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  // Default for fixed-colour buttons; primary-filled buttons override with readableTextOn(colors.primary).
  exportBtnText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 14,
  },
  // ---- Orientation Badge ----
  orientationBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    marginRight: 10,
  },
  orientationText: {
    fontSize: 11,
    fontWeight: "600",
  },
  // ---- Video Preview ----
  previewContainer: {
    flex: 1,
    backgroundColor: "#000000",
    position: "relative",
  },
  previewContainerLandscape: {
    flex: 1,
  },
  videoView: {
    flex: 1,
  },
  videoHiddenState: {
    backgroundColor: "#000000",
    alignItems: "center",
    justifyContent: "center",
  },
  videoHiddenText: {
    color: PREVIEW_ON_VIDEO.hiddenText,
    fontSize: 14,
    marginTop: 8,
  },
  zoomResetPill: {
    position: "absolute",
    top: 8,
    right: 8,
    zIndex: 20,
    backgroundColor: PREVIEW_ON_VIDEO.scrim,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  zoomResetText: {
    color: PREVIEW_ON_VIDEO.foreground,
    fontSize: 12,
    fontWeight: "600",
  },
  filterOverlay: {
    ...StyleSheet.absoluteFillObject,
  },
  textOverlayContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  freeTextOverlay: {
    position: "absolute",
    padding: 4,
    borderRadius: 4,
  },
  textOverlay: {
    fontWeight: "700",
    textShadowColor: "rgba(0,0,0,0.8)",
    textShadowOffset: { width: 1, height: 1 },
    textShadowRadius: 4,
  },
  playOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
  },
  playButton: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: PREVIEW_ON_VIDEO.scrim,
    alignItems: "center",
    justifyContent: "center",
  },
  // ---- Tool Panel ----
  panelContent: {
    flex: 1,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  panelInner: {
    padding: 16,
    flex: 1,
  },
  panelTitle: {
    fontSize: 18,
    fontWeight: "700",
    marginBottom: 12,
  },
  // ---- Trim Panel ----
  trimControls: {
    flexDirection: "row",
    gap: 16,
    marginBottom: 16,
  },
  trimField: {
    flex: 1,
  },
  trimLabel: {
    fontSize: 13,
    marginBottom: 6,
  },
  trimInput: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    alignItems: "center",
    marginBottom: 8,
  },
  trimValue: {
    fontSize: 16,
    fontWeight: "600",
  },
  trimBtns: {
    flexDirection: "row",
    gap: 6,
  },
  trimBtn: {
    flex: 1,
    minHeight: 44,
    paddingVertical: 7,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  trimQuickActions: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 12,
  },
  trimQuickBtn: {
    flex: 1,
    minHeight: 44,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  trimQuickBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  // ---- Filter Panel ----
  filterScroll: {
    marginBottom: 12,
  },
  filterItem: {
    alignItems: "center",
    marginRight: 12,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: "transparent",
    padding: 4,
  },
  filterPreview: {
    width: 56,
    height: 56,
    borderRadius: 8,
  },
  filterName: {
    fontSize: 11,
    marginTop: 4,
    fontWeight: "600",
  },
  // ---- Text Panel ----
  textInputField: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
    marginBottom: 12,
  },
  subLabel: {
    fontSize: 13,
    marginBottom: 6,
    fontWeight: "500",
  },
  colorRow: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 12,
  },
  colorDot: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "transparent",
  },
  colorDotSmall: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    borderColor: "transparent",
  },
  styleToggleBtn: {
    width: 44,
    height: 44,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  miniChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  animChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1.5,
  },
  templateCard: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    minWidth: 70,
    alignItems: "center",
  },
  // ---- Slider controls ----
  sliderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 10,
  },
  sliderLabel: {
    fontSize: 12,
    fontWeight: "600",
    width: 28,
  },
  sliderTrack: {
    flex: 1,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(128,128,128,0.2)",
    justifyContent: "center",
    position: "relative",
    overflow: "hidden",
  },
  sliderFill: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 14,
    opacity: 0.3,
  },
  sliderThumb: {
    position: "absolute",
    width: 20,
    height: 20,
    borderRadius: 10,
    marginLeft: -10,
    top: 4,
  },
  fineBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  numberInput: {
    width: 52,
    height: 44,
    borderRadius: 6,
    borderWidth: 1,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "600",
    paddingVertical: 0,
  },
  // ---- Effects ----
  effectRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    borderRadius: 10,
    borderWidth: 1.5,
  },
  // ---- Music Panel ----
  categoryChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    marginRight: 8,
  },
  bgmItem: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 6,
  },
  // ---- Speed Panel ----
  speedDisplay: {
    alignItems: "center",
    marginBottom: 12,
  },
  speedValue: {
    fontSize: 36,
    fontWeight: "800",
    textAlign: "center",
  },
  speedOutputInfo: {
    fontSize: 13,
    marginTop: 2,
  },
  speedWarning: {
    fontSize: 12,
    fontWeight: "600",
    marginTop: 4,
  },
  speedSectionLabel: {
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 6,
  },
  speedPresets: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 12,
  },
  speedBtn: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 10,
  },
  // ---- Apply Button ----
  applyBtn: {
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 4,
  },
  // Default for fixed-colour buttons; primary-filled buttons override with readableTextOn(colors.primary).
  applyBtnText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 16,
  },
  // ---- Transition Panel ----
  transitionGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 12,
  },
  transitionItem: {
    width: 72,
    height: 64,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
  },
  transitionDurations: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  durationChip: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
  },
  // ---- Keyframe Panel ----
  keyframeBadge: {
    position: "absolute",
    top: 2,
    right: 2,
    width: 14,
    height: 14,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  keyframeRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: 8,
    marginBottom: 6,
  },
  // ---- Speed Curve ----
  speedCurveCard: {
    width: 80,
    borderRadius: 10,
    borderWidth: 1.5,
    padding: 6,
    alignItems: "center",
  },
  speedCurveViz: {
    width: 68,
    height: 32,
    marginBottom: 4,
    position: "relative",
  },
  // ---- Toolbar (Portrait) ----
  toolbar: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingVertical: 10,
    paddingBottom: 16,
    borderTopWidth: 0.5,
  },
  toolBtn: {
    alignItems: "center",
    justifyContent: "center",
    minWidth: 44,
    minHeight: 44,
    gap: 4,
    paddingHorizontal: 8,
  },
  toolLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  groupIndicator: {
    position: "absolute",
    bottom: 0,
    width: 16,
    height: 3,
    borderRadius: 1.5,
  },
  subToolbar: {
    flexDirection: "row",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderBottomWidth: 0.5,
  },
  subToolbarContent: {
    flexGrow: 1,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  subToolBtn: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  subToolLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  // ---- Toolbar (Landscape) ----
  toolbarLandscape: {
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "center",
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderLeftWidth: 0.5,
    gap: 4,
  },
  toolBtnLandscape: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
    gap: 2,
    paddingVertical: 8,
    paddingHorizontal: 6,
  },
  // ---- Landscape Layout ----
  landscapeBody: {
    flex: 1,
    flexDirection: "row",
  },
  landscapeVideoArea: {
    flex: 1,
  },
  landscapePanelArea: {
    width: 280,
    borderLeftWidth: 0.5,
  },
  // ---- Error / Empty State ----
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  errorText: {
    fontSize: 16,
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 12,
  },
  // ---- Preview Badges ----
  previewBadges: {
    position: "absolute",
    top: 10,
    left: 10,
    flexDirection: "row",
    gap: 6,
    zIndex: 10,
  },
  previewBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
  },
  previewBadgeText: {
    color: PREVIEW_ON_VIDEO.foreground,
    fontSize: 11,
    fontWeight: "700",
  },
  // ---- Colour compare: "Before" badge (amber on near-black: AAA contrast on any footage) ----
  compareBeforePill: {
    position: "absolute",
    left: 10,
    zIndex: 11,
    minHeight: 28,
    paddingHorizontal: 12,
    borderRadius: 14,
    backgroundColor: "#FACC15",
    borderWidth: 1,
    borderColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
  },
  compareBeforePillText: {
    color: "#111111",
    fontSize: 12,
    fontWeight: "800",
  },
  guidePill: {
    position: "absolute",
    bottom: 8,
    left: 8,
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 10,
    borderRadius: 22,
    backgroundColor: PREVIEW_ON_VIDEO.scrim,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    zIndex: 10,
  },
  // ---- Fullscreen Button ----
  fullscreenBtn: {
    position: "absolute",
    bottom: 10,
    right: 10,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: PREVIEW_ON_VIDEO.scrim,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
  },
});
