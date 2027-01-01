import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectDevice, loadFirmware } from "../src/firmware/package.ts";
import { connect } from "../src/firmware/serial.ts";
import { board } from "./board.mjs";
import { open, sideways } from "./browser.mjs";

const folder = new URL("../dist/firmware/", import.meta.url);
// The firmware is not kept in this repository. "npm run firmware" puts it in place.
const missing = !existsSync(fileURLToPath(new URL("manifest.json", folder))) && "Run npm run firmware first";
const hasSerial = page => page.evaluate(() => "serial" in navigator);

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
  test(`${name}: the page loads the firmware and offers to connect`, { skip: missing }, async () => {
    const { page, problems } = await open("firmware.html", { viewport });
    assert.ok(await hasSerial(page));
    await page.waitForSelector("#connect:enabled");
    const { version } = JSON.parse(readFileSync(new URL("manifest.json", folder)));
    assert.equal(await page.textContent("#latest"), "v" + version);
    const link = page.locator("#download");
    assert.equal(await link.getAttribute("download"), `InkPanel-v${version}-USB.zip`);
    const zip = await page.request.get(await link.evaluate(a => a.href));
    assert.ok((await zip.body()).equals(readFileSync(new URL("InkPanel-USB.zip", folder))));
    assert.equal(await sideways(page), false);
    assert.deepEqual(problems, []);
    await page.close();
  });
}

test("closing the port list leaves the page ready to try again", { skip: missing }, async () => {
  const { page, problems } = await open("firmware.html");
  await page.waitForSelector("#connect:enabled");
  await page.evaluate(() => { navigator.serial.requestPort = async () => { throw new DOMException("", "NotFoundError"); }; });
  await page.click("#connect");
  assert.equal(await page.textContent("#notice"), "No port selected.");
  assert.equal(await page.isVisible("#connect"), true);
  assert.equal(await page.isVisible("#write"), false);
  assert.deepEqual(problems, []);
  await page.close();
});

test("a browser without Web Serial gets other ways to install, and no USB code", async () => {
  const { page, problems } = await open("firmware.html", {}, () => { delete Navigator.prototype.serial; });
  assert.equal(await hasSerial(page), false);
  await page.waitForSelector("#connect", { state: "hidden" });
  assert.match(await page.textContent("#text"), /browser that supports serial ports, such as Chrome/);
  assert.equal(await page.isVisible("#download"), true);
  const loaded = await page.evaluate(() => performance.getEntriesByType("resource").map(entry => entry.name));
  assert.deepEqual(loaded.filter(name => /installer|manifest/.test(name)), []);
  assert.deepEqual(problems, []);
  await page.close();
});

test("the firmware on the site installs and updates a simulated board", { skip: missing }, async t => {
  t.mock.method(globalThis, "fetch", async url => new Response(readFileSync(url)));
  const firmware = await loadFirmware(folder);
  const { memory, writes, checks, port } = board(t);
  memory.fill(0x5a, 0x9000, 0x10000);
  memory.fill(0x96, 0x380000);
  for (const mode of ["install", "update"]) {
    const session = await connect(port);
    writes.length = checks.length = 0;
    await session.write(firmware, mode);
    const { manifest, images } = firmware;
    assert.deepEqual(writes, manifest[mode].write.map(key => [manifest.images[key].offset, images[key].length]));
    assert.deepEqual(checks, writes);
    for (const [key, data] of Object.entries(images)) {
      const { offset } = manifest.images[key];
      assert.ok(memory.subarray(offset, offset + data.length).equals(data), key);
    }
    const current = await inspectDevice(firmware, session.read);
    assert.ok(current.canUpdate);
    assert.equal(current.version, manifest.version);
    assert.ok(memory.subarray(0x9000, 0x10000).every(b => b === 0x5a));
    assert.ok(memory.subarray(0x380000).every(b => b === 0x96));
    await session.close();
  }
});
