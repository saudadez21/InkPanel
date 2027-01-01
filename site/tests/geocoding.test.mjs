import assert from "node:assert/strict";
import test from "node:test";

import { englishName, searchPlaces } from "../src/place/lookup.ts";

test("search only sends the trimmed query, preserves postal codes and escapes URL delimiters", async t => {
  const { signal } = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.deepEqual(await searchPlaces("  ", signal), []);
  assert.equal(fetch.mock.callCount(), 0);
  for (const name of ["00042", "Mistford, Cloudreach", "A+B & C#D?count=2"]) {
    assert.deepEqual(await searchPlaces(" " + name + " ", signal), []);
    const [url, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url.origin + url.pathname, "https://geocoding-api.open-meteo.com/v1/search");
    assert.equal(url.hash, "");
    assert.deepEqual(Object.fromEntries(url.searchParams), { name, count: "8", language: "en" });
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.redirect, "error");
  }
});

test("keep distinct places, full precision and missing time zones for user review", async t => {
  const first = { name: "Mistford", latitude: 47.123456, longitude: 3.4567, timezone: "Europe/Paris" };
  const second = { name: "Mistford", latitude: 32.12345, longitude: -96.54321 };
  const results = [
    { ...first, admin1: "North Reach", country: "Cloudreach" },
    { ...second, admin1: "South Reach", country_code: "XZ" },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ results }));
  assert.deepEqual(await searchPlaces("Mistford"), [
    { ...first, region: "North Reach", country: "Cloudreach" },
    { ...second, region: "South Reach", country: "XZ", timezone: "" },
  ]);
});

test("discard invalid candidates without treating zero as missing", async t => {
  const good = { name: "Dawnmere", latitude: 0, longitude: -42.5 };
  const results = [
    null, {}, { ...good, name: "  " }, { ...good, latitude: "0" }, { ...good, longitude: null },
    { ...good, latitude: -91 }, { ...good, longitude: 181 }, good,
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ results }));
  assert.deepEqual(await searchPlaces("Dawnmere"), [{ ...good, region: "", country: "", timezone: "" }]);
});

test("Chinese search ranks exact matches by population before similar names", async t => {
  const place = (id, name, population) => ({ id, name, population, country: "C" + id, latitude: id, longitude: id, timezone: "Asia/Shanghai" });
  const answers = {
    "\u58a8\u6e7e zh": [place(1, "\u58a8\u6e7e"), place(2, "\u58a8\u6e7e\u6751", 9e6)],
    "\u58a8\u6e7e\u5e02 zh-CN": [
      place(4, "\u58a8\u6e7e\u5e02", 2e6), place(3, "\u58a8\u6e7e\u5e02", 4e6),
      { ...place(1, "\u58a8\u6e7e"), country: "English" },
    ],
  };
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    const { name, language } = Object.fromEntries(new URL(url).searchParams);
    return Response.json({ results: answers[name + " " + language] });
  });
  for (const query of ["\u58a8\u6e7e", " \u58a8\u6e7e\u5e02 "]) {
    const found = await searchPlaces(query);
    assert.deepEqual(found.map(({ id, name, country }) => [id, name, country]), [
      [3, "\u58a8\u6e7e\u5e02", "C3"], [4, "\u58a8\u6e7e\u5e02", "C4"],
      [1, "\u58a8\u6e7e", "C1"], [2, "\u58a8\u6e7e\u6751", "C2"],
    ]);
  }
  assert.equal(fetch.mock.callCount(), 12);
  assert.ok(fetch.mock.calls.every(({ arguments: [url] }) => !url.search.includes(encodeURIComponent("\u5e02\u5e02"))));
});

test("Chinese search keeps usable answers and distinguishes no matches from a failed search", async t => {
  const city = { id: 7, name: "\u58a8\u6e7e", latitude: 23, longitude: 112 };
  const unavailable = () => new Response(null, { status: 503 });
  let results = [city];
  const fetch = t.mock.method(globalThis, "fetch", async url =>
    url.searchParams.get("language") === "zh" && url.searchParams.get("name") === city.name
      ? unavailable() : Response.json({ results }));
  assert.deepEqual((await searchPlaces(city.name)).map(match => match.id), [7]);
  results = [];
  await assert.rejects(searchPlaces(city.name), /City search failed/);
  fetch.mock.mockImplementation(unavailable);
  await assert.rejects(searchPlaces(city.name), /City search failed/);
  fetch.mock.mockImplementation(async () => Response.json({}));
  assert.deepEqual(await searchPlaces(city.name), []);
});

test("the English name of a place comes by its number, and is optional", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ id: 7, name: "Inkbay" }));
  assert.equal(await englishName(7), "Inkbay");
  const [url] = fetch.mock.calls[0].arguments;
  assert.equal(url.pathname + url.search, "/v1/get?id=7&language=en");
  fetch.mock.mockImplementation(async () => { throw new TypeError("offline"); });
  assert.equal(await englishName(7), "");
});

test("report unavailable search separately from an empty result", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
  await assert.rejects(searchPlaces("Inkvale"), /manually/);
  for (const response of [new Response(null, { status: 429 }), new Response("oops"),
    Response.json({ error: true }), Response.json({ results: "invalid" })]) {
    fetch.mock.mockImplementation(async () => response);
    await assert.rejects(searchPlaces("Inkvale"), /manually/);
  }
});

test("canceled searches propagate AbortError", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const request = searchPlaces("Mistford", controller.signal);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
});
