import assert from "node:assert/strict";
import test from "node:test";

import { exportPreferences, MAX_PREFERENCES_BYTES, parsePreferences, validatePreferences } from "../src/configure/preferences.ts";
import { manual } from "./runtime-fixture.mjs";

const location = { name: "Inkvale", latitude: 51.234567, longitude: 12.345678, timezone: "Europe/Berlin" };
const publicFields = {
  panel: "calendar", imageSource: "custom", imageSlot: 3, dark: true, rotate180: false,
  interval: 15, screenInterval: 60, dateStyle: 0, fahrenheit: false, clock12: true,
  calendarZone: "America/New_York",
  calendarEvents: [{ title: 'Launch: "A" \\ B', date: "2028-02-29", yearly: true }], mondayStart: true,
};
const privateFields = {
  ssid: "example", password: "secret", apPassword: "private", open: true,
  lanSetup: true, revision: 42, images: ["ready", "empty", "empty", "empty"],
  imageBytes: [1, 2], status: {}, futureOption: "hidden",
};
const file = (preferences, extra) => JSON.stringify({ format: "inkpanel", version: 1, preferences, ...extra });

test("exports only portable preferences, with exact weather coordinates by opt-in", () => {
  const draft = Object.freeze({ ...publicFields, ...location, ...privateFields, deviceName: "desk" });
  const encoded = exportPreferences(draft);
  assert.deepEqual(JSON.parse(encoded), JSON.parse(file(publicFields)));
  assert.deepEqual(parsePreferences(encoded), publicFields);
  assert.deepEqual(parsePreferences(exportPreferences(draft, true)), { ...publicFields, ...location });
  assert.deepEqual(parsePreferences(exportPreferences(draft, "false")), publicFields);
  assert.deepEqual(parsePreferences(exportPreferences(draft, false, true)), { ...publicFields, deviceName: "desk" });
  assert.deepEqual(parsePreferences(exportPreferences(draft, true, true)), { ...publicFields, ...location, deviceName: "desk" });
  assert.deepEqual(parsePreferences(file({ deviceName: "a" })), { deviceName: "a" });
  assert.deepEqual(parsePreferences(file({ deviceName: "d".repeat(24) })), { deviceName: "d".repeat(24) });
});

test("a partial import keeps events together and respects their order", () => {
  const patch = parsePreferences(file({ dateStyle: 0, mondayStart: false }));
  assert.deepEqual(patch, { dateStyle: 0, mondayStart: false });
  const draft = { ...publicFields, ...location, ...patch };
  assert.equal(validatePreferences(draft), draft);
  assert.deepEqual(parsePreferences(file({ calendarEvents: [] })), { calendarEvents: [] });
  const events = Array.from({ length: 8 }, (_, i) => ({ title: "Event " + i, date: "2027-01-01", yearly: i % 2 === 0 }));
  assert.deepEqual(parsePreferences(exportPreferences({ calendarEvents: events })), { calendarEvents: events });
  assert.throws(() => validatePreferences({ calendarEvents: [...events, events[0]] }));
  const duplicate = file({ calendarEvents: events }).replace('"date"', '"\\u0064ate":"2028-02-01","date"');
  assert.throws(() => parsePreferences(duplicate), /duplicate/);
});

test("a reference can target a custom image without including its pixels", () => {
  const decoded = parsePreferences(exportPreferences({ panel: "image", imageSource: "custom", imageSlot: 4, imageBytes: [1] }));
  assert.deepEqual(decoded, { panel: "image", imageSource: "custom", imageSlot: 4 });
});

test("schedules round trip as a unit and reject malformed or duplicate fields", () => {
  const entry = { at: "06:30", target: "image4" };
  const schedule = { ...manual, mode: "schedule", entries: [entry, { at: "23:59", target: "weather" }],
    quietStart: "23:00", quietEnd: "00:00", rotation: ["calendar", "image2", "builtin"] };
  const values = { ...publicFields, schedule };
  assert.deepEqual(parsePreferences(exportPreferences(values)), values);
  const repeated = file({ schedule }).replace('"at"', '"\\u0061t":"06:30","at"');
  assert.throws(() => parsePreferences(repeated), /duplicate/);
  for (const changes of [
    { zone: "Europe Berlin" }, { mode: "timer" }, { mode: "rotation", rotation: [] },
    { interval: "30" }, { interval: 29 }, { quietEnd: "" }, { quietStart: "00:00" },
    { entries: [] }, { entries: Array(9).fill(entry) }, { entries: [entry, entry] },
    { entries: [...schedule.entries].reverse() }, { entries: [null] }, { extra: true },
    { rotation: ["image1", "image1"] }, { rotation: ["image0"] },
    ...[{ at: "6:00" }, { at: "24:00" }, { at: "22:60" }, { target: "image" }, { id: 1 }]
      .map(override => ({ entries: [{ ...entry, ...override }] })),
  ]) assert.throws(() => parsePreferences(file({ schedule: { ...schedule, ...changes } })), /schedule/);
});

test("unsupported keys are rejected at both levels without repeating their contents", () => {
  for (const key of [...Object.keys(privateFields), "__proto__", "toString", "constructor"]) {
    const secret = { [key]: "hidden-value" };
    for (const json of [file({ dark: false, ...secret }), file({ dark: false }, secret)]) {
      assert.throws(() => parsePreferences(json), error => !error.message.includes("hidden-value"));
    }
  }
  assert.throws(() => parsePreferences('{"password":hidden-value}'), /^Error: The file contains invalid JSON/);
});

test("invalid envelopes, unsupported versions and ambiguous JSON do not become edits", () => {
  for (const text of [null, "", "[]", "null", "{}", file(null), file([]), file({}), file("hello"),
    file({ dark: true }, { format: "device" }), file({ dark: true }, { version: 2 }),
    file({ dark: true }, { version: "1" })]) {
    assert.throws(() => parsePreferences(text));
  }
  const valid = file({ dark: true });
  assert.throws(() => parsePreferences(valid.replace('"dark"', '"\\u0064ark":false,"dark"')), /duplicate/);
  assert.throws(() => parsePreferences(valid.replace('"version"', '"version":1,"version"')), /duplicate/);
});

test("files are bounded in UTF-8 bytes", () => {
  const limit = file({ dark: true }).padEnd(MAX_PREFERENCES_BYTES);
  assert.deepEqual(parsePreferences(limit), { dark: true });
  assert.throws(() => parsePreferences(limit + " "), /16 KiB/);
  assert.throws(() => parsePreferences(limit.slice(0, -1) + "\u20ac"), /16 KiB/);
});

test("invalid field values fail before import or export", () => {
  const cases = {
    deviceName: ["", "example.local", "Example", "-a", "a-", "a b", "x".repeat(25), null],
    panel: ["forecast", {}, 0], imageSource: ["photo", null], imageSlot: [0, 5, 1.5, "1", null], interval: [14, 181, 15.5],
    screenInterval: [null, "15", -1, 45, 181, 60.5],
    dateStyle: [-1, 3, "1"], dark: ["false"], fahrenheit: [1], rotate180: [null],
    clock12: [[]], latitude: [90.01, "1"], longitude: [-181, {}], timezone: ["?", "Not/AZone", ["UTC"]],
    name: [" ", "x".repeat(64), "A\nB"], calendarZone: ["Europe/Nowhere", ["UTC"]],
    mondayStart: [0, "false"],
    calendarEvents: [null, false, {}, [null], [{}], [{ date: "2028-02-29", title: "" }],
      ...[{ date: "" }, { date: "2027-02-29" }, { date: "2028-13-31" }, { date: "2100-01-01" }, { date: 2000 },
        { yearly: 0 }, { title: "\u2600" }, { title: "\t" }, { title: "a".repeat(25) }, { ssid: "secret" },
      ].map(bad => [{ ...publicFields.calendarEvents[0], ...bad }])],
  };
  for (const [key, invalid] of Object.entries(cases)) {
    for (const value of invalid) {
      const patch = { [key]: value };
      assert.throws(() => parsePreferences(file(patch)), key);
      assert.throws(() => exportPreferences(patch, true, true), key);
    }
  }
});
