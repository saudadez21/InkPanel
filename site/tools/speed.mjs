// Measures the built site: what each page downloads, how soon it shows, and how smoothly
// Home scrolls. Run "npm run build" first, then "npm run speed". It opens a browser window,
// because a hidden one draws without the graphics card. Leave the window in front.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright-core";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".wasm": "application/wasm", ".woff2": "font/woff2", ".txt": "text/plain" };
const only = process.argv[2];

// Speeds are for one connection, latency is the time there and back.
const NETS = { "Fast 4G": [9e6, 170], "Slow 4G": [1.6e6, 560], "Home Wi-Fi": [50e6, 30] };

const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://localhost").pathname.slice("/InkPanel/".length) || "index.html";
  try {
    let body = await readFile(join(DIST, path));
    const type = TYPES[extname(path)] ?? "application/octet-stream";
    const headers = { "Content-Type": type, "Cache-Control": "max-age=600" };
    // GitHub Pages compresses text. Pictures and fonts are compressed already.
    if (/text|javascript|json|svg|wasm/.test(type)) { body = gzipSync(body); headers["Content-Encoding"] = "gzip"; }
    response.writeHead(200, { ...headers, "Content-Length": body.length }).end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const home = `http://127.0.0.1:${server.address().port}/InkPanel/`;

let browser;
for (const channel of ["chrome", "msedge"]) browser ??= await chromium.launch({ channel, headless: false }).catch(() => undefined);
if (!browser) throw Error("Install Chrome or Edge first.");

const DESK = { viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1.5 };
const PHONE = { viewport: { width: 390, height: 780 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };

/** Notes in the page: the largest paint, and when Home shows its live picture. */
function watch() {
  window.speed = { decodes: [], live: 0, paint: 0 };
  new PerformanceObserver(list => { for (const e of list.getEntries()) speed.paint = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
  const decode = ImageDecoder.prototype.decode;
  ImageDecoder.prototype.decode = async function (...args) {
    const start = performance.now(), result = await decode.apply(this, args);
    speed.decodes.push(performance.now() - start);
    return result;
  };
  const timer = setInterval(() => {
    if (document.querySelector("#film.ready")) { speed.live = performance.now(); clearInterval(timer); }
  }, 10);
}

async function visit(path, options, [bits, latency], cpu = 1) {
  const context = await browser.newContext(options), page = await context.newPage();
  await page.addInitScript(watch);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: bits / 8, uploadThroughput: bits / 8 });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  const files = [], names = new Map();
  cdp.on("Network.responseReceived", e => names.set(e.requestId, e.response.url.split("/").pop()));
  cdp.on("Network.loadingFinished", e => files.push([names.get(e.requestId), e.encodedDataLength]));
  const start = performance.now();
  await page.goto(home + path, { waitUntil: "load" });
  return { page, files, start, close: () => context.close() };
}

const mb = n => (n / 1e6).toFixed(2) + " MB", sec = n => (n / 1000).toFixed(1) + " s";
const at = (list, share) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))] ?? 0;

if (!only || only === "load") {
  console.log("\nPages on Fast 4G");
  for (const path of ["", "assembly.html", "configurator.html", "firmware.html", "location.html"]) {
    const { page, files, start, close } = await visit(path, DESK, NETS["Fast 4G"]);
    await page.waitForLoadState("networkidle", { timeout: 120000 });
    const big = files.toSorted((a, b) => b[1] - a[1]).slice(0, 3).map(([n, s]) => `${n} ${mb(s)}`).join(", ");
    console.log(`${(path || "Home").padEnd(18)} ${mb(files.reduce((a, f) => a + f[1], 0)).padStart(9)}  main picture ${sec(await page.evaluate(() => speed.paint))}, all ${sec(performance.now() - start)}. ${big}`);
    await close();
  }
  console.log("\nHome, until the live picture and until the whole film");
  for (const [who, options] of [["computer", DESK], ["phone", PHONE]]) for (const [name, net] of Object.entries(NETS)) {
    const { page, start, close } = await visit("", options, net);
    await page.waitForFunction(() => speed.live, null, { timeout: 180000 });
    await page.waitForLoadState("networkidle", { timeout: 400000 });
    const s = await page.evaluate(() => speed);
    console.log(`${who.padEnd(9)} ${name.padEnd(11)} main picture ${sec(s.paint)}, live ${sec(s.live)}, whole film ${sec(performance.now() - start)}`);
    await close();
  }
}

if (!only || only === "scroll") {
  console.log("\nHome, scrolled from top to bottom");
  // "Slow" is a processor four times slower than this one.
  for (const [who, options, cpu] of [["computer", DESK, 1], ["computer, slow", DESK, 4], ["phone, slow", PHONE, 4]]) for (const [pace, seconds] of [["reading", 24], ["quick", 6]]) {
    const { page, close } = await visit("", options, NETS["Home Wi-Fi"], cpu);
    await page.waitForLoadState("networkidle", { timeout: 120000 });
    await page.bringToFront();
    const gaps = await page.evaluate(seconds => new Promise(done => {
      const gaps = [], end = document.documentElement.scrollHeight - innerHeight, start = performance.now();
      let last = start;
      requestAnimationFrame(function step(now) {
        gaps.push(now - last);
        last = now;
        const t = (now - start) / 1000 / seconds;
        scrollTo(0, end * Math.min(1, t));
        t < 1 ? requestAnimationFrame(step) : done(gaps.slice(2));
      });
    }), seconds);
    const { decodes } = await page.evaluate(() => speed);
    const memory = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0);
    console.log(`${who.padEnd(15)} ${pace.padEnd(8)} ${(1000 / (gaps.reduce((a, b) => a + b) / gaps.length)).toFixed(0)} pictures a second, slowest 1% ${at(gaps, .99).toFixed(0)} ms, longest ${Math.max(...gaps).toFixed(0)} ms, over 50 ms ${gaps.filter(g => g > 50).length}. Decoding ${at(decodes, .5).toFixed(0)} ms, script memory ${mb(memory)}`);
    await close();
  }
}
await browser.close();
server.close();
