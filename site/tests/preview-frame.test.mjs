import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { page } from "./frame-fixture.mjs";
import { mountFrame } from "../src/configure/preview/frame.ts";
import { mountPreview } from "../src/configure/preview/index.ts";
import { renderCalendar, renderWeather } from "../src/panel/render.ts";
import { unpackFrame } from "../../shared/pixels.js";

function mount(t) {
  const ui = page(t);
  const preview = mountPreview();
  t.after(preview.dispose);
  return { ...ui, update: preview.update, reset: preview.reset };
}

test("panel inversion swaps shade indices before applying the display palette", () => {
  const pixels = { data: new Uint8ClampedArray(400 * 300 * 4) };
  const levels = new Uint8Array(30000).fill(0x1b);
  for (const [dark, colors] of [[false, [0, 170, 237, 255]], [true, [255, 237, 170, 0]]]) {
    unpackFrame(pixels, levels, dark);
    assert.deepEqual([...pixels.data.slice(0, 16)], colors.flatMap(v => [v, v, v, 255]));
  }
});

test("the preview preserves every bit in both themes", t => {
  const { el, frame } = page(t);
  const preview = mountFrame();
  const original = Uint8Array.from({ length: 30000 }, (_, i) => (i * 19) ^ (i >>> 4));
  const inverted = original.map(byte => ~byte);
  preview.set(original);
  assert.equal(el("panel-frame").width, 1200);
  assert.equal(el("panel-frame").height, 900);
  assert.deepEqual(frame(), original);
  preview.set(original, true);
  assert.deepEqual(frame(), inverted);
  preview.set(original);
  assert.deepEqual(frame(), original);
  assert.throws(() => preview.set(new Uint8Array(15000)), RangeError);
  assert.throws(() => preview.set(new Uint8Array(30001)), RangeError);
});

test("discarding a custom image clears its pixels even when an older landscape is decoding", async t => {
  const { update, el, frame } = mount(t);
  let resolve;
  globalThis.Image = class {
    decode() { return new Promise(done => { resolve = done; }); }
  };
  document.createElement = () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8Array(480000) }) }),
  });
  const first = update({ panel: "image", imageSource: "builtin" });
  const custom = { panel: "image", imageSource: "custom", dark: true };
  const photo = new Uint8Array(30000).fill(0xaa);
  await update(custom, photo);
  assert.deepEqual(frame(), photo.map(byte => ~byte));
  assert.equal(el("preview-date").hidden, true);
  assert.equal(el("forecast-source").hidden, true);
  await update(custom, null, "View saved image");
  resolve();
  await first;
  assert.equal(el("preview-note").textContent, "View saved image");
  assert.ok(frame().every(b => b === 255));
  await update({ panel: "image", imageSource: "builtin" }, photo);
  assert.ok(frame().every(b => b === 0));
  await update(null);
  assert.ok(frame().every(b => b === 255));
});

test("weather and calendar edits render locally with a private preview date", async t => {
  const { update, el, frame, reset } = mount(t);
  const get = t.mock.method(globalThis, "fetch", async url => {
    assert.match(String(url), /inkpanel\.wasm$/);
    return new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url)));
  });
  const weather = { panel: "weather", dark: true, clock12: true, calendarZone: "America/New_York" };
  await update(weather);
  assert.deepEqual(frame(), (await renderWeather(weather)).map(b => ~b));
  assert.equal(el("forecast-source").hidden, false);
  assert.equal(el("preview-date").hidden, true);

  const calendar = Object.freeze({ panel: "calendar", calendarZone: "America/New_York",
    calendarEvents: [{ date: "2028-02-29", title: "", yearly: true }] });
  await update(calendar);
  assert.equal(el("forecast-source").hidden, true);
  assert.equal(el("preview-date").hidden, false);
  assert.match(el("today").value, /^20\d\d-\d\d-\d\d$/);
  el("today").value = "2028-02-12";
  el("today").dispatchEvent(new Event("input"));
  await new Promise(resolve => setImmediate(resolve));
  const sunday = frame();
  assert.deepEqual(sunday, await renderCalendar({ ...calendar, today: "2028-02-12" }));
  const monday = { ...calendar, mondayStart: true };
  await update(monday);
  assert.notDeepEqual(frame(), sunday);
  assert.deepEqual(frame(), await renderCalendar({ ...monday, today: "2028-02-12" }));
  const withTitle = { ...monday, calendarEvents: [{ ...calendar.calendarEvents[0], title: "Leap day" }] };
  await update(withTitle);
  assert.equal(el("today").value, "2028-02-12");
  assert.deepEqual(frame(), await renderCalendar({ ...withTitle, today: "2028-02-12" }));
  function step(id) { el(id).dispatchEvent(new Event("click")); }
  step("day-previous");
  assert.equal(el("today").value, "2028-02-11");
  el("today").value = "2028-02-28";
  step("day-next");
  assert.equal(el("today").value, "2028-02-29");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frame(), await renderCalendar({ ...withTitle, today: "2028-02-29" }));
  step("day-next");
  assert.equal(el("today").value, "2028-03-01");
  el("today").value = "2028-12-31";
  step("day-next");
  assert.equal(el("today").value, "2029-01-01");
  for (const [limit, id] of [["2000-01-01", "day-previous"], ["2099-12-31", "day-next"]]) {
    el("today").value = limit;
    el("today").dispatchEvent(new Event("input"));
    assert.equal(el(id).disabled, true);
    step(id);
    assert.equal(el("today").value, limit);
  }
  step("today-reset");
  assert.match(el("today").value, /^20\d\d-\d\d-\d\d$/);
  assert.equal("today" in withTitle, false);
  reset();
  assert.equal(el("today").value, "");
  await update(weather);
  await update(calendar);
  assert.match(el("today").value, /^20\d\d-\d\d-\d\d$/);
  assert.deepEqual(frame(), await renderCalendar({ ...calendar, today: el("today").value }));
  assert.equal(get.mock.callCount(), 1);
});

test("changing city cancels an explicit live forecast and ignores late errors", t =>
  checkCancelledForecast(t, { name: "Paperhaven", latitude: 37.1235, longitude: -77.7654 }));

test("changing only longitude cancels the pending forecast", t =>
  checkCancelledForecast(t, { longitude: -77.7654 }));

async function checkCancelledForecast(t, patch) {
  const { update, el, frame } = mount(t);
  const city = { panel: "weather", name: "Ink Cove", latitude: 38.1234, longitude: -76.543 };
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const fetcher = t.mock.method(globalThis, "fetch", async url => {
    if (String(url).endsWith("inkpanel.wasm")) return new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url)));
    return pending;
  });
  await update(city);
  el("preview-live").dispatchEvent(new Event("click"));
  assert.equal(el("preview-live").disabled, true);
  const other = { ...city, ...patch };
  await update(other);
  assert.equal(el("preview-live").disabled, false);
  finish(new Response("", { status: 429 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el("preview-sample")["aria-pressed"], "true");
  assert.equal(el("preview-note").textContent, "");
  assert.deepEqual(frame(), await renderWeather(other));
  assert.equal(fetcher.mock.calls.filter(c => /^https:/.test(c.arguments[0])).length, 1);
}
