import * as THREE from "three";

import { bool, colorHex, int, num, rgb01 } from "../paramUtils";
import { assembleFragment, defineEffect } from "../sdk";
import { SPEED_PARAM, shaderQuadSetup } from "./shaderQuad";

/**
 * Fluid Circle Mask
 * =================
 *
 * A solid, organically morphing liquid circle over a fully transparent canvas, built specifically
 * to drive OBS's Advanced Masks filter (`Mask Effect: Alpha Mask`, `Mask Type: Source`,
 * `Filter On: Alpha Channel`) on a webcam source.
 *
 * Where `fluid-ring-cam` draws a *hollow* decorative ring to layer over a cropped camera, this
 * effect draws the **mask itself**: opaque (`alpha = 1`) inside the fluid silhouette so the camera
 * shows through untouched, transparent (`alpha = 0`) everywhere outside so the background is cut
 * away, with a resolution-independent antialiased edge and optional soft feathering.
 *
 * ## Why an SDF instead of a density threshold
 *
 * The core shape and any optional orbiting droplets are represented as a **signed distance field**
 * combined with a polynomial smooth minimum (`smin`):
 *
 *  - **Guaranteed solid interior.** Every pixel inside the circle has negative distance and full
 *    opacity (`alpha = 1.0`) — the mask never dims or thins out across the streamer's face.
 *  - **Linear, predictable feathering.** Because distance is measured in uniform radial units,
 *    `feather = 0` yields a razor-crisp one-pixel antialiased edge via `fwidth(d)` at any
 *    resolution, and higher values soften the rim inward without clipping the canvas bounds.
 *  - **True liquid necking for droplets.** When `droplets > 0`, orbiting beads emerge from inside
 *    the rim, stretch a meniscus neck through `smin`, separate briefly, and fuse back in — all
 *    sharing the same antialiased / feathered boundary.
 *
 * The default fill is pure white (`#ffffff`), so the same source works both with `Alpha Channel`
 * masking and with grayscale / luminance mask filters, while remaining immediately legible against
 * the admin preview's dark background.
 */
const FRAGMENT_SHADER = assembleFragment(
  ["simplex3"],
  /* glsl */ `
  varying vec2 vUv;

  uniform float uTime;
  uniform vec2 uResolution;
  uniform vec4 uAudio; // level, slow, mid, fast — envelopes at three speeds, not frequency bands

  uniform float uRadius;     // base circle radius as a fraction of half the shorter canvas side
  uniform float uWobble;     // fluid rim deformation amplitude as a fraction of radius
  uniform float uComplexity; // spatial frequency of the fluid lobes around the circumference
  uniform float uFeather;    // inward edge softness (0 = 1 px antialiased edge, 1 = wide soft fade)
  uniform float uDroplets;   // integer count of orbiting metaball droplets (0..8)
  uniform float uAspect;     // horizontal stretch (1 = true circle)
  uniform float uOffsetX;    // horizontal centre shift (-0.5..0.5 of canvas width)
  uniform float uOffsetY;    // vertical centre shift (-0.5..0.5 of canvas height, + down)
  uniform float uAudioGain;  // 0 disables audio influence; >0 adds breathing and lively ripples
  uniform float uInvert;     // 0 = solid circle mask, 1 = inverted cutout
  uniform vec3 uColor;       // fill colour inside the mask (default white)

  // Polynomial smooth minimum (Inigo Quilez): unions two signed distances with a smooth liquid
  // meniscus of radius k where their boundaries approach each other.
  float smin(float a, float b, float k) {
    float h = max(k - abs(a - b), 0.0) / max(k, 1e-5);
    return min(a, b) - h * h * k * 0.25;
  }

  // Seamless two-octave fluid deformation sampled directly on the unit circle, so there is never
  // a seam where angle wraps. Two opposing slow rotations make the swells glide organically around
  // the perimeter while 3D simplex noise evolves the silhouette over time.
  float fluidWobble(vec2 dir, float t, float freq) {
    float drift1 = t * 0.14;
    float c1 = cos(drift1);
    float s1 = sin(drift1);
    vec2 d1 = mat2(c1, -s1, s1, c1) * dir;

    float drift2 = -t * 0.21;
    float c2 = cos(drift2);
    float s2 = sin(drift2);
    vec2 d2 = mat2(c2, -s2, s2, c2) * dir;

    float primary = simplex3(vec3(d1 * freq, t * 0.28));
    float secondary = simplex3(vec3(d2 * (freq * 1.65) + vec2(7.3, -4.1), t * 0.42));
    return primary * 0.82 + secondary * 0.18;
  }

  void main() {
    float minDim = min(uResolution.x, uResolution.y);
    // Shift origin according to offsets (+X right, +Y down in screen coordinates; vUv.y is bottom-up).
    vec2 center = vec2(0.5 + uOffsetX, 0.5 - uOffsetY) * uResolution;
    vec2 p = (vUv * uResolution - center) / (0.5 * max(minDim, 1.0));
    p.x /= max(uAspect, 0.1);

    float t = uTime;
    float level = clamp(uAudio.x * uAudioGain, 0.0, 1.5);
    float slow = clamp(uAudio.y * uAudioGain, 0.0, 1.5);

    float R = uRadius * (1.0 + level * 0.06);
    float wobbleAmp = min(uWobble * R * (1.0 + slow * 0.5), R * 0.55);

    float r = length(p);
    vec2 dir = r > 1e-5 ? p / r : vec2(1.0, 0.0);

    float rim = R + wobbleAmp * fluidWobble(dir, t, uComplexity);
    float d = r - rim;

    // Optional orbiting liquid droplets that swell out from the rim, pinch off, and merge back in.
    for (int i = 0; i < 8; i++) {
      if (float(i) >= uDroplets - 0.5) break;
      float fi = float(i);
      float da = fi * 2.39996323 + t * (0.14 + 0.022 * fi);
      float phase = sin(t * (0.52 + 0.08 * fi) + fi * 1.9);
      float dropR = R * (0.065 + 0.025 * sin(t * 0.85 + fi * 2.7)) * (1.0 + level * 0.25);
      float orbit = R + wobbleAmp * 0.35 + dropR * (0.4 + 1.7 * phase);
      vec2 dropPos = orbit * vec2(cos(da), sin(da));
      float dDrop = length(p - dropPos) - dropR;
      d = smin(d, dDrop, dropR * 1.4);
    }

    // Screen-space derivative gives a crisp 1-pixel antialiased edge at any resolution or aspect.
    float aa = max(fwidth(d) * 0.70710678, 1.0 / max(minDim, 1.0));
    float feather = uFeather * 0.25;

    // Edge0 is strictly less than edge1, keeping smoothstep well-defined on every GPU.
    float alpha = 1.0 - smoothstep(-(aa + feather), aa, d);
    if (uInvert > 0.5) {
      alpha = 1.0 - alpha;
    }

    // Premultiplied output — see shaderQuad.ts for why the material blends this way.
    gl_FragColor = vec4(uColor * alpha, alpha);
  }
`,
);

const fluidCircleMask = defineEffect({
  descriptor: {
    id: "fluid-circle-mask",
    name: "Fluid Circle Mask",
    description:
      "A solid, organically flowing liquid circle on a transparent background, designed as an OBS Alpha Mask source for webcams.",
    engine: "three",
    category: "overlay",
    tags: ["mask", "webcam", "camera", "fluid", "circle", "alpha", "overlay", "metaball"],
    previewNotes:
      "Built for OBS Advanced Masks: add this route as a Browser Source, then attach an Advanced Mask filter to your webcam with Mask Effect = Alpha Mask, Mask Type = Source, and Filter On = Alpha Channel. Solid white inside and transparent outside, so it also works with Luminance masks. Raise Liquid Droplets above 0 to let small metaball beads pinch off the rim.",
    params: [
      {
        key: "radius",
        label: "Radius",
        kind: "number",
        default: 0.78,
        min: 0.1,
        max: 0.98,
        step: 0.01,
        description:
          "Circle radius as a fraction of half the shorter side. 1.0 touches the top and bottom edges; leave a little headroom for fluid motion.",
      },
      {
        key: "wobble",
        label: "Fluidity",
        kind: "number",
        default: 0.09,
        min: 0,
        max: 0.3,
        step: 0.005,
        description:
          "How strongly the liquid boundary deforms. 0 produces a perfectly round circle; higher values create deeper lava-lamp swells.",
      },
      {
        key: "complexity",
        label: "Wave Detail",
        kind: "number",
        default: 1.2,
        min: 0.5,
        max: 5,
        step: 0.1,
        description:
          "How many organic lobes ripple around the circle. Lower values give broad smooth liquid swells; higher values give finer ripples.",
      },
      {
        key: "feather",
        label: "Edge Feather",
        kind: "number",
        default: 0.04,
        min: 0,
        max: 1,
        step: 0.01,
        description:
          "Softness of the mask edge. 0 is a sharp antialiased cut; higher values fade the outer rim smoothly inward.",
      },
      {
        key: "droplets",
        label: "Liquid Droplets",
        kind: "number",
        default: 0,
        min: 0,
        max: 8,
        step: 1,
        description:
          "Optional metaball beads that bulge out of the circle, pinch off briefly, and merge back in. 0 keeps a single continuous silhouette.",
      },
      {
        key: "aspect",
        label: "Aspect Ratio",
        kind: "number",
        default: 1,
        min: 0.4,
        max: 2.5,
        step: 0.01,
        description:
          "Horizontal stretch of the shape. 1.0 is a true circle; adjust for an oval mask or to compensate if OBS Stretch To Fit squashes a cropped camera.",
      },
      {
        key: "offsetX",
        label: "Offset X",
        kind: "number",
        default: 0,
        min: -0.5,
        max: 0.5,
        step: 0.005,
        description:
          "Horizontal centre offset as a fraction of canvas width (-0.5 left, 0.5 right) to frame your face inside the mask.",
      },
      {
        key: "offsetY",
        label: "Offset Y",
        kind: "number",
        default: 0,
        min: -0.5,
        max: 0.5,
        step: 0.005,
        description:
          "Vertical centre offset as a fraction of canvas height (-0.5 up, 0.5 down) to frame your face inside the mask.",
      },
      {
        key: "audioGain",
        label: "Audio Swell",
        kind: "number",
        default: 0,
        min: 0,
        max: 2,
        step: 0.05,
        description:
          "How much OBS audio swells the circle and fluid ripples. 0 keeps purely ambient motion independent of audio.",
      },
      {
        key: "invert",
        label: "Invert Mask",
        kind: "boolean",
        default: false,
        description:
          "Flips the alpha channel so the fluid circle becomes a transparent cutout instead of a solid mask.",
      },
      {
        key: "color",
        label: "Mask Color",
        kind: "color",
        default: "#ffffff",
        description:
          "Fill colour inside the mask. Alpha Channel masks ignore colour; white also works for Luminance masks and is easy to see in previews.",
      },
      SPEED_PARAM,
    ],
  },
  setup: shaderQuadSetup({
    fragment: FRAGMENT_SHADER,
    reactive: true,
    uniforms: (p) => {
      const [r, g, b] = rgb01(colorHex(p, "color", "#ffffff"));
      return {
        uRadius: num(p, "radius", 0.78, 0.1, 0.98),
        uWobble: num(p, "wobble", 0.09, 0, 0.3),
        uComplexity: num(p, "complexity", 1.2, 0.5, 5),
        uFeather: num(p, "feather", 0.04, 0, 1),
        uDroplets: int(p, "droplets", 0, 0, 8),
        uAspect: num(p, "aspect", 1, 0.4, 2.5),
        uOffsetX: num(p, "offsetX", 0, -0.5, 0.5),
        uOffsetY: num(p, "offsetY", 0, -0.5, 0.5),
        uAudioGain: num(p, "audioGain", 0, 0, 2),
        uInvert: bool(p, "invert", false) ? 1 : 0,
        uColor: new THREE.Vector3(r, g, b),
      };
    },
  }),
});

export default fluidCircleMask;
