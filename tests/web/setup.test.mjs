// Test the settings logic in the device page. site/tests/setup-page.test.mjs also opens it in a browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { commonZones } from "../../site/src/configure/editors/zone.ts";
import { crc32, screenIntervals } from "../../site/src/configure/runtime.ts";
import { imageRect, packImage } from "../../shared/image-filters.js";
import { FRAME_SIZE, unpackFrame } from "../../shared/pixels.js";
import { wifiCases } from "./wifi-cases.mjs";

const html = readFileSync(new URL("../../firmware/components/web/index.html", import.meta.url), "ascii");
const handlers = html.slice(html.indexOf("function endPage("), html.indexOf("// Buttons that stand for"));
const [finish] = html.match(/async function finish\(.*?\n\}/s);
const config = html.slice(html.indexOf("function displaySettings("), html.lastIndexOf("\nload();"));
const manual = { mode: "manual", zone: "America/New_York", entries: [], rotation: [], interval: 30,
  quietStart: "", quietEnd: "" };

test("local setup and USB offer the same common time zones", () => {
  const select = html.split('<select id="calendarZone"')[1].split("</select>")[0];
  const options = [...select.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)];
  assert.deepEqual(options.map(([, key, label]) => [key, label]), Object.entries(commonZones));
});

function session(responses, lanActive = false, photo = null, images = []) {
  let now = 0;
  const elements = {
    ...Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([, id]) => [id, {}])),
    done: { hidden: true }, controls: { disabled: false }, close: {}, error: {}, idle: {},
    panelChange: { close() {} },
  };
  const calls = [], listeners = {}, timers = new Map();
  const api = runInNewContext([handlers, finish, config, "({request,finish,showIdleTime,load})"].join("\n"), {
    AbortController, Date: { now: () => now }, Uint8Array, TextEncoder, FRAME_SIZE, crc32, photo, resetPhoto() {},
    openPanel(panel) { elements.panel.value = panel; }, readAddress() {}, showChoices() {}, findNetworks() { elements.scan.started = true; },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    document: { addEventListener(type, callback) { listeners[type] = callback; } },
    saved: lanActive === null ? undefined : { revision: 73, lanActive, images }, previewSequence: 0, setupId: lanActive === null ? null : "abc12345",
    dirty: false, timer: undefined, idleUntil: lanActive === false ? 300000 : 0, activityTimer: undefined, activityLimit: undefined, countdown: undefined,
    form: { reset() {} }, clearPreview() {}, $: id => elements[id],
    async fetch(path, options) {
      calls.push({ path, ...options });
      const response = responses.shift();
      if (!response) throw new TypeError("connection lost");
      return response;
    },
  });
  function advance(ms, runTimers = true) {
    now += ms;
    if (!runTimers) return;
    for (const [fn, due] of timers) {
      if (due > now) continue;
      timers.delete(fn);
      fn();
    }
  }
  return { ...api, calls, elements, advance, listeners };
}

test("setup binds previews and writes to the revision read from InkPanel", async () => {
  const preview = new Response(new Uint8Array(30000), { headers: { "X-InkPanel-Sample": "1" } });
  const ok = () => Response.json({ ok: true });
  const { request, calls } = session([preview, ok(), ok(), ok()]);
  const result = await request("preview", { dateStyle: 0 });
  assert.equal(result.bytes.length, 30000);
  assert.equal(result.sample, true);
  for (const path of ["activity", "save", "close"]) await request(path, {});
  for (const call of calls) {
    assert.equal(call.headers["X-InkPanel-Revision"], "73");
    assert.equal(call.headers["X-InkPanel-Setup"], "abc12345");
  }
  assert.deepEqual(JSON.parse(calls[0].body), { dateStyle: 0 });
});

test("setup decodes four shades and rejects short frames for all panels", async () => {
  const [render] = html.match(/function clearPreview\(\).*?(?=let photo, drag;)/s);
  const fields = { weatherCredit: {}, source: {} };
  let pixels;
  fields.screen = { classList: { toggle() {}, remove() {} }, getContext: () => ({
    createImageData: (w, h) => ({ data: new Uint8Array(w * h * 4) }),
    putImageData: image => { pixels = image.data; },
    clearRect: () => { pixels = null; },
  }) };
  const bytes = new Uint8Array(30000).fill(0x1b);
  const responses = [bytes, bytes, bytes.map(value => ~value), bytes.slice(0, 15000), bytes, bytes.slice(0, 15000)];
  let panel = "calendar", sample = false;
  const preview = runInNewContext(render + "\n() => { preview(); return timer; }", {
    form: { querySelectorAll: () => [] }, setTimeout: fn => fn(), clearTimeout() {}, timer: null, previewSequence: 0,
    $: id => fields[id], preferences: () => ({ panel }), photo: null, unpackFrame, request: async () => ({ bytes: responses.shift(), sample }),
  });
  await preview();
  assert.deepEqual([...pixels.slice(0, 16)], [0,0,0,255, 170,170,170,255, 237,237,237,255, 255,255,255,255]);
  assert.equal(fields.weatherCredit.hidden, true);
  panel = "weather";
  sample = true;
  await preview();
  assert.equal(fields.weatherCredit.hidden, true);
  assert.equal(fields.source.textContent, "Showing a sample forecast.");
  sample = false;
  await preview();
  assert.equal(fields.weatherCredit.hidden, false);
  assert.deepEqual([...pixels.slice(0, 16)], [255,255,255,255, 237,237,237,255, 170,170,170,255, 0,0,0,255]);
  await preview();
  assert.equal(pixels, null);
  assert.equal(fields.source.textContent, "Preview unavailable");
  assert.equal(fields.weatherCredit.hidden, true);
  panel = "image";
  await preview();
  assert.deepEqual([...pixels.slice(0, 16)], [0,0,0,255, 170,170,170,255, 237,237,237,255, 255,255,255,255]);
  await preview();
  assert.equal(pixels, null);
  assert.equal(fields.source.textContent, "Preview unavailable");
});

test("a stale draft closes without overwriting or retrying", async () => {
  const conflict = Response.json({ error: "Reload" }, { status: 409 });
  const { finish, calls, elements } = session([conflict]);
  await finish("save", { dateStyle: 1 }, "Saved");
  assert.equal(elements.result.textContent, "Settings changed");
  assert.equal(elements.controls.disabled, true);
  assert.equal(calls.length, 1);
});

test("lost write acknowledgements only allow manual retry on an unchanged revision", async () => {
  for (const revision of [73, 74, null]) {
    const { finish, calls, elements } = session([null, revision && Response.json({ revision })]);
    await finish("save", { dateStyle: 2 }, "Saved");
    assert.deepEqual(calls.map(c => c.path), ["/api/save", "/api/config"]);
    assert.equal(calls[1].body, undefined);
    assert.equal(elements.controls.disabled, revision !== 73);
    if (revision === 73) assert.match(elements.error.textContent, /unchanged/);
    else assert.equal(elements.result.textContent, revision ? "Settings changed" : "Save not confirmed");
  }
});

function panelDraft(saved = {}, confirm = () => true, mocks = {}) {
  const fields = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([, id]) => [id, {
    id, value: "", closest: () => null,
  }]));
  const rows = [];
  fields.screen.classList = { remove() {} };
  fields.screen.removeAttribute = () => {};
  fields.locationCode.setAttribute = (_, invalid) => { fields.locationCode.invalid = invalid; };
  fields.locationCode.focus = () => {};
  fields.eventList.children = rows;
  fields.eventList.replaceChildren = () => { rows.length = 0; };
  fields.eventList.append = row => rows.push(row);
  fields.eventList.dispatchEvent = () => form.oninput({ target: fields.eventList });
  fields.addEvent.focus = () => {};
  fields.eventRow.content = { firstElementChild: { cloneNode() {
    const controls = {};
    return {
      querySelector: key => controls[key] ??= { focus() {} },
      get previousElementSibling() { return rows[rows.indexOf(this) - 1]; },
      get nextElementSibling() { return rows[rows.indexOf(this) + 1]; },
      remove() { rows.splice(rows.indexOf(this), 1); },
      before(row) { row.remove(); rows.splice(rows.indexOf(this), 0, row); },
      after(row) { row.remove(); rows.splice(rows.indexOf(this) + 1, 0, row); },
    };
  } } };
  fields.panelChange.showModal = () => { fields.panelChange.open = true; };
  fields.panelChange.close = () => { fields.panelChange.open = false; };
  fields.location.querySelectorAll = () => [fields.name, fields.timezone];
  for (const key of ["name", "timezone", "ssid", "password"]) {
    fields[key].setCustomValidity = message => { fields[key].error = message; };
  }
  fields.timezone.closest = selector => selector === "section" ? fields.location : null;
  fields.timezone.reportValidity = () => {};
  fields.ssid.value = saved.ssid || "";
  fields.open.checked = saved.open || false;
  for (const key of ["latitude", "longitude", "interval"]) {
    Object.defineProperty(fields[key], "valueAsNumber", { get: () => Number(fields[key].value) });
  }
  fields.rotate180.selectedIndex = 0;
  fields.dark.selectedIndex = 1;
  const [handlers] = html.match(/let photo, drag;.*?(?=\nasync function finish\()/s);
  const [preferences] = html.match(/function preferences\(\).*?\n\}/s);
  const [places] = html.match(/function timeZoneError\(timezone\).*?(?=\n\/\/ Listen to the tab)/s);
  const [submit] = html.match(/form\.onsubmit = event => .*?\n\};/s);
  const form = { elements: { dateStyle: {} },
    querySelector: () => Object.values(fields).find(field => !field.disabled && field.error) };
  fields.save.click = () => form.onsubmit({ preventDefault() {} });
  let sent, previews = 0;
  const draft = runInNewContext([preferences, places, handlers, submit, mocks.Image ?
    "function preview() { if (photo) previewPhoto(); }" : "", "openPanel(saved.panel);",
    "({ read() { validate(); return preferences(); }, receivePlace })"].join("\n"), {
    saved: {
      panel: "calendar", calendarZone: "America/New_York", mondayStart: false,
      schedule: manual,
      images: ["empty", "empty", "empty", "empty"], imageSlot: 1, imageSource: "builtin",
      calendarEvents: [{ date: "2028-02-29", title: "Leap day", yearly: false }],
      name: "Ink Cove", timezone: "America/New_York",
      latitude: 38.1234, longitude: -76.543, interval: 30, screenInterval: 0, dateStyle: 0,
      fahrenheit: false, clock12: false, ...saved,
    },
    form, confirm, TextEncoder, Event, lastSSID: fields.ssid.value, dirty: false, preview() { ++previews; }, showChoices() {}, sessionEnded: () => false,
    ...mocks, imageRect, packImage, unpackFrame, URL, clearTimeout() {}, timer: null, previewSequence: 0,
    finish(path, body) { sent = { path, body: structuredClone(body) }; },
    $: id => fields[id],
  });
  return {
    fields, rows, read: () => structuredClone(draft.read()), receive: draft.receivePlace, save() { fields.save.click(); return sent; },
    input(key, value) {
      fields[key][typeof value === "boolean" ? "checked" : "value"] = value;
      form.oninput({ target: fields[key] });
    },
    get sent() { return sent; },
    get previews() { return previews; },
  };
}

test("manual mode keeps the existing form and never sends a schedule", () => {
  const { fields, save } = panelDraft({ ssid: "Home" });
  assert.ok(fields.automation.hidden);
  assert.ok(!("schedule" in save().body));
});

for (const lanActive of [true, false]) {
  test((lanActive ? "LAN" : "hotspot") + " changes mode only on request and keeps quiet hours", () => {
    for (const mode of ["rotation", "schedule"]) {
      const schedule = { ...manual, mode, entries: [{ at: "09:00", target: "weather" }],
        rotation: ["image1", "calendar"], quietStart: "22:00", quietEnd: "06:30" };
      const { fields, input, save } = panelDraft({ ssid: "Home", lanActive, schedule });
      assert.equal(fields.automation.hidden, false);
      assert.match(fields.automationHint.textContent, mode === "rotation" ? /Rotation/ : /schedule/);
      input("panel", "weather");
      input("interval", "60");
      assert.ok(!("schedule" in save().body));
      input("switchManual", true);
      assert.deepEqual(save().body.schedule, { ...schedule, mode: "manual" });
      assert.equal(schedule.mode, mode);
      input("switchManual", false);
      assert.ok(!("schedule" in save().body));
    }
  });
}

for (const lanActive of [true, false]) {
  test((lanActive ? "LAN" : "hotspot") + " rejects a mistyped weather time zone until corrected or discarded", () => {
    const { fields, input, save } = panelDraft({ panel: "weather", ssid: "Home", lanActive });
    input("timezone", "America/New_Yor");
    assert.equal(save(), undefined);
    assert.match(fields.timezone.error, /time zone/);
    input("timezone", "Asia/Shanghai");
    assert.equal(save().body.timezone, "Asia/Shanghai");
    input("timezone", "Mars/Base");
    input("panel", "calendar");
    fields.discardSwitch.onclick();
    assert.equal(fields.timezone.error, "");
    assert.equal(save().body.panel, "calendar");
  });
}

test("a new city moves the calendar and the schedule, unless they have a zone of their own", () => {
  const code = "INKLOC1|23.46|112.35|Asia/Shanghai|Cloudfen";
  for (const lanActive of [true, false]) {
    for (const mode of ["manual", "rotation", "schedule"]) {
      const schedule = { ...manual, mode, entries: [{ at: "08:00", target: "calendar" }], rotation: ["calendar"] };
      const start = { panel: "weather", ssid: "Home", lanActive, schedule };
      const both = panelDraft(start);
      both.input("locationCode", code);
      assert.match(both.fields.placeHint.textContent, /Calendar and Schedule use its time zone too/);
      const { body } = both.save();
      assert.deepEqual([body.timezone, body.calendarZone], ["Asia/Shanghai", "Asia/Shanghai"]);
      assert.deepEqual(body.schedule, { ...schedule, zone: "Asia/Shanghai" });
      if (mode !== "manual") {
        both.input("switchManual", true);
        assert.deepEqual(both.save().body.schedule, { ...schedule, mode: "manual", zone: "Asia/Shanghai" });
      }

      const own = panelDraft({ ...start, calendarZone: "UTC", schedule: { ...schedule, zone: "Europe/Berlin" } });
      own.input("locationCode", code);
      assert.match(own.fields.placeHint.textContent, /Calendar stays on UTC. Schedule stays on Europe\/Berlin./);
      const kept = own.save().body;
      assert.equal(kept.timezone, "Asia/Shanghai");
      assert.ok(!("calendarZone" in kept) && !("schedule" in kept));
    }
  }
});

test("a city in the same time zone changes neither the calendar nor the schedule", () => {
  for (const timezone of ["America/New_York", "aMERICA/new_york"]) {
    const { fields, input, save } = panelDraft({ panel: "weather", ssid: "Home", timezone });
    input("locationCode", "INKLOC1|37.1235|-77.7654|America/New_York|Paperhaven");
    assert.match(fields.placeHint.textContent, /Calendar and Schedule use its time zone too/);
    const { body } = save();
    assert.equal(body.name, "Paperhaven");
    assert.equal(body.timezone, "America/New_York");
    assert.ok(!("calendarZone" in body) && !("schedule" in body));
  }
});

test("a time zone typed in small letters reaches the calendar with its usual capitals", () => {
  const { fields, input, save } = panelDraft({ panel: "weather", ssid: "Home", calendarZone: "UTC" });
  input("timezone", "asia/shanghai");
  assert.equal(fields.timezone.error, "");
  const { body } = save();
  assert.equal(body.timezone, "Asia/Shanghai");
  assert.equal(body.schedule.zone, "Asia/Shanghai");
  assert.ok(!("calendarZone" in body));
});

test("hotspot and LAN keep following cities after loading a mixed-case weather zone", () => {
  for (const lanActive of [true, false]) {
    const setup = panelDraft({ panel: "weather", ssid: "Home", lanActive, timezone: "aMERICA/new_york" });
    setup.input("locationCode", "INKLOC1|23.46|112.35|asia/shanghai|Cloudfen");
    const { body } = setup.save();
    assert.deepEqual([body.timezone, body.calendarZone, body.schedule.zone], Array(3).fill("Asia/Shanghai"));
  }
});

test("hotspot permits offline rotation with images but requires Wi-Fi for a clock or manual weather", () => {
  const schedule = { ...manual, mode: "rotation", rotation: ["weather", "builtin"] };
  const { fields, input } = panelDraft({ panel: "weather", schedule });
  assert.equal(fields.ssid.required, false);
  input("switchManual", true);
  assert.equal(fields.ssid.required, true);
  input("panel", "image");
  assert.ok(!fields.panelChange.open && !fields.ssid.required);
  assert.deepEqual(panelDraft({ panel: "image", schedule: {
    ...schedule, quietStart: "23:00", quietEnd: "06:00",
  } }).fields.ssid.required, true);
});

for (const { target, guestOpen } of wifiCases) {
  test(`Home to ${guestOpen ? "open" : "secured"} Guest to ${target} drops Guest credentials`, () => {
    const { fields, input, save } = panelDraft({ ssid: "Home", open: false });
    input("ssid", "Guest");
    if (guestOpen) input("open", true);
    else input("password", "guest-test");
    input("ssid", target);
    assert.equal(fields.password.value, "");
    assert.equal(fields.open.checked, false);
    assert.equal(fields.password.required, target !== "Home");
    assert.equal(fields.networkChange.hidden, target === "Home");
    if (target === "Home") assert.equal(save().body.password, "");
  });
}

test("a nearby network fills in the name and asks for its own password", () => {
  const { fields, input, save } = panelDraft({ ssid: "Home", open: false });
  input("password", "home-edit");
  input("nearby", "Guest");
  assert.equal(fields.ssid.value, "Guest");
  assert.equal(fields.password.value, "");
  assert.ok(fields.password.required && !fields.networkChange.hidden);
  assert.ok(fields.otherNetwork.hidden);
  // Another network needs a typed name. It may start like a listed one.
  input("password", "guest-test");
  input("nearby", "\n");
  assert.ok(!fields.otherNetwork.hidden && fields.ssid.required);
  assert.equal(fields.ssid.value + fields.password.value, "");
  for (const name of ["Guest", "Office"]) {
    input("ssid", name);
    assert.ok(!fields.otherNetwork.hidden);
  }
  input("password", "office-test");
  assert.equal(save().body.ssid, "Office");
  assert.ok(!("nearby" in save().body));
});

test("an image needs no network until one is chosen", () => {
  const { fields, input } = panelDraft({ panel: "image", ssid: "" });
  assert.ok(!fields.nearby.required && fields.password.disabled);
  input("nearby", "\n");
  assert.ok(fields.ssid.required && !fields.password.disabled);
  input("nearby", "");
  assert.ok(!fields.nearby.required && fields.password.disabled && fields.otherNetwork.hidden);
});

test("the network opens for a panel that needs one, and only without a saved name", () => {
  const fresh = panelDraft({ panel: "image", ssid: "" });
  assert.ok(!fresh.fields.networkFold.open);
  fresh.input("panel", "weather");
  assert.equal(fresh.fields.networkFold.open, true);
  assert.ok(!panelDraft({ panel: "weather", ssid: "Home" }).fields.networkFold.open);
  assert.ok(!panelDraft({ panel: "weather", lanActive: true }).fields.networkFold.open);
});

test("a new password or an open network for the saved name also ends local management", () => {
  const { fields, input } = panelDraft({ ssid: "Home", open: false });
  input("password", "home-edit");
  assert.equal(fields.networkChange.hidden, false);
  input("password", "");
  assert.equal(fields.networkChange.hidden, true);
  input("open", true);
  assert.equal(fields.networkChange.hidden, false);
});

test("a location for a setup page that has ended is refused as closed", () => {
  const { receive } = panelDraft({}, undefined, { sessionEnded: () => true });
  assert.equal(receive("INKLOC1|34.57|138.12|Asia/Tokyo|Fogbay"), "closed");
});

test("a saved open network is restored only for its own name", () => {
  const { fields, input } = panelDraft({ ssid: "Home", open: true });
  input("ssid", "Guest");
  assert.equal(fields.open.checked, false);
  input("password", "guest-test");
  input("ssid", "Home");
  assert.equal(fields.open.checked, true);
  assert.equal(fields.password.value, "");
});

test("switching to Calendar protects new weather coordinates until explicitly discarded", () => {
  const editor = panelDraft({ panel: "weather", ssid: "Home" });
  const { fields, input, read } = editor;
  input("password", "home-edit");
  input("locationCode", "INKLOC1|37.1235|-77.7654|America/New_York|Paperhaven");
  input("panel", "calendar");
  assert.equal(fields.panel.value, "weather");
  assert.ok(fields.panelChange.open);
  fields.cancelSwitch.onclick();
  assert.equal(fields.panelChange.open, false);
  assert.equal(read().name, "Paperhaven");
  input("panel", "calendar");
  fields.discardSwitch.onclick();
  assert.equal(read().panel, "calendar");
  assert.equal(read().calendarZone, "America/New_York");
  assert.equal(fields.password.value, "home-edit");
  input("panel", "weather");
  assert.equal(read().name, "Ink Cove");
  assert.equal(read().latitude, 38.1234);
  assert.equal(editor.sent, undefined);
});

test("a location code is used as soon as it is complete, and a broken one is never saved", () => {
  const { fields, input, read, save } = panelDraft({ panel: "weather", ssid: "Home" });
  input("locationCode", "INKLOC1|34.56|138.12|Asia/Tok");
  assert.equal(fields.locationCode.invalid, "true");
  assert.equal(read().name, "Ink Cove");
  assert.equal(save(), undefined);
  assert.ok(fields.placeDetails.open);
  input("panel", "calendar");
  assert.ok(fields.panelChange.open);
  input("locationCode", "INKLOC1|34.56|138.12|Asia/Tokyo|Fogbay");
  assert.equal(fields.placeName.textContent, "Fogbay");
  const { body } = save();
  assert.deepEqual([body.name, body.latitude, body.longitude, body.timezone], ["Fogbay", 34.56, 138.12, "Asia/Tokyo"]);
  assert.ok(!("locationCode" in body));
});

test("a code from the website opens Weather, but not over edits in another panel", () => {
  const code = "INKLOC1|34.56|138.12|Asia/Tokyo|Fogbay";
  const { fields, input, read, receive, sent } = panelDraft({ ssid: "Home" });
  input("mondayStart", true);
  assert.equal(receive(code), "busy");
  assert.equal(read().panel, "calendar");
  input("mondayStart", false);
  assert.equal(receive("INKLOC1|999|0|UTC|X"), "wait");
  assert.equal(receive(code), "ok");
  assert.equal(read().panel, "weather");
  assert.equal(read().name, "Fogbay");
  assert.equal(sent, undefined);
  fields.controls.disabled = true;
  assert.equal(receive(code), "wait");
});

test("Save and exit in the switch dialog saves the outgoing calendar", () => {
  const editor = panelDraft({ ssid: "Home" });
  editor.rows[0].querySelector("[data-title]").value = "Graduation";
  editor.input("panel", "image");
  assert.equal(editor.fields.panel.value, "calendar");
  editor.fields.saveSwitch.onclick();
  assert.equal(editor.sent.body.panel, "calendar");
  assert.equal(editor.sent.body.calendarEvents[0].title, "Graduation");
});

test("discarding an image source change restores the stored choice without clearing the photo", () => {
  const { fields, input, read } = panelDraft({ panel: "image", images: ["ready", "empty", "empty", "ready"], imageSource: "builtin" });
  input("imageSource", "4");
  input("panel", "weather");
  assert.equal(fields.panel.value, "image");
  fields.discardSwitch.onclick();
  assert.equal(read().panel, "weather");
  input("panel", "image");
  assert.equal(read().imageSource, "builtin");
  assert.equal(fields.imageSlot1.disabled, false);
});

test("network settings, shared display settings and reverted edits do not block a switch", () => {
  const { fields, input, read } = panelDraft({ panel: "weather" });
  input("ssid", "Guest");
  fields.rotate180.selectedIndex = 1;
  input("name", "Temp");
  input("name", "Ink Cove");
  input("panel", "calendar");
  assert.equal(read().panel, "calendar");
  assert.equal(read().rotate180, true);
  assert.equal(fields.ssid.value, "Guest");
});

test("a closing setup page ignores a queued panel switch and submit", () => {
  const { fields, input, save } = panelDraft({ panel: "weather" });
  input("name", "Draft");
  fields.controls.disabled = true;
  input("panel", "image");
  assert.ok(!fields.panelChange.open);
  assert.equal(save(), undefined);
});

test("weather formatting survives loading, preview and saving", () => {
  const { fields, read, save } = panelDraft({ panel: "weather", dateStyle: 2, ssid: "Home" });
  assert.equal(read().dateStyle, 2);
  fields.dateStyle.selectedIndex = 0;
  fields.clock12.selectedIndex = 1;
  assert.equal(save().body.dateStyle, 0);
  assert.equal(save().body.clock12, true);
});

test("hotspot and LAN save weather timing without requesting a preview", () => {
  const [, select] = html.match(/<select id="screenInterval"[^>]*>(.*?)<\/select>/s);
  assert.deepEqual([...select.matchAll(/<option value="(\d+)">/g)].map(([, n]) => Number(n)), screenIntervals);
  for (const lanActive of [true, false]) {
    const editor = panelDraft({ panel: "weather", ssid: "Home", screenInterval: 120, lanActive });
    const { input, read, save, fields } = editor;
    assert.equal(read().screenInterval, 120);
    for (const key of ["interval", "screenInterval", "dark"]) fields[key].closest = () => key === "dark" ? fields.content : null;
    input("interval", "45");
    input("screenInterval", "0");
    assert.equal(editor.previews, 1);
    input("dark", "0");
    assert.equal(editor.previews, 2);
    const { body } = save();
    assert.equal(body.interval, 45);
    assert.equal(body.screenInterval, 0);
  }
});

test("switching panels sends shared display fields and only the selected panel's settings", () => {
  const { fields, read } = panelDraft();
  const calendar = read();
  assert.deepEqual(calendar, {
    panel: "calendar", calendarZone: "America/New_York", mondayStart: false,
    calendarEvents: [{ title: "Leap day", date: "2028-02-29", yearly: false }],
    dark: true, rotate180: false,
  });
  assert.ok(fields.interval.disabled && fields.screenInterval.disabled && fields.name.disabled);
  fields.panel.value = "weather";
  assert.deepEqual(read(), {
    panel: "weather", name: "Ink Cove", timezone: "America/New_York", latitude: 38.1234, longitude: -76.543,
    interval: 30, screenInterval: 0, dateStyle: 0, fahrenheit: false, clock12: false,
    dark: true, rotate180: false,
  });
  assert.ok(fields.calendarFields.disabled && !fields.name.disabled);
  fields.panel.value = "calendar";
  assert.deepEqual(read(), calendar);
});

test("yearly events and the week start survive a panel switch", () => {
  const calendarEvents = [{ title: "Leap day", date: "2028-02-29", yearly: true }];
  const { rows, input, read, save } = panelDraft({ calendarEvents, ssid: "Home", mondayStart: true });
  assert.equal(rows[0].querySelector("select").value, "yearly");
  assert.equal(rows[0].querySelector("small").hidden, false);
  input("panel", "weather");
  assert.ok(!("calendarEvents" in read()) && !("mondayStart" in read()));
  input("panel", "calendar");
  assert.deepEqual(read().calendarEvents, calendarEvents);
  assert.equal(read().mondayStart, true);
  rows[0].querySelector("input[type=date]").value = "2028-03-01";
  rows[0].oninput();
  assert.ok(rows[0].querySelector("small").hidden);
  const { body } = save();
  assert.deepEqual(body.calendarEvents, [{ ...calendarEvents[0], date: "2028-03-01" }]);
});

test("changing only a repeat setting prompts before discard", () => {
  const { fields, rows, input, read } = panelDraft();
  rows[0].querySelector("select").value = "yearly";
  assert.equal(read().calendarEvents[0].yearly, true);
  input("panel", "weather");
  assert.ok(fields.panelChange.open);
  fields.discardSwitch.onclick();
  input("panel", "calendar");
  assert.equal(read().calendarEvents[0].yearly, false);
});

for (const lanActive of [true, false]) {
  test((lanActive ? "LAN" : "hotspot") + " lists eight events and saves the chosen order", () => {
    const { fields, rows, save, input, read } = panelDraft({ calendarEvents: [], ssid: "Office", lanActive });
    input("mondayStart", true);
    for (let i = 0; i < 8; ++i) {
      assert.equal(fields.addEvent.disabled, false);
      fields.addEvent.onclick();
      assert.ok(rows[i].open);
      rows[i].querySelector("[data-title]").value = "Event " + i;
      rows[i].querySelector("input[type=date]").value = "2027-04-05";
      rows[i].oninput();
      assert.equal(rows[i].querySelector("b").textContent, "Event " + i);
    }
    assert.ok(fields.addEvent.disabled);
    assert.ok(rows[0].querySelector("[data-up]").disabled && rows[7].querySelector("[data-down]").disabled);
    rows[0].querySelector("[data-down]").onclick();
    rows[2].querySelector("[data-up]").onclick();
    assert.deepEqual(save().body.calendarEvents.map(e => e.title),
      [1, 2, 0, 3, 4, 5, 6, 7].map(i => "Event " + i));
    assert.equal(save().body.mondayStart, true);
    while (rows.length) rows[0].querySelector("[data-remove]").onclick();
    assert.equal(fields.addEvent.disabled, false);
    assert.deepEqual(read().calendarEvents, []);
  });
}

test("calendar time zone and week start can change together without changing events or weather", () => {
  for (const lanActive of [true, false]) {
    const { read, input, save } = panelDraft({ ssid: "Home", lanActive });
    const { calendarEvents } = read();
    input("calendarZone", "Asia/Shanghai");
    input("mondayStart", true);
    const { body } = save();
    assert.deepEqual(body.calendarEvents, calendarEvents);
    assert.equal(body.mondayStart, true);
    assert.equal(body.calendarZone, "Asia/Shanghai");
    assert.ok(!("timezone" in body));
  }
});

test("both image sources work offline without inheriting hidden weather, calendar or network fields", () => {
  const { fields, read, save } = panelDraft({ images: ["ready", "empty", "empty", "ready"], imageSource: "custom" });
  fields.panel.value = "image";
  const image = read();
  assert.deepEqual(image, { panel: "image", imageSource: "custom", imageSlot: 1, dark: true, rotate180: false });
  assert.ok(fields.calendarFields.disabled && fields.location.hidden);
  assert.ok(fields.interval.disabled && fields.screenInterval.disabled && fields.name.disabled);
  assert.ok(!fields.ssid.required && fields.password.disabled);
  assert.ok(!fields.imageField.hidden && !fields.imageSource.disabled && !fields.imageSlot1.disabled);
  assert.deepEqual(save(), { path: "save", body: { ...image, apPassword: "" } });
  fields.imageSource.value = "builtin";
  assert.deepEqual(read(), { panel: "image", dark: true, rotate180: false, imageSource: "builtin" });
  assert.deepEqual(save().body, { panel: "image", dark: true, rotate180: false, imageSource: "builtin", apPassword: "" });
  for (const panel of ["weather", "calendar"]) {
    fields.panel.value = panel;
    const patch = read();
    assert.equal(patch.panel, panel);
    assert.ok(!("imageSource" in patch) && fields.imageField.hidden && fields.imageSource.disabled);
    assert.ok(fields.ssid.required && fields.password.required && !fields.password.disabled);
  }
  fields.panel.value = "image";
  assert.equal(read().imageSource, "builtin");
});

test("a built-in image keeps the existing network and can switch back to a saved image", () => {
  const { fields, read, save } = panelDraft({ images: ["ready", "empty", "empty", "ready"], imageSource: "builtin", ssid: "Office" });
  fields.panel.value = "image";
  read();
  assert.ok(fields.ssid.required && !fields.password.required);
  assert.deepEqual(save().body, {
    panel: "image", imageSource: "builtin", dark: true, rotate180: false, apPassword: "", ssid: "Office", open: false,
    password: "",
  });
  assert.equal(fields.imageSlot1.disabled, false);
  fields.imageSource.value = "4";
  assert.equal(read().imageSource, "custom");
  assert.equal(save().body.imageSource, "custom");
  assert.equal(save().body.imageSlot, 4);
});

test("the display selector restores the saved slot and only offers available pictures", () => {
  const { fields, read, save } = panelDraft({
    panel: "image", images: ["empty", "ready", "corrupt", "ready"], imageSlot: 4, imageSource: "custom",
  });
  assert.equal(read().imageSlot, 4);
  assert.equal(fields.imageSlot3.disabled, true);
  fields.imageSource.value = "2";
  assert.equal(save().body.imageSlot, 2);
  assert.equal(save().body.imageSource, "custom");
});

test("an unavailable custom image leaves Built-in selectable without a USB upload", () => {
  for (const image of ["empty", "incompatible", "corrupt", "io", "full"]) {
    const { fields, read, save } = panelDraft({ images: [image, "ready", "empty", "empty"], imageSource: "custom" });
    fields.panel.value = "image";
    assert.equal(read().imageSource, "builtin");
    assert.equal(fields.imageSlot1.disabled, true);
    assert.equal(fields.imageSlot2.disabled, false);
    if (image === "empty") assert.equal(fields.choosePhoto.hidden, false);
    else assert.match(fields.imageHint.textContent, /USB/);
    assert.equal(save().body.imageSource, "builtin");
  }
});

test("LAN and hotspot send just the UTF-8 patch and 30,000 checked pixels on explicit save", async () => {
  const bytes = new Uint8Array(FRAME_SIZE).fill(0x1b);
  for (const [lan, replace] of [[true, false], [false, false], [false, true]]) {
    const page = session([success(), settings(74)], lan, { bytes }, [replace ? "ready" : "empty"]);
    const patch = { panel: "image", imageSource: "custom", imageSlot: 1 };
    if (!lan) patch.ssid = "\u5bb6";
    await page.finish("image", patch, "Photo saved");
    const call = page.calls[0];
    assert.equal(call.path, "/api/image");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["Content-Type"], "application/octet-stream");
    assert.equal(call.headers["X-InkPanel-Setup"], "abc12345");
    assert.equal(call.headers["X-InkPanel-Revision"], "73");
    assert.equal(call.headers["X-InkPanel-CRC32"], crc32(call.body));
    assert.equal(call.headers["X-InkPanel-Replace"], replace ? "1" : undefined);
    assert.deepEqual(call.body.slice(0, -FRAME_SIZE), new TextEncoder().encode(JSON.stringify(patch)));
    assert.deepEqual(call.body.slice(-FRAME_SIZE), bytes);
    if (lan) assert.equal(page.calls[1].path, "/api/config");
    else assert.equal(page.elements.result.textContent, "Photo saved");
  }
});

test("a lost photo acknowledgement reads back the revision without replaying the image", async () => {
  const page = session([null, settings(74)], true, { bytes: new Uint8Array(FRAME_SIZE) }, ["empty"]);
  await page.finish("image", { panel: "image", imageSource: "custom", imageSlot: 1 });
  assert.deepEqual(page.calls.map(c => c.path), ["/api/image", "/api/config"]);
  assert.equal(page.elements.result.textContent, "Settings changed");
});

function photoDraft(lanActive, confirm, images = ["ready", "empty", "empty", "corrupt"]) {
  const pending = [];
  const draws = [];
  const context = {
    fillRect() {}, drawImage(...args) { draws.push(args); },
    getImageData() { return { data: new Uint8ClampedArray(400 * 300 * 4) }; },
  };
  const editor = panelDraft({ panel: "image", lanActive, images }, confirm, {
    Image: class {
      naturalWidth = 600;
      naturalHeight = 300;
      decode() { return new Promise((resolve, reject) => pending.push({ resolve, reject })); }
    },
    document: { createElement() { return { getContext: () => context }; } },
    clearPreview() {}, paintFrame(bytes, dark) { editor.painted = { bytes, dark }; },
  });
  const { fields } = editor;
  const classes = new Set();
  fields.screen.classList = {
    toggle(key, value) { if (value) classes.add(key); else classes.delete(key); },
    contains: key => classes.has(key), remove: key => classes.delete(key),
  };
  fields.screen.getBoundingClientRect = () => ({ width: 200, height: 150 });
  fields.screen.setPointerCapture = () => {};
  fields.photoFit.closest = () => fields.content;
  function choose() {
    fields.photoFile.files = [new Blob(["file"], { type: "image/jpeg" })];
    const ready = fields.photoFile.onchange();
    return { ready, ...pending.shift() };
  }
  return { editor, fields, choose, draws };
}

test("LAN previews the crop locally and only sends to an empty slot", async () => {
  const { editor, fields, choose, draws } = photoDraft(true);
  const first = choose();
  assert.equal(editor.save(), undefined);
  first.resolve();
  await first.ready;
  assert.equal(fields.photoSlot.value, "2");
  assert.equal(fields.destination1.disabled, true);
  assert.equal(fields.destination4.disabled, true);
  assert.equal(editor.painted.bytes.length, FRAME_SIZE);
  assert.equal(editor.painted.dark, true);
  assert.deepEqual(draws.at(-1).slice(1), [-100, 0, 600, 300]);
  fields.screen.onpointerdown({ pointerId: 5, button: 0, clientX: 50, clientY: 30 });
  fields.screen.onpointermove({ pointerId: 5, clientX: 75, clientY: 25 });
  assert.deepEqual(draws.at(-1).slice(1), [-50, 0, 600, 300]);
  editor.input("photoFit", "contain");
  assert.deepEqual(draws.at(-1).slice(1), [0, 50, 400, 200]);
  editor.input("photoSlot", "1");
  assert.equal(editor.save(), undefined);
  editor.input("photoSlot", "3");
  assert.deepEqual(editor.save(), { path: "image",
    body: { panel: "image", dark: true, rotate180: false, imageSource: "custom", imageSlot: 3 } });
  assert.equal(photoDraft(true, undefined, Array(4).fill("ready")).fields.choosePhoto.hidden, true);
});

test("hotspot requires confirmation before replacing a saved photo, even when its slot stays selected", async () => {
  let accepted = false;
  const { editor, fields, choose } = photoDraft(false, warning => {
    assert.match(warning, /Replace Image 1/);
    return accepted;
  }, Array(4).fill("ready"));
  const next = choose();
  next.resolve();
  await next.ready;
  assert.equal(fields.destination1.disabled, false);
  assert.equal(editor.save(), undefined);
  accepted = true;
  assert.equal(editor.save().path, "image");
  assert.equal(editor.sent.body.imageSlot, 1);
  assert.equal(editor.sent.body.apPassword, "");
});

test("discarding a pending photo, late decodes and failed replacements cannot send stale pixels", async () => {
  const { editor, fields, choose, draws } = photoDraft(true);
  const first = choose(), second = choose();
  first.resolve();
  await first.ready;
  assert.equal(draws.length, 0);
  assert.equal(editor.save(), undefined);
  editor.input("panel", "calendar");
  assert.ok(fields.panelChange.open);
  fields.discardSwitch.onclick();
  second.resolve();
  await second.ready;
  assert.equal(draws.length, 0);
  editor.input("panel", "image");
  const good = choose();
  good.resolve();
  await good.ready;
  const failed = choose();
  failed.reject();
  await failed.ready;
  assert.equal(editor.save(), undefined);
  assert.equal(fields.save.disabled, true);
  fields.cancelPhoto.onclick();
  assert.equal(editor.save().path, "save");
  assert.equal(editor.sent.body.imageSource, "builtin");
});

test("factory reset is unavailable from AP and LAN setup", () => {
  const server = readFileSync(new URL("../../firmware/components/web/web.c", import.meta.url), "ascii");
  assert.doesNotMatch(server, /\/api\/reset|settings_reset\s*\(|config_reset\s*\(/);
  assert.doesNotMatch(html, /factoryReset|finish\('reset'/);
});

test("AP closes after five minutes, including a suspended tab", async () => {
  for (const resume of ["timer", "visibility", "save"]) {
    const page = session([]);
    page.showIdleTime();
    page.advance(299999, false);
    assert.ok(page.elements.done.hidden);
    page.advance(1, resume === "timer");
    if (resume === "visibility") page.listeners.visibilitychange();
    if (resume !== "save") assert.equal(page.elements.done.hidden, false);
    await page.finish("save", {}, "Saved");
    assert.equal(page.elements.result.textContent, "Setup timed out");
    assert.ok(page.elements.controls.disabled && page.elements.close.disabled);
    assert.ok(page.elements.idle.hidden);
    assert.equal(page.calls.length, 0);
  }
});

test("AP extends setup only on real activity, including tab changes", async () => {
  const page = session([Response.json({ ok: true })]);
  page.showIdleTime();
  page.listeners.click({ isTrusted: false });
  page.advance(289000);
  assert.equal(page.calls.length, 0);
  page.listeners.click({ isTrusted: true });
  page.advance(1);
  await new Promise(resolve => setImmediate(resolve));
  page.advance(11000);
  assert.deepEqual(page.calls.map(c => c.path), ["/api/activity"]);
  assert.ok(page.elements.done.hidden);
  page.advance(289000);
  assert.equal(page.elements.result.textContent, "Setup timed out");
});

test("late activity and preview replies cannot extend an expired setup", async () => {
  for (const path of ["activity", "preview"]) {
    let respond;
    const page = session([new Promise(resolve => { respond = resolve; })]);
    page.showIdleTime();
    page.advance(299000);
    const result = page.request(path, {});
    page.advance(1000, false);
    respond(path === "activity" ? Response.json({ ok: true }) : new Response(new Uint8Array(30000)));
    await assert.rejects(result);
    assert.equal(page.elements.result.textContent, "Setup timed out");
    assert.ok(page.elements.controls.disabled);
  }
});

test("a page uses one setup ID even when a new session has the same settings revision", async () => {
  const headers = { "X-InkPanel-Setup": "a9bd21ef" };
  const page = session([Response.json({ revision: 73, lanActive: false, schedule: manual }, { headers }), Response.json({ ok: true }),
    Response.json({ error: "Setup closed." }, { status: 403 })], null);
  await page.load();
  await page.request("activity", {});
  await page.finish("save", {}, "Saved");
  assert.ok(!page.calls[0].headers?.["X-InkPanel-Setup"]);
  for (const call of page.calls.slice(1)) assert.equal(call.headers["X-InkPanel-Setup"], "a9bd21ef");
  assert.equal(page.elements.result.textContent, "Session ended");
  assert.ok(page.elements.controls.disabled);
});

test("a Wi-Fi switch can be cancelled before leaving the hotspot", () => {
  let warning;
  const editor = panelDraft({ ssid: "Home" }, text => { warning = text; return false; });
  editor.input("ssid", "Guest");
  editor.input("password", "testing1");
  assert.equal(editor.save(), undefined);
  assert.match(warning, /Wi-Fi.*close setup/i);
  assert.equal(editor.fields.ssid.value, "Guest");
});

const headers = { "X-InkPanel-Setup": "00001a2b" };
const settings = revision => Response.json({ revision, lanActive: true, panel: "image" }, { headers });
const success = () => Response.json({ ok: true });

test("hotspot setup keeps network, password and exit controls", async () => {
  const page = session([Response.json({ revision: 73, lanActive: false, panel: "image" }, { headers })], null);
  await page.load();
  assert.equal(page.elements.idle.hidden, false);
  assert.equal(page.elements.close.hidden, false);
  assert.equal(page.elements.hotspot.hidden, false);
  assert.equal(page.elements.network.hidden, false);
  assert.equal(page.elements.apPassword.disabled, false);
  assert.equal(page.elements.save.textContent, "Save & exit");
  assert.ok(page.elements.scan.started);
});

test("a scan reports its failure, and a late reply does not replace the result of a save", async () => {
  const page = session([Response.json({ job: 2, stage: "failed", error: "wifi" }), Response.json({ error: "Setup closed." }, { status: 403 })]);
  assert.equal((await page.request("networks", {})).stage, "failed");
  page.elements.controls.disabled = true;
  await assert.rejects(page.request("networks"), /superseded/);
  assert.ok(page.elements.done.hidden);
});

test("LAN has no idle countdown, activity requests or network controls", async () => {
  const page = session([settings(73)], null);
  await page.load();
  page.showIdleTime();
  page.listeners.click({ isTrusted: true });
  page.advance(24 * 3600 * 1000);
  page.listeners.visibilitychange();
  const { elements } = page;
  assert.deepEqual(page.calls.map(call => call.path), ["/api/config"]);
  assert.ok(elements.done.hidden && elements.idle.hidden && !elements.setup.hidden);
  assert.equal(elements.networkFold.open, false);
  assert.ok(elements.network.hidden && elements.hotspot.hidden && !elements.scan.started);
  for (const id of ["ssid", "password", "open", "apPassword"]) assert.equal(elements[id].disabled, true);
  assert.equal(elements.save.textContent, "Save & apply");
  assert.ok(elements.close.hidden && elements.close.disabled);
});

test("LAN never serializes hidden network or management fields for any panel", () => {
  for (const panel of ["image", "weather", "calendar"]) {
    const editor = panelDraft({ lanActive: true, panel });
    editor.input("ssid", "Guest");
    editor.input("password", "guest-test");
    editor.input("apPassword", "testpassword");
    assert.deepEqual(editor.save().body, editor.read());
  }
});

test("a LAN save reloads settings, keeps editing open and uses the new revision", async () => {
  const page = session([settings(73), success(), settings(74), success(), settings(75)], null);
  await page.load();
  await page.finish("save", { dateStyle: 1 });
  assert.equal(page.elements.saved.textContent, "Saved");
  assert.ok(page.elements.done.hidden && !page.elements.controls.disabled);
  await page.finish("save", { dateStyle: 2 });
  assert.deepEqual(page.calls.map(c => c.path), ["/api/config", "/api/save", "/api/config", "/api/save", "/api/config"]);
  assert.equal(page.calls[1].headers["X-InkPanel-Revision"], "73");
  assert.equal(page.calls[3].headers["X-InkPanel-Revision"], "74");
  assert.ok(page.elements.done.hidden && page.elements.close.hidden);
});

test("a stale LAN tab must reload after the device restarts", async () => {
  const page = session([settings(73), Response.json({ error: "Reload" }, { status: 403 })], null);
  await page.load();
  await page.finish("save", { dateStyle: 2 });
  assert.equal(page.elements.result.textContent, "Session ended");
  assert.ok(page.elements.controls.disabled && !page.elements.reload.hidden);
  assert.equal(page.calls.length, 2);
});
