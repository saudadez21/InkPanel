// Opens the built site in a real browser, under the same subpath as GitHub Pages.
// Run "npm run build" first, or use "npm test".
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const BASE = "/InkPanel/";
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".wasm": "application/wasm", ".woff2": "font/woff2" };

let server, browser, home;

before(async () => {
  server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const file = normalize(path.slice(BASE.length)) || ".";
    try {
      if (!path.startsWith(BASE) || file.startsWith("..")) throw Error("Outside the site");
      const body = await readFile(join(DIST, path.endsWith("/") ? join(file, "index.html") : file));
      response.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "text/html" }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  home = `http://127.0.0.1:${server.address().port}${BASE}`;
  for (const channel of ["chrome", "msedge"]) {
    browser = await chromium.launch({ channel }).catch(() => null);
    if (browser) return;
  }
  throw Error("Install Chrome or Edge to run this test.");
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** The address of the site while the tests run. */
export const site = () => home;

/** Open a page and collect everything that goes wrong on the way. "first" runs in the page before its scripts. */
export async function open(path = "", options = {}, first) {
  const page = await browser.newPage(options);
  if (first) await page.addInitScript(first);
  const problems = [];
  page.on("pageerror", error => problems.push(String(error)));
  page.on("response", response => { if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`); });
  page.on("console", message => { if (message.type() === "error") problems.push(message.text()); });
  await page.goto(String(new URL(path, home)));
  return { page, problems };
}

export const sideways = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
