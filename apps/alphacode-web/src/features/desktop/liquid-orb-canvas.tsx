import { useEffect, useRef, type RefObject } from "react";
import { useReducedMotion } from "motion/react";

export type LiquidOrbPhase = "idle" | "listening" | "working" | "speaking";

export interface LiquidOrbCanvasProps {
  readonly phase: LiquidOrbPhase;
  readonly audioLevelRef?: RefObject<number>;
  readonly size?: number;
  readonly className?: string;
}

interface OrbVisualState {
  time: number;
  speed: number;
  energy: number;
  listen: number;
  speak: number;
  work: number;
}

const SPEED_BY_PHASE: Record<LiquidOrbPhase, number> = {
  idle: 0.42,
  listening: 0.72,
  speaking: 0.95,
  working: 1.08,
};

const VERTEX_SHADER_SOURCE = `
attribute vec2 a_pos;
varying vec2 v_uv;

void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/**
 * Liquid Glass Chromatic Refraction + Harmonic Silk Sheets:
 * Resamples interwoven optical silk-light ribbons through a curved SDF lens
 * refraction profile with asymmetric RGB dispersion and twin directional
 * glass rim lobes, keeping the 38px-48px desktop orb crisp and sculptural.
 */
const FRAGMENT_SHADER_SOURCE = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 v_uv;

uniform float u_res;
uniform float u_time;
uniform float u_energy;
uniform float u_listen;
uniform float u_speak;
uniform float u_work;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float fbm2(vec2 p) {
  float s = 0.0;
  float a = 0.56;
  for (int i = 0; i < 3; i++) {
    s += a * noise2(p);
    p = mat2(0.8, 0.6, -0.6, 0.8) * p * 2.02;
    a *= 0.48;
  }
  return s;
}

vec3 silkSheetField(vec2 p, float t) {
  vec2 w = vec2(
    fbm2(p * 1.15 + vec2(0.0, t * 0.16)),
    fbm2(p * 1.15 + vec2(5.7, -t * 0.13))
  ) - 0.5;
  vec2 q = p + w * (0.22 + u_energy * 0.14 + u_work * 0.12);

  float tilt = -0.32 - u_work * 0.34;
  float ct = cos(tilt);
  float st = sin(tilt);
  vec2 qr = vec2(ct * q.x - st * q.y, st * q.x + ct * q.y);

  // Smooth cosine window anchors the silk waves cleanly inside the orb aperture.
  float envB = cos(1.5707963 * min(abs(0.82 * qr.x), 1.0));
  float env = envB * envB;

  float drift = t * 1.35;
  float amp = 0.20 + u_energy * 0.16 + u_speak * 0.08;

  float y1 = amp * env * sin(qr.x * 1.85 + drift);
  float y2 = (amp * 1.18) * env * sin(qr.x * 1.45 - drift * 0.82 + 1.4) + 0.08 * cos(t * 0.7);
  float y3 = (amp * 0.82) * env * cos(qr.x * 2.15 + drift * 1.12 - 0.9) - 0.06 * sin(t * 0.9);

  float d1 = abs(qr.y - y1);
  float d2 = abs(qr.y - y2);
  float d3 = abs(qr.y - y3);

  float sheet1 = 0.055 / (sqrt(d1 * d1 + 0.012) + 0.065);
  float sheet2 = 0.050 / (sqrt(d2 * d2 + 0.018) + 0.072);
  float sheet3 = 0.042 / (sqrt(d3 * d3 + 0.016) + 0.070);

  float zenith = clamp(p.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 cDeep = mix(vec3(0.03, 0.18, 0.62), vec3(0.02, 0.28, 0.58), u_listen);
  cDeep = mix(cDeep, vec3(0.03, 0.12, 0.48), u_work);
  vec3 cMid = mix(vec3(0.10, 0.50, 0.96), vec3(0.08, 0.68, 0.90), u_listen);
  vec3 cAqua = mix(vec3(0.32, 0.86, 1.00), vec3(0.24, 0.96, 0.94), u_listen);
  vec3 cPearl = mix(vec3(0.96, 0.98, 1.00), vec3(0.88, 0.86, 1.00), u_speak);

  vec3 col = mix(cDeep, cMid, zenith * 0.78 + 0.14);
  col += cAqua * sheet2 * (0.68 + 0.35 * u_listen);
  col += mix(cMid, cPearl, 0.55) * sheet3 * (0.58 + 0.35 * u_work);
  col += cPearl * sheet1 * (0.76 + 0.42 * u_energy + 0.25 * u_speak);

  return col;
}

void main() {
  vec2 p = v_uv * 2.0 - 1.0;
  float r = length(p);
  float aa = max(1.6 / max(u_res, 1.0), 0.012);
  float mask = 1.0 - smoothstep(1.0 - aa, 1.0, r);
  if (mask <= 0.0001) {
    discard;
  }

  // Curved SDF lens rim refraction + asymmetric RGB chromatic dispersion.
  vec2 dir = r > 0.0001 ? p / r : vec2(0.0);
  float rimBand = smoothstep(0.50, 1.0, r);
  float refractMag = pow(rimBand, 2.0) * 0.28;

  vec3 sampleR = silkSheetField(p - dir * refractMag * 1.24, u_time);
  vec3 sampleG = silkSheetField(p - dir * refractMag * 1.00, u_time);
  vec3 sampleB = silkSheetField(p - dir * refractMag * 0.76, u_time);
  vec3 col = vec3(sampleR.r, sampleG.g, sampleB.b);

  // Twin directional optical edge-light lobes (upper-left skylight + lower-right caustic).
  float ang = atan(p.y, p.x);
  float topLobe = pow(max(0.0, cos(ang - 2.15)), 4.2);
  float botLobe = pow(max(0.0, cos(ang + 0.95)), 4.8);
  float glassEdge = smoothstep(0.72, 0.985, r);

  col += vec3(0.92, 0.97, 1.0) * glassEdge * (0.14 + 0.42 * topLobe);
  col += vec3(0.48, 0.86, 1.0) * glassEdge * (0.30 * botLobe);

  // Precision optical hairline along the outer lens edge.
  float hairline = exp(-pow((r - 0.965) / 0.017, 2.0));
  col += vec3(1.0) * hairline * (0.12 + 0.34 * topLobe);

  // Filmic shoulder rolloff keeps silk highlights creamy without harsh clipping.
  col = col / (1.0 + max(vec3(0.0), col - 0.84) * 0.50);
  col = clamp(col, 0.0, 1.0);

  gl_FragColor = vec4(col * mask, mask);
}
`;

function createVisualState(phase: LiquidOrbPhase, initialTime = 2.2): OrbVisualState {
  return {
    time: initialTime,
    speed: SPEED_BY_PHASE[phase],
    energy: 0,
    listen: phase === "listening" ? 1 : 0,
    speak: phase === "speaking" ? 1 : 0,
    work: phase === "working" ? 1 : 0,
  };
}

function stepVisualState(
  state: OrbVisualState,
  phase: LiquidOrbPhase,
  targetAudioLevel: number,
  dt: number,
) {
  const kState = 1 - Math.exp(-dt / 0.35);
  const targetListen = phase === "listening" ? 1 : 0;
  const targetSpeak = phase === "speaking" ? 1 : 0;
  const targetWork = phase === "working" ? 1 : 0;

  state.listen += (targetListen - state.listen) * kState;
  state.speak += (targetSpeak - state.speak) * kState;
  state.work += (targetWork - state.work) * kState;

  const targetSpeed = SPEED_BY_PHASE[phase];
  state.speed += (targetSpeed - state.speed) * kState;

  const clampedAudio = Math.min(1, Math.max(0, targetAudioLevel));
  const kEnergy = 1 - Math.exp(-dt / (clampedAudio > state.energy ? 0.07 : 0.24));
  state.energy += (clampedAudio - state.energy) * kEnergy;

  // Phase-continuous clock integrated strictly from smoothed speed (no jumps on voice spikes).
  state.time += dt * state.speed;
}

interface WebGlOrbRenderer {
  readonly kind: "webgl";
  readonly render: (pixelSize: number, state: OrbVisualState) => void;
  readonly dispose: () => void;
}

interface Canvas2dOrbRenderer {
  readonly kind: "2d";
  readonly render: (pixelSize: number, state: OrbVisualState) => void;
  readonly dispose: () => void;
}

type OrbRenderer = WebGlOrbRenderer | Canvas2dOrbRenderer;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createWebGlRenderer(canvas: HTMLCanvasElement): WebGlOrbRenderer | null {
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = canvas.getContext("webgl", {
      alpha: true,
      antialias: true,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
  } catch {
    return null;
  }
  if (!gl) return null;

  const vert = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }

  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const buffer = gl.createBuffer();
  if (!buffer) {
    gl.deleteProgram(program);
    return null;
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

  const posLoc = gl.getAttribLocation(program, "a_pos");
  const uRes = gl.getUniformLocation(program, "u_res");
  const uTime = gl.getUniformLocation(program, "u_time");
  const uEnergy = gl.getUniformLocation(program, "u_energy");
  const uListen = gl.getUniformLocation(program, "u_listen");
  const uSpeak = gl.getUniformLocation(program, "u_speak");
  const uWork = gl.getUniformLocation(program, "u_work");

  gl.useProgram(program);
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.clearColor(0, 0, 0, 0);

  return {
    kind: "webgl",
    render(pixelSize, state) {
      if (gl.isContextLost()) return;
      gl.viewport(0, 0, pixelSize, pixelSize);
      gl.useProgram(program);
      gl.uniform1f(uRes, pixelSize);
      gl.uniform1f(uTime, state.time);
      gl.uniform1f(uEnergy, state.energy);
      gl.uniform1f(uListen, state.listen);
      gl.uniform1f(uSpeak, state.speak);
      gl.uniform1f(uWork, state.work);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose() {
      if (!gl.isContextLost()) {
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
      }
    },
  };
}

function createCanvas2dRenderer(canvas: HTMLCanvasElement): Canvas2dOrbRenderer | null {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    return null;
  }
  if (!ctx) return null;

  return {
    kind: "2d",
    render(pixelSize, state) {
      const cx = pixelSize / 2;
      const cy = pixelSize / 2;
      const r = pixelSize / 2;
      const waveShift = Math.sin(state.time * 1.1) * r * (0.14 + state.energy * 0.12);
      const tilt = -0.32 - state.work * 0.34;

      ctx.clearRect(0, 0, pixelSize, pixelSize);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r - 0.25, 0, Math.PI * 2);
      ctx.clip();

      // Luminous deep-sky lens cavity matching Scheme C's color balance.
      const base = ctx.createLinearGradient(0, 0, 0, pixelSize);
      base.addColorStop(0, state.listen > 0.5 ? "#2cc6ea" : "#3a9eff");
      base.addColorStop(0.55, state.work > 0.5 ? "#1b58d8" : "#1c78f2");
      base.addColorStop(1, state.work > 0.5 ? "#0b2478" : "#0b359e");
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, pixelSize, pixelSize);

      // Interwoven soft silk-light bands tilted gently inside the crystal lens.
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);

      const bandA = ctx.createRadialGradient(0, waveShift * 0.5, r * 0.04, 0, 0, r * 0.92);
      bandA.addColorStop(0, "rgba(236, 248, 255, 0.72)");
      bandA.addColorStop(0.45, state.listen > 0.5 ? "rgba(88, 238, 244, 0.36)" : "rgba(116, 206, 255, 0.34)");
      bandA.addColorStop(1, "rgba(116, 206, 255, 0)");
      ctx.scale(1.45, 0.52);
      ctx.fillStyle = bandA;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.92, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Twin directional optical glass rim highlight + precision outer hairline.
      const rimGrad = ctx.createLinearGradient(0, 0, pixelSize * 0.85, pixelSize);
      rimGrad.addColorStop(0, "rgba(244, 250, 255, 0.82)");
      rimGrad.addColorStop(0.48, "rgba(180, 224, 255, 0.16)");
      rimGrad.addColorStop(1, "rgba(132, 218, 255, 0.54)");
      ctx.strokeStyle = rimGrad;
      ctx.lineWidth = Math.max(1.25, pixelSize * 0.032);
      ctx.beginPath();
      ctx.arc(cx, cy, r - ctx.lineWidth * 0.5, 0, Math.PI * 2);
      ctx.stroke();

      ctx.restore();
    },
    dispose() {
      // No GPU resources to release.
    },
  };
}

function createOrbRenderer(canvas: HTMLCanvasElement): OrbRenderer | null {
  return createWebGlRenderer(canvas) ?? createCanvas2dRenderer(canvas);
}

export function LiquidOrbCanvas({
  phase,
  audioLevelRef,
  size = 38,
  className,
}: LiquidOrbCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const phaseRef = useRef<LiquidOrbPhase>(phase);
  phaseRef.current = phase;
  const rendererRef = useRef<OrbRenderer | null>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = Math.min(3, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    const pixelSize = Math.max(1, Math.round(size * dpr));
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize;
      canvas.height = pixelSize;
    }

    let renderer = createOrbRenderer(canvas);
    rendererRef.current = renderer;
    if (!renderer) return;

    const state = createVisualState(phaseRef.current);

    if (reducedMotion) {
      renderer.render(pixelSize, state);
      return () => {
        renderer?.dispose();
        if (rendererRef.current === renderer) {
          rendererRef.current = null;
        }
      };
    }

    let rafId = 0;
    let active = true;
    let lastTimestamp = 0;

    const tick = (timestamp: number) => {
      if (!active || !renderer) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        rafId = 0;
        lastTimestamp = 0;
        return;
      }

      const dt = lastTimestamp > 0
        ? Math.min(0.05, Math.max(0.001, (timestamp - lastTimestamp) / 1000))
        : 1 / 60;
      lastTimestamp = timestamp;

      stepVisualState(state, phaseRef.current, audioLevelRef?.current ?? 0, dt);
      renderer.render(pixelSize, state);
      rafId = requestAnimationFrame(tick);
    };

    const scheduleNext = () => {
      if (!active || rafId !== 0) return;
      lastTimestamp = 0;
      rafId = requestAnimationFrame(tick);
    };

    const handleVisibilityChange = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        lastTimestamp = 0;
      } else {
        scheduleNext();
      }
    };

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const handleContextRestored = () => {
      if (!active) return;
      renderer?.dispose();
      renderer = createOrbRenderer(canvas);
      rendererRef.current = renderer;
      if (renderer) {
        scheduleNext();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);

    scheduleNext();

    return () => {
      active = false;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      renderer?.dispose();
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
    };
  }, [audioLevelRef, reducedMotion, size]);

  // Re-render composed static snapshot when phase changes under reduced motion.
  useEffect(() => {
    if (!reducedMotion) return;
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (!canvas || !renderer) return;
    renderer.render(canvas.width, createVisualState(phase));
  }, [phase, reducedMotion]);

  return (
    <canvas
      ref={canvasRef}
      width={size * 2}
      height={size * 2}
      aria-hidden="true"
      className={className}
      style={{ width: size, height: size }}
    />
  );
}
