import { unpackFrame } from "../../../../shared/pixels.js";

const width = 400, height = 300;
// Each pixel of the display is drawn as a block, so that it stays sharp at any page size.
const scale = 3;

/** The screen of the device in the picture. */
export function mountFrame() {
  const screen = document.getElementById("panel-frame") as HTMLCanvasElement;
  screen.width = width * scale;
  screen.height = height * scale;
  const ctx = screen.getContext("2d")!;
  const pixels = ctx.createImageData(width * scale, height * scale);

  return {
    set(bytes: Uint8Array, dark = false) {
      unpackFrame(pixels, bytes, dark, scale);
      ctx.putImageData(pixels, 0, 0);
    },
    clear() {
      pixels.data.fill(255);
      ctx.putImageData(pixels, 0, 0);
    },
  };
}
