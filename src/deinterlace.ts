// Interlaced video (DVD, TV, camcorders) holds two moments in one picture, on alternate lines,
// which shows as combs on anything that moves. Detection on a few strips of the picture;
// removal in a shader that keeps what stands still and rebuilds every other line of what moved.

/** Heights interlaced video comes in. Everything else is left alone without looking. */
export function mayBeInterlaced(height: number): boolean {
  return [480, 486, 512, 576, 608, 1080, 1088].includes(height);
}

/**
 * Share of 8-line blocks that look combed. `luma` is `width` columns by `height` lines. Where
 * something moves, a line then resembles the line two away (same moment) more than its neighbour.
 */
export function combShare(luma: Uint8Array, width: number, height: number): number {
  let combed = 0;
  let blocks = 0;
  for (let y0 = 0; y0 + 10 <= height; y0 += 8)
    for (let x0 = 0; x0 + 8 <= width; x0 += 8) {
      let near = 0;
      let far = 0;
      for (let y = y0; y < y0 + 8; y++)
        for (let x = x0; x < x0 + 8; x++) {
          const v = luma[y * width + x]!;
          near += Math.abs(v - luma[(y + 1) * width + x]!);
          far += Math.abs(v - luma[(y + 2) * width + x]!);
        }
      blocks++;
      // At least 8 levels of difference a line, so noise and flat areas do not vote.
      if (near > 64 * 8 && near > far * 2) combed++;
    }
  return blocks ? combed / blocks : 0;
}

const COMBED = 0.01; // of the picture: a person walking past is a few percent of it
const STRIPS = 12;
const STRIP = 16;

/** Looks at a picture for combs. Columns are copied at full size: scaling would blur them away. */
export class CombDetector {
  private readonly canvas = document.createElement("canvas");
  private readonly ctx = this.canvas.getContext("2d", { willReadFrequently: true });

  combed(source: CanvasImageSource, width: number, height: number): boolean {
    const g = this.ctx;
    if (!g || width < STRIP * STRIPS) return false;
    const w = STRIP * STRIPS;
    if (this.canvas.width !== w || this.canvas.height !== height) {
      this.canvas.width = w;
      this.canvas.height = height;
    }
    for (let i = 0; i < STRIPS; i++) {
      const x = Math.floor(((i + 0.5) * width) / STRIPS - STRIP / 2);
      g.drawImage(source, x, 0, STRIP, height, i * STRIP, 0, STRIP, height);
    }
    const d = g.getImageData(0, 0, w, height).data;
    const luma = new Uint8Array(w * height);
    for (let i = 0; i < luma.length; i++) luma[i] = (d[i * 4]! * 77 + d[i * 4 + 1]! * 150 + d[i * 4 + 2]! * 29) >> 8;
    return combShare(luma, w, height) > COMBED;
  }
}

const VERTEX = `attribute vec2 p; varying vec2 uv;
void main() { uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;

// Odd lines are rebuilt where the picture changed since the one before it, or where they differ
// from both neighbours: from the lines above and below, along whichever of three directions
// matches best (so slanted edges stay smooth). What stands still keeps all its lines.
const FRAGMENT = `precision highp float;
varying vec2 uv; uniform sampler2D tex; uniform sampler2D old; uniform vec2 px;
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 at(float x, float y) { return texture2D(tex, uv + vec2(x, y) * px).rgb; }
vec3 was(float x, float y) { return texture2D(old, uv + vec2(x, y) * px).rgb; }
float top3(vec3 v) { return max(v.r, max(v.g, v.b)); }
void main() {
  vec3 c = at(0.0, 0.0);
  float line = floor(uv.y / px.y);
  if (mod(line, 2.0) < 0.5) { gl_FragColor = vec4(c, 1.0); return; }
  vec3 a = at(0.0, -1.0), b = at(0.0, 1.0);
  // Colour by colour: pink on blue combs as badly as white on black, at nearly one brightness.
  vec3 up = c - a, down = c - b;
  vec3 combs = min(abs(up), abs(down)) * step(0.0, up * down);
  // The same line two away belongs to the same moment: where it differs as much, this is detail.
  vec3 sames = max(abs(c - at(0.0, -2.0)), abs(c - at(0.0, 2.0)));
  float comb = top3(combs), same = top3(sames);
  float moved = top3(max(abs(c - was(0.0, 0.0)), max(abs(a - was(0.0, -1.0)), abs(b - was(0.0, 1.0)))));
  moved = max(moved, top3(max(abs(at(-2.0, 0.0) - was(-2.0, 0.0)), abs(at(2.0, 0.0) - was(2.0, 0.0)))));
  vec3 best = (a + b) * 0.5;
  float d0 = abs(lum(a) - lum(b));
  vec3 l1 = at(-1.0, -1.0), l2 = at(1.0, 1.0), r1 = at(1.0, -1.0), r2 = at(-1.0, 1.0);
  float dl = abs(lum(l1) - lum(l2)), dr = abs(lum(r1) - lum(r2));
  if (dl < d0 * 0.8 && dl <= dr) best = (l1 + l2) * 0.5;
  else if (dr < d0 * 0.8) best = (r1 + r2) * 0.5;
  float k = smoothstep(0.02, 0.06, comb) * (1.0 - smoothstep(1.0, 2.0, same / max(comb, 0.001)));
  k = max(k, smoothstep(0.03, 0.08, moved));
  gl_FragColor = vec4(mix(c, best, k), 1.0);
}`;

/** Draws pictures onto its canvas with the combs taken out. Null where there is no WebGL. */
export class Deinterlacer {
  readonly canvas: HTMLCanvasElement;
  private textures: [WebGLTexture, WebGLTexture];
  private lastKey = NaN;
  private constructor(canvas: HTMLCanvasElement, private readonly gl: WebGLRenderingContext, private readonly px: WebGLUniformLocation | null) {
    this.canvas = canvas;
    const make = (): WebGLTexture => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const)
        gl.texParameteri(gl.TEXTURE_2D, k, v);
      return t;
    };
    this.textures = [make(), make()];
  }

  static create(): Deinterlacer | null {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true });
    if (!gl) return null;
    const program = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(program, s);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(program, "tex"), 0);
    gl.uniform1i(gl.getUniformLocation(program, "old"), 1);
    return new Deinterlacer(canvas, gl, gl.getUniformLocation(program, "px"));
  }

  /**
   * False when the picture could not be drawn (a lost context): show the plain one instead.
   * `key` tells pictures apart: the same one drawn again must not become its own predecessor.
   */
  draw(source: TexImageSource, width: number, height: number, key: number): boolean {
    const gl = this.gl;
    if (gl.isContextLost()) return false;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform2f(this.px, 1 / width, 1 / height);
    if (key !== this.lastKey) this.textures.reverse();
    this.lastKey = key;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[1]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[0]);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch {
      return false;
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return !gl.getError();
  }

  destroy(): void {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

export type DeinterlaceMode = "auto" | "on" | "off";
const MODE_KEY = "mediaplay.deinterlace";
/** Time between looks: short at first, longer after each clean one, so a progressive film stops paying for them. */
const FIRST_GAP = 500;
const MAX_GAP = 30_000;

/** Which way a picture goes, for one file: looks for combs until it is sure, when left to itself. */
export class DeinterlaceChoice {
  mode: DeinterlaceMode = "auto";
  private detector: Pick<CombDetector, "combed"> | null = null;
  private hits = 0;
  private lastLook = -Infinity;
  private gap = FIRST_GAP;

  /** `makeDetector` makes the comb finder; tests pass their own. */
  constructor(private readonly makeDetector: () => Pick<CombDetector, "combed"> = () => new CombDetector()) {
    try {
      const saved = localStorage.getItem(MODE_KEY);
      if (saved === "on" || saved === "off") this.mode = saved;
    } catch {
      /* private mode */
    }
  }

  set(mode: DeinterlaceMode): void {
    this.mode = mode;
    try {
      localStorage.setItem(MODE_KEY, mode);
    } catch {
      /* private mode */
    }
  }

  /**
   * Should this picture be deinterlaced? Each look reads a picture back, which can stall hardware
   * decoding, so looks thin out while the picture stays clean; a still interlaced opening shows no
   * combs, so they never stop. Two combed looks settle it.
   */
  wanted(source: CanvasImageSource, width: number, height: number, now: number): boolean {
    if (this.mode !== "auto") return this.mode === "on";
    if (this.hits >= 2) return true;
    if (!mayBeInterlaced(height) || now - this.lastLook < this.gap) return false;
    this.lastLook = now;
    this.detector ??= this.makeDetector();
    let combed = false;
    try {
      combed = this.detector.combed(source, width, height);
    } catch {
      /* a picture that cannot be read back */
    }
    if (combed) this.hits++;
    // a combed look is checked again soon; a clean one waits longer next time
    this.gap = combed ? FIRST_GAP : Math.min(MAX_GAP, this.gap * 1.5);
    return this.hits >= 2;
  }
}
