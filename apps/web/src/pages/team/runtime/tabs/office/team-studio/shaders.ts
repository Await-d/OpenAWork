/* ──────────────────────────────────────────────────────────────────────
 * 03 · GLSL ES 1.00 shader sources (hand-written, WebGL 1 compatible)
 *
 * Bright cartoon studio edition:
 *   - sky / wood floor / terrazzo stage / rugs / soft blob shadows
 *   - pastel PBR-ish standard material with sunlight + sky ambient
 *   - alpha-blended floating pastel cards (no neon additive look)
 *   - dashed data ribbons, GPU drifting motes
 *   - 9-pass FBO post chain: Bright, Blur H/V x2, Downsample, Composite, FXAA
 * ────────────────────────────────────────────────────────────────────── */

export const GLSL_FRAG_HEADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

export const GLSL_VERT_HEADER = `precision highp float;\n`;

export const GLSL_UTIL = `
const float PI = 3.14159265359;
float hash11(float n) { return fract(sin(n) * 43758.5453123); }
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm2(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    s += a * vnoise2(p);
    p = p * 2.03 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return s;
}
`;

/* ── vertex programs ─────────────────────────────────────────────────── */

export const VS_FULLSCREEN = `${GLSL_VERT_HEADER}
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const VS_SCENE = `${GLSL_VERT_HEADER}
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec2 aUv;
uniform mat4 uModel;
uniform mat4 uView;
uniform mat4 uProj;
uniform mat3 uNormalMat;
varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUv;
void main() {
  vec4 wp = uModel * vec4(aPosition, 1.0);
  vWorldPos = wp.xyz;
  vNormal = uNormalMat * aNormal;
  vUv = aUv;
  gl_Position = uProj * uView * wp;
}
`;

export const VS_WORLD = `${GLSL_VERT_HEADER}
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec2 aUv;
uniform mat4 uModel;
uniform mat4 uView;
uniform mat4 uProj;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = uProj * uView * uModel * vec4(aPosition, 1.0);
}
`;

export const VS_PARTICLES = `${GLSL_VERT_HEADER}
attribute vec3 aPosition;
attribute vec3 aData;
uniform mat4 uView;
uniform mat4 uProj;
uniform float uTime;
uniform float uPointScale;
varying float vTwinkle;
varying float vHue;
void main() {
  vec3 p = aPosition;
  float ph = aData.x * 6.2831853;
  float t = uTime * (0.3 + aData.y * 0.4) + ph;
  p.y = mod(p.y + uTime * (0.06 + aData.y * 0.11), 6.2) + 0.35;
  p.x += sin(t * 0.45) * 0.42;
  p.z += cos(t * 0.38 + 1.3) * 0.42;
  vec4 mv = uView * vec4(p, 1.0);
  gl_Position = uProj * mv;
  float dist = max(-mv.z, 0.4);
  gl_PointSize = clamp(uPointScale * aData.z / dist, 1.0, 10.0);
  vTwinkle = 0.4 + 0.6 * (0.5 + 0.5 * sin(uTime * (0.8 + aData.y * 1.5) + ph * 3.0));
  vHue = fract(aData.x * 7.13 + aData.y * 3.7);
}
`;

/* ── standard pastel PBR-ish material ────────────────────────────────── */

export const FS_SCENE = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec2 vUv;
uniform vec3 uCameraPos;
uniform vec3 uBaseColor;
uniform float uMetallic;
uniform float uRoughness;
uniform vec3 uEmissive;
uniform float uEmissiveStrength;
uniform vec3 uKeyDir;
uniform vec3 uKeyColor;
uniform vec3 uL0Pos;
uniform vec3 uL0Color;
uniform vec3 uL1Pos;
uniform vec3 uL1Color;
uniform vec3 uL2Pos;
uniform vec3 uL2Color;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uRimTint;
uniform float uRimStrength;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uDetail;
uniform float uOpacity;

vec3 evalLight(
  vec3 N, vec3 V, vec3 L, vec3 radiance, vec3 albedo, vec3 F0,
  float metallic, float roughness, float NdotV
) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0001) return vec3(0.0);
  vec3 H = normalize(L + V);
  float NdotH = max(dot(N, H), 0.0);
  float VdotH = max(dot(V, H), 0.0);
  float a = roughness * roughness;
  float a2 = a * a;
  float d = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * d * d + 1e-5);
  float k = (roughness + 1.0) * (roughness + 1.0) / 8.0;
  float G = (NdotL / (NdotL * (1.0 - k) + k)) * (NdotV / (NdotV * (1.0 - k) + k));
  vec3 F = F0 + (1.0 - F0) * pow(1.0 - VdotH, 5.0);
  vec3 spec = min((D * G) * F / (4.0 * NdotL * NdotV + 1e-4), vec3(4.0));
  vec3 kd = (1.0 - F) * (1.0 - metallic);
  return (kd * albedo / PI + spec) * radiance * NdotL;
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCameraPos - vWorldPos);
  float NdotV = max(dot(N, V), 0.001);
  vec3 albedo = uBaseColor;
  float roughness = clamp(uRoughness, 0.06, 1.0);
  if (uDetail > 0.0) {
    float g = hash31(floor(vWorldPos * 42.0)) - 0.5;
    albedo *= 1.0 + g * 0.09 * uDetail;
    roughness = clamp(roughness + g * 0.07 * uDetail, 0.06, 1.0);
  }
  float metallic = clamp(uMetallic, 0.0, 1.0);
  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 color = vec3(0.0);

  color += evalLight(N, V, normalize(uKeyDir), uKeyColor, albedo, F0, metallic, roughness, NdotV);

  vec3 l0 = uL0Pos - vWorldPos;
  float d0 = length(l0);
  color += evalLight(N, V, l0 / max(d0, 1e-4), uL0Color / (1.0 + 0.10 * d0 + 0.03 * d0 * d0), albedo, F0, metallic, roughness, NdotV);

  vec3 l1 = uL1Pos - vWorldPos;
  float d1 = length(l1);
  color += evalLight(N, V, l1 / max(d1, 1e-4), uL1Color / (1.0 + 0.10 * d1 + 0.03 * d1 * d1), albedo, F0, metallic, roughness, NdotV);

  vec3 l2 = uL2Pos - vWorldPos;
  float d2 = length(l2);
  color += evalLight(N, V, l2 / max(d2, 1e-4), uL2Color / (1.0 + 0.10 * d2 + 0.03 * d2 * d2), albedo, F0, metallic, roughness, NdotV);

  vec3 hemi = mix(uGroundColor, uSkyColor, 0.5 + 0.5 * N.y);
  color += hemi * albedo * (1.0 - metallic) * 0.78;

  vec3 R = reflect(-V, N);
  vec3 env = mix(uGroundColor, uSkyColor, smoothstep(-0.2, 0.7, R.y));
  color += env * F0 * (1.0 - roughness * 0.8) * 0.75;

  float fres = pow(1.0 - NdotV, 3.2);
  color += uRimTint * (fres * uRimStrength * (0.4 + 0.6 * (1.0 - roughness)));
  color += uEmissive * uEmissiveStrength;

  float fog = smoothstep(uFogNear, uFogFar, length(uCameraPos - vWorldPos));
  float fogKeep = 1.0 - clamp(uEmissiveStrength * 0.35, 0.0, 0.85);
  color = mix(color, uFogColor, fog * fogKeep);

  gl_FragColor = vec4(color, uOpacity);
}
`;

/* ── warm oak plank deck ─────────────────────────────────────────────── */

export const FS_FLOOR = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec3 vWorldPos;
uniform vec3 uFloorA;
uniform vec3 uFloorB;
uniform vec3 uFloorC;

void main() {
  vec2 p = vWorldPos.xz;
  float r = length(p);

  float rowW = 0.62;
  float row = floor(p.y / rowW);
  float fy = fract(p.y / rowW);
  float stagger = hash21(vec2(row, 7.3));
  float x = p.x + stagger * 1.9;
  float plankLen = 2.3;
  float colId = floor(x / plankLen);
  float fx = fract(x / plankLen);
  float tone = hash21(vec2(row * 13.1 + colId * 7.7, 3.1));

  vec3 cA = uFloorA;
  vec3 cB = uFloorB;
  vec3 cC = uFloorC;
  vec3 base = mix(cA, cB, tone);
  base = mix(base, cC, step(0.8, tone) * 0.7);

  float grain = sin(p.x * 1.7 + tone * 19.0 + sin(p.y * 5.5 + tone * 6.0) * 0.9) * 0.5 + 0.5;
  base *= 0.93 + grain * 0.10;

  float seamY = smoothstep(0.0, 0.04, fy) * smoothstep(1.0, 0.96, fy);
  float seamX = smoothstep(0.0, 0.016, fx) * smoothstep(1.0, 0.984, fx);
  float seam = seamY * seamX;
  base *= 0.84 + 0.16 * seam;

  base *= 0.97 + 0.06 * smoothstep(-11.0, 11.0, p.x);
  base *= 1.0 - smoothstep(10.5, 11.4, r) * 0.10;

  gl_FragColor = vec4(base, 1.0);
}
`;

/* ── central terrazzo stage ──────────────────────────────────────────── */

export const FS_STAGE = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec3 vWorldPos;
uniform vec3 uStageBase;
uniform vec3 uStageChipA;
uniform vec3 uStageChipB;
uniform vec3 uStageChipC;
uniform vec3 uStageChipD;
uniform vec3 uStageChipAlt;
uniform vec3 uStageCore;
uniform vec3 uStageRingA;
uniform vec3 uStageRingB;
uniform vec3 uStageRingC;

void main() {
  vec2 p = vWorldPos.xz;
  float r = length(p);
  vec3 base = uStageBase;

  vec2 cell = floor(p * 5.6);
  vec2 f = fract(p * 5.6) - 0.5;
  float h = hash21(cell + 1.3);
  vec2 off = (vec2(hash21(cell + 3.1), hash21(cell + 7.7)) - 0.5) * 0.55;
  float chip = smoothstep(0.28, 0.2, length(f - off)) * step(0.36, h);
  vec3 chipCol = uStageChipA;
  if (h > 0.86) chipCol = uStageChipB;
  else if (h > 0.72) chipCol = uStageChipC;
  else if (h > 0.58) chipCol = uStageChipD;
  vec3 col = mix(base, chipCol, chip * 0.95);

  vec2 cell2 = floor(p * 11.5 + 5.3);
  vec2 f2 = fract(p * 11.5 + 5.3) - 0.5;
  float h2 = hash21(cell2 + 2.7);
  vec2 off2 = (vec2(hash21(cell2 + 1.7), hash21(cell2 + 9.1)) - 0.5) * 0.5;
  float chip2 = smoothstep(0.21, 0.14, length(f2 - off2)) * step(0.62, h2);
  col = mix(col, uStageChipAlt, chip2 * 0.72);

  // 中央数据核柔光：舞台中心偏亮，衬托数据环与珍珠核
  float coreGlow = 1.0 - smoothstep(0.2, 1.5, r);
  col = mix(col, uStageCore, coreGlow * 0.45);

  float aa = 0.028;
  float ring1 = 1.0 - smoothstep(0.0, aa, abs(r - 1.84));
  float ring2 = 1.0 - smoothstep(0.0, aa * 0.85, abs(r - 1.9));
  float ring3 = 1.0 - smoothstep(0.0, aa, abs(r - 2.22));
  col = mix(col, uStageRingA, ring1 * 0.9);
  col = mix(col, uStageRingB, ring2 * 0.9);
  col = mix(col, uStageRingC, ring3 * 0.96);

  col *= 1.0 - smoothstep(2.42, 2.7, r) * 0.12;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ── round pastel rugs ───────────────────────────────────────────────── */

export const FS_RUG = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec3 vWorldPos;
uniform vec2 uCenter;
uniform float uRadius;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uColorC;

void main() {
  vec2 p = vWorldPos.xz - uCenter;
  float r = length(p) / max(uRadius, 0.001);
  float rn = r * 4.2;
  float band = floor(rn);
  float odd = mod(band, 2.0);
  vec3 col = mix(uColorA, uColorB, odd);
  col = mix(col, uColorC, 1.0 - smoothstep(0.12, 0.16, r));
  col = mix(col, uColorC, (1.0 - smoothstep(0.0, 0.05, abs(rn - 2.1))) * 0.8);
  float weave = hash21(floor(p * 34.0));
  col *= 0.965 + 0.07 * weave;
  col *= 1.0 - smoothstep(0.92, 1.0, r) * 0.10;
  gl_FragColor = vec4(col, 1.0);
}
`;

/* ── soft blob shadow decals ─────────────────────────────────────────── */

export const FS_SHADOW = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform vec3 uColor;
uniform float uOpacity;
void main() {
  vec2 q = (vUv - 0.5) * 2.0;
  float d = length(q);
  float a = smoothstep(1.0, 0.05, d);
  gl_FragColor = vec4(uColor, a * a * uOpacity);
}
`;

/* ── bright sky with sun and soft clouds ─────────────────────────────── */

export const FS_BACKGROUND = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform float uTime;
uniform float uAspect;
uniform vec3 uSkyTop;
uniform vec3 uSkyMid;
uniform vec3 uSkyBottom;
uniform vec3 uSunColor;
uniform vec3 uCloudColor;
uniform vec3 uHorizonColor;
uniform float uSunStrength;
uniform float uCloudAlpha;
uniform float uBottomMix;
uniform float uGain;

void main() {
  vec2 uv = vUv;
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);

  vec3 col = mix(uSkyBottom, uSkyMid, smoothstep(0.0, 0.55, uv.y));
  col = mix(col, uSkyTop, smoothstep(0.48, 1.0, uv.y));

  vec2 sunPos = vec2(0.75, 0.78);
  float sd = length((uv - sunPos) * vec2(uAspect, 1.0));
  col += uSunColor * exp(-sd * 5.2) * 0.20 * uSunStrength;
  col += uSunColor * exp(-sd * 24.0) * 0.26 * uSunStrength;

  float n = fbm2(vec2(p.x * 2.2 + uTime * 0.012, uv.y * 4.6 + 1.7));
  float n2 = fbm2(vec2(p.x * 4.1 - uTime * 0.009 + 4.0, uv.y * 7.0 + 5.0));
  float band = smoothstep(0.34, 0.62, uv.y) * (1.0 - smoothstep(0.86, 1.0, uv.y));
  float cloud = smoothstep(0.52, 0.74, n * 0.75 + n2 * 0.35) * band;
  col = mix(col, uCloudColor, cloud * uCloudAlpha);

  float hg = (uv.y - 0.22) * 3.0;
  col += uHorizonColor * exp(-hg * hg) * 0.06;
  col = mix(col, uHorizonColor, smoothstep(0.2, 0.0, uv.y) * uBottomMix);

  gl_FragColor = vec4(col * uGain, 1.0);
}
`;

/* ── floating pastel cards / whiteboard (alpha blended) ──────────────── */

export const FS_HOLO = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec3 uTint;
uniform float uIntensity;
uniform float uOpacity;
void main() {
  vec4 t = texture2D(uTex, vUv);
  vec3 col = pow(max(t.rgb, vec3(0.0)), vec3(2.2)) * uTint * uIntensity;
  gl_FragColor = vec4(col, t.a * uOpacity);
}
`;

/* ── dashed floor ribbons connecting stage to zones ──────────────────── */

export const FS_RIBBON = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform float uTime;
uniform vec3 uColor;
uniform float uSpeed;
uniform float uSelected;
uniform float uOpacity;

void main() {
  float edge = smoothstep(0.0, 0.3, vUv.y) * smoothstep(1.0, 0.7, vUv.y);
  float t = fract(vUv.x * 7.0 - uTime * uSpeed);
  float dash = smoothstep(0.0, 0.12, t) * (1.0 - smoothstep(0.36, 0.52, t));
  float ends = smoothstep(0.0, 0.06, vUv.x) * smoothstep(1.0, 0.93, vUv.x);
  float alpha = edge * ends * (0.24 + 0.58 * dash) * uOpacity * (1.0 + uSelected * 0.55);
  vec3 col = uColor * (0.92 + 0.10 * dash) * (1.0 + uSelected * 0.12);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

/* ── flat translucent / emissive helper ──────────────────────────────── */

export const FS_GLOW = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
uniform vec3 uColor;
uniform float uIntensity;
uniform float uAlpha;
void main() {
  gl_FragColor = vec4(uColor * uIntensity, uAlpha);
}
`;

/* ── drifting pastel motes ───────────────────────────────────────────── */

export const FS_PARTICLES = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying float vTwinkle;
varying float vHue;
uniform float uOpacity;
uniform vec3 uMoteA;
uniform vec3 uMoteB;
uniform vec3 uMoteC;
uniform vec3 uMoteD;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  float core = smoothstep(0.5, 0.08, d);
  float alpha = core * core * vTwinkle * uOpacity;
  vec3 col = uMoteA;
  if (vHue > 0.72) col = uMoteB;
  else if (vHue > 0.44) col = uMoteC;
  else if (vHue > 0.22) col = uMoteD;
  gl_FragColor = vec4(col, alpha);
}
`;

/* ── post-processing: bright pass ────────────────────────────────────── */

export const FS_BRIGHT = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uThreshold;
uniform float uKnee;

vec3 prefilter(vec3 c) {
  c = max(c, vec3(0.0));
  float br = max(c.r, max(c.g, c.b));
  float k = max(uKnee, 1e-4);
  float soft = clamp(br - uThreshold + k, 0.0, 2.0 * k);
  soft = soft * soft / (4.0 * k);
  float contrib = max(soft, br - uThreshold) / max(br, 1e-5);
  return c * contrib;
}

void main() {
  vec2 o = uTexel * 0.5;
  vec3 c = prefilter(texture2D(uTex, vUv + vec2(-o.x, -o.y)).rgb);
  c += prefilter(texture2D(uTex, vUv + vec2(o.x, -o.y)).rgb);
  c += prefilter(texture2D(uTex, vUv + vec2(-o.x, o.y)).rgb);
  c += prefilter(texture2D(uTex, vUv + vec2(o.x, o.y)).rgb);
  gl_FragColor = vec4(c * 0.25, 1.0);
}
`;

/* ── post-processing: separable Gaussian (5 bilinear taps = 9-tap) ───── */

export const FS_BLUR = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform vec2 uDir;
uniform float uRadius;

void main() {
  vec2 stepv = uTexel * uDir * uRadius;
  vec3 c = texture2D(uTex, vUv).rgb * 0.2270270270;
  c += texture2D(uTex, vUv + stepv * 1.3846153846).rgb * 0.3162162162;
  c += texture2D(uTex, vUv - stepv * 1.3846153846).rgb * 0.3162162162;
  c += texture2D(uTex, vUv + stepv * 3.2307692308).rgb * 0.0702702703;
  c += texture2D(uTex, vUv - stepv * 3.2307692308).rgb * 0.0702702703;
  gl_FragColor = vec4(c, 1.0);
}
`;

/* ── post-processing: downsample ─────────────────────────────────────── */

export const FS_DOWN = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;

void main() {
  vec2 o = uTexel * 0.5;
  vec3 c = texture2D(uTex, vUv + vec2(-o.x, -o.y)).rgb;
  c += texture2D(uTex, vUv + vec2(o.x, -o.y)).rgb;
  c += texture2D(uTex, vUv + vec2(-o.x, o.y)).rgb;
  c += texture2D(uTex, vUv + vec2(o.x, o.y)).rgb;
  gl_FragColor = vec4(c * 0.25, 1.0);
}
`;

/* ── post-processing: composite / tonemap / lens ─────────────────────── */

export const FS_COMPOSITE = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uScene;
uniform sampler2D uBloom0;
uniform sampler2D uBloom1;
uniform vec2 uBloom1Texel;
uniform float uTime;
uniform float uExposure;
uniform float uBloomIntensity;
uniform float uBloomOn;
uniform float uBloomLevels;
uniform float uToneMap;
uniform float uCA;
uniform float uVignette;
uniform float uGrain;
uniform float uAspect;
uniform float uRaw;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

vec3 linearToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

vec3 aces(vec3 x) {
  x = max(x, vec3(0.0));
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 uv = vUv;
  if (uRaw > 0.5) {
    vec3 raw = texture2D(uScene, uv).rgb;
    gl_FragColor = vec4(linearToSrgb(clamp(raw * uExposure, 0.0, 1.0)), 1.0);
    return;
  }

  vec3 scene;
  if (uCA > 0.0001) {
    vec2 d = uv - 0.5;
    vec2 rv = vec2(d.x * uAspect, d.y);
    float r = length(rv) / (0.5 * length(vec2(uAspect, 1.0)));
    float k = uCA * 0.0040 * r * r;
    vec2 dir = rv / max(length(rv), 1e-5);
    vec2 off = vec2(dir.x / uAspect, dir.y) * k;
    scene = vec3(
      texture2D(uScene, uv + off).r,
      texture2D(uScene, uv).g,
      texture2D(uScene, uv - off).b
    );
  } else {
    scene = texture2D(uScene, uv).rgb;
  }

  vec3 bloom = vec3(0.0);
  if (uBloomOn > 0.5) {
    vec3 b0 = texture2D(uBloom0, uv).rgb;
    bloom = b0 * 0.62;
    if (uBloomLevels > 1.5) {
      vec2 o = uBloom1Texel * 0.5;
      vec3 b1 = texture2D(uBloom1, uv + vec2(-o.x, -o.y)).rgb;
      b1 += texture2D(uBloom1, uv + vec2(o.x, -o.y)).rgb;
      b1 += texture2D(uBloom1, uv + vec2(-o.x, o.y)).rgb;
      b1 += texture2D(uBloom1, uv + vec2(o.x, o.y)).rgb;
      bloom += b1 * 0.25 * 0.86;
    }
    bloom *= vec3(1.03, 1.0, 0.96);
  }

  vec3 color = (scene + bloom * uBloomIntensity) * uExposure;
  if (uToneMap > 0.5) {
    color = aces(color);
    float l = dot(color, LUMA);
    vec3 tint = mix(vec3(0.975, 0.995, 1.02), vec3(1.02, 1.0, 0.975), smoothstep(0.1, 0.85, l));
    color *= tint;
    color = mix(vec3(l), color, 1.10);
    color = clamp(color, 0.0, 1.0);
  }
  color = linearToSrgb(color);

  vec2 q = (uv - 0.5) * vec2(uAspect, 1.0);
  float vd = length(q) / length(vec2(uAspect * 0.5, 0.5));
  float vig = 1.0 - uVignette * smoothstep(0.2, 1.05, vd * vd);
  color *= vig;

  if (uGrain > 0.0001) {
    float n = hash21(gl_FragCoord.xy + fract(uTime) * vec2(131.7, 97.3));
    float lum = dot(color, vec3(0.299, 0.587, 0.114));
    float g = (n - 0.5) * uGrain * 0.10 * (1.0 - 0.5 * smoothstep(0.0, 0.85, lum));
    color += g;
  }

  gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

/* ── post-processing: FXAA (LDR / sRGB, after tonemap) ────────────────── */

export const FS_FXAA = `${GLSL_FRAG_HEADER}${GLSL_UTIL}
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uBlend;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 uv = vUv;
  vec3 rgbM = texture2D(uTex, uv).rgb;
  vec3 rgbNW = texture2D(uTex, uv + vec2(-1.0, -1.0) * uTexel).rgb;
  vec3 rgbNE = texture2D(uTex, uv + vec2(1.0, -1.0) * uTexel).rgb;
  vec3 rgbSW = texture2D(uTex, uv + vec2(-1.0, 1.0) * uTexel).rgb;
  vec3 rgbSE = texture2D(uTex, uv + vec2(1.0, 1.0) * uTexel).rgb;

  float lM = luma(rgbM);
  float lNW = luma(rgbNW);
  float lNE = luma(rgbNE);
  float lSW = luma(rgbSW);
  float lSE = luma(rgbSE);

  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  float range = lMax - lMin;
  if (range < max(0.0312, lMax * 0.125)) {
    gl_FragColor = vec4(rgbM, 1.0);
    return;
  }

  vec2 dir = vec2(
    -((lNW + lNE) - (lSW + lSE)),
    ((lNW + lSW) - (lNE + lSE))
  );
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.25 * 0.125, 1.0 / 128.0);
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcpDirMin, vec2(-8.0), vec2(8.0)) * uTexel;

  vec3 rgbA = 0.5 * (
    texture2D(uTex, uv + dir * (1.0 / 3.0 - 0.5)).rgb +
    texture2D(uTex, uv + dir * (2.0 / 3.0 - 0.5)).rgb
  );
  vec3 rgbB = rgbA * 0.5 + 0.25 * (
    texture2D(uTex, uv + dir * -0.5).rgb +
    texture2D(uTex, uv + dir * 0.5).rgb
  );
  float lB = luma(rgbB);
  vec3 res = (lB < lMin || lB > lMax) ? rgbA : rgbB;
  gl_FragColor = vec4(mix(rgbM, res, uBlend), 1.0);
}
`;
