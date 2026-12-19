import { AUTO_PREFIX, type BlendMode, type Renderer, type TileParams, type TileSource } from './renderer-interface';
import { normalizeFrameOffset } from './config';
import { ladderStep } from './modulate-sizing';
import { TextureCache } from './texture-cache';
import { warn } from './warnings';
import { gradientResolution } from './gradient';
import type { PixelExpression, PixelRaster, PixelSample } from './pixel-field';
import { compilePixelRaster, fieldVertexSource } from './webgl-pixel-field';
import {
  compileInto, OP_FLOATS, MAX_OPS,
  OP_SAMPLE, OP_BARREL, OP_PIXELATE, OP_WRAP,
  OP_CONTRAST, OP_BRIGHTNESS, OP_COLOR_OKLAB, OP_ALPHA, OP_RGBA_GAIN, OP_TEXTURE_SCALE,
  OP_MODULATE, OP_SMEAR, OP_VIGNETTE, OP_MATTE, OP_LUMA_TO_ALPHA, OP_COLOR_RAMP, OP_COLOR_KEY,
  OP_GENERATOR, OP_KALEIDOSCOPE, OP_TONES,
} from './effect-compiler';

// ---------------------------------------------------------------------------
// Startup failure types
// ---------------------------------------------------------------------------
// The renderer can fail to initialise in two distinct ways, and the user needs
// different advice for each (see rendererFailureMessage in fatal-overlay.ts):
//   1. No WebGL2 context at all — the GPU path isn't available.
//   2. Context exists but a shader won't compile/link — the driver rejected our
//      GLSL (classically ANGLE→Direct3D on Windows).
// Both carry a distinct `.name` so the overlay can branch without importing this
// module (keeps the fatal-overlay safety net dependency-free).

/** Thrown when `canvas.getContext('webgl2')` returns null: no WebGL2 support,
 *  hardware acceleration disabled, or a blocklisted GPU/driver. */
export class WebGL2UnavailableError extends Error {
  constructor(message = 'WebGL2 not supported') {
    super(message);
    this.name = 'WebGL2UnavailableError';
  }
}

/** Thrown when a shader fails to compile or a program fails to link. The context
 *  exists, but the GPU/driver couldn't build our GLSL. Message carries the driver
 *  info-log (also dumped to console at the throw site). */
export class ShaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShaderError';
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Upper bound for sampler slots. The actual count is clamped to
// gl.MAX_TEXTURE_IMAGE_UNITS at runtime and the shader is compiled with that value.
//
// 15, NOT 16, and not the device maximum — this works around an ANGLE/D3D11 bug
// that killed picodevil on every Windows machine. A fragment shader that declares
// BOTH a sampler array of exactly MAX_TEXTURE_IMAGE_UNITS (16 on all D3D11 feature
// levels >= 11.0) AND a std140 block whose single field is an array of >= 50
// elements (our Effects block: vec4 ops[1024]) loses the WebGL2 context after 2-3
// frames, with no GL error. Chrome then blocks the origin — "Web page caused
// context loss and was blocked" — after which getContext('webgl2') returns null
// browser-wide until the browser is fully restarted, not just the tab.
//
// Why the two interact: at >= 50 elements ANGLE translates the block from an HLSL
// cbuffer to a StructuredBuffer on a `t` register (kMinArraySizeUseStructuredBuffer
// in RecordUniformBlocksWithLargeArrayMember.cpp), and samplers share that register
// counter (mSRVRegister, ResourcesHLSL.cpp) — so 16 samplers push it to t16, one
// past ANGLE's own 16-entry SRV cache. Dropping to 15 leaves it a slot.
//
// Measured on GTX 1660 SUPER / driver 32.0.15.9186 / Windows 11: 15 samplers
// survives, 16 dies, and vec4[49] survives where vec4[50] dies — both boundaries
// exact and deterministic. To re-derive: declare u_tex[16] + a std140 block with
// one array field of >= 50 elements, reference both, draw a quad; the context
// dies in 2-3 frames. Costs us almost nothing — only ~15% of devices report more
// than 16 units anyway (Web3D Survey), so this is marginally more draw calls.
export const MAX_TEX_UNITS = 15;

/**
 * Build the diagnostic for a failed `getContext('webgl2')`.
 *
 * `statusMessage` is the browser's own explanation, captured from the
 * 'webglcontextcreationerror' event. `hasWebGL1` is the key discriminator: if
 * WebGL1 is dead too, GPU acceleration is off wholesale (hardware acceleration
 * disabled, or Chrome retired the GPU process after repeated crashes — which is
 * what a run of context losses eventually escalates to). If WebGL1 works and only
 * WebGL2 was refused, it really is a WebGL2 capability/blocklist problem.
 */
export function describeContextCreationFailure(statusMessage: string, hasWebGL1: boolean): string {
  const cause = hasWebGL1
    ? 'WebGL1 still works, so the GPU is present and WebGL2 was refused specifically. ' +
      'The usual cause is NOT an old GPU: Chrome disables GPU-backed WebGL2 browser-wide ' +
      'after roughly three GPU-process crashes, and it stays disabled until the browser ' +
      'is fully restarted (reloading the tab will not clear it). If picodevil crashed the ' +
      'GPU earlier in this browser session, that is what you are seeing.'
    : 'WebGL1 is unavailable too, so this is not a WebGL2-specific problem: hardware ' +
      'acceleration is off entirely, or the GPU process is unusable.';
  return (
    "could not create a WebGL2 context — canvas.getContext('webgl2') returned null. " +
    `Browser reason: "${statusMessage || '(none)'}". ${cause} ` +
    'Diagnose at chrome://gpu (Chromium/Edge) or about:support → Graphics (Firefox).'
  );
}

// Give up on automatic context-loss recovery after this many losses in a session
// and surface the fatal overlay — a Windows GPU stuck in a TDR reset loop would
// otherwise just flash black forever.
const MAX_CONTEXT_LOSSES = 3;

// Log the GPU identity only once (production has a single renderer; this just keeps
// the test suite, which builds many, from repeating the line).
let gpuInfoLogged = false;

// Per-instance Float32Array layout (26 floats = 104 bytes):
//   [0..1]   destOffset   (vec2)
//   [2..3]   destSize     (vec2)
//   [4..5]   uvOffset     (vec2)
//   [6..7]   uvSize       (vec2)
//   [8..23]  transform    (mat4, column-major)
//   [24]     effectStart  (float; index into ops[] in pairs of vec4)
//   [25]     effectCount  (float; number of ops in this tile's chain)
const INSTANCE_FLOATS = 26;
const INSTANCE_STRIDE = INSTANCE_FLOATS * 4; // bytes

// Attribute locations (fixed via layout(location=N) in shader)
const LOC_POSITION    = 0;
const LOC_UV          = 1;
const LOC_DEST_OFFSET = 2;
const LOC_DEST_SIZE   = 3;
const LOC_UV_OFFSET   = 4;
const LOC_UV_SIZE     = 5;
const LOC_TRANSFORM   = 6; // mat4 occupies 6, 7, 8, 9
const LOC_EFFECTS     = 10; // vec2: (effectStart, effectCount)

// UBO size (vec4 slots). Each op = 2 vec4s. 1024 vec4s = 512 ops.
// 16 KB is the WebGL2-guaranteed MAX_UNIFORM_BLOCK_SIZE minimum, so this works
// everywhere. With per-batch dedup, 512 ops is plenty for typical patterns
// (cropStack(25,25) with uniform effects collapses to a single ~3-op chain).
const UBO_VEC4_CAPACITY = 1024;

// ---------------------------------------------------------------------------
// GLSL shaders
// ---------------------------------------------------------------------------

const VERT_SRC = /* glsl */`#version 300 es
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;

layout(location = 2) in vec2 a_destOffset;
layout(location = 3) in vec2 a_destSize;
layout(location = 4) in vec2 a_uvOffset;
layout(location = 5) in vec2 a_uvSize;
layout(location = 6) in mat4 a_transform; // locations 6-9
layout(location = 10) in vec2 a_effects;  // x=effectStart, y=effectCount

flat out int v_effectStart;
flat out int v_effectCount;
flat out vec2 v_uvOffset;
flat out vec2 v_uvSize;
out vec2 v_local;

void main() {
  // UV effects run in the cell's local [0,1] frame (v_local); the crop/fit map
  // (offset + size) is carried through and applied at OP_WRAP, right before the
  // texture sample — so barrel/pixelate/etc. are centred on and scaled to the
  // drawn cell, not the source's 0.5.
  v_uvOffset = a_uvOffset;
  v_uvSize = a_uvSize;
  v_local = a_uv;
  v_effectStart = int(a_effects.x);
  v_effectCount = int(a_effects.y);

  vec2 pos = a_destOffset + (a_position - 0.5) * a_destSize;
  vec2 clip = pos * 2.0 - 1.0;
  clip.y = -clip.y;

  gl_Position = a_transform * vec4(clip, 0.0, 1.0);
}`;

// Build the fragment shader source for a given number of texture units.
export function buildFragSrc(n: number): string {
  // sampleAny dispatches to one of N texture units via an if/else chain
  // (GLSL can't dynamically index sampler arrays; constant indexing inside a
  // function is legal in ES 3.0). Shared by OP_SAMPLE and OP_MODULATE.
  const sampleChain = Array.from({ length: n }, (_, i) =>
    `if (texIdx == ${i}) return texture(u_tex[${i}], uv);`
  ).join('\n  ');

  return /* glsl */`#version 300 es
precision mediump float;

uniform sampler2D u_tex[${n}];
// Pixel dims of the ACTIVE render target (canvas or FBO pass), not a canvas
// constant — screen-space modulate lookups must be 0..1 across the current target.
uniform vec2 u_resolution;

layout(std140) uniform Effects {
  // Packed ops: each op is 2 consecutive vec4s.
  //   ops[i*2].x = kind
  //   ops[i*2].yzw, ops[i*2+1].xyzw = args (interpretation per kind)
  vec4 ops[${UBO_VEC4_CAPACITY}];
};

flat in int v_effectStart;
flat in int v_effectCount;
flat in vec2 v_uvOffset;
flat in vec2 v_uvSize;
in vec2 v_local;
out vec4 fragColor;

#define OP_SAMPLE      ${OP_SAMPLE}
#define OP_BARREL      ${OP_BARREL}
#define OP_PIXELATE    ${OP_PIXELATE}
#define OP_WRAP        ${OP_WRAP}
#define OP_CONTRAST    ${OP_CONTRAST}
#define OP_BRIGHTNESS  ${OP_BRIGHTNESS}
#define OP_COLOR_OKLAB ${OP_COLOR_OKLAB}
#define OP_RGBA_GAIN ${OP_RGBA_GAIN}
#define OP_TEXTURE_SCALE ${OP_TEXTURE_SCALE}
#define OP_ALPHA       ${OP_ALPHA}
#define OP_MODULATE    ${OP_MODULATE}
#define OP_SMEAR       ${OP_SMEAR}
#define OP_VIGNETTE    ${OP_VIGNETTE}
#define OP_LUMA_TO_ALPHA ${OP_LUMA_TO_ALPHA}
#define OP_COLOR_KEY   ${OP_COLOR_KEY}
#define OP_GENERATOR   ${OP_GENERATOR}
#define OP_KALEIDOSCOPE ${OP_KALEIDOSCOPE}
#define OP_TONES       ${OP_TONES}
#define OP_COLOR_RAMP  ${OP_COLOR_RAMP}
#define OP_MATTE       ${OP_MATTE}

vec4 sampleAny(int texIdx, vec2 uv) {
  ${sampleChain}
  return texture(u_tex[0], uv);
}

// Per-pixel hash → [0,1). Jitters smear sample positions so wide offsets dither
// into noise instead of aliasing. From
// http://amindforeverprogramming.blogspot.com/2013/07/random-floats-in-glsl-330.html
uint pdHash(uint x) {
  x += (x << 10u); x ^= (x >> 6u); x += (x << 3u); x ^= (x >> 11u); x += (x << 15u);
  return x;
}
uint pdHash(uvec2 v) { return pdHash(v.x ^ pdHash(v.y)); }
float pdRandom(highp vec2 v) {
  uint h = pdHash(floatBitsToUint(v));
  h &= 0x007FFFFFu; h |= 0x3F800000u;
  return uintBitsToFloat(h) - 1.0;
}
// Two decorrelated draws → a random point in the unit square.
vec2 pdRandom2(highp vec2 v) { return vec2(pdRandom(v), pdRandom(v + 19.19)); }
// Per-(fragment,tap) x/y displacement of half-extent amp. k is a running tap
// counter; the irrational multipliers avoid axis/diagonal seed collisions
// between neighbouring fragments.
vec2 pdJit(vec2 fc, float k, vec2 amp) {
  return (pdRandom2(fc + vec2(k * 0.7548, k * 1.3821)) - 0.5) * amp;
}

float pdLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

highp float generatorHash(highp vec3 p) {
  p = fract(p * vec3(0.1031, 0.1099, 0.1379));
  p += dot(p, p.yzx + 19.19);
  return fract((p.x + p.y) * p.z);
}

float valueNoise(highp vec3 p) {
  highp vec3 cell = floor(p);
  vec3 f = fract(p);
  vec3 w = f * f * (3.0 - 2.0 * f);
  float lo = mix(
    mix(generatorHash(cell), generatorHash(cell + vec3(1, 0, 0)), w.x),
    mix(generatorHash(cell + vec3(0, 1, 0)), generatorHash(cell + vec3(1, 1, 0)), w.x), w.y);
  float hi = mix(
    mix(generatorHash(cell + vec3(0, 0, 1)), generatorHash(cell + vec3(1, 0, 1)), w.x),
    mix(generatorHash(cell + vec3(0, 1, 1)), generatorHash(cell + vec3(1, 1, 1)), w.x), w.y);
  return mix(lo, hi, w.z);
}

// The generator and its parameters are per tile, so every smear tap can sample
// the same source at its own coordinate just as it would a loaded texture.
vec4 sampleTile(int texIdx, vec2 uv, int generator, highp vec4 settings) {
  const float TAU = 6.28318530718;
  highp float phase = settings.y * settings.w;
  if (generator == 1) {
    float value = valueNoise(vec3(uv * max(abs(settings.x), 0.001), phase));
    return vec4(vec3(value), 1.0);
  }
  if (generator == 2) {
    highp float wave = TAU * fract(uv.x * settings.x + phase);
    vec3 channel = wave + vec3(-settings.z, 0.0, settings.z) * TAU;
    return vec4(0.5 + 0.5 * sin(channel), 1.0);
  }
  if (generator == 3) {
    vec2 p = uv - 0.5;
    float angle = dot(p, p) > 0.0 ? atan(p.y, p.x) : 0.0;
    float stepAngle = TAU / max(round(settings.x), 3.0);
    float distance = length(p) * cos(mod(angle + 0.5 * stepAngle, stepAngle) - 0.5 * stepAngle);
    float edge = max(settings.z, 0.5 * fwidth(distance));
    vec4 shade = sampleAny(texIdx, vec2(0.5));
    return vec4(shade.rgb, 1.0 - smoothstep(settings.y - edge, settings.y + edge + 0.0001, distance));
  }
  if (generator == 4) {
    highp vec2 point = uv * max(abs(settings.x), 0.001);
    highp vec2 cell = floor(point);
    vec2 local = fract(point);
    float nearest = 4.0, shade = 0.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 neighbor = vec2(float(x), float(y));
        highp vec2 id = cell + neighbor;
        vec2 seed = vec2(generatorHash(vec3(id, 1)), generatorHash(vec3(id, 2)));
        vec2 site = 0.5 + 0.35 * sin(TAU * (seed + fract(phase)));
        vec2 delta = neighbor + site - local;
        float distance = dot(delta, delta);
        if (distance < nearest) {
          nearest = distance;
          shade = generatorHash(vec3(id, 3));
        }
      }
    }
    return vec4(vec3(shade * (1.0 - 0.35 * min(sqrt(nearest), 1.0))), 1.0);
  }
  if (generator == 5) return vec4(uv, 0.5 + 0.5 * sin(TAU * fract(phase)), 1.0);
  return sampleAny(texIdx, uv);
}

// Per-(fragment,tap) offset uniformly within a disc, scaled per-axis by amp (amp.y
// already carries the aspect → a screen-disc, no corner bias). The random angle
// costs a sincos, so callers guard on amp != 0.
vec2 pdJitDisc(vec2 fc, float k, vec2 amp) {
  vec2 u = pdRandom2(fc + vec2(k * 0.7548, k * 1.3821));
  float r = sqrt(u.x);
  float ang = 6.28318530718 * u.y;
  return vec2(cos(ang), sin(ang)) * r * amp;
}

// Rotate a 2-vector by +45° (steps the ring taps, no trig).
vec2 pdRot45(vec2 v) { const float C = 0.70710678; return vec2(C * (v.x - v.y), C * (v.x + v.y)); }

// Linear-avg weights: a 9-tap Gaussian sampled at σ = 2 steps (exp(-(t-4)²/8)) — same
// width as the old 5-tap smear at the same ±2·|s| reach. Circular avg weights uniformly.
const float PD_GAUSS9[9] = float[9](
  0.135335, 0.324652, 0.606531, 0.882497, 1.0, 0.882497, 0.606531, 0.324652, 0.135335);

// Per-channel median of 9 vec4s — McGuire's 3×3-median min/max network. min/max are
// per-component, so R/G/B/A are medianed independently. Mutates its locals.
#define PD_S2(a, b) { vec4 t_ = a; a = min(a, b); b = max(t_, b); }
vec4 pdMed9(vec4 v0, vec4 v1, vec4 v2, vec4 v3, vec4 v4, vec4 v5, vec4 v6, vec4 v7, vec4 v8) {
  PD_S2(v0, v3) PD_S2(v1, v4) PD_S2(v2, v5)
  PD_S2(v0, v1) PD_S2(v0, v2)
  PD_S2(v4, v5) PD_S2(v3, v5)
  PD_S2(v1, v2) PD_S2(v3, v4)
  PD_S2(v1, v3) PD_S2(v1, v6)
  PD_S2(v4, v6) PD_S2(v2, v6)
  PD_S2(v2, v3) PD_S2(v4, v7) PD_S2(v2, v4) PD_S2(v3, v7)
  PD_S2(v4, v8) PD_S2(v3, v8)
  PD_S2(v3, v4)
  return v4;
}
#undef PD_S2

// One multi-tap resample covering both tap shapes and every .smearop reducer.
//   a.zw = X-referenced tap vector (direction baked CPU-side; magnitude R·uvPerPxX)
//   b.x  = jitter factor; b.y = flags (shape·2 + sourceIsFbo); b.z = aspect
//   (uvPerPxY/uvPerPxX — scales Y of every tap + the jitter disc → screen-correct at
//   any cell aspect); b.w = reducer mode.
// Taps (9): linear = (t-4)·step, t=0..8; circular = centre + step rotated in 45°
// steps. Each tap wraps within the confine window [winOff, winOff+winSize] so a
// smear never pulls cropped-off / un-rendered texels. Modes 0..18 per .smearop.
vec4 smearSample(vec2 uv, vec4 a, vec4 b, vec2 winOff, vec2 winSize, int generator, highp vec4 settings) {
  int texIdx = int(a.y);
  vec2 v = a.zw;
  float jf = b.x;
  int flags = int(b.y + 0.5);
  bool circular = flags >= 2;
  bool fbo = (flags - (circular ? 2 : 0)) > 0;
  float aspect = b.z;
  int m = int(b.w + 0.5);

  vec2 fc = gl_FragCoord.xy;
  vec2 ws = max(winSize, vec2(1e-4));
  vec2 jitAmp = vec2(jf, jf * aspect);
  bool jit = (jf != 0.0);

  // 9 tap offsets (UV); Y scaled by aspect → screen geometry at any cell aspect.
  vec2 off[9];
  if (circular) {
    off[0] = vec2(0.0);
    vec2 d = v;
    for (int k = 0; k < 8; ++k) { off[k + 1] = vec2(d.x, d.y * aspect); d = pdRot45(d); }
  } else {
    vec2 stepv = vec2(v.x, v.y * aspect);
    for (int t = 0; t < 9; ++t) off[t] = stepv * float(t - 4);
  }

  // Sample all 9 taps (un-premultiplied straight alpha); every reducer works over this set.
  vec4 tp[9];
  for (int t = 0; t < 9; ++t) {
    vec2 p = uv + off[t] + (jit ? pdJitDisc(fc, float(t), jitAmp) : vec2(0.0));
    vec4 s = sampleTile(texIdx, winOff + ws * fract((p - winOff) / ws), generator, settings);
    if (fbo) s.rgb /= max(s.a, 1e-4);
    tp[t] = s;
  }

  // avg (0) / avgl (1): weighted mean, filtered in premultiplied alpha so transparent
  // taps (rgb≈0) don't drag colour to black (dark fringes at barrel corners, letterbox,
  // PNG/bake edges). Linear uses the binomial-9 Gaussian, circular a uniform ring mean;
  // avgl weights each tap by its luminance.
  if (m <= 1) {
    vec3 rgbSum = vec3(0.0);
    float aSum = 0.0, sumW = 0.0, aPlain = 0.0;
    for (int t = 0; t < 9; ++t) {
      float w = circular ? 1.0 : PD_GAUSS9[t];
      if (m == 1) w *= max(pdLum(tp[t].rgb), 1e-4);
      rgbSum += tp[t].rgb * tp[t].a * w;
      aSum   += tp[t].a * w;
      sumW   += w;
      aPlain += tp[t].a;
    }
    float outA = (m == 1) ? aPlain / 9.0 : aSum / max(sumW, 1e-4);
    return vec4(rgbSum / max(aSum, 1e-4), outA);
  }
  // max/min per-channel = dilate/erode (2/3); maxl/minl luminance-keyed (4/5).
  if (m <= 5) {
    if (m <= 3) {
      vec4 acc = tp[0];
      for (int t = 1; t < 9; ++t) acc = (m == 2) ? max(acc, tp[t]) : min(acc, tp[t]);
      return acc;
    }
    vec4 best = tp[0];
    float bl = pdLum(tp[0].rgb);
    for (int t = 1; t < 9; ++t) {
      float l = pdLum(tp[t].rgb);
      if ((m == 4) ? (l > bl) : (l < bl)) { bl = l; best = tp[t]; }
    }
    return best;
  }
  // median (6) per-channel; medl (7) = the tap nearest the median luminance.
  if (m == 6) {
    return pdMed9(tp[0], tp[1], tp[2], tp[3], tp[4], tp[5], tp[6], tp[7], tp[8]);
  }
  if (m == 7) {
    float ls[9];
    for (int t = 0; t < 9; ++t) ls[t] = pdLum(tp[t].rgb);
    float med = pdMed9(vec4(ls[0]), vec4(ls[1]), vec4(ls[2]), vec4(ls[3]), vec4(ls[4]),
                       vec4(ls[5]), vec4(ls[6]), vec4(ls[7]), vec4(ls[8])).x;
    vec4 best = tp[0];
    float bd = abs(ls[0] - med);
    for (int t = 1; t < 9; ++t) {
      float d = abs(ls[t] - med);
      if (d < bd) { bd = d; best = tp[t]; }
    }
    return best;
  }
  // range/edge (8) per-channel max−min = edge detect; rangel/edgel (9) = coloured
  // luminance-keyed range abs(maxl − minl): colour difference of brightest & darkest.
  if (m == 8) {
    vec4 mx = tp[0], mn = tp[0];
    for (int t = 1; t < 9; ++t) { mx = max(mx, tp[t]); mn = min(mn, tp[t]); }
    return vec4(mx.rgb - mn.rgb, mx.a);
  }
  if (m == 9) {
    vec4 hi = tp[0], lo = tp[0];
    float hl = pdLum(tp[0].rgb), ll = hl;
    for (int t = 1; t < 9; ++t) {
      float l = pdLum(tp[t].rgb);
      if (l > hl) { hl = l; hi = tp[t]; }
      if (l < ll) { ll = l; lo = tp[t]; }
    }
    return vec4(abs(hi.rgb - lo.rgb), max(hi.a, lo.a));
  }
  // sharpen (10..18): unsharp mask center + k·(center − blur), k = m − 9.
  float k = float(m - 9);
  vec3 rgbSum = vec3(0.0);
  float aSum = 0.0;
  for (int t = 0; t < 9; ++t) {
    float w = circular ? 1.0 : PD_GAUSS9[t];
    rgbSum += tp[t].rgb * tp[t].a * w;
    aSum   += tp[t].a * w;
  }
  vec3 blur = rgbSum / max(aSum, 1e-4);
  vec4 c0 = sampleTile(texIdx, winOff + ws * fract((uv - winOff) / ws), generator, settings);
  if (fbo) c0.rgb /= max(c0.a, 1e-4);
  return vec4(c0.rgb + k * (c0.rgb - blur), c0.a);
}

// Sign-preserving sRGB gamma encode/decode — handles out-of-gamut values from
// extreme contrast/tint without NaN from negative pow().
float srgb_to_linear_ch(float c) {
  float a = abs(c);
  return sign(c) * (a <= 0.04045 ? a / 12.92 : pow((a + 0.055) / 1.055, 2.4));
}
float linear_to_srgb_ch(float c) {
  float a = abs(c);
  return sign(c) * (a <= 0.0031308 ? 12.92 * a : 1.055 * pow(a, 1.0/2.4) - 0.055);
}
vec3 srgb_to_linear(vec3 c) {
  return vec3(srgb_to_linear_ch(c.r), srgb_to_linear_ch(c.g), srgb_to_linear_ch(c.b));
}
vec3 linear_to_srgb(vec3 c) {
  return vec3(linear_to_srgb_ch(c.r), linear_to_srgb_ch(c.g), linear_to_srgb_ch(c.b));
}
float scbrt(float x) { return sign(x) * pow(abs(x), 1.0/3.0); }

vec3 linear_rgb_to_oklab(vec3 c) {
  float l = 0.4122214708*c.r + 0.5363325363*c.g + 0.0514459929*c.b;
  float m = 0.2119034982*c.r + 0.6806995451*c.g + 0.1073969566*c.b;
  float s = 0.0883024619*c.r + 0.2817188376*c.g + 0.6299787005*c.b;
  float l_ = scbrt(l), m_ = scbrt(m), s_ = scbrt(s);
  return vec3(
    0.2104542553*l_ + 0.7936177850*m_ - 0.0040720468*s_,
    1.9779984951*l_ - 2.4285922050*m_ + 0.4505937099*s_,
    0.0259040371*l_ + 0.4072402616*m_ - 0.4329829013*s_
  );
}
vec3 oklab_to_linear_rgb(vec3 lab) {
  float l_ = lab.x + 0.3963377774*lab.y + 0.2158037573*lab.z;
  float m_ = lab.x - 0.1055613458*lab.y - 0.0638541728*lab.z;
  float s_ = lab.x - 0.0894841775*lab.y - 1.2914855480*lab.z;
  float l = l_*l_*l_, m = m_*m_*m_, s = s_*s_*s_;
  return vec3(
     4.0767416621*l - 3.3077115913*m + 0.2309699292*s,
    -1.2684380046*l + 2.6097574011*m - 0.3413193965*s,
    -0.0041960863*l - 0.7034186147*m + 1.7076147010*s
  );
}

void main() {
  // Working coord starts cell-local ([0,1] over the drawn quad). UV-space ops
  // (barrel/modulate/pixelate) operate here; OP_WRAP maps it onto the source
  // crop window just before sampling.
  vec2 uv = v_local;
  vec4 color = vec4(0.0);
  bool discarded = false;
  int generator = 0;
  highp vec4 generatorSettings = vec4(0.0);
  // Smear confine window (texture UV): the visible sampled region. OP_WRAP fills
  // it. A smear must not read outside what's actually shown — for a cover/crop
  // source the off-window texels are the cropped-off overflow, which a .render()
  // bake discards; confining both to the same window keeps render() transparent.
  vec2 smearWinOff = vec2(0.0), smearWinSize = vec2(1.0);
  // The working coord as it stood just before OP_WRAP mapped it onto the source
  // crop window — i.e. cell-local, with every UV warp (barrel/modulate/pixelate)
  // already applied. OP_MATTE runs after the sample, by which point uv is
  // source-space, so it needs this to give 'uv' space the same meaning modulate gives it.
  vec2 warpLocal = v_local;

  // effectStart is already in vec4 slots; each op spans 2 vec4 slots.
  for (int i = 0; i < v_effectCount; ++i) {
    if (discarded) break;
    int idx = v_effectStart + i * 2;
    vec4 a = ops[idx];
    vec4 b = ops[idx + 1];
    int kind = int(a.x);

    if (kind == OP_BARREL) {
      // Barrel/pincushion: warp UV around centre; r²=0.25 is fixed.
      // a.y = strength, a.z = clipMode (0 = clip out-of-bounds, 1 = wrap)
      vec2 d = uv - 0.5;
      float r2 = dot(d, d);
      d *= 1.0 + a.y * (r2 - 0.25);
      uv = d + 0.5;
      if (a.z < 0.5 && (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0)) {
        discarded = true;
      }
    } else if (kind == OP_KALEIDOSCOPE) {
      vec2 p = uv - 0.5;
      float sector = 6.28318530718 / a.y;
      float angle = dot(p, p) > 0.0 ? atan(p.y, p.x) : 0.0;
      float folded = abs(mod(angle + 0.5 * sector, sector) - 0.5 * sector);
      uv = 0.5 + length(p) * vec2(cos(folded), sin(folded));
    } else if (kind == OP_PIXELATE) {
      // a.yz = pixUVStep, a.w = clampMode (1 = clamp upper bound for non-tile)
      vec2 step = a.yz;
      uv = (floor(uv / step) + 0.5) * step;
      if (a.w > 0.5) {
        uv = min(uv, 1.0 - step * 0.5);
      }
    } else if (kind == OP_WRAP) {
      // Map the cell-local working coord onto the source crop window (offset +
      // size, carried from the vertex). This is where "local space" becomes
      // "source space" — everything before this ran in the cell's [0,1] frame.
      warpLocal = uv;
      if (b.z > 0.0 && any(notEqual(b.zw, vec2(1.0)))) uv = fract(uv * b.zw);
      uv = v_uvOffset + uv * v_uvSize;
      // a.yz = cropOff, a.w/b.x = cropSize.x/y, b.y = tileMode, b.zw = repeat counts.
      if (b.y > 0.5) {
        vec2 cropOff = a.yz;
        vec2 cropSize = vec2(a.w, b.x);
        uv = cropOff + fract((uv - cropOff) / cropSize) * cropSize;
        smearWinOff = cropOff; smearWinSize = cropSize;         // tile: the repeat subregion
      } else {
        uv = fract(uv);
        // non-tile: the visible crop window (sign-normalised). For an FBO source
        // this is the rendered sub-viewport [0,fboScale]; for a cropped element
        // it excludes the off-screen overflow.
        smearWinOff = min(v_uvOffset, v_uvOffset + v_uvSize);
        smearWinSize = abs(v_uvSize);
      }
    } else if (kind == OP_MODULATE) {
      // UV displacement driven by a modulator texture (always an FBO: y-up texels).
      // a.y = texIdx, a.z = amt, a.w = space (0 uv / 1 tile / 2 screen)
      // b.xy = lookup scale (auto-sizing sub-viewport). b.z = modulation mode.
      // The working coord is cell-local (y-down) for EVERY consumer kind — element
      // or FBO — because the crop/FBO map is deferred to OP_WRAP, so the modulator
      // lookup mirror and the displacement sign are unconditional.
      vec2 L;
      if (a.w > 1.5) {
        // screen: gl_FragCoord and FBO texels are both y-up — no flip.
        L = gl_FragCoord.xy / u_resolution;
      } else if (a.w > 0.5) {
        // tile: raw local quad coord (y-down); mirror into the modulator's y-up texels.
        L = vec2(v_local.x, 1.0 - v_local.y);
      } else {
        // uv: the working (e.g. barrel-warped) local coord, mirrored the same way.
        // fract gives tile-wrap semantics (CLAMP_TO_EDGE would smear at edges).
        L = fract(vec2(uv.x, 1.0 - uv.y));
      }
      L *= b.xy;
      vec4 m = sampleAny(int(a.y), L);
      // Centred displacement: mid-grey = no move (0.5 bias fixed by design);
      // alpha-weighted so empty FBO regions displace nothing. Green > 0.5
      // displaces visually downward (+local.y in the y-down working frame).
      vec2 amount = (m.rg - 0.5) * a.z * m.a;
      if (b.z > 0.0) amount = (m.rg / max(m.a, 0.0001) - 0.5) * a.z * m.a;
      if (b.z == 1.0) {
        uv = 0.5 + (uv - 0.5) * exp2(clamp(-amount, -8.0, 8.0));
      } else if (b.z == 2.0) {
        float angle = amount.x * 6.28318530718;
        float c = cos(angle), s = sin(angle);
        uv = 0.5 + mat2(c, -s, s, c) * (uv - 0.5);
      } else if (b.z == 3.0) {
        vec2 cells = exp2(clamp(abs(amount) * 6.0, 0.0, 8.0));
        uv = mix(uv, (floor(uv * cells) + 0.5) / cells, clamp(abs(amount) * 2.0, 0.0, 1.0));
      } else if (b.z == 4.0) {
        vec2 zoom = b.w + a.z * m.rg;
        zoom = mix(-max(abs(zoom), 0.0001), max(abs(zoom), 0.0001), step(0.0, zoom));
        uv = 0.5 + (uv - 0.5) / zoom;
      } else {
        uv += amount;
      }
    } else if (kind == OP_TEXTURE_SCALE) {
      vec2 size = max(smearWinSize, vec2(0.0001));
      vec2 local = (uv - smearWinOff) / size;
      local = 0.5 + (local - 0.5) * a.yz;
      uv = smearWinOff + size * (a.w > 0.5 ? local : fract(local));
    } else if (kind == OP_GENERATOR) {
      generator = int(a.y);
      generatorSettings = vec4(a.zw, b.xy);
    } else if (kind == OP_SAMPLE) {
      // a.z = source-is-FBO: FBO content is premultiplied, un-premultiply to straight.
      color = sampleTile(int(a.y), uv, generator, generatorSettings);
      if (a.z > 0.5) color.rgb /= max(color.a, 1e-4);
    } else if (kind == OP_SMEAR) {
      // Multi-tap resample (line/ring, any reducer). a/b carry the whole packing;
      // taps wrap within the confine window set by OP_WRAP.
      color = smearSample(uv, a, b, smearWinOff, smearWinSize, generator, generatorSettings);
    } else if (kind == OP_CONTRAST) {
      // Contrast centred at 0.5.
      color.rgb = (color.rgb - 0.5) * a.y + 0.5;
    } else if (kind == OP_BRIGHTNESS) {
      color.rgb += a.y;
    } else if (kind == OP_COLOR_OKLAB) {
      // a.y = grey, a.z = tintHue, a.w = tintStrength, b.x = hueRot
      float grey = a.y;
      float tintHue = a.z;
      float tintStrength = a.w;
      float hueRot = b.x;
      vec3 lab = linear_rgb_to_oklab(srgb_to_linear(color.rgb));
      if (tintStrength != 0.0) {
        float targetH = tintHue * 6.28318530718;
        vec2 tinted_ab = abs(tintStrength) * 0.125 * vec2(cos(targetH), sin(targetH));
        lab.yz = mix(lab.yz, tinted_ab, tintStrength);
      }
      lab.yz *= (1.0 - grey);
      if (hueRot != 0.0) {
        float angle = hueRot * 6.28318530718;
        float cosA = cos(angle), sinA = sin(angle);
        lab.yz = vec2(cosA * lab.yz.x - sinA * lab.yz.y,
                      sinA * lab.yz.x + cosA * lab.yz.y);
      }
      color.rgb = linear_to_srgb(oklab_to_linear_rgb(lab));
    } else if (kind == OP_TONES) {
      if (a.y == 0.0) {
        float gamma = max(0.01, a.w);
        float steps = a.z - 1.0;
        vec3 bins = round(pow(clamp(color.rgb, 0.0, 1.0), vec3(gamma)) * steps) / steps;
        color.rgb = pow(bins, vec3(1.0 / gamma));
      } else if (a.y == 1.0) {
        float brightness = pdLum(color.rgb);
        color.rgb = vec3(a.w > 0.0 ? smoothstep(a.z - a.w, a.z + a.w, brightness) : step(a.z, brightness));
      } else {
        int channel = int(a.z);
        color.rgb = vec3(channel >= 0 && channel <= 3 ? color[channel] : pdLum(color.rgb));
        if (channel == 3) color.a = 1.0;
      }
    } else if (kind == OP_RGBA_GAIN) {
      color *= vec4(a.yzw, b.x);
    } else if (kind == OP_LUMA_TO_ALPHA) {
      float luma = clamp(pdLum(color.rgb), 0.0, 1.0);
      color.a *= a.y > 0.5 ? luma : 1.0 - luma;
      color.rgb = vec3(a.y);
    } else if (kind == OP_COLOR_KEY) {
      vec3 delta = clamp(color.rgb, 0.0, 1.0) - a.yzw;
      // Rec. 709 chroma differences with reduced luma weight for uneven lighting.
      float luma = pdLum(delta);
      float distanceToKey = length(vec3((delta.b - luma) * 0.539, (delta.r - luma) * 0.635, luma * 0.5));
      float tolerance = max(b.x, 0.0001);
      color.a *= smoothstep(tolerance * 0.5, tolerance, distanceToKey);
    } else if (kind == OP_COLOR_RAMP) {
      float luma = clamp(pdLum(color.rgb), 0.0, 1.0);
      highp float rampU = (luma * ${gradientResolution - 1}.0 + 0.5) / ${gradientResolution}.0;
      vec4 mapped = sampleAny(int(a.y), vec2(rampU, 0.5));
      color = vec4(mapped.rgb, color.a * mapped.a);
    } else if (kind == OP_MATTE) {
      // Alpha keyed off a matte texture's luminance (always an FBO: y-up texels).
      // a.y = texIdx, a.z = amount, a.w = space (0 uv / 1 tile / 2 screen)
      // b.xy = lookup scale (auto-sizing sub-viewport). b.z/b.w reserved (0).
      // Lookup mirrors OP_MODULATE exactly, but off warpLocal rather than uv —
      // this op runs post-sample, so uv is already source-space by now.
      vec2 ML;
      if (a.w > 1.5) {
        ML = gl_FragCoord.xy / u_resolution;
      } else if (a.w > 0.5) {
        ML = vec2(v_local.x, 1.0 - v_local.y);
      } else {
        ML = fract(vec2(warpLocal.x, 1.0 - warpLocal.y));
      }
      ML *= b.xy;
      vec4 mt = sampleAny(int(a.y), ML);
      // NOT un-premultiplied, deliberately: FBO rgb is premultiplied, so this
      // luminance is already lum(straight rgb)·matte.a — a transparent matte
      // region reads as black and masks out, making the matte the layer's shape.
      float mlum = pdLum(mt.rgb);
      float mk = a.z >= 0.0 ? mlum : 1.0 - mlum;
      // |amt| is NOT clamped — > 1 extrapolates into a harder key; only the
      // resulting alpha is clamped.
      color.a *= clamp(mix(1.0, mk, abs(a.z)), 0.0, 1.0);
    } else if (kind == OP_VIGNETTE) {
      // Radial alpha falloff in the cell's own [0,1] frame (v_local), NOT the
      // working uv — so the fade is centred on and scaled to the visible cell,
      // and it stays put whatever a barrel/modulate did to the sample coord.
      // q = 0 at the centre, 1 at the middle of each edge, √2 at the corners:
      // on a non-square cell that makes the untouched region an ellipse.
      // a.y/a.z = the smooth band [lo,hi] in q (computed CPU-side from the
      // amount — see vignetteBand); a.w = 1 to invert (fade the centre out).
      float q = length((v_local - 0.5) * 2.0);
      float s = smoothstep(a.y, a.z, q);
      color.a *= a.w > 0.5 ? s : 1.0 - s;
    } else if (kind == OP_ALPHA) {
      color.a *= a.y;
      if (a.z > 0.0) color.a *= sampleAny(int(a.z) - 1, gl_FragCoord.xy / u_resolution).r;
    }
  }

  fragColor = discarded ? vec4(0.0) : color;
}`;
}

// ---------------------------------------------------------------------------
// Blend mode mapping
// ---------------------------------------------------------------------------

// Each entry: [eqRGB, eqAlpha, srcRGB, dstRGB, srcAlpha, dstAlpha]
// Alpha channel uses ONE, ONE_MINUS_SRC_ALPHA (Porter-Duff source-over for alpha)
// so the canvas accumulates opacity correctly and composites cleanly against the page.
// Using blendEquationSeparate + blendFuncSeparate.
// MIN/MAX equations ignore blend factors entirely.
const GL = WebGL2RenderingContext;
type BlendSettings = [GLenum, GLenum, GLenum, GLenum, GLenum, GLenum];
const BLEND_MODES: Record<string, BlendSettings> = {
  'source-over':    [GL.FUNC_ADD,      GL.FUNC_ADD, GL.SRC_ALPHA,  GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
  'lighter':        [GL.FUNC_ADD,      GL.FUNC_ADD, GL.SRC_ALPHA,  GL.ONE,                 GL.ONE, GL.ONE],
  'add':            [GL.FUNC_ADD,      GL.FUNC_ADD, GL.SRC_ALPHA,  GL.ONE,                 GL.ONE, GL.ONE],
  'multiply':       [GL.FUNC_ADD,      GL.FUNC_ADD, GL.DST_COLOR,  GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
  'screen':         [GL.FUNC_ADD,      GL.FUNC_ADD, GL.ONE,        GL.ONE_MINUS_SRC_COLOR, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
  'destination-out':[GL.FUNC_ADD,      GL.FUNC_ADD, GL.ZERO,       GL.ONE_MINUS_SRC_ALPHA, GL.ZERO, GL.ONE_MINUS_SRC_ALPHA],
  'subtract':       [GL.FUNC_REVERSE_SUBTRACT, GL.FUNC_ADD, GL.SRC_ALPHA, GL.ONE,            GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
  'min':            [GL.MIN,           GL.FUNC_ADD, GL.ONE,        GL.ONE,                 GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
  'max':            [GL.MAX,           GL.FUNC_ADD, GL.ONE,        GL.ONE,                 GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
} satisfies Record<BlendMode, BlendSettings>;

// ---------------------------------------------------------------------------
// UV computation (CPU-side)
// ---------------------------------------------------------------------------

interface UVRect { uvOffsetX: number; uvSizeX: number; uvOffsetY: number; uvSizeY: number; }

/**
 * Compute the UV rect for a tile, given source pixel dimensions and cell pixel dimensions.
 * Returns signed sizes — negative means flip that axis.
 * Supports 'cover' and 'fill'. Other fit modes fall back to 'cover'.
 */
function computeUV(p: TileParams, srcW: number, srcH: number, cellW: number, cellH: number): UVRect {
  const absCropw = Math.abs(p.cropw);
  const absCroph = Math.abs(p.croph);

  // Clamp to 1 source pixel minimum (cropw=0 samples a single pixel colour)
  const vsw = Math.max(1, absCropw * srcW);
  const vsh = Math.max(1, absCroph * srcH);

  // Crop window origin in normalised source coords
  const cropLeft = p.cropx - absCropw / 2;
  const cropTop  = p.cropy - absCroph / 2;

  let fitW: number;
  let fitH: number;

  if (p.fit === 'tile' || p.fit === 'tilecenter' || p.fit === 'none') {
    // Native resolution, repeating — UV size = cell size / source size;
    // fract() in the shader handles GL_REPEAT-style tiling for UVs outside [0,1].
    // tile: crop origin (cropLeft,cropTop) anchored to cell top-left
    // tilecenter / none: cropx,cropy centred on cell centre
    fitW = cellW / srcW;
    fitH = cellH / srcH;
    const isTile = p.fit === 'tile';
    const left = isTile ? cropLeft       : p.cropx - fitW / 2;
    const top  = isTile ? cropTop        : p.cropy - fitH / 2;
    const uvOffsetX = p.cropw >= 0 ? left        : left + fitW;
    const uvSizeX   = p.cropw >= 0 ? fitW        : -fitW;
    const uvOffsetY = p.croph >= 0 ? top         : top + fitH;
    const uvSizeY   = p.croph >= 0 ? fitH        : -fitH;
    return { uvOffsetX, uvSizeX, uvOffsetY, uvSizeY };
  }

  if (p.fit === 'fill') {
    fitW = absCropw;
    fitH = absCroph;
  } else {
    // cover: scale virtual source to fill cell, centred crop
    if (cellW / vsw >= cellH / vsh) {
      // width-limited: show full crop width, crop height
      fitW = absCropw;
      fitH = absCropw * (cellH * srcW) / (cellW * srcH);
    } else {
      // height-limited: show full crop height, crop width
      fitH = absCroph;
      fitW = absCroph * (cellW * srcH) / (cellH * srcW);
    }
  }

  // Centre the sampled region within the crop window
  const fitLeft = cropLeft + (absCropw - fitW) / 2;
  const fitTop  = cropTop  + (absCroph - fitH) / 2;

  // Negative cropw/h = flip. Set origin to far edge, size negative → UV scans backwards.
  // Values stay within or near [0,1] so fract() is a no-op unless also tiling.
  const uvOffsetX = p.cropw >= 0 ? fitLeft : fitLeft + fitW;
  const uvSizeX   = p.cropw >= 0 ? fitW    : -fitW;
  const uvOffsetY = p.croph >= 0 ? fitTop  : fitTop + fitH;
  const uvSizeY   = p.croph >= 0 ? fitH    : -fitH;

  return { uvOffsetX, uvSizeX, uvOffsetY, uvSizeY };
}

// ---------------------------------------------------------------------------
// Transform matrix (CPU-side, column-major for WebGL)
// ---------------------------------------------------------------------------

const IDENTITY = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

/**
 * Build a 4×4 column-major transform matrix that applies rotation and scale
 * around the cell centre.
 *
 * The current params encode rotations as pre-computed cosine scales
 * (rotateXScale = cos(rotateX * TAU), applied to the Y axis; vice versa).
 * scaleX / scaleY are applied on top of those.
 *
 * `aspect` is the render target's pixel aspect (viewW / viewH). Clip space is
 * [-1,1]² stretched onto that non-square viewport, so a raw clip-space rotation
 * rotates *and* stretches by the aspect (a 90° turn of a landscape source came
 * out squashed to the window shape). We conjugate the rotation by the aspect —
 * i.e. rotate in pixel space — so the on-screen rotation is rigid and preserves
 * the source aspect ratio. Only the axis-mixing (off-diagonal, sin) terms need
 * it; pure axis scales (scaleX/Y and the rotateX/Y foreshortens) are diagonal
 * and already aspect-correct.
 */
function buildTransform(p: TileParams, aspect: number): Float32Array {
  const hasRotation = p.rotateZ !== 0 || p.rotateXScale !== 1 || p.rotateYScale !== 1;
  const hasScale    = p.scaleX !== 1 || p.scaleY !== 1;
  if (!hasRotation && !hasScale) return IDENTITY;

  const TAU = Math.PI * 2;
  const θ = p.rotateZ * TAU;
  const cosZ = Math.cos(θ);
  const sinZ = Math.sin(θ);

  // Combined scale per axis
  const Sx = p.rotateYScale * p.scaleX;
  const Sy = p.rotateXScale * p.scaleY;

  // Cell centre in clip space (canvas 0..1 → clip -1..1, Y flipped)
  const cx =  2 * p.x - 1;
  const cy = -(2 * p.y - 1);

  // T(cx,cy) * S(Sx,Sy) * [aspect-conjugated R(θ)] * T(-cx,-cy).
  // The sin terms carry 1/aspect (top-right) and aspect (bottom-left): this is
  // diag(1/W,1/H)·R·diag(W,H) — a rigid rotation in pixel space, expressed in clip.
  const a  =  cosZ * Sx;
  const b  = -sinZ * Sy / aspect;
  const c  =  sinZ * Sx * aspect;
  const d  =  cosZ * Sy;
  const tx = cx - a * cx - b * cy;
  const ty = cy - c * cx - d * cy;

  // Column-major: [col0, col1, col2, col3]
  return new Float32Array([
    a,  c,  0, 0,   // col 0
    b,  d,  0, 0,   // col 1
    0,  0,  1, 0,   // col 2
    tx, ty, 0, 1,   // col 3
  ]);
}

// ---------------------------------------------------------------------------
// Source natural dimensions
// ---------------------------------------------------------------------------

type MediaTileSource = Exclude<TileSource, { kind: 'pattern' }>;

function srcSize(source: MediaTileSource): [number, number] {
  if (source.kind === 'color') return [1, 1];
  if (source.kind === 'gradient') return [gradientResolution, 1];
  if (source.kind === 'text' || source.kind === 'qr' || source.kind === 'canvas') return [source.canvas.width, source.canvas.height];
  if (source.kind === 'image') return [source.el.naturalWidth, source.el.naturalHeight];
  return [source.el.videoWidth, source.el.videoHeight];
}

// ---------------------------------------------------------------------------
// DrawCommand — intermediate representation accumulated per frame
// ---------------------------------------------------------------------------

interface DrawCommand {
  texture: WebGLTexture;
  blend:   string;
  destOffsetX: number;
  destOffsetY: number;
  destSizeX:   number;
  destSizeY:   number;
  uvOffsetX:   number;
  uvOffsetY:   number;
  uvSizeX:     number;
  uvSizeY:     number;
  // Effect parameters (consumed by the effect-compiler when packing the batch).
  alpha:       number;
  opacityTexture: WebGLTexture | null;
  grey:        number;
  pixUVStepX:  number;
  pixUVStepY:  number;
  hueRot:      number;
  contrast:     number;
  brightness:   number;
  lumaToAlpha?: TileParams['lumaToAlpha'];
  colorKey?: TileParams['colorKey'];
  rampTexture: WebGLTexture | null;
  tintHue:      number;
  tintStrength: number;
  barrel:       number;
  vignette:     number;
  generator?: TileParams['generator'];
  textureRepeat?: TileParams['textureRepeat'];
  modMode?: TileParams['modMode'];
  modOffset?: TileParams['modOffset'];
  kaleidoscope?: TileParams['kaleidoscope'];
  tones?: TileParams['tones'];
  rgbaGain?: TileParams['rgbaGain'];
  textureScale?: TileParams['textureScale'];
  cropOffX:     number;
  cropOffY:     number;
  cropSizeX:    number;
  cropSizeY:    number;
  tileMode:     number; // 1 = tile/tilecenter (wrap via fract), 0 = clip out-of-bounds
  // Modulate: second sampled texture (an FBO tex) + op args. null = no modulate.
  modTexture:   WebGLTexture | null;
  modAmt:       number;
  modSpace:     number; // 0 uv / 1 tile / 2 screen
  modUVScaleX:  number;
  modUVScaleY:  number;
  // Matte: third sampled texture (an FBO tex) + op args. null = no matte.
  matteTexture:   WebGLTexture | null;
  matteAmt:       number;
  matteSpace:     number; // 0 uv / 1 tile / 2 screen
  matteUVScaleX:  number;
  matteUVScaleY:  number;
  // Smear (polar+aspect; UV units converted from screen pixels in drawTile).
  smearVecX:    number;   // X-referenced tap vector (dir baked in)
  smearVecY:    number;
  smearJitFactor: number; // disc-jitter radius on the X reference
  smearShape:   number;   // 1 = circular ring, 0 = linear line
  smearAspect:  number;   // uvPerPxY/uvPerPxX (scales Y of taps + jitter)
  smearMode:    number;   // reducer op code (`.smearop`); 0 = avg
  // 1 when the main source is a (premultiplied) FBO texture — un-premultiply on read.
  sourceIsFbo:  number;
  transform:    Float32Array; // 16 floats, column-major
}

// ---------------------------------------------------------------------------
// WebGLRenderer
// ---------------------------------------------------------------------------

/**
 * WebGL2 rendering backend.
 *
 * Tiles are accumulated into a DrawCommand list each frame, then flushed in
 * batches via drawArraysInstanced. A batch breaks when the blend mode changes,
 * a 17th unique source texture would be needed, or the per-tile ops would
 * overflow the UBO (rare in practice — tiles with identical effect chains
 * dedupe to a shared UBO slot, so e.g. cropStack(25,25) still fits one batch).
 *
 * The fragment shader is a small VM: each tile carries (effectStart,
 * effectCount) instance attributes pointing into a UBO of packed ops. The
 * shader loops over its tile's chain, dispatching on op-code. This makes the
 * effect pipeline extensible (adding a new effect = one new shader branch +
 * one new op-emitter in effect-compiler.ts) without per-instance attribute
 * changes.
 */
// `back` is the ping-pong partner, allocated only for self-referencing FBOs.
// While such an FBO renders, `back` is bound as the write target and `tex`
// (the front) holds the previous frame for self-reads; endOffscreen() swaps them.
// `touched` marks per-frame liveness for auto-modulator FBOs: set when the FBO
// is rendered or resolved as a modulator, cleared by sweepAutoFBOs().
// `viewW`/`viewH` are the rendered sub-viewport dims (≤ w/h); modulate lookups
// scale by view/tex. Full-size for everything but auto-modulator passes.
interface FBOEntry {
  fbo: WebGLFramebuffer; tex: WebGLTexture;
  w: number; h: number;
  viewW: number; viewH: number;
  back?: FBOEntry;
  touched?: boolean;
  /** Consecutive frames the requested ladder size was below the allocated one. */
  shrinkFrames?: number;
}

// Recycled auto-FBO entries kept beyond this count are deleted for real.
const FBO_POOL_CAP = 4;

// Shrink an auto FBO's ladder allocation only after this many consecutive
// frames below half use — no realloc churn under size(sine).
const FBO_SHRINK_FRAMES = 30;

export class WebGLRenderer implements Renderer {
  private readonly gl: WebGL2RenderingContext;
  // GL resources are recreated on context restore (see restoreContext), so they
  // aren't readonly — definite-assignment via initGLResources() in the constructor.
  private program!: WebGLProgram;
  private vao!: WebGLVertexArrayObject;
  private instanceVBO!: WebGLBuffer;
  private opsUBO!: WebGLBuffer;
  private readonly texCache: TextureCache;
  private readonly maxTexUnits: number;
  private readonly fbos = new Map<string, FBOEntry>();
  /** Oldest to newest. Grow on demand so one-frame feedback uses one snapshot. */
  private readonly frameHistory: FBOEntry[] = [];
  private frameHistoryDepth = 1;
  private readonly fieldPrograms = new Map<string, {
    program: WebGLProgram;
    samplers: (WebGLUniformLocation | null)[];
    values: WebGLUniformLocation | null;
    sampleUV: WebGLUniformLocation | null;
  }>();
  private pixelSampleTarget?: FBOEntry;
  private readonly pendingPixelSamples = new Map<PixelSample, { buffer: WebGLBuffer; fence: WebGLSync }[]>();
  private readonly pixelSampleBuffers: WebGLBuffer[] = [];
  private readonly pixelSampleBytes = new Uint8Array(4);
  private readonly pixelSampleFloat = new DataView(this.pixelSampleBytes.buffer);
  /** Recycled auto-modulator FBO entries. Re-eval renumbers auto FBOs (name
   *  churn); popping a same-size entry here makes that a Map move instead of a
   *  multi-MB texImage2D realloc — no eval-time hitch. */
  private readonly fboFreePool: FBOEntry[] = [];

  private instanceData = new Float32Array(256 * INSTANCE_FLOATS);
  // Per-batch ops buffer. UBO_VEC4_CAPACITY vec4 slots × 4 floats = the upload size.
  private readonly opsBuffer = new Float32Array(UBO_VEC4_CAPACITY * 4);
  // Scratch buffer for compileInto so we don't allocate per-tile.
  private readonly opsScratch = new Float32Array(MAX_OPS * OP_FLOATS);
  /** u_resolution location; re-queried on context restore. */
  private uResolutionLoc: WebGLUniformLocation | null = null;

  private readonly pendingDraws: DrawCommand[] = [];
  /** The currently bound offscreen FBO (null = default canvas framebuffer). */
  private currentFBO: WebGLFramebuffer | null = null;
  /** Name of the offscreen pass in progress, and whether it ping-pongs. Used by endOffscreen() to swap. */
  private offscreenName: string | null = null;
  private offscreenDoubleBuffered = false;
  /** Viewport dims of the currently bound target (canvas or FBO sub-viewport). */
  private currentViewW = 0;
  private currentViewH = 0;
  /** Saved targets for NESTED offscreen passes — a `.render()` bake chain runs
   *  inside a named layer's pass, so endOffscreen must restore the enclosing
   *  target, not hard-reset to the canvas. */
  private readonly targetStack: Array<{
    fbo: WebGLFramebuffer | null; viewW: number; viewH: number;
    name: string | null; doubleBuffered: boolean;
  }> = [];

  private w = 0;
  private h = 0;

  /** How many times the GPU has dropped our context this session (Windows TDR / OOM). */
  private contextLossCount = 0;
  /** Frames drawn since construction. Stamped on every GPU diagnostic line: dying on
   *  frame 3 (bad shader/resource configuration — fails immediately and every time)
   *  and dying on frame 40000 (gradual resource exhaustion) look identical in the
   *  console otherwise, and they need completely different investigations. */
  private framesRendered = 0;
  /** GPU vendor/renderer string, captured at startup for loss diagnostics. */
  private gpuInfo = '(unknown)';
  /** Invoked when the context is lost too many times, or can't be restored. */
  private readonly onUnrecoverable?: () => void;
  /** Set by dispose(). Suppresses the loss/restore handlers for a deliberate teardown. */
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, opts: { onUnrecoverable?: () => void; antialias?: boolean } = {}) {
    this.onUnrecoverable = opts.onUnrecoverable;
    // `?pdpreserve` keeps the drawing buffer so an offscreen capture harness can
    // read the live frame directly (no extra render that would double-advance
    // feedback FBOs). Off by default — preserveDrawingBuffer costs perf.
    const preserve = typeof location !== 'undefined' &&
      new URLSearchParams(location.search).has('pdpreserve');
    // The browser explains *why* creation failed via 'webglcontextcreationerror',
    // but only to a listener attached before getContext. Without this all we ever
    // learn is "returned null", which is the same symptom for a dozen causes.
    let creationStatus = '';
    const onCreationError = (e: Event) => {
      creationStatus = (e as WebGLContextEvent).statusMessage || '';
    };
    canvas.addEventListener('webglcontextcreationerror', onCreationError);
    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: preserve, antialias: opts.antialias ?? true,
    });
    canvas.removeEventListener('webglcontextcreationerror', onCreationError);
    if (!gl) {
      // Probe WebGL1 on a *fresh* canvas — a canvas that's already been asked for
      // one context type won't hand out another, so reusing `canvas` here would
      // always report "no WebGL1" and slander a healthy GPU.
      const hasWebGL1 = !!document.createElement('canvas').getContext('webgl');
      console.error(`[picodevil] Fatal: ${describeContextCreationFailure(creationStatus, hasWebGL1)}`);
      throw new WebGL2UnavailableError();
    }
    this.gl = gl;

    // Capture the GPU identity once, up front — it's the single most useful datum
    // for diagnosing a later context loss (which vendor/driver reset).
    this.gpuInfo = queryGpuInfo(gl);
    if (!gpuInfoLogged) {
      console.log(
        `[picodevil] WebGL2 ready on frame ${this.framesRendered} — GPU: ${this.gpuInfo}`,
      );
      gpuInfoLogged = true;
    }

    // Query the device limit before compiling the shader so we don't declare
    // more samplers than the hardware supports (causes a link error on some GPUs).
    this.maxTexUnits = Math.min(MAX_TEX_UNITS, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number);
    this.texCache    = new TextureCache(gl);
    this.initGLResources();

    // Handle context loss + restore. On a real loss (mobile tab-switch, GPU reset,
    // memory pressure) every GL handle dies; preventDefault on the lost event lets
    // the browser fire 'restored', where we rebuild the program/buffers/VAO/UBO and
    // drop the now-dead FBO + texture caches so they re-create lazily. Without this
    // the canvas stays black until a full page reload.
    // dispose() releases the context on purpose (via WEBGL_lose_context), which
    // fires the same events — that's a teardown, not a GPU fault, so both handlers
    // no-op once disposed: no user-facing warning, and no rebuilding GL resources
    // for a renderer nobody holds any more.
    canvas.addEventListener('webglcontextlost', (e) => {
      if (this.disposed) return;
      // preventDefault is what lets the browser fire 'restored'.
      e.preventDefault();
      this.contextLossCount++;
      const statusMessage = (e as WebGLContextEvent).statusMessage || '(none)';
      console.error(
        `[picodevil] WebGL context lost (#${this.contextLossCount}) on frame ` +
        `${this.framesRendered} — statusMessage: "${statusMessage}". ` +
        `GPU: ${this.gpuInfo}. Attempting to recover…`,
      );
      warn('Graphics context lost — attempting to recover. If the screen stays black, reload the page.');
      if (this.contextLossCount >= MAX_CONTEXT_LOSSES) {
        console.error(
          `[picodevil] context lost ${this.contextLossCount}× this session ` +
          `(latest on frame ${this.framesRendered}) — giving up on automatic recovery.`,
        );
        this.onUnrecoverable?.();
      }
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (this.disposed) return;
      try {
        this.restoreContext();
        console.log(
          `[picodevil] WebGL context restored on frame ${this.framesRendered} — ` +
          `recovered (after loss #${this.contextLossCount}).`,
        );
      } catch (err) {
        console.error(
          `[picodevil] WebGL context restore FAILED on frame ${this.framesRendered}`, err,
        );
        this.onUnrecoverable?.();
      }
    });
  }

  /**
   * Create (or recreate) all GL resources that die with the context: the program,
   * instance VBO, VAO, and the Effects UBO, plus the one-time sampler-unit bindings.
   * Called from the constructor and again on context restore.
   */
  private initGLResources(): void {
    const { gl } = this;
    this.program     = createProgram(gl, VERT_SRC, buildFragSrc(this.maxTexUnits));
    this.instanceVBO = gl.createBuffer()!;
    this.opsUBO      = gl.createBuffer()!;
    this.vao         = createVAO(gl, this.instanceVBO);

    // Bind texture units 0..N-1 to u_tex[0..N-1] once at init
    gl.useProgram(this.program);
    for (let i = 0; i < this.maxTexUnits; i++) {
      const loc = gl.getUniformLocation(this.program, `u_tex[${i}]`);
      if (loc) gl.uniform1i(loc, i);
    }
    // Per-pass resolution for screen-space modulate lookups. Re-established here
    // so a context restore (the classically forgotten site) gets it too.
    this.uResolutionLoc = gl.getUniformLocation(this.program, 'u_resolution');
    this.setResolution(this.w, this.h);

    // Set up the Effects UBO: allocate, bind to point 0, link program block to point 0.
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.opsUBO);
    gl.bufferData(gl.UNIFORM_BUFFER, UBO_VEC4_CAPACITY * 16, gl.DYNAMIC_DRAW);
    const blockIdx = gl.getUniformBlockIndex(this.program, 'Effects');
    gl.uniformBlockBinding(this.program, blockIdx, 0);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.opsUBO);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  }

  /** Rebuild everything after the WebGL2 context is restored. */
  private restoreContext(): void {
    // Program/buffers/VAO/UBO are dead — recreate them.
    this.initGLResources();
    // FBO handles are dead too; drop the map so getOrCreateFBO rebuilds them at the
    // current size on next use. (No deleteFramebuffer — the old context is gone.)
    this.fbos.clear();
    this.frameHistory.length = 0;
    this.frameHistoryDepth = 1;
    this.fieldPrograms.clear();
    this.pixelSampleTarget = undefined;
    this.pendingPixelSamples.clear();
    this.pixelSampleBuffers.length = 0;
    this.fboFreePool.length = 0;
    this.currentFBO = null;
    this.currentViewW = this.w;
    this.currentViewH = this.h;
    this.targetStack.length = 0;
    this.offscreenName = null;
    // Drop cached textures so the next frame re-uploads onto fresh handles. Use
    // forget() not clear(): the old textures died with the lost context, and
    // deleting them on the restored context throws INVALID_OPERATION.
    this.texCache.forget();
    // Reapply the viewport for the restored context.
    if (this.w && this.h) this.gl.viewport(0, 0, this.w, this.h);
  }

  /** True while the GPU context is lost (between 'lost' and 'restored'). The render
   *  loop skips frames while this holds — GL calls on a dead context error out and
   *  can starve the browser's chance to restore it. */
  isContextLost(): boolean {
    return this.gl.isContextLost();
  }

  /** Canvas pixel dims — the frame renderer plans auto-modulator sizing from these. */
  getViewportSize(): { w: number; h: number } {
    return { w: this.w, h: this.h };
  }

  /** Set u_resolution to the active render target's viewport dims. Must track
   *  every target switch — screen-space modulate lookups divide by it. */
  private setResolution(w: number, h: number): void {
    const { gl } = this;
    gl.useProgram(this.program);
    gl.uniform2f(this.uResolutionLoc, Math.max(1, w), Math.max(1, h));
  }

  resize(w: number, h: number): void {
    this.w = w;
    this.h = h;
    if (this.currentFBO === null) { this.currentViewW = w; this.currentViewH = h; }
    this.gl.viewport(0, 0, w, h);
    this.setResolution(w, h);
    // Resize existing FBOs to match new canvas dimensions
    const { gl } = this;
    const resizeEntry = (entry: FBOEntry) => {
      entry.w = w; entry.h = h;
      entry.viewW = w; entry.viewH = h;
      gl.bindTexture(gl.TEXTURE_2D, entry.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    };
    for (const [name, entry] of this.fbos) {
      // Auto FBOs (modulators on a size ladder, render bakes at canvas size)
      // are stateless — their old textures are meaningless after a resize.
      // Drop them and let the next frame's pass recreate them at the new size.
      if (name.startsWith(AUTO_PREFIX)) {
        this.fbos.delete(name);
        this.deleteFBOEntry(entry);
        continue;
      }
      resizeEntry(entry);
      if (entry.back) resizeEntry(entry.back);
    }
    // Pooled auto-FBO entries are now the wrong size — drop them rather than
    // resizing textures nothing references.
    for (const entry of this.fboFreePool) this.deleteFBOEntry(entry);
    this.fboFreePool.length = 0;
    for (const entry of this.frameHistory) this.deleteFBOEntry(entry);
    this.frameHistory.length = 0;
    this.frameHistoryDepth = 1;
  }

  beginFrame(): void {
    const { gl } = this;
    this.framesRendered++;
    this.texCache.beginFrame();
    this.pendingDraws.length = 0;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    this.setBlend('source-over');
  }

  /** Clear the currently bound target to transparent. Used to prime a bake FBO
   *  before rendering into it. Unlike beginFrame it doesn't reset frame state. */
  clearTarget(): void {
    const { gl } = this;
    this.flushPending();
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * Resolve an auxiliary FBO a tile samples alongside its own source — the
   * `.modulate` modulator or the `.matte` matte. Returns its texture plus the
   * sub-viewport lookup scale (the auto-sizing ladder renders into a corner of a
   * quantised texture, so a consumer must read only `viewW/w` of it).
   *
   * Both failure modes are internal bugs rather than user errors, so they warn
   * and fall back to "no texture" (the op is then never emitted) instead of
   * dropping the tile. `noun` names the FBO in the message, `without` names the
   * degraded result ("unmodulated" / "unmatted").
   */
  private resolveAuxFbo(
    name: string | undefined, noun: string, without: string,
  ): { tex: WebGLTexture | null; uvScaleX: number; uvScaleY: number } {
    if (name === undefined) return { tex: null, uvScaleX: 1, uvScaleY: 1 };
    const entry = this.sampledFBO(name);
    if (!entry) {
      warn(`internal: ${noun} FBO "${name}" missing at draw time — tile drawn ${without}`);
    } else if (entry.fbo === this.currentFBO) {
      warn(`internal: ${noun} FBO "${name}" is the current render target — tile drawn ${without}`);
    } else {
      entry.touched = true; // liveness for the auto-FBO sweep
      return { tex: entry.tex, uvScaleX: entry.viewW / entry.w, uvScaleY: entry.viewH / entry.h };
    }
    return { tex: null, uvScaleX: 1, uvScaleY: 1 };
  }

  drawPixelRaster(raster: PixelRaster): void {
    this.flushPending();
    this.drawField(raster);
  }

  private drawField(raster: PixelRaster, sample = false): boolean {
    const { gl } = this;
    const { source, textures, values } = compilePixelRaster(raster, sample);
    if (textures.length > this.maxTexUnits) throw new Error('Too many image inputs in a single pixel field.');
    let field = this.fieldPrograms.get(source);
    if (!field) {
      const program = createProgram(gl, fieldVertexSource, source);
      field = {
        program, values: gl.getUniformLocation(program, 'u_values[0]'),
        samplers: textures.map((_, index) => gl.getUniformLocation(program, `u_texture${index}`)),
        sampleUV: gl.getUniformLocation(program, 'u_sampleUV'),
      };
      if (this.fieldPrograms.size >= 24) {
        const oldest = this.fieldPrograms.keys().next().value!;
        gl.deleteProgram(this.fieldPrograms.get(oldest)!.program);
        this.fieldPrograms.delete(oldest);
      }
    } else this.fieldPrograms.delete(source);
    this.fieldPrograms.set(source, field);

    gl.useProgram(field.program);
    let ready = true;
    textures.forEach((texture, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      const tex = typeof texture === 'string'
        ? this.resolveAuxFbo(texture, 'pixel field input', 'with zero input').tex
        : this.texCache.get({ kind: 'gradient', gradient: texture });
      if (!tex) ready = false;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(field.samplers[index], index);
    });
    if (field.values) gl.uniform1fv(field.values, values);
    if (field.sampleUV) gl.uniform2f(field.sampleUV, 0.5 / this.w, 1 - 0.5 / this.h);
    gl.bindVertexArray(null);
    if (ready) gl.drawArrays(gl.TRIANGLES, 0, 3);
    textures.forEach((_, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, null);
    });
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(this.program);
    return ready;
  }

  samplePixelField(expression: PixelExpression, sample: PixelSample): void {
    const pending = this.pendingPixelSamples.get(sample);
    // Pipeline the current and previous frames without letting a slow GPU build a queue.
    if (pending && pending.length >= 2) return;
    const { gl } = this;
    this.flushPending();
    const target = this.pixelSampleTarget ??= this.createFBOEntry(1, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, 1, 1);
    gl.disable(gl.BLEND);
    gl.disable(gl.DITHER);
    try {
      if (!this.drawField({ value: expression }, true)) return;
      let buffer = this.pixelSampleBuffers.pop();
      if (buffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      else {
        buffer = gl.createBuffer()!;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, this.pixelSampleBytes.byteLength, gl.STREAM_READ);
      }
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (fence) {
        const reads = pending ?? [];
        reads.push({ buffer, fence });
        if (!pending) this.pendingPixelSamples.set(sample, reads);
      } else gl.deleteBuffer(buffer);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.currentFBO);
      gl.viewport(0, 0, this.currentViewW, this.currentViewH);
      gl.enable(gl.DITHER);
      gl.enable(gl.BLEND);
    }
  }

  pollPixelSamples(): void {
    if (!this.pendingPixelSamples.size) return;
    const { gl } = this;
    gl.flush();
    for (const [sample, reads] of this.pendingPixelSamples) {
      let completed = 0;
      for (const { buffer, fence } of reads) {
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) break;
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.pixelSampleBytes);
          const value = this.pixelSampleFloat.getFloat32(0, true);
          sample.value = Number.isFinite(value) ? value : 0;
        }
        gl.deleteSync(fence);
        this.pixelSampleBuffers.push(buffer);
        completed++;
      }
      if (completed === reads.length) this.pendingPixelSamples.delete(sample);
      else if (completed) reads.splice(0, completed);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  drawTile(p: TileParams): void {
    let tex: WebGLTexture | null;
    let srcW: number, srcH: number;
    let fboSource = false;
    const rampTexture = p.colorRamp ? this.texCache.get({ kind: 'gradient', gradient: p.colorRamp }) : null;
    const opacityTexture = p.opacityFieldSrc ? this.resolveAuxFbo(p.opacityFieldSrc, 'opacity field', 'with uniform opacity').tex : null;

    // For a sub-viewport FBO source (a footprint-sized `.render()` bake), the
    // rendered content occupies only [0,viewW]×[0,viewH] of the texture's
    // bottom-left. Scale the sampled UV by view/tex so we read that region.
    let fboUVScaleX = 1, fboUVScaleY = 1;
    if (p.source.kind === 'pattern') {
      const entry = this.sampledFBO(p.source.name);
      if (!entry) return;
      // Sampling the FBO that is currently bound as the render target is a
      // GL feedback loop (undefined behaviour — typically zeroes the whole
      // batch, blacking out the frame). Skip the tile and warn. This catches
      // any self-reference, e.g. `Hquack: s("quack")` where the token resolves
      // back to the layer's own FBO. Deduped by message in warn().
      if (entry.fbo === this.currentFBO) {
        warn(`s("${p.source.name}") references the framebuffer it is being rendered into — skipped to avoid a feedback loop. Use s("prev") for previous-frame feedback, or rename the layer.`);
        return;
      }
      tex = entry.tex;
      srcW = this.w; srcH = this.h;
      fboSource = true;
      entry.touched = true; // liveness (also keeps a sampled render bake alive)
      fboUVScaleX = entry.viewW / entry.w;
      fboUVScaleY = entry.viewH / entry.h;
    } else {
      tex = this.texCache.get(p.source);
      if (!tex) return;
      [srcW, srcH] = srcSize(p.source);
    }

    // Cell size in *target-viewport* pixels, not canvas pixels. On the main
    // canvas these are equal, but inside a footprint-sized `.render()` bake the
    // target is a sub-viewport (currentViewW×currentViewH < canvas) and the tile
    // fills it (width=1). Everything screen-referenced — cover/tile fit, the
    // pixelate step, the smear per-tap offset — must use the viewport so the bake
    // is a faithful footprint render; using the full canvas here makes those
    // effects come out (viewport/canvas)× too small once the bake is placed 1:1.
    const cellW = p.w * this.currentViewW;
    const cellH = p.h * this.currentViewH;

    // Auxiliary FBO resolution (modulator, matte). A miss is impossible by
    // construction (the auto FBO registers and renders before its consumer in
    // the same frame), as is the FBO being the current render target (auto FBOs
    // are never consumers' targets) — both are internal bugs: warn + draw
    // without the effect, never drop the tile. Deduped by message in warn().
    const { tex: modTexture, uvScaleX: modUVScaleX, uvScaleY: modUVScaleY } =
      this.resolveAuxFbo(p.modSrc, 'modulator', 'unmodulated');
    const modAmt    = p.modAmt ?? 0.1;
    const modSpace  = p.modSpace === 'screen' ? 2 : p.modSpace === 'tile' ? 1 : 0;

    const { tex: matteTexture, uvScaleX: matteUVScaleX, uvScaleY: matteUVScaleY } =
      this.resolveAuxFbo(p.matteSrc, 'matte', 'unmatted');
    const matteAmt   = p.matteAmt ?? 1;
    const matteSpace = p.matteSpace === 'screen' ? 2 : p.matteSpace === 'tile' ? 1 : 0;

    // Smear (polar + shared aspect). Sign of `smear` picks the tap shape: > 0
    // linear line, < 0 circular ring; |smear| is the radius, `smearAngle` the line
    // direction / ring rotation. The tap vector is stored X-referenced (both
    // components scaled by uvPerPxX; the direction baked in here, CPU-side) and the
    // shader scales Y by `aspect` (uvPerPxY/uvPerPxX, signed → carries FBO/crop
    // flips) so the ring/line/jitter are all screen-correct at any cell aspect.
    // Jitter is a first-class blur keyed off (|amount|+1) so a zero-amount jitter
    // blur works and a negative (ring) amount doesn't zero it. The px→UV scale
    // (uvPerPx) differs per fit branch, so this is a closure.
    const smear = p.smear ?? 0;
    const absS = Math.abs(smear);
    const circular = smear < 0;
    // Linear per-tap step |s|/2 → taps span ±2·|s| (same hard reach as the old
    // 5-tap smear, so no new edge-wrap). The 9-tap weights (PD_GAUSS9, σ=2 steps)
    // give the same Gaussian width as the old smear too — same look, just denser.
    // Circular: the literal ring radius |s|.
    const R = circular ? absS : 0.5 * absS;
    const smearAng = (p.smearAngle ?? 0) * 2 * Math.PI;
    const smearCos = Math.cos(smearAng), smearSin = Math.sin(smearAng);
    const smearJit = p.smearJitter ?? 0;
    const smearMode = p.smearMode ?? 0;
    const smearShape = circular ? 1 : 0;
    const smearFields = (uvPerPxX: number, uvPerPxY: number) => {
      // Degenerate cell (zero UV extent on X) → no smear rather than a divide blow-up.
      if (Math.abs(uvPerPxX) < 1e-9) {
        return { smearVecX: 0, smearVecY: 0, smearJitFactor: 0, smearShape, smearAspect: 1, smearMode };
      }
      const ref = R * uvPerPxX;   // X-referenced magnitude (signed)
      return {
        smearVecX: ref * smearCos,
        smearVecY: ref * smearSin,
        smearJitFactor: smearJit * (absS + 1) * uvPerPxX,
        smearShape,
        smearAspect: uvPerPxY / uvPerPxX,
        smearMode,
      };
    };

    // contain / none: shrink dest rect to the display area, UV covers the crop window.
    // The area outside the dest rect is simply not drawn → transparent letterbox.
    if (p.fit === 'contain' || p.fit === 'none') {
      // Colors have no natural pixel size — treat the cell as the source so they fill it.
      if (p.source.kind === 'color') { srcW = cellW; srcH = cellH; }
      const absCropw = Math.abs(p.cropw);
      const absCroph = Math.abs(p.croph);
      const vsw = Math.max(1, absCropw * srcW);
      const vsh = Math.max(1, absCroph * srcH);
      const scale = p.fit === 'contain' ? Math.min(cellW / vsw, cellH / vsh) : 1;
      const dispW = vsw * scale;
      const dispH = vsh * scale;
      const cropLeft = p.cropx - absCropw / 2;
      const cropTop  = p.cropy - absCroph / 2;
      let uvOffX = p.cropw >= 0 ? cropLeft          : cropLeft + absCropw;
      let uvSzX  = p.cropw >= 0 ? absCropw          : -absCropw;
      let uvOffY = p.croph >= 0 ? cropTop           : cropTop + absCroph;
      let uvSzY  = p.croph >= 0 ? absCroph          : -absCroph;
      if (fboSource) {
        uvOffY = 1 - uvOffY; uvSzY = -uvSzY;
        uvOffX *= fboUVScaleX; uvSzX *= fboUVScaleX;
        uvOffY *= fboUVScaleY; uvSzY *= fboUVScaleY;
      }
      this.pendingDraws.push({
        texture: tex, blend: p.blend ?? 'source-over',
        destOffsetX: p.x, destOffsetY: p.y,
        destSizeX: dispW / this.w, destSizeY: dispH / this.h,
        uvOffsetX: uvOffX, uvOffsetY: uvOffY,
        uvSizeX: uvSzX, uvSizeY: uvSzY,
        alpha:        p.alpha,
        opacityTexture,
        grey:         p.grey ?? 0,
        // Cell-local step (see the fill/cover branch): pixelate px over the
        // displayed dispW px. No absCropw factor — the crop scale is applied at the map.
        pixUVStepX:   p.pixelate > 0 ? p.pixelate / dispW : 0,
        pixUVStepY:   p.pixelate > 0 ? p.pixelate / dispH : 0,
        hueRot:       p.huerot ?? 0,
        contrast:     p.contrast ?? 1,
        brightness:   p.brightness ?? 0,
        lumaToAlpha:  p.lumaToAlpha,
        colorKey:     p.colorKey,
        rampTexture,
        tintHue:      p.tintHue      ?? 0,
        tintStrength: p.tintStrength ?? 0,
        barrel:       p.barrel       ?? 0,
        vignette:     p.vignette     ?? 0,
        cropOffX: 0, cropOffY: 0, cropSizeX: 1, cropSizeY: 1,
        tileMode:     0,
        modTexture, modAmt, modSpace, modMode: p.modMode, modOffset: p.modOffset,
        generator: p.generator, textureRepeat: p.textureRepeat, kaleidoscope: p.kaleidoscope, tones: p.tones,
        rgbaGain: p.rgbaGain,
        textureScale: p.textureScale,
        modUVScaleX, modUVScaleY,
        matteTexture, matteAmt, matteSpace,
        matteUVScaleX, matteUVScaleY,
        // Signed (uvSz, post-FBO-flip) so smear direction follows the flip; wrap
        // taps within the valid content extent (FBO sub-viewport, else 1).
        ...smearFields(uvSzX / dispW, uvSzY / dispH),
        sourceIsFbo: fboSource ? 1 : 0,
        transform:    buildTransform(p, this.currentViewW / this.currentViewH),
      });
      return;
    }

    let { uvOffsetX, uvSizeX, uvOffsetY, uvSizeY } = computeUV(p, srcW, srcH, cellW, cellH);

    // FBO textures are Y-flipped relative to HTML element textures.
    // WebGL renders with Y=0 at bottom, so the visual top of the FBO is at UV y=1.
    // Mirror V across 0.5 so the image appears right-side up. Must be a true
    // mirror (1 - V), not a within-window flip (uvOffsetY + uvSizeY) — the latter
    // is only correct for a full-frame / V=0.5-centred window and samples the
    // wrong half for off-centre crops (e.g. cropStack tiles).
    if (fboSource) {
      uvOffsetY = 1 - uvOffsetY; uvSizeY = -uvSizeY;
      // Restrict to the rendered sub-viewport region (footprint-sized bakes).
      uvOffsetX *= fboUVScaleX; uvSizeX *= fboUVScaleX;
      uvOffsetY *= fboUVScaleY; uvSizeY *= fboUVScaleY;
    }

    const isTile = p.fit === 'tile' || p.fit === 'tilecenter';
    const tileAw = Math.abs(p.cropw), tileAh = Math.abs(p.croph);
    const cropOffX  = isTile ? p.cropx - tileAw / 2 : 0;
    let cropOffY    = isTile ? p.cropy - tileAh / 2 : 0;
    const cropSizeX = isTile ? Math.max(1e-6, tileAw) : 1;
    const cropSizeY = isTile ? Math.max(1e-6, tileAh) : 1;
    // The OP_WRAP repeat subregion (cropOffY..cropOffY+cropSizeY) must live in the
    // same V space as the sampled uv — which was mirrored above for FBO sources.
    // Mirror the window too (no-op for the default full [0,1] window).
    if (fboSource && isTile) cropOffY = 1 - cropOffY - cropSizeY;

    this.pendingDraws.push({
      texture:     tex,
      blend:       p.blend ?? 'source-over',
      destOffsetX: p.x,
      destOffsetY: p.y,
      destSizeX:   p.w,
      destSizeY:   p.h,
      uvOffsetX,
      uvOffsetY,
      uvSizeX,
      uvSizeY,
      alpha:       p.alpha,
      opacityTexture,
      grey:        p.grey ?? 0,
      // Pixelate runs in cell-local space (before the crop map), so the step is
      // in local units: pixelate screen px over the cell's cellW px = pixelate/cellW.
      // (No uvSize factor — the crop scale is applied later, at the map.)
      pixUVStepX:  p.pixelate > 0 ? p.pixelate / cellW : 0,
      pixUVStepY:  p.pixelate > 0 ? p.pixelate / cellH : 0,
      hueRot:      p.huerot ?? 0,
      contrast:     p.contrast ?? 1,
      brightness:   p.brightness ?? 0,
      lumaToAlpha:  p.lumaToAlpha,
      colorKey:     p.colorKey,
      rampTexture,
      tintHue:      p.tintHue      ?? 0,
      tintStrength: p.tintStrength ?? 0,
      barrel:       p.barrel       ?? 0,
      vignette:     p.vignette     ?? 0,
      cropOffX, cropOffY, cropSizeX, cropSizeY,
      tileMode:     (p.fit === 'tile' || p.fit === 'tilecenter') ? 1 : 0,
      modTexture, modAmt, modSpace, modMode: p.modMode, modOffset: p.modOffset,
      generator: p.generator, textureRepeat: p.textureRepeat, kaleidoscope: p.kaleidoscope, tones: p.tones,
      rgbaGain: p.rgbaGain,
      textureScale: p.textureScale,
      modUVScaleX, modUVScaleY,
      matteTexture, matteAmt, matteSpace,
      matteUVScaleX, matteUVScaleY,
      // Signed (uvSize, post-FBO-flip) so smear direction follows the flip; wrap
      // taps within the valid content extent (FBO sub-viewport, else 1).
      ...smearFields(uvSizeX / cellW, uvSizeY / cellH),
      sourceIsFbo: fboSource ? 1 : 0,
      transform:    buildTransform(p, this.currentViewW / this.currentViewH),
    });
  }

  endFrame(): void {
    this.flushPending();
    this.texCache.trimGradients();
  }

  private flushPending(): void {
    const { gl } = this;
    const draws = this.pendingDraws;
    if (draws.length === 0) return;

    // Compile-and-dedup state lives per batch. We compile each draw's effects
    // into a packed ops chain, key it by exact float-buffer content, and reuse
    // the same UBO offset for tiles with identical chains. cropStack(25, 25)
    // collapses to one shared chain → 625 instances point to the same offset.
    let batchStart = 0;
    let texUnits   = new Map<WebGLTexture, number>();
    let blendMode  = draws[0].blend;
    let opsLen    = 0;          // current vec4 offset into opsBuffer
    let opsDedup  = new Map<string, { offset: number; count: number }>();
    // Per-instance effect pointers, accumulated for the current batch.
    const effectStart  = new Int32Array(draws.length);
    const effectCount  = new Int32Array(draws.length);

    const flush = (end: number) => {
      if (end <= batchStart) return;
      const count = end - batchStart;

      // Bind each texture to its assigned unit
      for (const [tex, unit] of texUnits) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
      }

      // Upload ops UBO for this batch (only the used range).
      if (opsLen > 0) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, this.opsUBO);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.opsBuffer.subarray(0, opsLen * 4));
        gl.bindBuffer(gl.UNIFORM_BUFFER, null);
      }

      // Grow instance buffer if needed
      const floatsNeeded = count * INSTANCE_FLOATS;
      if (this.instanceData.length < floatsNeeded) {
        this.instanceData = new Float32Array(floatsNeeded * 2);
      }

      // Pack instance data
      const d = this.instanceData;
      for (let k = 0; k < count; k++) {
        const cmd = draws[batchStart + k];
        const base = k * INSTANCE_FLOATS;
        d[base + 0]  = cmd.destOffsetX;
        d[base + 1]  = cmd.destOffsetY;
        d[base + 2]  = cmd.destSizeX;
        d[base + 3]  = cmd.destSizeY;
        d[base + 4]  = cmd.uvOffsetX;
        d[base + 5]  = cmd.uvOffsetY;
        d[base + 6]  = cmd.uvSizeX;
        d[base + 7]  = cmd.uvSizeY;
        d.set(cmd.transform, base + 8);
        d[base + 24] = effectStart[batchStart + k];
        d[base + 25] = effectCount[batchStart + k];
      }

      this.setBlend(blendMode);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVBO);
      gl.bufferData(gl.ARRAY_BUFFER, d.subarray(0, floatsNeeded), gl.DYNAMIC_DRAW);
      gl.bindVertexArray(this.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
      gl.bindVertexArray(null);

      // Unbind all textures used in this batch so they are never bound when their
      // FBO is later used as a render target (prevents feedback loop errors).
      for (const [, unit] of texUnits) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
    };

    /** Compile cmd's effects with the batch-local texture units, dedup against
     *  this batch's ops buffer, and write the result's (offset, count) into the
     *  per-instance arrays. Returns false if ops would overflow the UBO. */
    const tryCompileForBatch = (i: number, cmd: DrawCommand): boolean => {
      const unitOf = (texture: WebGLTexture | null) => texture ? texUnits.get(texture)! : -1;
      // Compile into scratch with the batch-local texIdx.
      const opCount = compileInto({
        texIndex:     unitOf(cmd.texture),
        alpha:        cmd.alpha,
        opacityTexIndex: unitOf(cmd.opacityTexture),
        grey:         cmd.grey,
        hueRot:       cmd.hueRot,
        pixUVStepX:   cmd.pixUVStepX,
        pixUVStepY:   cmd.pixUVStepY,
        contrast:     cmd.contrast,
        brightness:   cmd.brightness,
        lumaToAlpha:  cmd.lumaToAlpha,
        colorKey:     cmd.colorKey,
        rampTexIndex: unitOf(cmd.rampTexture),
        tintHue:      cmd.tintHue,
        tintStrength: cmd.tintStrength,
        barrel:       cmd.barrel,
        vignette:     cmd.vignette,
        generator:    cmd.generator,
        textureRepeat: cmd.textureRepeat,
        modMode:      cmd.modMode,
        modOffset:    cmd.modOffset,
        kaleidoscope: cmd.kaleidoscope,
        tones:        cmd.tones,
        rgbaGain:     cmd.rgbaGain,
        textureScale: cmd.textureScale,
        cropOffX:     cmd.cropOffX,
        cropOffY:     cmd.cropOffY,
        cropSizeX:    cmd.cropSizeX,
        cropSizeY:    cmd.cropSizeY,
        tileMode:     cmd.tileMode,
        modTexIndex:  unitOf(cmd.modTexture),
        modAmt:       cmd.modAmt,
        modSpace:     cmd.modSpace,
        modUVScaleX:  cmd.modUVScaleX,
        modUVScaleY:  cmd.modUVScaleY,
        matteTexIndex: unitOf(cmd.matteTexture),
        matteAmt:      cmd.matteAmt,
        matteSpace:    cmd.matteSpace,
        matteUVScaleX: cmd.matteUVScaleX,
        matteUVScaleY: cmd.matteUVScaleY,
        smearVecX:      cmd.smearVecX,
        smearVecY:      cmd.smearVecY,
        smearJitFactor: cmd.smearJitFactor,
        smearShape:     cmd.smearShape,
        smearAspect:    cmd.smearAspect,
        smearMode:      cmd.smearMode,
        sourceIsFbo:    cmd.sourceIsFbo,
      }, this.opsScratch, 0);

      // Build dedup key. Float-array join is allocation-y but cheap enough for
      // realistic tile counts; can be replaced with a numeric hash later.
      const len = opCount * OP_FLOATS;
      let key = '';
      for (let j = 0; j < len; j++) key += this.opsScratch[j] + ',';

      const existing = opsDedup.get(key);
      if (existing) {
        effectStart[i] = existing.offset;
        effectCount[i] = existing.count;
        return true;
      }

      // Each op uses 2 vec4 slots. Will it fit?
      const vec4sNeeded = opCount * 2;
      if (opsLen + vec4sNeeded > UBO_VEC4_CAPACITY) return false;

      // Append to ops buffer (each op = 8 floats = 2 vec4s).
      this.opsBuffer.set(this.opsScratch.subarray(0, len), opsLen * 4);
      const offset = opsLen;
      opsLen += vec4sNeeded;
      opsDedup.set(key, { offset, count: opCount });
      effectStart[i] = offset;
      effectCount[i] = opCount;
      return true;
    };

    // Every texture one tile samples: its source, optional auxiliary FBOs
    // (modulator, matte), and ramp lookup. All must be bound in the same batch, so both
    // the unit-budget check and the overflow retry work off this list.
    const tileTextures = (cmd: DrawCommand): WebGLTexture[] => {
      const out: WebGLTexture[] = [cmd.texture];
      if (cmd.modTexture && !out.includes(cmd.modTexture)) out.push(cmd.modTexture);
      if (cmd.matteTexture && !out.includes(cmd.matteTexture)) out.push(cmd.matteTexture);
      if (cmd.rampTexture && !out.includes(cmd.rampTexture)) out.push(cmd.rampTexture);
      if (cmd.opacityTexture && !out.includes(cmd.opacityTexture)) out.push(cmd.opacityTexture);
      return out;
    };

    for (let i = 0; i < draws.length; i++) {
      const cmd = draws[i];
      const blendChange  = cmd.blend !== blendMode;
      // Count how many texture units the tile adds to the batch before
      // deciding whether they still fit.
      const textures = tileTextures(cmd);
      let newUnits = 0;
      for (const t of textures) if (!texUnits.has(t)) newUnits++;
      const needsNewUnit = texUnits.size + newUnits > this.maxTexUnits;

      if (blendChange || needsNewUnit) {
        flush(i);
        batchStart = i;
        texUnits   = new Map();
        blendMode  = cmd.blend;
        opsLen     = 0;
        opsDedup   = new Map();
      }

      for (const t of textures) if (!texUnits.has(t)) texUnits.set(t, texUnits.size);
      // Try to compile this command's ops into the current batch's UBO.
      // If it overflows, flush the batch and retry with a fresh ops buffer.
      if (!tryCompileForBatch(i, cmd)) {
        flush(i);
        batchStart = i;
        texUnits   = new Map();
        blendMode  = cmd.blend;
        opsLen     = 0;
        opsDedup   = new Map();
        // Seed the fresh batch with ALL of this tile's textures.
        for (const t of textures) if (!texUnits.has(t)) texUnits.set(t, texUnits.size);
        // Should always succeed on retry — a single tile can produce at most
        // MAX_OPS ops = 2·MAX_OPS vec4s, far under UBO_VEC4_CAPACITY=1024.
        tryCompileForBatch(i, cmd);
      }
    }

    flush(draws.length);
    draws.length = 0;
  }

  beginOffscreen(name: string, doubleBuffer = false, reqW?: number, reqH?: number): void {
    const { gl } = this;
    this.flushPending(); // commit any pending draws to the current framebuffer before switching

    // Save the enclosing target so endOffscreen restores it (nesting: a bake
    // chain inside a named layer's pass).
    this.targetStack.push({
      fbo: this.currentFBO, viewW: this.currentViewW, viewH: this.currentViewH,
      name: this.offscreenName, doubleBuffered: this.offscreenDoubleBuffered,
    });

    // Reduced-resolution auto-modulator pass: allocate the texture on the
    // quantised ladder, render into a sub-viewport of it. Fill cost scales
    // with viewport, not texture size, so the ladder avoids realloc churn.
    let entry: FBOEntry;
    if (reqW !== undefined && reqH !== undefined) {
      const canvasW = this.w || 1, canvasH = this.h || 1;
      const viewW = Math.max(1, Math.min(Math.round(reqW), canvasW));
      const viewH = Math.max(1, Math.min(Math.round(reqH), canvasH));
      const wantW = ladderStep(viewW, canvasW);
      const wantH = ladderStep(viewH, canvasH);
      entry = this.getOrCreateFBO(name, wantW, wantH);
      if (wantW > entry.w || wantH > entry.h) {
        // Grow immediately — an under-sized modulator is visibly blurry.
        this.resizeFBOTexture(entry, Math.max(wantW, entry.w), Math.max(wantH, entry.h));
        entry.shrinkFrames = 0;
      } else if (wantW < entry.w || wantH < entry.h) {
        // Shrink only after sustained low use (hysteresis).
        entry.shrinkFrames = (entry.shrinkFrames ?? 0) + 1;
        if (entry.shrinkFrames >= FBO_SHRINK_FRAMES) {
          this.resizeFBOTexture(entry, wantW, wantH);
          entry.shrinkFrames = 0;
        }
      } else {
        entry.shrinkFrames = 0;
      }
      entry.viewW = Math.min(viewW, entry.w);
      entry.viewH = Math.min(viewH, entry.h);
    } else {
      entry = this.getOrCreateFBO(name);
      entry.viewW = entry.w;
      entry.viewH = entry.h;
    }
    entry.touched = true; // liveness for the auto-FBO sweep

    // For a self-referencing FBO, render into the back buffer while the front
    // (entry.fbo/tex) stays readable as the previous frame. endOffscreen swaps.
    const target = doubleBuffer ? this.getOrCreateBack(entry) : entry;
    const vw = target === entry ? entry.viewW : target.w;
    const vh = target === entry ? entry.viewH : target.h;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, vw, vh);
    this.setResolution(vw, vh);
    this.currentFBO = target.fbo;
    this.currentViewW = vw;
    this.currentViewH = vh;
    this.offscreenName = name;
    this.offscreenDoubleBuffered = doubleBuffer;
  }

  /** Reallocate an FBO entry's texture storage at new ladder dims. */
  private resizeFBOTexture(entry: FBOEntry, w: number, h: number): void {
    const { gl } = this;
    entry.w = w; entry.h = h;
    gl.bindTexture(gl.TEXTURE_2D, entry.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  endOffscreen(): void {
    const { gl } = this;
    // Swap front/back so the just-written buffer becomes the readable one for
    // the rest of this frame (and the old front becomes next frame's previous).
    if (this.offscreenDoubleBuffered && this.offscreenName !== null) {
      const e = this.fbos.get(this.offscreenName);
      if (e?.back) {
        const b = e.back;
        [e.fbo, b.fbo] = [b.fbo, e.fbo];
        [e.tex, b.tex] = [b.tex, e.tex];
      }
    }
    // Restore the enclosing target (canvas if the stack is empty).
    const prev = this.targetStack.pop();
    const fbo = prev ? prev.fbo : null;
    const vw = prev ? prev.viewW : this.w;
    const vh = prev ? prev.viewH : this.h;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, vw, vh);
    this.setResolution(vw, vh);
    this.currentFBO = fbo;
    this.currentViewW = vw;
    this.currentViewH = vh;
    this.offscreenName = prev ? prev.name : null;
    this.offscreenDoubleBuffered = prev ? prev.doubleBuffered : false;
  }

  snapshotSoFar(): void {
    const { gl, w, h } = this;
    this.flushPending();
    const entry = this.getOrCreateFBO('all');
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, entry.fbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    // Restore whatever was bound before (null during main pass, named FBO during pre-pass)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.currentFBO);
  }

  captureAll(): void {
    const { gl, w, h } = this;
    const entry = this.frameHistory.length === this.frameHistoryDepth ? this.frameHistory.shift()! : this.createFBOEntry();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, entry.fbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    this.frameHistory.push(entry);
  }

  private sampledFBO(name: string): FBOEntry | undefined {
    if (name !== 'prev' && !name.startsWith('prev:')) return this.fbos.get(name);
    const framesAgo = name === 'prev' ? 1 : normalizeFrameOffset(name.slice(5));
    this.frameHistoryDepth = Math.max(this.frameHistoryDepth, framesAgo);
    return this.frameHistory.at(-framesAgo);
  }

  /** Present a completed offscreen layer for synchronous thumbnail capture. */
  presentLayer(name: string): boolean {
    const entry = this.fbos.get(name);
    if (!entry) return false;
    const { gl } = this;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, entry.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, entry.viewW, entry.viewH, 0, 0, this.w, this.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    return true;
  }

  /**
   * Frame-end maintenance: recycle auto FBOs (modulate modulators, render
   * bakes) that were neither rendered nor resolved this frame — stale after a
   * re-eval renumbered their call site. User-named FBOs are never swept. Safe
   * because auto FBOs are stateless: recreating one gets correct content the
   * first frame it's referenced.
   */
  sweepAutoFBOs(): void {
    for (const [name, entry] of this.fbos) {
      if (!name.startsWith(AUTO_PREFIX)) continue;
      if (entry.touched) { entry.touched = false; continue; }
      this.fbos.delete(name);
      this.recycleFBOEntry(entry);
    }
  }

  /** Auto-FBO visibility for the perf panel: active count and VRAM bytes held
   *  by auto FBOs (modulators + render bakes), including the recycled pool. */
  getAutoFBOStats(): { count: number; bytes: number; pooled: number } {
    let count = 0, bytes = 0;
    for (const [name, e] of this.fbos) {
      if (!name.startsWith(AUTO_PREFIX)) continue;
      count++;
      bytes += e.w * e.h * 4;
    }
    for (const e of this.fboFreePool) bytes += e.w * e.h * 4;
    return { count, bytes, pooled: this.fboFreePool.length };
  }

  /** Return a swept auto-FBO entry to the free pool; past the cap, delete it. */
  private recycleFBOEntry(entry: FBOEntry): void {
    if (this.fboFreePool.length < FBO_POOL_CAP) {
      this.fboFreePool.push(entry);
      return;
    }
    this.deleteFBOEntry(entry);
  }

  private deleteFBOEntry(entry: FBOEntry): void {
    const { gl } = this;
    if (gl.isContextLost()) return; // handles already dead; deleting would throw
    gl.deleteFramebuffer(entry.fbo);
    gl.deleteTexture(entry.tex);
    if (entry.back) {
      gl.deleteFramebuffer(entry.back.fbo);
      gl.deleteTexture(entry.back.tex);
    }
  }

  /** Free the cached texture for a discarded source: a pool-evicted media element, or an evicted text canvas. */
  releaseSource(el: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement): void {
    this.texCache.release(el);
  }

  /**
   * Release every GPU resource this renderer owns, including the WebGL context.
   *
   * Deleting the GL objects isn't enough: the context itself is a scarce per-page
   * resource (Chrome keeps ~16 alive, then starts killing the oldest — after which
   * `getContext('webgl2')` can return null and the *next* renderer fails to
   * construct at all). Dropping our reference doesn't help either, since the canvas
   * holds the context and release would wait on GC. WEBGL_lose_context hands it
   * back immediately.
   */
  dispose(): void {
    const { gl } = this;
    this.disposed = true;
    this.texCache.clear();
    // A lost context has already freed every handle; deleting them now would throw
    // INVALID_OPERATION. Just drop our references and let GC handle the wrappers.
    if (!gl.isContextLost()) {
      for (const entry of this.fbos.values()) {
        gl.deleteFramebuffer(entry.fbo);
        gl.deleteTexture(entry.tex);
        if (entry.back) {
          gl.deleteFramebuffer(entry.back.fbo);
          gl.deleteTexture(entry.back.tex);
        }
      }
      for (const entry of this.fboFreePool) this.deleteFBOEntry(entry);
      for (const entry of this.frameHistory) this.deleteFBOEntry(entry);
      for (const field of this.fieldPrograms.values()) gl.deleteProgram(field.program);
      if (this.pixelSampleTarget) this.deleteFBOEntry(this.pixelSampleTarget);
      for (const reads of this.pendingPixelSamples.values()) {
        for (const { buffer, fence } of reads) {
          gl.deleteSync(fence);
          gl.deleteBuffer(buffer);
        }
      }
      for (const buffer of this.pixelSampleBuffers) gl.deleteBuffer(buffer);
      gl.deleteProgram(this.program);
      gl.deleteVertexArray(this.vao);
      gl.deleteBuffer(this.instanceVBO);
      gl.deleteBuffer(this.opsUBO);
    }
    this.fbos.clear();
    this.frameHistory.length = 0;
    this.fieldPrograms.clear();
    this.pixelSampleTarget = undefined;
    this.pendingPixelSamples.clear();
    this.pixelSampleBuffers.length = 0;
    this.fboFreePool.length = 0;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  /** Allocate a fresh RGBA8 texture + framebuffer (canvas-sized by default). */
  private createFBOEntry(texW = this.w || 1, texH = this.h || 1): FBOEntry {
    const { gl } = this;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, texW, texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, w: texW, h: texH, viewW: texW, viewH: texH };
  }

  private getOrCreateFBO(name: string, texW = this.w || 1, texH = this.h || 1): FBOEntry {
    let entry = this.fbos.get(name);
    if (entry) return entry;
    // Auto FBOs prefer a recycled same-size entry over allocating.
    if (name.startsWith(AUTO_PREFIX)) {
      const idx = this.fboFreePool.findIndex(e => e.w === texW && e.h === texH);
      if (idx >= 0) {
        entry = this.fboFreePool.splice(idx, 1)[0];
        this.fbos.set(name, entry);
        return entry;
      }
    }
    entry = this.createFBOEntry(texW, texH);
    this.fbos.set(name, entry);
    return entry;
  }

  /** Lazily allocate the ping-pong back buffer for a self-referencing FBO. */
  private getOrCreateBack(entry: FBOEntry): FBOEntry {
    if (!entry.back) entry.back = this.createFBOEntry();
    return entry.back;
  }

  private setBlend(mode: string): void {
    const { gl } = this;
    if (!BLEND_MODES[mode]) {
      console.warn(`WebGLRenderer: unsupported blend mode "${mode}", falling back to source-over`);
    }
    const [eqRGB, eqA, srcRGB, dstRGB, srcA, dstA] = BLEND_MODES[mode] ?? BLEND_MODES['source-over'];
    gl.blendEquationSeparate(eqRGB, eqA);
    gl.blendFuncSeparate(srcRGB, dstRGB, srcA, dstA);
  }
}

// ---------------------------------------------------------------------------
// GL helpers
// ---------------------------------------------------------------------------

/** Read the GPU vendor/renderer for diagnostics. Uses the unmasked strings when
 *  WEBGL_debug_renderer_info is available, else the (often generic) masked ones. */
function queryGpuInfo(gl: WebGL2RenderingContext): string {
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const vendor   = gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL   : gl.VENDOR);
    const renderer = gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    return `${vendor} / ${renderer}`;
  } catch {
    return '(unknown)';
  }
}

export function compileShader(gl: WebGL2RenderingContext, type: GLenum, src: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    const stage = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
    console.error(
      `[picodevil] Fatal: ${stage} shader failed to compile. The GPU/driver ` +
      `rejected our GLSL (e.g. ANGLE→Direct3D on Windows). Driver log:\n` +
      `${log ?? '(no log)'}\n\n--- ${stage} shader source ---\n${src}`,
    );
    throw new ShaderError(`${stage} shader compile error:\n${log ?? ''}`);
  }
  return shader;
}

export function createProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram {
  const vert = compileShader(gl, gl.VERTEX_SHADER,   vertSrc);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vert);
  gl.attachShader(prog, frag);
  gl.linkProgram(prog);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    console.error(
      `[picodevil] Fatal: shader program failed to link. Driver log:\n${log ?? '(no log)'}`,
    );
    throw new ShaderError(`Program link error:\n${log ?? ''}`);
  }
  return prog;
}

/**
 * Create a VAO containing:
 *   - a static quad VBO (a_position, a_uv) with divisor 0
 *   - per-instance attrib pointers into instanceVBO with divisor 1
 *     (buffer is filled each frame in endFrame; only the layout is set up here)
 */
function createVAO(
  gl: WebGL2RenderingContext,
  instanceVBO: WebGLBuffer,
): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);

  // --- Static quad geometry (divisor 0) ---
  // 6 vertices (2 triangles), interleaved [x, y, u, v]
  const verts = new Float32Array([
    0, 0, 0, 0,
    1, 0, 1, 0,
    0, 1, 0, 1,
    1, 0, 1, 0,
    1, 1, 1, 1,
    0, 1, 0, 1,
  ]);

  const quadBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

  const quadStride = 4 * 4;  // 4 floats × 4 bytes
  gl.enableVertexAttribArray(LOC_POSITION);
  gl.vertexAttribPointer(LOC_POSITION, 2, gl.FLOAT, false, quadStride, 0);
  gl.vertexAttribDivisor(LOC_POSITION, 0);

  gl.enableVertexAttribArray(LOC_UV);
  gl.vertexAttribPointer(LOC_UV, 2, gl.FLOAT, false, quadStride, 2 * 4);
  gl.vertexAttribDivisor(LOC_UV, 0);

  // --- Per-instance attribs (divisor 1) ---
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceVBO);

  const s = INSTANCE_STRIDE;

  gl.enableVertexAttribArray(LOC_DEST_OFFSET);
  gl.vertexAttribPointer(LOC_DEST_OFFSET, 2, gl.FLOAT, false, s, 0);
  gl.vertexAttribDivisor(LOC_DEST_OFFSET, 1);

  gl.enableVertexAttribArray(LOC_DEST_SIZE);
  gl.vertexAttribPointer(LOC_DEST_SIZE, 2, gl.FLOAT, false, s, 8);
  gl.vertexAttribDivisor(LOC_DEST_SIZE, 1);

  gl.enableVertexAttribArray(LOC_UV_OFFSET);
  gl.vertexAttribPointer(LOC_UV_OFFSET, 2, gl.FLOAT, false, s, 16);
  gl.vertexAttribDivisor(LOC_UV_OFFSET, 1);

  gl.enableVertexAttribArray(LOC_UV_SIZE);
  gl.vertexAttribPointer(LOC_UV_SIZE, 2, gl.FLOAT, false, s, 24);
  gl.vertexAttribDivisor(LOC_UV_SIZE, 1);

  // mat4: 4 consecutive vec4 attrib slots (offsets 32..32+48)
  for (let col = 0; col < 4; col++) {
    const loc = LOC_TRANSFORM + col;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, s, 32 + col * 16);
    gl.vertexAttribDivisor(loc, 1);
  }

  gl.enableVertexAttribArray(LOC_EFFECTS);
  gl.vertexAttribPointer(LOC_EFFECTS, 2, gl.FLOAT, false, s, 96); // vec2: (effectStart, effectCount)
  gl.vertexAttribDivisor(LOC_EFFECTS, 1);

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  return vao;
}
