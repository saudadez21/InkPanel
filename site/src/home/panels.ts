import alpine from "../../../shared/alpine.png?url";
import alpineFine from "../assets/home/screens/alpine-fine.webp?url";
import calendarStill from "../assets/home/screens/calendar.png?url";
import weatherStill from "../assets/home/screens/weather.png?url";
import { SHADES, unpackFrame } from "../../../shared/pixels.js";
import { renderCalendar } from "../panel/render.ts";
import { site } from "../site";

// What the screen shows: 400 x 300 pictures in the four shades of the display.
const W = 400, H = 300;

function sheet(scale = 1) {
  const c = document.createElement("canvas");
  c.width = W * scale;
  c.height = H * scale;
  return c;
}

function brush(c: HTMLCanvasElement, options?: CanvasRenderingContext2DSettings) {
  const ctx = c.getContext("2d", options);
  if (!ctx) throw Error("No canvas");
  return ctx;
}

async function picture(url: string) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = sheet();
  brush(c).drawImage(img, 0, 0);
  return c;
}

/** Today, drawn by the firmware's own calendar code compiled to WebAssembly. */
async function calendar() {
  const now = new Date(), two = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const calendarEvents = [{ title: "New Year", date: `${now.getFullYear() + 1}-01-01`, yearly: true }];
  const packed = await renderCalendar({ today, calendarEvents, mondayStart: false });
  const c = sheet(), ctx = brush(c), out = ctx.createImageData(W, H);
  unpackFrame(out, packed);
  ctx.putImageData(out, 0, 0);
  return c;
}

/** How the title is set: one for each film, and a smaller one for very narrow windows. */
export type Title = "wide" | "tall" | "slim";
// Left edge, base line, size of the name and size of the line below it.
const TITLES: Record<Title, [number, number, number, number]> = { wide: [173, 246, 42, 12], tall: [247, 249, 27, 8.3], slim: [258, 247, 20, 6.2] };

/** The words of the title on white, at any size. */
function words(title: Title, scale: number) {
  const c = sheet(scale);
  const w = brush(c, { willReadFrequently: scale === 1 });
  w.fillStyle = "#fff";
  w.fillRect(0, 0, c.width, c.height);
  w.scale(scale, scale);
  w.fillStyle = "#000";
  const [x, y, size, small] = TITLES[title], tall = title !== "wide";
  w.font = `500 ${size}px Newsreader, Georgia, serif`;
  w.letterSpacing = `${-size * .02}px`;
  w.fillText(site.name, x, y);
  w.font = `500 ${small}px "DM Sans", sans-serif`;
  w.letterSpacing = tall ? "-.2px" : "0px";
  w.fillText(site.tagline, x + (tall ? 1 : 2), y + { wide: 21, tall: 16, slim: 12 }[title]);
  return c;
}

/** The title, set on the lake in the painting and brought down to the same four shades. */
function titled(art: HTMLCanvasElement, title: Title) {
  const c = sheet(), ctx = brush(c, { willReadFrequently: true });
  ctx.drawImage(art, 0, 0);
  const a = ctx.getImageData(0, 0, W, H), b = brush(words(title, 1)).getImageData(0, 0, W, H).data;
  for (let i = 0; i < b.length; i += 4) {
    if (b[i] > 235) continue;
    const v = SHADES.reduce((p, q) => Math.abs(q - b[i]) < Math.abs(p - b[i]) ? q : p);
    a.data[i] = a.data[i + 1] = a.data[i + 2] = Math.min(v, a.data[i]);
  }
  ctx.putImageData(a, 0, 0);
  return c;
}

/** The same picture as brush and ink, for the opening where one display pixel would be too large. */
function fine(img: HTMLImageElement, title: Title) {
  const c = words(title, 6), ctx = brush(c);
  ctx.globalCompositeOperation = "multiply";
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

export type Panels = Awaited<ReturnType<typeof loadPanels>>;

export async function loadPanels() {
  await Promise.all([document.fonts.load("500 44px Newsreader"), document.fonts.load('500 13px "DM Sans"')]).catch(() => {});
  const original = new Image();
  original.src = alpineFine;
  const [weather, today, painting, smooth] = await Promise.all([
    picture(weatherStill),
    calendar().catch(() => picture(calendarStill)),
    picture(alpine), original.decode().then(() => true, () => false)]);
  const titles: Partial<Record<Title, { ink: HTMLCanvasElement; fine: HTMLCanvasElement | null }>> = {};
  return {
    weather, calendar: today, painting,
    /** The painting with the title, in display pixels and as brush and ink. */
    title: (name: Title) => titles[name] ??= { ink: titled(painting, name), fine: smooth ? fine(original, name) : null },
  };
}
