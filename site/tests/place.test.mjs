import assert from "node:assert/strict";
import test from "node:test";

import { weatherPlace } from "../src/configure/editors/place.ts";

const home = { latitude: 38.1234, longitude: -76.543, name: "Ink Cove", timezone: "America/New_York" };
const inkvale = { latitude: 51.234567, longitude: 12.345678, name: "Inkvale", timezone: "Europe/Berlin" };

function picker(t) {
  const node = () => ({
    children: [], value: "", classList: { toggle() {} }, focus() {}, setCustomValidity() {}, addEventListener() {},
    get valueAsNumber() { return Number(this.value); },
    replaceChildren() { this.children = []; },
    append(...items) { this.children.push(...items); },
  });
  const gps = [];
  const browser = {
    document: { createElement: node }, window: { isSecureContext: true, addEventListener() {} },
    navigator: { geolocation: { getCurrentPosition(ok, fail) { gps.push({ ok, fail }); } } },
  };
  for (const [key, value] of Object.entries(browser)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }

  const fields = new Map();
  const el = key => {
    if (!fields.has(key)) fields.set(key, node());
    return fields.get(key);
  };
  const change = t.mock.fn();
  const ui = weatherPlace(el, change, () => "Calendar too.");
  ui.load(home);
  return {
    el, gps, ui, edits: () => change.mock.callCount(),
    input(key, value) { el(key).value = value; el(key).oninput(); },
    search() { el("query").value = "Inkvale"; return el("find").onclick({ preventDefault() {} }); },
    draft: () => ui.draft(home.timezone, () => true),
  };
}

test("search needs a selection, uses the remote city's time zone and keeps the original precision", async t => {
  const { el, input, search, draft, edits } = picker(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ results: [inkvale] }));
  await search();
  assert.deepEqual(draft(), home);
  assert.equal(edits(), 0);
  el("places").children[0].children[0].onclick();
  assert.deepEqual(draft(), { ...inkvale, latitude: 51.23, longitude: 12.35 });
  assert.equal(edits(), 1);
  input("precision", "6");
  assert.deepEqual(draft(), inkvale);
  input("latitude", "51.12345");
  input("precision", "1");
  assert.equal(draft().latitude, 51.12345);
  input("code", "INKLOC1|41.12345|-77.1234|UTC|Office");
  assert.equal(draft(), undefined);
  el("applyCode").onclick();
  assert.deepEqual(draft(), { latitude: 41.12345, longitude: -77.1234, name: "Office", timezone: "UTC" });
});

test("a Chinese result takes its English name, unless the user moves on or it is missing", async t => {
  const { el, input, search, draft } = picker(t);
  const names = [];
  t.mock.method(globalThis, "fetch", async url => url.pathname.endsWith("/get")
    ? names.shift().promise : Response.json({ results: [{ ...inkvale, id: 9, name: "\u58a8\u8c37" }] }));
  const pick = async () => {
    names.push(Promise.withResolvers());
    el("query").value = "\u58a8\u8c37";
    await el("find").onclick({ preventDefault() {} });
    const [name] = names;
    return { name, done: el("places").children.at(-1).children[0].onclick() };
  };
  let { name, done } = await pick();
  assert.match(el("feedback").textContent, /English name/);
  assert.deepEqual(draft(), home);
  input("query", "Mistford");
  name.resolve(Response.json({ name: "Inkvale" }));
  await done;
  assert.deepEqual(draft(), home);
  ({ name, done } = await pick());
  name.resolve(Response.json({ name: "Inkv\u00e1le" }));
  await done;
  assert.equal(draft().name, "Inkvale");
  ({ name, done } = await pick());
  name.resolve(new Response(null, { status: 500 }));
  await done;
  assert.equal(el("name").value, "");
  assert.match(el("feedback").textContent, /ASCII/);
});

test("a slow Chinese lookup keeps other matches at the deadline, but discards them on an edit", async t => {
  const { el, input, draft } = picker(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.pathname.endsWith("/get")) return Response.json({ name: "Inkvale" });
    if (url.searchParams.get("language") === "zh") return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
    return Response.json({ results: [{ ...inkvale, id: 9, name: "\u58a8\u8c37" }] });
  });
  const lookup = () => {
    el("query").value = "\u58a8\u8c37";
    return el("find").onclick({ preventDefault() {} });
  };
  const cancelled = lookup();
  await new Promise(setImmediate);
  input("query", "Mistford");
  await cancelled;
  assert.equal(el("matches").hidden, true);
  assert.equal(el("feedback").textContent, "");
  const request = lookup();
  await new Promise(setImmediate);
  t.mock.timers.tick(12000);
  await request;
  assert.equal(el("places").children.length, 1);
  assert.equal(el("feedback").textContent, "Choose a place.");
  await el("places").children[0].children[0].onclick();
  assert.equal(draft().name, "Inkvale");
});

test("a search with no results before the deadline can be retried", async t => {
  const { el, search } = picker(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetch = t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const request = search();
  t.mock.timers.tick(11999);
  assert.equal(el("find").disabled, true);
  t.mock.timers.tick(1);
  await request;
  assert.match(el("feedback").textContent, /Search timed out/);
  assert.equal(el("find").disabled, false);
  fetch.mock.mockImplementation(async () => Response.json({ results: [inkvale] }));
  await search();
  assert.equal(el("places").children.length, 1);
});

test("cancellation, manual edits, reloading and switching panels retire old GPS callbacks", t => {
  const { el, gps, ui, input, draft, edits } = picker(t);
  for (const stop of [() => el("clear-results").onclick(), () => input("name", "Home"), () => ui.load(home), ui.cancel]) {
    el("locate").onclick();
    stop();
    const current = draft(), count = edits();
    gps.shift().ok({ coords: inkvale });
    assert.deepEqual(draft(), current);
    assert.equal(edits(), count);
  }
  el("locate").onclick();
  gps.shift().ok({ coords: inkvale });
  assert.deepEqual(draft(), {
    latitude: 51.23, longitude: 12.35, name: "My location",
    timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  });
});

test("denied permission, failing searches and late results preserve a reviewed draft", async t => {
  const { el, gps, input, search, draft, edits } = picker(t);
  el("locate").onclick();
  gps.shift().fail({ code: 1 });
  assert.match(el("feedback").textContent, /permission denied/);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  await search();
  assert.match(el("feedback").textContent, /failed/);
  const late = Promise.withResolvers();
  fetch.mock.mockImplementation(() => late.promise);
  const request = search();
  input("query", "Mistford");
  late.resolve(Response.json({ results: [inkvale] }));
  await request;
  assert.equal(el("matches").hidden, true);
  assert.equal(el("feedback").textContent, "");
  assert.equal(edits(), 0);
  assert.deepEqual(draft(), home);
});
