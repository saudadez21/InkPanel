import { FRAME_SIZE, SHADES } from "./pixels.js";

const WIDTH = 400, HEIGHT = 300;
const BAYER = [
   0,  8,  2, 10,
  12,  4, 14,  6,
   3, 11,  1,  9,
  15,  7, 13,  5,
];
// Share of the light that an sRGB value gives. The dots of a pattern mix as light.
const LIGHT = Array.from({ length: 256 }, (_, i) => i > 10 ? ((i / 255 + 0.055) / 1.055) ** 2.4 : i / 255 / 12.92);
const TONES = SHADES.map(shade => LIGHT[shade]);

/** Center a uniform scaling, confining a pan to the cropped area.
 * @param {number} width
 * @param {number} height
 * @param {string} fit
 * @param {number} zoom
 * @param {number} x
 * @param {number} y
 */
export function imageRect(width, height, fit, zoom, x, y) {
  const scale = (fit === "contain" ? Math.min : Math.max)(WIDTH / width, HEIGHT / height) * zoom;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const bound = (offset, excess) => excess <= 0 ? 0 : Math.max(-excess / 2, Math.min(excess / 2, offset));
  const dx = bound(x, w - WIDTH);
  const dy = bound(y, h - HEIGHT);
  return { x: Math.round((WIDTH - w) / 2 + dx), y: Math.round((HEIGHT - h) / 2 + dy), w, h, dx, dy };
}

// Quantize inside the surrounding shade interval. An ordered threshold is
// a fraction of that interval, and the midpoint picks the nearest shade.
function quantize(value, scale, threshold = 0.5) {
  const lo = value < scale[1] ? 0 : value < scale[2] ? 1 : 2;
  const cutoff = scale[lo] + threshold * (scale[lo + 1] - scale[lo]);
  return value >= cutoff ? lo + 1 : lo;
}

/** Opaque sRGB on white paper, four 2-bit pixels per byte, leftmost pair first.
 * @param {Uint8ClampedArray} rgba
 * @param {string} mode
 * @param {number} level
 */
export function packImage(rgba, mode, level, contrast = 0) {
  if (rgba.length !== WIDTH * HEIGHT * 4) throw new RangeError("Expected 400 x 300 RGBA.");
  if (!["threshold", "nearest", "dither", "ordered", "atkinson"].includes(mode)) throw new RangeError("Invalid conversion.");
  if (!Number.isFinite(level) || level < 1 || level > 255 ||
      !Number.isFinite(contrast) || contrast < -100 || contrast > 100) throw new RangeError("Invalid tone.");
  const bytes = new Uint8Array(FRAME_SIZE);
  const gain = 2 ** (contrast / 50);
  // Guard cells stop diffusion at each edge. Atkinson reaches two pixels ahead and two rows down.
  let row = new Float64Array(WIDTH + 3), next = new Float64Array(WIDTH + 3), later = new Float64Array(WIDTH + 3);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const i = y * WIDTH + x;
      let luma = (299 * rgba[4*i] + 587 * rgba[4*i + 1] + 114 * rgba[4*i + 2]) / 1000;
      // Keep pure black and white intact, including the margins of a fitted document.
      if (contrast && luma > 0 && luma < 255) {
        luma = Math.max(0, Math.min(255, 127.5 + (luma - 127.5) * gain));
      }
      let shade;
      if (mode === "threshold") {
        shade = luma >= level ? 3 : 0;
      } else if (luma === 0 || luma === 255) {
        // Keep solid margins clean even when a neighboring pixel diffuses into them.
        shade = luma ? 3 : 0;
      } else {
        const tone = luma + (level - 128) * Math.min(luma, 255 - luma) / 128;
        const value = LIGHT[Math.round(tone)] + row[x + 1];
        if (mode === "nearest") {
          shade = quantize(tone, SHADES);
        } else if (mode === "ordered") {
          shade = quantize(value, TONES, (BAYER[(y % 4) * 4 + x % 4] + 0.5) / 16);
        } else {
          shade = quantize(value, TONES);
          const error = value - TONES[shade];
          if (mode === "atkinson") {
            // Share six eighths of the error, leaving more solid highlights and shadows.
            const part = error / 8;
            row[x + 2] += part;
            row[x + 3] += part;
            next[x] += part;
            next[x + 1] += part;
            next[x + 2] += part;
            later[x + 1] += part;
          } else { // Floyd-Steinberg
            row[x + 2] += 7 * error / 16;
            next[x] += 3 * error / 16;
            next[x + 1] += 5 * error / 16;
            next[x + 2] += error / 16;
          }
        }
      }
      bytes[i >> 2] |= shade << (6 - 2 * (i & 3));
    }
    [row, next, later] = [next, later, row];
    later.fill(0);
  }
  return bytes;
}
