import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { crc32 } from "node:zlib";
import { manual } from "./runtime-fixture.mjs";

test("the editor gets a fresh copy of the public firmware defaults", async t => {
  const load = t.mock.method(globalThis, "fetch", async () =>
    new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url))));
  const { defaultConfig, renderWeather } = await import("../src/panel/render.ts?defaults");
  const first = await defaultConfig();
  assert.deepEqual(first, {
    panel: "image", images: ["empty", "empty", "empty", "empty"],
    settings: {
      ssid: "", open: false, lanSetup: false, deviceName: "inkpanel",
      name: "New York", latitude: 40.7128, longitude: -74.006, timezone: "America/New_York",
      interval: 60, screenInterval: 0, dark: false, rotate180: false,
      dateStyle: 0, clock12: false, fahrenheit: false, imageSource: "builtin", imageSlot: 1,
      calendarZone: "America/New_York", calendarEvents: [], mondayStart: false,
      schedule: manual,
    },
  });
  first.panel = "weather";
  first.settings.name = "Mistford";
  const reset = await defaultConfig();
  assert.equal(reset.panel, "image");
  assert.equal(reset.settings.name, "New York");
  assert.equal(crc32(await renderWeather()), 0xf1491569);
  assert.equal(load.mock.callCount(), 1);
});

test("the grayscale calendar renders independently of weather preferences", async t => {
  const load = t.mock.method(globalThis, "fetch", async () =>
    new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url))));
  const { renderCalendar } = await import("../src/panel/render.ts?calendar");
  const draft = { today: "2026-12-21", calendarEvents: [{ date: "2027-01-01", title: "New Year", yearly: true }] };
  const sample = await renderCalendar();
  assert.deepEqual(await renderCalendar(draft), sample);
  assert.deepEqual(await renderCalendar({ ...draft, fahrenheit: true, dateStyle: 2 }), sample);
  assert.notDeepEqual(await renderCalendar({ ...draft, today: "2026-12-22" }), sample);
  assert.notDeepEqual(await renderCalendar({ ...draft, mondayStart: true }), sample);
  assert.equal(load.mock.callCount(), 1);
});

test("the browser shares a lazy renderer and keeps each packed frame independent", async t => {
  const load = t.mock.method(globalThis, "fetch", async url => {
    assert.match(String(url), /inkpanel\.wasm$/);
    return new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url)));
  });
  const { renderCalendar, renderWeather } = await import("../src/panel/render.ts");
  assert.equal(load.mock.callCount(), 0);
  const previews = await Promise.all([renderWeather(), renderCalendar()]);
  assert.equal(load.mock.callCount(), 1);
  for (const pixels of previews) {
    assert.ok(pixels instanceof Uint8Array);
    assert.equal(pixels.length, 30000);
  }
  // The same weather and calendar samples as the hardware demo.
  assert.deepEqual(previews.map(pixels => crc32(pixels)), [0xf1491569, 0x333f6a30]);
  previews[0].fill(0);
  assert.equal(crc32(await renderWeather()), 0xf1491569);
  for (const invalid of [{ dateStyle: -1 }, { dateStyle: 3 }, { clock12: 1 }, { fahrenheit: "C" }]) {
    await assert.rejects(renderWeather(invalid), RangeError);
  }
});

test("a missing renderer rejects the request so the site can keep the static sample", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const { renderCalendar } = await import("../src/panel/render.ts?missing");
  await assert.rejects(renderCalendar(), /unavailable/);
});
