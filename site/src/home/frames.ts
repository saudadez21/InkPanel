// The film is one animated WebP, coarse steps first. Its frames are cut out as
// they download and kept compressed, so the page can decode any of them later.

/** What pack.py writes beside a film. All positions are fractions of the picture. */
export interface Film {
  size: [number, number];
  /** Screens of scrolling from the first frame to the last. */
  length: number;
  /** Scroll position of each frame. */
  stops: number[];
  /** Corners of the e-paper in each frame, clockwise from the top left. */
  track: number[][];
  /** Brightness behind the left and right ends of the header. */
  bar: [number, number][];
  /** Bytes before the first frame, then the number and size of each frame in the file. */
  head: number;
  pack: [number, number][];
}

/** A decoded frame. */
export type Picture = ImageBitmap | VideoFrame;

const RAW: ImageBitmapOptions = { colorSpaceConversion: "none", premultiplyAlpha: "none" };
let video = "ImageDecoder" in globalThis;

let helper: Worker | null = null, asked = 0;
const jobs = new Map<number, (picture?: ImageBitmap) => void>();
if (!video) try {
  helper = new Worker(new URL("./decoder.ts", import.meta.url), { type: "module" });
  helper.onmessage = ({ data: { id, picture } }) => { jobs.get(id)?.(picture); jobs.delete(id); };
  helper.onerror = () => { helper = null; for (const done of jobs.values()) done(); jobs.clear(); };
} catch { /* the page can decode as well */ }

async function bitmap(blob: Blob, options = RAW) {
  const picture = helper && await new Promise<ImageBitmap | undefined>(done => { jobs.set(++asked, done); helper!.postMessage({ id: asked, blob, options }); });
  return picture ?? createImageBitmap(blob, options);
}

/** Decode a frame. As video it takes a third of the memory and reaches the graphics card
    several times faster. Browsers that cannot do that get the same pixels as a bitmap. */
export async function unpack(blob: Blob, size?: [number, number]): Promise<Picture> {
  if (video && !size) {
    try {
      const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type, colorSpaceConversion: "none" });
      const { image } = await decoder.decode();
      decoder.close();
      if (image.format === "I420") return image;
      image.close();
    } catch { /* a bitmap works everywhere */ }
    video = false;
  }
  return bitmap(blob, size && { ...RAW, resizeWidth: size[0], resizeHeight: size[1], resizeQuality: "low" });
}

const word = (n: number) => [n, n >> 8, n >> 16, n >> 24].map(b => b & 255);
const text = (s: string) => [...s].map(c => c.charCodeAt(0));

/** Read the film as it arrives. Calls take(index, blob) with a still WebP for each frame. */
export async function stream(url: string, { head, pack }: Film, take: (index: number, blob: Blob) => void, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw Error(url);
  const reader = response.body.getReader();
  const parts: [number, number][] = [[-1, head], ...pack];
  let chunks: Uint8Array[] = [], have = 0, next = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) { chunks.push(value); have += value.length; }
    if (next < parts.length && have >= parts[next][1]) {
      const all = new Uint8Array(have);
      let at = 0;
      for (const c of chunks) { all.set(c, at); at += c.length; }
      at = 0;
      while (next < parts.length && have - at >= parts[next][1]) {
        const [index, size] = parts[next++];
        if (index >= 0) {
          const body = all.slice(at + 24, at + size); // past the ANMF header
          take(index, new Blob([new Uint8Array([...text("RIFF"), ...word(4 + body.length), ...text("WEBP")]), body], { type: "image/webp" }));
        }
        at += size;
      }
      chunks = at < have ? [all.slice(at)] : [];
      have -= at;
    }
    if (done) return;
  }
}
