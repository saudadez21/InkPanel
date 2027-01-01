import assert from "node:assert/strict";
import test from "node:test";

import { imageRect, packImage } from "../../shared/image-filters.js";

test("crop at 4:3 without stretching, clamp pan and center letterboxing", () => {
  assert.deepEqual(imageRect(1600, 900, "cover", 1, 500, -20), {
    x: 0, y: 0, w: 533, h: 300, dx: 66.5, dy: 0,
  });
  assert.deepEqual(imageRect(1600, 900, "contain", 1, 500, 500), {
    x: 0, y: 38, w: 400, h: 225, dx: 0, dy: 0,
  });
  assert.deepEqual(imageRect(300, 400, "cover", 2, -800, 24), {
    x: -400, y: -359, w: 800, h: 1067, dx: -200, dy: 24,
  });
});

test("the same black and white source survives thresholding or dithering bit for bit", () => {
  const rgba = new Uint8ClampedArray(400 * 300 * 4);
  const expected = new Uint8Array(30000);
  for (let i = 0; i < 120000; i++) {
    const white = ((i * 127 + 1) & 255) > 127;
    if (white) expected[i >> 2] |= 3 << (6 - (i & 3) * 2);
    rgba.fill(white ? 255 : 0, 4 * i, 4 * i + 3);
    rgba[4 * i + 3] = 255;
  }
  for (const level of [1, 128, 255]) {
    for (const mode of ["dither", "threshold", "atkinson", "ordered", "nearest"]) {
      assert.deepEqual(packImage(rgba, mode, level), expected);
    }
  }
  assert.throws(() => packImage(rgba.subarray(4), "dither", 128), /400 x 300/);
});

test("threshold text and diffuse midtones in photos", () => {
  const rgba = new Uint8ClampedArray(400 * 300 * 4).fill(128);
  assert(packImage(rgba, "threshold", 128).every(byte => byte === 255));
  assert(packImage(rgba, "threshold", 129).every(byte => byte === 0));
  // The eye adds up the light of the dots, not their sRGB values.
  const light = value => ((value / 255 + .055) / 1.055) ** 2.4;
  const shades = [0, light(170), light(237), 1];
  function average(level) {
    const bytes = packImage(rgba, "dither", level);
    let sum = 0;
    for (const b of bytes) {
      for (const shift of [0, 2, 4, 6]) sum += shades[(b >> shift) & 3];
    }
    return sum / 120000;
  }
  const gray = average(128);
  assert(Math.abs(gray - light(128)) < .002);
  assert(average(100) < gray);
  assert(average(156) > gray);
});
