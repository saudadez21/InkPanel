// Run the actual preview controller and WASM in Node, with Pillow providing the decoded PNG.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buffer, json } from "node:stream/consumers";
import { mountPreview } from "../../site/src/configure/preview/index.ts";
import { defaultConfig, renderWeather } from "../../site/src/panel/render.ts";
import { page } from "../../site/tests/frame-fixture.mjs";

globalThis.fetch = async url => {
  assert.equal(url.href, new URL("../../site/src/panel/inkpanel.wasm", import.meta.url).href);
  return new Response(await readFile(url));
};
const defaults = await defaultConfig();

if (process.argv[2] === "--defaults") {
  console.log(JSON.stringify(defaults));
} else if (process.argv[2] === "--weather") {
  const options = await json(process.stdin);
  const weather = Buffer.from(await renderWeather(options)).toString("base64");
  console.log(JSON.stringify({ weather }));
} else {
  const { el, frame } = page();
  const rgba = await buffer(process.stdin);
  globalThis.Image = class {
    async decode() { assert.equal(this.src, new URL("../../shared/alpine.png", import.meta.url).href); }
  };
  document.createElement = () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: rgba }) }),
  });
  const preview = mountPreview();
  const frames = {};
  async function capture(key, patch) {
    for (const dark of [false, true]) {
      await preview.update({ ...defaults.settings, ...patch, dark });
      assert.equal(el("preview-note").textContent, "");
      const name = key + (dark ? "-dark" : "-light");
      frames[name] = Buffer.from(frame()).toString("base64");
    }
  }

  await capture("alpine", { panel: "image" });
  await capture("weather", { panel: "weather" });
  const calendar = {
    panel: "calendar", calendarZone: "America/New_York",
    calendarEvents: [{ date: "2027-01-01", title: "New Year", yearly: true }],
  };
  await preview.update({ ...defaults.settings, ...calendar });
  el("today").value = "2026-12-21";
  await capture("calendar", calendar);
  await capture("calendar-month", { ...calendar, calendarEvents: [] });
  calendar.calendarEvents = [
    { title: "Winter break", date: "2026-12-25", yearly: false },
    { title: "Alex's birthday", date: "2008-12-13", yearly: true },
    { title: "Math exam", date: "2026-12-23", yearly: false },
    { title: "Last class", date: "2026-12-23", yearly: false },
    { title: "New Year's Eve", date: "2026-12-31", yearly: true },
    { title: "School starts", date: "2027-01-04", yearly: false },
  ];
  await capture("calendar-multi", calendar);
  calendar.mondayStart = true;
  await capture("calendar-monday", calendar);
  el("today").value = "2026-12-23";
  await capture("calendar-today", calendar);
  preview.dispose();
  console.log(JSON.stringify(frames));
}
