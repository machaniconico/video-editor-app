export { buildRenderPlan, planDuckSources, MAX_NATIVE_AUDIO_VOLUME } from "./build";
export type { BuildOptions } from "./build";
export { ADJUSTMENT_MIN_RUN_SEC, MAX_PLAN_LUTS } from "./adjustment";
export { normalizeOpacityKeys, opacityAt } from "./opacity";
export { normalizeTransformKeys, transformAt, transformMatrix, transformDestPoint } from "./transform";
export type { Affine, TransformState } from "./transform";
export {
  TRANSITION_MIN_SEC,
  TRANSITION_MAX_SEC,
  normalizeTransitionIn,
  transitionProgress,
  fadeMix,
  transitionPrior,
  transitionWindowUs,
  heldSourceUs,
} from "./transition";
export type { TransitionPrior } from "./transition";
export {
  MOTION_TRANSITION_TYPES,
  TRANSITION_ZOOM_GAIN,
  isMotionTransitionType,
  normalizeMotionTransitionIn,
  motionEdgePx,
  motionFrame,
  motionReveals,
  motionSourcePoint,
} from "./transition-motion";
export type { MotionFrame } from "./transition-motion";
export { checkPlanSupport } from "./support";
export { BLEND_FEATURE, BLEND_MODES, blendChannel, blendOver, normalizeBlend } from "./blend";
export type { MaskWire, PolyMaskWire, SegmentMaskWire, MaskKeyframeWire } from "./types";
export { type MaskState, MASK_KEY_FEATURE, MAX_MASK_KEYFRAMES, maskStateAt, maskCoverageAt, masksAlphaAt } from "./mask";
export { MASK_POLY_FEATURE, MIN_MASK_POINTS, MAX_MASK_POINTS, MAX_SEGMENT_MASK_POINTS,
  isPolyMask, polyMaskUniforms, polyMaskCoverage } from "./mask";
export { MASK_FEATURE, MAX_SEGMENT_MASKS, MASK_SHAPES, normalizeMasks, maskCoverage, masksAlpha } from "./mask";
export { CHROMA_FEATURE, normalizeChroma } from "./chroma";
export { LAYER_FEATURE, MAX_VIDEO_LAYERS } from "./layers";
export type { SegmentChroma } from "./chroma";
export type { BlendModeWire } from "./types";
export { PlanError } from "./types";
export {
  AUDIO_FEATURES,
  AUDIO_EQ_FREQUENCIES,
  AUDIO_EQ_MAX_DB,
  normalizeAudioEq,
  normalizeAudioFade,
  audioEqCoefficients,
  createAudioEqState,
  audioEqProcess,
  audioFadeGain,
  audioFadeRamps,
  audioEqContinues,
  audioPcm16,
} from "./audio-fx";
export type { AudioEqBand, AudioEqState } from "./audio-fx";
export {
  AUDIO_DUCK_FEATURE,
  MAX_DUCK_POINTS,
  DUCK_ATTACK_SEC,
  DUCK_RELEASE_SEC,
  DUCK_DEFAULT_AMOUNT,
  DUCK_STEPS,
  normalizeDuckAmount,
  duckDepth,
  normalizeDuckSpeech,
  duckGainAt,
  buildDuckPoints,
  duckPointGain,
  audioDuckProcess,
} from "./audio-duck";
export { AUDIO_PAN_FEATURE, audioPanGains, audioPanProcess } from "./audio-pan";
export type { DuckInput, DuckRange, DuckSource } from "./audio-duck";
export type {
  AudioDuck,
  AudioEq,
  AudioFade,
  AudioLayer,
  AudioSegment,
  Feature,
  KeyEase,
  MotionTransitionType,
  OpacityKey,
  SegmentKey,
  TransformKey,
  TransformProp,
  TransitionIn,
  LutEntry,
  RenderPlan,
  RGBA,
  Sec,
  TextLayer,
  VideoLayer,
  VideoSegment,
} from "./types";
export { REVERSE_FEATURE, REVERSE_MAX_WINDOW_US, REVERSE_MAX_SOURCE_US, reverseLimitExceeded, omitReverse } from "./reverse";
export type { ReverseRequest, ReverseResolver } from "./reverse";
export {
  SPEED_RAMP_MIN_PIECE_SEC,
  SPEED_RAMP_MAX_PIECES,
  speedRampNominalCuts,
  speedRampCuts,
  speedRampRanges,
} from "./speed-ramp";
export type { SpeedRampCut, SpeedRampRange } from "./speed-ramp";
export * from "./blur";
