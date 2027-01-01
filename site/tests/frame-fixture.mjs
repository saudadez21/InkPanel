// Capture the canvas after the Configurator has applied the theme.
export function page(t) {
  const nodes = {};
  function el(id) {
    return nodes[id] ??= Object.assign(new EventTarget(), {
      setAttribute(key, value) { this[key] = value; },
    });
  }
  const document = globalThis.document, image = globalThis.Image;
  globalThis.document = { getElementById: el };
  t?.after(() => {
    if (document) globalThis.document = document;
    else delete globalThis.document;
    if (image) globalThis.Image = image;
    else delete globalThis.Image;
  });
  let rgba;
  el("panel-frame").getContext = () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: ({ data }) => { rgba = data; },
  });
  function frame() {
    const bytes = new Uint8Array(30000);
    const palette = [0, 170, 237, 255];
    // The page draws each display pixel as a block of 3 x 3.
    for (let i = 0; i < 120000; ++i) {
      const x = i % 400, y = (i - x) / 400;
      const at = (dx, dy) => ((y * 3 + dy) * 1200 + x * 3 + dx) * 4;
      const j = at(1, 1), value = rgba[j];
      if (rgba[at(0, 0)] !== value || rgba[at(2, 2)] !== value) throw new Error("Uneven block");
      const level = palette.indexOf(value);
      if (level === -1 || rgba[j + 1] !== value || rgba[j + 2] !== value || rgba[j + 3] !== 255) {
        throw new Error("Unexpected pixel level or opacity");
      }
      bytes[i >> 2] |= level << (6 - (i % 4) * 2);
    }
    return bytes;
  }
  return { el, frame };
}
