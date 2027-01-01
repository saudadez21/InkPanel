// A pretend InkPanel for the device settings page. It answers like the web server in
// the firmware, and draws the screen with the firmware's own code. "npm run setup" starts
// one on the home network, one with its setup hotspot and one as new, for people to try.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import { crc32, FRAME_SIZE } from "../../shared/pixels.js";
import { packImage } from "../../shared/image-filters.js";

const file = path => readFile(new URL(`../../${path}`, import.meta.url));
const usual = globalThis.fetch;
globalThis.fetch = async (url, options) => String(url).endsWith("inkpanel.wasm") && String(url).startsWith("file:")
  ? new Response(await file("site/src/panel/inkpanel.wasm")) : usual(url, options);
const { renderCalendar, renderWeather } = await import("../src/panel/render.ts");

/** The page as the firmware serves it, with the image tools that its build puts in. */
export async function setupPage() {
  // Mirror firmware/components/web/embed.cmake without requiring ESP-IDF to run the simulator.
  const [page, pixels, filters] = await Promise.all([
    "firmware/components/web/index.html", "shared/pixels.js", "shared/image-filters.js",
  ].map(async path => String(await file(path)).replaceAll("\r\n", "\n")));
  const tools = [pixels, filters.replace('import { FRAME_SIZE, SHADES } from "./pixels.js";', "")]
    .join("\n").replaceAll("export ", "");
  return page.replace("/* INKPANEL_IMAGE_TOOLS */", () => tools);
}

/** Pixels of the 400 x 300 landscape, which is a small grey or palette PNG. */
async function landscape() {
  const png = await file("shared/alpine.png");
  const data = [], palette = [];
  let depth, type;
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at), name = png.toString("latin1", at + 4, at + 8), body = png.subarray(at + 8, at + 8 + size);
    if (name === "IHDR") [depth, type] = body.subarray(8);
    if (name === "PLTE") for (let i = 0; i < size; i += 3) palette.push(body[i]);
    if (name === "IDAT") data.push(body);
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(data)), step = { 0: 1, 2: 3, 3: 1, 6: 4 }[type];
  const width = Math.ceil(400 * step * depth / 8), back = Math.max(1, step * depth / 8);
  const rgba = new Uint8ClampedArray(400 * 300 * 4).fill(255);
  let above = new Uint8Array(width);
  for (let y = 0; y < 300; y++) {
    const filter = raw[y * (width + 1)], row = raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1));
    for (let i = 0; i < width; i++) {
      const a = i < back ? 0 : row[i - back], b = above[i], c = i < back ? 0 : above[i - back], p = a + b - c;
      const [pa, pb, pc] = [a, b, c].map(v => Math.abs(p - v));
      row[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
    }
    for (let x = 0; x < 400; x++) {
      const value = depth === 8 ? row[x * step] : row[x * depth >> 3] >> (8 - depth - x * depth % 8) & (1 << depth) - 1;
      rgba.fill(type === 3 ? palette[value] : value * 255 / ((1 << depth) - 1), (y * 400 + x) * 4, (y * 400 + x) * 4 + 3);
    }
    above = row;
  }
  return packImage(rgba, "nearest", 128);
}

/** Slanted bands, so that a saved picture is easy to tell from the landscape. */
const bands = Uint8Array.from({ length: FRAME_SIZE }, (_, i) => [0xff, 0xaa, 0x55, 0x00][(i % 100 + Math.floor(i / 100)) / 25 & 3]);

const start = {
  panel: "weather", ssid: "Home", open: false, name: "New York", latitude: 40.7128, longitude: -74.006,
  timezone: "America/New_York", interval: 60, screenInterval: 0, dateStyle: 0, fahrenheit: true, clock12: false,
  dark: false, rotate180: false, calendarZone: "America/New_York", mondayStart: false, calendarEvents: [],
  imageSource: "builtin", imageSlot: 1,
  schedule: { mode: "manual", zone: "America/New_York", entries: [], rotation: [], interval: 30, quietStart: "", quietEnd: "" },
};

/** A device that was never set up. */
export const asNew = { lan: false, pictures: [], settings: { panel: "image", ssid: "", fahrenheit: false } };

/** Start one. "website" replaces the address of the website in the page. */
export async function pretend({ lan = true, settings = {}, pictures: stored = [bands], website, port = 0, host = "127.0.0.1", nearby = ["Home", "Caf\u00e9 2.4"] } = {}) {
  let page = await setupPage();
  if (website) page = page.replace("https://saudadez21.github.io/InkPanel/", website);
  const builtin = await landscape(), pictures = Array.from({ length: 4 }, (_, i) => stored[i] ?? null), id = "00001a2b", saves = [];
  let saved = { ...start, ...settings }, revision = 1, job = 1, ready = 0;
  // The same job as "network.scan" over USB. The names only appear once it is done.
  const networks = () => Date.now() < ready ? { job, stage: "scanning", error: null }
    : nearby ? { job, stage: "done", error: null, ssids: nearby } : { job, stage: "failed", error: "wifi" };

  // Like the firmware, show a sample date until a network has set the clock.
  const today = zone => saved.ssid ? new Date().toLocaleDateString("en-CA", { timeZone: zone }) : "2026-12-21";
  const draw = async patch => {
    const now = { ...saved, ...patch };
    const frame = now.panel === "weather" ? await renderWeather(now)
      : now.panel === "calendar" ? await renderCalendar({ ...now, today: today(now.calendarZone) })
      : now.imageSource === "builtin" ? builtin : pictures[now.imageSlot - 1];
    return Buffer.from(now.dark ? frame.map(value => ~value) : frame);
  };
  const server = createServer(async (request, response) => {
    const answer = (status, body, headers = {}) => {
      const raw = Buffer.isBuffer(body);
      response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": raw ? "application/octet-stream" : "application/json", ...headers });
      response.end(raw ? body : JSON.stringify(body));
    };
    const { origin, "x-inkpanel-setup": session, "x-inkpanel-revision": base } = request.headers;
    if (origin && origin !== `http://${request.headers.host}`) return answer(403, { error: "Check the device address." });
    if (request.url === "/") {
      // The same policy as in web.c.
      return response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      }).end(page);
    }
    if (request.url === "/api/config") {
      const { ssid, open, ...rest } = saved;
      return answer(200, { ...rest, ...!lan && { ssid, open }, images: pictures.map(p => p ? "ready" : "empty"), revision, version: "simulated", lanActive: lan }, { "X-InkPanel-Setup": id });
    }
    if (request.url === "/api/networks" && lan) return answer(404, { error: "Not found" });
    if (request.url === "/api/networks" && request.method === "GET") return answer(200, networks());
    if (request.method !== "POST") return answer(404, { error: "Not found" });
    if (session !== id) return answer(403, { error: "Setup closed." });
    const parts = [];
    for await (const part of request) parts.push(part);
    let body = Buffer.concat(parts), pixels;
    if (base !== String(revision)) return answer(409, { error: "Settings changed." });
    if (request.url === "/api/image") {
      if (crc32(body) !== request.headers["x-inkpanel-crc32"]) return answer(400, { error: "Photo transfer incomplete." });
      pixels = new Uint8Array(body.subarray(-FRAME_SIZE));
      body = body.subarray(0, -FRAME_SIZE);
    }
    const patch = JSON.parse(body);
    if (request.url === "/api/networks") {
      if (Date.now() >= ready) {
        job++;
        ready = Date.now() + 500;
      }
      return answer(200, networks());
    }
    if (request.url === "/api/preview") {
      try { return answer(200, await draw(patch), { "X-InkPanel-Sample": patch.panel === "weather" || patch.panel === "calendar" && !saved.ssid ? "1" : "0" }); }
      catch { return answer(400, { error: "Check the network, location and display settings." }); }
    }
    if (request.url === "/api/save" || pixels) {
      if (pixels) pictures[patch.imageSlot - 1] = pixels;
      // Passwords are never kept, not even for a test to read.
      const { password, apPassword, ...known } = patch;
      saves.push(known);
      saved = { ...saved, ...known };
      revision++;
    }
    answer(200, { ok: true });
  });
  await new Promise((done, fail) => server.on("error", fail).listen(port, host, done));
  return { address: `http://127.0.0.1:${server.address().port}`, saves, get saved() { return saved; }, set nearby(names) { nearby = names; }, close: () => server.close() };
}

export function phoneAddress(requested, interfaces = networkInterfaces()) {
  const addresses = Object.values(interfaces).flat()
    .filter(at => at.family === "IPv4" && !at.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(at.address))
    .map(at => at.address);
  if (!addresses.length) throw Error("Join a private network before using --host.");
  if (!requested) return addresses[0];
  if (addresses.includes(requested)) return requested;
  throw Error("Use --host with a private IPv4 address assigned to this computer.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flag = process.argv.indexOf("--host");
  const visible = flag !== -1;
  const home = visible ? phoneAddress(process.argv[flag + 1]) : "127.0.0.1";
  const host = visible ? "0.0.0.0" : home;
  const website = `http://${visible ? home : "localhost"}:4321/InkPanel/`;
  await pretend({ website, port: 4322, host });
  await pretend({ website, port: 4323, host, lan: false });
  await pretend({ website, port: 4324, host, ...asNew });
  console.log(`On the home network: http://${home}:4322\nSetup hotspot:       http://${home}:4323\nHotspot, as new:     http://${home}:4324\n"Find a city" opens ${website}, so run "npm run dev${visible ? " -- --host" : ""}" too.`);
}
