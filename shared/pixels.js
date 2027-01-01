// How bright the shades of the V2 panel look next to its white, as sRGB values.
export const SHADES = [0, 170, 237, 255];
export const FRAME_SIZE = 400 * 300 / 4;

/** @param {Uint8Array} bytes */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ((~crc) >>> 0).toString(16).padStart(8, "0");
}

/** Draw a packed frame. Scale repeats each source pixel into a square.
 * @param {{data: Uint8ClampedArray}} pixels
 * @param {Uint8Array} bytes
 */
export function unpackFrame(pixels, bytes, dark = false, scale = 1) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== FRAME_SIZE) {
    throw new RangeError("Expected a 400 x 300 four-shade frame.");
  }
  for (let i = 0; i < FRAME_SIZE * 4; ++i) {
    const level = (bytes[i >> 2] >> (6 - 2 * (i & 3))) & 3;
    // Swap indices before applying the asymmetric display palette.
    const color = SHADES[dark ? 3 - level : level];
    const x = i % 400, y = (i - x) / 400;
    for (let row = 0; row < scale; row++) {
      let j = ((y * scale + row) * 400 + x) * scale * 4;
      for (const end = j + scale * 4; j < end; j += 4) {
        pixels.data[j] = pixels.data[j + 1] = pixels.data[j + 2] = color;
        pixels.data[j + 3] = 255;
      }
    }
  }
}
