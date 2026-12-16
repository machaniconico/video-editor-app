package expo.modules.nativeexport

internal object MaskGlsl {
  const val FUNCTIONS = """
float maskCoverage(vec2 uv, vec4 box, vec3 opt) {
  float s = 0.0;
  if (box.z > 0.0 && box.w > 0.0) {
    vec2 q = abs(uv - box.xy) / box.zw;
    float d = opt.y > 0.5 ? sqrt(dot(q, q)) : max(q.x, q.y);
    if (opt.x > 0.0) {
      float t = clamp((1.0 - d) / opt.x, 0.0, 1.0);
      s = t * t * (3.0 - 2.0 * t);
    } else {
      s = d < 1.0 ? 1.0 : 0.0;
    }
  }
  return opt.z > 0.5 ? 1.0 - s : s;
}
"""

  const val ROTATED_FUNCTIONS = """
float maskCoverageRotated(vec2 uv, vec4 box, vec3 opt, vec3 rot) {
  float s = 0.0;
  if (box.z > 0.0 && box.w > 0.0) {
    vec2 delta = uv - box.xy;
    vec2 local = vec2(delta.x * rot.x + delta.y * rot.y, delta.y * rot.x - delta.x * rot.z);
    vec2 q = abs(local) / box.zw;
    float d = opt.y > 0.5 ? sqrt(dot(q, q)) : max(q.x, q.y);
    if (opt.x > 0.0) {
      float t = clamp((1.0 - d) / opt.x, 0.0, 1.0);
      s = t * t * (3.0 - 2.0 * t);
    } else {
      s = d < 1.0 ? 1.0 : 0.0;
    }
  }
  return opt.z > 0.5 ? 1.0 - s : s;
}
"""
}
