import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { crc32 } from "node:zlib";
import { forecastURL, renderCalendar, renderWeather } from "../src/panel/render.ts";
import { forecasts } from "../src/configure/preview/weather.ts";
import { mountPreview } from "../src/configure/preview/index.ts";
import { page } from "./frame-fixture.mjs";

globalThis.fetch = async (url, options) => {
  assert.match(String(url), /inkpanel\.wasm$/);
  return new Response(await readFile(new URL("../src/panel/inkpanel.wasm", import.meta.url)));
};

// Only the five displayed hours have readings.
const received = Date.parse("2024-06-01T09:00:00-04:00") / 1000;
const hours = values => [null, ...values.flatMap(value => [value, null, null])];
const forecast = {
  utc_offset_seconds: -4 * 3600,
  current_units: { temperature_2m: "\u00b0C" },
  current: { time: received, temperature_2m: 18.5, weather_code: 2, is_day: 1 },
  hourly_units: { temperature_2m: "\u00b0C", precipitation_probability: "%" },
  hourly: {
    time: Array.from({ length: 16 }, (_, i) => received + i * 3600),
    temperature_2m: hours([20, 24, 21, 19, 16]),
    weather_code: hours([0, 2, 61, 3, 0]),
    precipitation_probability: hours([0, 10, 65, 20, 0]),
    is_day: hours([1, 1, 1, 1, 0]),
  },
  daily: {
    time: [received - 9 * 3600],
    temperature_2m_max: [24],
    temperature_2m_min: [12],
  },
};
const json = JSON.stringify(forecast);
const live = JSON.stringify({ ...forecast, current: { ...forecast.current, temperature_2m: 18 } });

test("live weather is opt-in, coalesces pending requests, and expires after 15 minutes", async t => {
  await renderWeather();
  const get = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.cache, "no-store");
    assert.equal(options.credentials, "omit");
    assert.ok(!url.includes("Test"));
    return new Response(json);
  });
  let now = received * 1000 + 517;
  t.mock.method(Date, "now", () => now);
  const source = forecasts();
  const place = { name: "Test", latitude: 38.12, longitude: -76, timezone: "America/New_York" };
  assert.equal(get.mock.callCount(), 0);
  const first = source.get(place);
  assert.equal(first, source.get({ ...place, fahrenheit: true }));
  const data = await first;
  now += 899999;
  assert.equal(await source.get({ ...place, name: "Home" }), data);
  assert.equal(get.mock.callCount(), 1);
  now++;
  const refreshed = await source.get(place);
  assert.notEqual(refreshed, data);
  now -= 1000;
  assert.notEqual(await source.get(place), refreshed);
  await source.get({ ...place, longitude: -75.99 });
  await source.get({ ...place, timezone: "UTC" });
  assert.equal(get.mock.callCount(), 5);
});

test("local edits preserve the Live time and expired previews return to Sample", async t => {
  await renderWeather();
  const { el, frame } = page(t);
  const preview = mountPreview();
  t.after(preview.dispose);
  let now = received * 1000;
  t.mock.method(Date, "now", () => now);
  let expiry;
  t.mock.method(globalThis, "setTimeout", (run, delay) => { expiry = { run, delay }; });
  const replies = [new Response(live), new Response("", { status: 429 }), new Response(live)];
  const get = t.mock.method(globalThis, "fetch", async () => replies.shift());
  async function load() {
    el("preview-live").dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
  }
  const city = { panel: "weather", name: "Ink Cove" };
  const edited = { ...city, fahrenheit: true };
  const credit = el("weather-credit");
  await preview.update(city);
  assert.equal(credit.hidden, true);
  await load();
  assert.equal(credit.hidden, false);
  now += 899999;
  await preview.update(edited);
  assert.deepEqual(frame(), await renderWeather({ ...edited, json: live, received }));
  assert.equal(expiry.delay, 1);
  assert.equal(el("preview-live")["aria-pressed"], "true");
  assert.equal(get.mock.callCount(), 1);

  now++;
  await load();
  assert.deepEqual(frame(), await renderWeather(edited));
  assert.equal(el("preview-sample")["aria-pressed"], "true");
  assert.equal(credit.hidden, true);
  assert.match(el("preview-note").textContent, /Open-Meteo.*sample data/);
  await load();
  assert.equal(el("preview-live")["aria-pressed"], "true");
  assert.equal(credit.hidden, false);
  assert.equal(expiry.delay, 900000);
  now += expiry.delay;
  await expiry.run();
  assert.deepEqual(frame(), await renderWeather(edited));
  assert.equal(el("preview-sample")["aria-pressed"], "true");
  assert.equal(credit.hidden, true);
  assert.match(el("preview-note").textContent, /expired.*sample data/);
  assert.equal(get.mock.callCount(), 3);
});

test("changing only longitude clears the displayed live forecast", async t => {
  const { el, frame } = page(t);
  const preview = mountPreview();
  t.after(preview.dispose);
  const city = { panel: "weather", name: "Ink Cove", latitude: 38.1234, longitude: -76.543 };
  await preview.update(city);
  t.mock.method(Date, "now", () => received * 1000);
  t.mock.method(globalThis, "fetch", async () => new Response(live));
  el("preview-live").dispatchEvent(new Event("click"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frame(), await renderWeather({ ...city, json: live, received }));
  const moved = { ...city, longitude: -77.7654 };
  await preview.update(moved);
  assert.deepEqual(frame(), await renderWeather(moved));
  assert.equal(el("preview-sample")["aria-pressed"], "true");
  assert.equal(el("weather-credit").hidden, true);
});

test("a cancelled, invalid or rate-limited response never becomes a saved forecast", async t => {
  await renderWeather();
  t.mock.method(Date, "now", () => received * 1000);
  const replies = [new Response(json), new Response("bad"), new Response("", { status: 429 }), new Response(json)];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  const source = forecasts();
  const first = source.get({});
  source.cancel();
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(source.get({}), /preview failed/);
  await assert.rejects(source.get({}), /Open-Meteo/);
  assert.equal((await source.get({})).json, json);
});

test("the forecast URL uses the firmware's units, precision and escaped time zone", async () => {
  const url = new URL(await forecastURL({ timezone: "Etc/GMT+5", name: "Desk" }));
  assert.equal(url.origin, "https://api.open-meteo.com");
  assert.equal(url.searchParams.get("timezone"), "Etc/GMT+5");
  assert.equal(url.searchParams.get("latitude"), "40.712800");
  assert.equal(url.searchParams.get("temperature_unit"), "celsius");
  assert.equal(url.searchParams.get("forecast_days"), "1");
  assert.equal(url.searchParams.get("forecast_hours"), "16");
  assert.equal(url.searchParams.get("current"), "temperature_2m,weather_code,is_day");
  assert.equal(url.searchParams.get("hourly"), "temperature_2m,precipitation_probability,weather_code,is_day");
  assert.equal(url.searchParams.get("daily"), "temperature_2m_max,temperature_2m_min");
  assert.ok(!url.href.includes("Desk"));
  for (const bad of [{ latitude: 91 }, { longitude: NaN }, { timezone: "GMT&" }, { name: "a".repeat(64) }]) {
    await assert.rejects(forecastURL(bad), RangeError);
  }
});

test("the live parser and sample render identical pixels, with changes isolated to each request", async () => {
  const [parsed, sample] = await Promise.all([renderWeather({ json, received }), renderWeather()]);
  assert.deepEqual(parsed, sample);
  for (const prefs of [{ fahrenheit: true }, { clock12: true }, { dateStyle: 2 }, { name: "Fogbay" }]) {
    assert.notDeepEqual(await renderWeather({ json, received, ...prefs }), sample);
  }
  assert.deepEqual(await renderWeather(), sample);
});

test("rain probability is shown only at forecast hours and missing values differ from zero", async () => {
  const draw = data => renderWeather({ json: JSON.stringify(data), received });
  const sample = await draw(forecast);
  const changed = structuredClone(forecast);
  changed.hourly.precipitation_probability[6] = 75;
  assert.deepEqual(await draw(changed), sample);
  changed.hourly.precipitation_probability[7] = 75;
  const rain = await draw(changed);
  assert.notDeepEqual(rain, sample);
  changed.hourly.precipitation_probability[7] = null;
  const missing = await draw(changed);
  assert.notDeepEqual(missing, sample);
  assert.notDeepEqual(missing, rain);
});

test("malformed, missing, stale or oversized forecasts cannot replace the sample", async () => {
  for (const bad of ["", "{", "{}", json + "\0", "\u00e9".repeat(4096), "[".repeat(500)]) {
    await assert.rejects(renderWeather({ received, json: bad }));
  }
  await assert.rejects(renderWeather({ json, received: received + 3600 }));
  assert.deepEqual(await renderWeather({ json, received }), await renderWeather());
});

test("the custom countdown matches the native calendar without weather and handles leap days", async () => {
  const today = "2026-12-21";
  const event = {date: "2027-01-01", title: "New Year", yearly: true};
  const preview = await renderCalendar({ today, calendarEvents: [event] });
  assert.equal(crc32(preview), 0x333f6a30);
  assert.notDeepEqual(await renderCalendar({ today }), preview);
  assert.equal((await renderCalendar({ today: "2040-02-29" })).length, 30000);
  for (const bad of [{ today: "2026-02-29" }, { mondayStart: 1 }, { calendarEvents: Array(9).fill(event) }]) {
    await assert.rejects(renderCalendar({ today, ...bad }), RangeError);
  }
  for (const bad of [{ date: "2027-02-29" }, { date: "" }, { title: "a".repeat(25) }, { title: "a\nb" }]) {
    await assert.rejects(renderCalendar({ today, calendarEvents: [{ ...event, ...bad }] }), RangeError);
  }
});

test("a yearly countdown draws the next occurrence from the original date", async () => {
  const title = "New Year";
  const yearly = (today, date) => renderCalendar({ today, calendarEvents: [{ date, title, yearly: true }] });
  // Same pixels as the native countdown to 2027-01-01.
  assert.equal(crc32(await yearly("2026-12-21", "2020-01-01")), 0x333f6a30);
  for (const [today, first, expected] of [
    ["2026-12-21", "2030-01-01", "2030-01-01"],
    ["2026-12-31", "2020-12-31", "2026-12-31"],
    ["2027-01-01", "2020-12-31", "2027-12-31"],
    ["2027-02-28", "2024-02-29", "2027-02-28"],
    ["2027-03-01", "2024-02-29", "2028-02-29"],
    ["2028-02-29", "2024-02-29", "2028-02-29"],
  ]) {
    const once = await renderCalendar({ today, calendarEvents: [{ date: expected, title, yearly: false }] });
    assert.deepEqual(await yearly(today, first), once);
  }
  await assert.rejects(yearly("2027-01-01", ""), RangeError);
});

test("the first event today wins ties and other dates in the month stay marked", async () => {
  const today = "2028-02-29";
  const first = { date: "2024-02-29", title: "Birthday", yearly: true };
  const second = { date: today, title: "Exam", yearly: false };
  const later = { date: "2028-03-02", title: "Break", yearly: false };
  const draw = (...calendarEvents) => renderCalendar({ today, calendarEvents });
  const selected = await draw(first);
  assert.deepEqual(await draw(later, first, second), selected);
  assert.notDeepEqual(await draw(second, first, later), selected);
  assert.notDeepEqual(await draw(first, { ...second, date: "2028-02-12" }), selected);
  assert.notDeepEqual(await renderCalendar({ today, mondayStart: true, calendarEvents: [first] }), selected);
  assert.equal((await draw(...Array(8).fill({ ...first, title: '"'.repeat(24) }))).length, 30000);
  assert.deepEqual(await draw(), await renderCalendar({ today }));
});
