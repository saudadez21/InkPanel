import type { Film, Picture } from "./frames";

// Draws one frame of the film and lays live ink over the e-paper in it.

/** Parts of the width and the height that are left out at each edge of the picture. Compression
    smears the map of the paper into the last rows. */
export const TRIM = [.004, .012] as const;

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0., 1.); }`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D film, before, after, fine;
uniform vec2 view, scale, offset;
uniform float phase, brush;
uniform mat3 toInk;
out vec4 color;

vec3 linear(vec3 c) { return mix(c / 12.92, pow((c + .055) / 1.055, vec3(2.4)), step(.04045, c)); }
vec3 srgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1. / 2.4)) - .055, step(.0031308, c)); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

// Square pixels up close, a smooth average from afar.
float shade(sampler2D s, vec2 uv, vec2 dx, vec2 dy) {
  vec2 p = uv * vec2(400., 300.), w = max(abs(dx) + abs(dy), 1e-4) * vec2(400., 300.);
  vec2 q = floor(p) + .5 + clamp((fract(p) - .5) / min(w, 1.), -.5, .5) * step(w, vec2(1.));
  if (max(w.x, w.y) < 1.) {
    vec2 f = fract(p) - .5;
    q = floor(p) + .5 + sign(f) * max(abs(f) - .5 + w * .5, 0.) / w;
    return textureLod(s, q / vec2(400., 300.), 0.).r;
  }
  return textureGrad(s, uv, dx, dy).r;
}

// The old ink clears to paper, then the new ink settles in, each display pixel in its own time.
// A real full refresh also flashes black and white. That is left out: it is harsh at this size.
float ink(vec2 uv, vec2 dx, vec2 dy) {
  float b = shade(after, uv, dx, dy);
  if (phase >= 1.) return b;
  float a = shade(before, uv, dx, dy), t = phase * 1.16 - .16 * hash(floor(uv * vec2(400., 300.)));
  float v = mix(a, 1., .93 * smoothstep(0., .42, t));
  return mix(v, b, smoothstep(.4, 1., t));
}

// The film. A window can also show more than the picture. The room then goes on past its edges,
// softer and softer: by day as wall and floor, at night into the dark. Around a corner the blur
// turns from one edge to the other.
const vec2 EDGE = vec2(${TRIM});
vec3 at(vec2 uv) { return texture(film, clamp(uv, EDGE, 1. - EDGE) * vec2(1., 2. / 3.)).rgb; }
vec3 past(vec2 uv, vec2 near) {
  vec2 size = vec2(textureSize(film, 0)), away = (uv - near) * vec2(size.x * 1.5 / size.y, 1.);
  if (away == vec2(0.)) return at(near);
  vec2 along = min(abs(away.yx) * 1.5, .3) * vec2(1., away.x * away.y > 0. ? -1. : 1.);
  vec3 sum = vec3(0.);
  for (float i = -20.; i <= 20.; i++) sum += at(near + along * i / 20.);
  sum /= 41.;
  vec3 wall = mix(at(vec2(0., .03)), at(vec2(1., .03)), near.x);
  return mix(min(sum, wall), sum, exp(-14. * dot(away, away)));
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, view.y - gl_FragCoord.y) / view;
  vec2 uv = p * scale + offset;
  // The picture fills the top two thirds. The map of the paper sits below it at half size.
  vec2 near = clamp(uv, EDGE, 1. - EDGE);
  vec3 c = linear(past(uv, near));
  float paper = texture(film, vec2(near.x * .5, 2. / 3. + near.y / 3.)).r;
  vec3 q = toInk * vec3(uv, 1.);
  vec2 s = q.xy / q.z;
  vec2 dx = dFdx(s), dy = dFdy(s);
  // Far from the panel the map holds only noise from the dark floor.
  vec2 off = max(-s, s - 1.);
  paper = smoothstep(.03, .97, paper) * (1. - smoothstep(.1, .4, max(off.x, off.y)));
  if (paper > 0.) {
    float inside = step(-.03, min(s.x, s.y)) * step(max(s.x, s.y), 1.03);
    vec2 t = clamp(s, 0., 1.);
    float v = brush < 1. ? ink(t, dx, dy) : 0.;
    // The opening is brush and ink. It turns into display pixels as they become small enough.
    if (brush > 0.) v = mix(v, textureGrad(fine, t, dx, dy).r, brush);
    v = mix(.8, v, inside);
    c *= mix(1., mix(.03, 1., pow(v, 2.2)), paper);
  }
  color = vec4(srgb(c) + (hash(gl_FragCoord.xy) - .5) / 255., 1.);
}`;

/** Everything one drawing needs. */
export interface Shot {
  index: number;
  picture: Picture;
  /** The ink that is leaving, the ink that is coming, and how far along the change is. */
  before: HTMLCanvasElement;
  after: HTMLCanvasElement;
  phase: number;
  /** The part of the picture to show: left, top, width and height. */
  view: [number, number, number, number];
  /** The smooth painting for the opening, and how much of it to show. */
  fine: HTMLCanvasElement | null;
  brush: number;
}

function solve(quad: number[]) {
  // Homography from picture fractions to ink fractions, by Gaussian elimination.
  const rows: number[][] = [];
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], i) => {
    const x = quad[i * 2], y = quad[i * 2 + 1];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  });
  for (let i = 0; i < 8; i++) {
    let k = i;
    for (let r = i; r < 8; r++) if (Math.abs(rows[r][i]) > Math.abs(rows[k][i])) k = r;
    [rows[i], rows[k]] = [rows[k], rows[i]];
    for (let r = 0; r < 8; r++) {
      if (r === i) continue;
      const f = rows[r][i] / rows[i][i];
      for (let c = i; c < 9; c++) rows[r][c] -= f * rows[i][c];
    }
  }
  const m = rows.map((r, i) => r[8] / r[i]);
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], 1]; // column major
}

export function createScreen(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance" });
  if (!context) return null;
  const gl: WebGL2RenderingContext = context;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? "Shader");
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  const at = Object.fromEntries(["film", "before", "after", "view", "scale", "offset", "phase", "toInk", "fine", "brush"].map(n => [n, gl.getUniformLocation(program, n)]));
  ["film", "before", "after", "fine"].forEach((n, i) => gl.uniform1i(at[n], i));
  const wide = gl.getExtension("EXT_texture_filter_anisotropic");

  // One texture for full pictures and one for rough ones, filled again and again.
  const films = new Map<string, WebGLTexture>();
  function filmFor(picture: Picture) {
    const [width, height] = "displayWidth" in picture ? [picture.displayWidth, picture.displayHeight] : [picture.width, picture.height];
    const key = `${width}x${height}`;
    if (!films.has(key)) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v);
      films.set(key, t);
    }
    return films.get(key)!;
  }
  let shown: Picture | null = null, matrix: number[] = [], meta: Film | null = null;

  const inks = new Map<HTMLCanvasElement, WebGLTexture>();
  function sheet(source: HTMLCanvasElement) {
    if (!inks.has(source)) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v);
      if (wide) gl.texParameterf(gl.TEXTURE_2D, wide.TEXTURE_MAX_ANISOTROPY_EXT, 8);
      inks.set(source, t);
    }
    return inks.get(source)!;
  }

  return {
    use(film: Film) {
      meta = film;
      shown = null;
      for (const t of films.values()) gl.deleteTexture(t);
      films.clear();
    },
    draw({ index, picture, before, after, phase, view, fine, brush }: Shot) {
      if (!meta) return;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      const a = sheet(before), b = sheet(after), d = sheet(fine ?? after);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, filmFor(picture));
      if (shown !== picture) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, picture);
        shown = picture;
        matrix = solve(meta.track[index]);
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, a);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, b);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, d);
      const [x, y, across, down] = view;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(at.view, canvas.width, canvas.height);
      gl.uniform2f(at.scale, across, down);
      gl.uniform2f(at.offset, x, y);
      gl.uniform1f(at.phase, phase);
      gl.uniform1f(at.brush, fine ? brush : 0);
      gl.uniformMatrix3fv(at.toInk, false, matrix);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}
