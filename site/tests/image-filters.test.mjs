import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";

import { packImage } from "../../shared/image-filters.js";

const modes = ["dither", "ordered", "atkinson", "nearest", "threshold"];
const gray = value => new Uint8ClampedArray(400 * 300 * 4).fill(value);

test("the default photo conversion matches the SDK on the same RGB pixels", () => {
  const rgba = Uint8ClampedArray.from({ length: 400 * 300 * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : (i * 43 + (i >> 4) * 19) & 255);
  assert.equal(crc32(packImage(rgba, "dither", 128)), 0xe805b716);
  assert.equal(crc32(packImage(rgba, "dither", 98, 0)), 0xb4237dd3);
  assert.equal(crc32(packImage(rgba, "threshold", 128, 0)), 0xb16fe306);
});

test("all four shades are stable in nonuniform order at neutral settings", () => {
  const rgba = gray(255);
  const bytes = Uint8Array.from({ length: 30000 }, (_, i) => i & 255);
  for (let i = 0; i < 120000; ++i) {
    const shade = (bytes[i >> 2] >> (6 - (i & 3) * 2)) & 3;
    rgba.fill([0, 170, 237, 255][shade], i * 4, i * 4 + 3);
  }
  for (const mode of modes) {
    if (mode !== "threshold") assert.deepEqual(packImage(rgba, mode, 128), bytes);
  }
});

test("nearest chooses the measured midpoints, with ties toward white", () => {
  const rgba = gray(255);
  [0, 84, 85, 203, 204, 245, 246, 255].forEach((value, i) => rgba.fill(value, i * 4, i * 4 + 3));
  assert.deepEqual([...packImage(rgba, "nearest", 128).slice(0, 2)], [0b00000101, 0b10101111]);
});

test("Bayer mixes only adjacent shades in proportion to their light", () => {
  for (const [value, low, count] of [[96, 0, 5], [204, 1, 7], [246, 2, 8]]) {
    const bytes = packImage(gray(value), "ordered", 128);
    const tile = [0, 100, 200, 300].flatMap(i => [6, 4, 2, 0].map(shift => (bytes[i] >> shift) & 3));
    assert(tile.every(shade => shade === low || shade === low + 1));
    assert.equal(tile.filter(shade => shade === low + 1).length, count);
  }
});

test("ordered and Atkinson patterns repeat cleanly across the scanline boundary", () => {
  const image = gray(207);
  for (const [mode, pattern] of [
    ["ordered", [0x99, 0x66, 0x99, 0x66]],
    ["atkinson", [0x69, 0x96, 0x96, 0x69]],
  ]) {
    const frame = packImage(image, mode, 128);
    assert.equal(frame.length, 30000);
    for (let y = 0; y < 300; ++y) {
      assert.equal(frame[y * 100], pattern[y % 4]);
      assert.equal(frame[y * 100 + 99], pattern[y % 4]);
    }
  }
});

test("contrast separates shadows and highlights without touching solid margins", () => {
  const rgba = gray(0);
  for (let y = 0; y < 300; ++y) {
    const start = 4 * 400 * y;
    rgba.fill(64, start + 4 * 80, start + 4 * 200);
    rgba.fill(192, start + 4 * 200, start + 4 * 320);
    rgba.fill(255, start + 4 * 320, start + 4 * 400);
  }
  for (const mode of modes) {
    const sharp = packImage(rgba, mode, 128, 100);
    const soft = packImage(rgba, mode, 100, -100);
    for (let y = 0; y < 300; ++y) {
      const start = y * 100;
      assert(sharp.subarray(start, start + 50).every(v => v === 0));
      assert(sharp.subarray(start + 50, start + 100).every(v => v === 255));
      assert(soft.subarray(start, start + 20).every(v => v === 0));
      assert(soft.subarray(start + 80, start + 100).every(v => v === 255));
    }
    assert.notDeepEqual(soft, sharp);
  }
});

test("invalid filter settings cannot silently produce an empty frame", () => {
  const rgba = gray(128);
  for (const args of [["unknown", 128], ["threshold", 0], ["ordered", 256],
    ["dither", NaN], ["dither", 128, -101], ["atkinson", 128, 101]]) {
    assert.throws(() => packImage(rgba, ...args), RangeError);
  }
});
