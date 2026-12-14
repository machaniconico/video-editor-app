package expo.modules.nativeexport

/**
 * The fx.blend functions of SPEC 4.2 in GLSL ES 2.0, shared by BlendCompositeEffect and the renderFrame Picture shader
 * (SPEC D13). The including shader owns the precision declaration.
 *
 * `blendColor(mode, cb, cs)` takes the [code] of a mode (never 0) and clamps both inputs to 0..1.
 */
internal object BlendGlsl {
  const val FUNCTIONS = """
float blendMultiply(float cb, float cs) {
  return cb * cs;
}
float blendScreen(float cb, float cs) {
  return cb + cs - cb * cs;
}
float blendHardLight(float cb, float cs) {
  return cs <= 0.5 ? 2.0 * cb * cs : cb + (2.0 * cs - 1.0) - cb * (2.0 * cs - 1.0);
}
float blendOverlay(float cb, float cs) {
  return blendHardLight(cs, cb);
}
float blendDarken(float cb, float cs) {
  return min(cb, cs);
}
float blendLighten(float cb, float cs) {
  return max(cb, cs);
}
float blendColorDodge(float cb, float cs) {
  if (cb <= 0.0) return 0.0;
  if (cs >= 1.0) return 1.0;
  return min(1.0, cb / (1.0 - cs));
}
float blendColorBurn(float cb, float cs) {
  if (cb >= 1.0) return 1.0;
  if (cs <= 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - cb) / cs);
}
float blendSoftLightD(float cb) {
  return cb <= 0.25 ? ((16.0 * cb - 12.0) * cb + 4.0) * cb : sqrt(cb);
}
float blendSoftLight(float cb, float cs) {
  return cs <= 0.5 ? cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb) : cb + (2.0 * cs - 1.0) * (blendSoftLightD(cb) - cb);
}
float blendDifference(float cb, float cs) {
  return abs(cb - cs);
}
float blendExclusion(float cb, float cs) {
  return cb + cs - 2.0 * cb * cs;
}
float blendChannel(float mode, float backdrop, float source) {
  float cb = clamp(backdrop, 0.0, 1.0);
  float cs = clamp(source, 0.0, 1.0);
  if (mode < 1.5) return blendMultiply(cb, cs);
  if (mode < 2.5) return blendScreen(cb, cs);
  if (mode < 3.5) return blendOverlay(cb, cs);
  if (mode < 4.5) return blendDarken(cb, cs);
  if (mode < 5.5) return blendLighten(cb, cs);
  if (mode < 6.5) return blendColorDodge(cb, cs);
  if (mode < 7.5) return blendColorBurn(cb, cs);
  if (mode < 8.5) return blendHardLight(cb, cs);
  if (mode < 9.5) return blendSoftLight(cb, cs);
  if (mode < 10.5) return blendDifference(cb, cs);
  return blendExclusion(cb, cs);
}
vec3 blendColor(float mode, vec3 cb, vec3 cs) {
  return vec3(blendChannel(mode, cb.r, cs.r), blendChannel(mode, cb.g, cs.g), blendChannel(mode, cb.b, cs.b));
}
"""

  /** The float uniform value of [mode] that `blendChannel` dispatches on: 1..11 in enum order, 0 for normal (null). */
  fun code(mode: LayerBlend?): Float = if (mode == null) 0f else (mode.ordinal + 1).toFloat()
}
