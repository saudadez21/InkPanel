import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { displayName, locationCode, parseLocationCode, zoneName } from "../src/place/code.ts";

// Exercise the actual offline importer embedded in the device's settings page.
const html = readFileSync(new URL("../../firmware/components/web/index.html", import.meta.url), "utf8");
const parser = html.match(/function timeZoneError\(timezone\).*?(?=function checkLocationCode\()/s)[0];
const parse = runInNewContext(parser + "\nparseLocationCode");
const place = Object.freeze({
  latitude: 37.123456, longitude: -77.765432, timezone: "America/New_York", name: "Paperhaven",
});

test("USB and phone setup resolve mixed-case names and aliases to device-supported spellings", () => {
  const phoneZone = runInNewContext(parser + "\nzoneName");
  const table = readFileSync(new URL("../../firmware/components/calendar/generated/zones.inc", import.meta.url), "utf8");
  const known = new Set(Array.from(table.matchAll(/\{"([^"]+)",/g), match => match[1]));
  assert.ok(known.size > 400);
  for (const id of known) {
    const typed = id.toUpperCase();
    const zone = zoneName(typed);
    assert.equal(phoneZone(typed), zone, id);
    if (zone) assert.ok(known.has(zone), typed + " became " + zone);
  }
  for (const typed of ["US/eastern", "asia/kolkata", "asia/SHANGHAI"]) {
    assert.ok(known.has(zoneName(typed)));
    assert.equal(phoneZone(typed), zoneName(typed));
  }
});

test("the device imports INKLOC1 codes with default and custom precision", () => {
  const code = "INKLOC1|37.12|-77.77|America/New_York|Paperhaven";
  assert.equal(locationCode(place), code);
  assert.deepEqual({ ...parse(code) }, { ...place, latitude: 37.12, longitude: -77.77 });
  const other = { latitude: -32.4567, longitude: 150.1234, timezone: "Australia/Sydney", name: "Southfen" };
  assert.deepEqual({ ...parse(locationCode(other, 4)) }, other);
});

test("changing precision always rounds from the original coordinates", () => {
  const exact = locationCode(place, 6);
  assert.deepEqual({ ...parse(exact) }, place);
  for (let p = 1; p <= 6; p++) {
    const code = locationCode(place, String(p));
    assert.equal(parse(code).error, undefined);
    assert.deepEqual(parseLocationCode(code), { ...parse(code) });
    for (const field of code.split("|").slice(1, 3)) assert.equal(field.split(".")[1].length, p);
  }
  assert.equal(locationCode(place, 6), exact);
});

test("USB and phone setup reject malformed location codes", () => {
  for (const code of [
    "INKLOC2|40|-75|UTC|City", "INKLOC1|40|-75|Mars/Base|City", "INKLOC1|91|-75|UTC|City",
    "INKLOC1|40|1e1|UTC|City", "INKLOC1|40|-75|UTC|A|B", "INKLOC1|40|-75|UTC|",
  ]) {
    assert.ok(parse(code).error);
    assert.throws(() => parseLocationCode(code));
  }
});

test("decimal ties, signed zero, carry and tiny geolocation numbers", () => {
  const encode = (latitude, longitude, p) => locationCode({ latitude, longitude, timezone: "UTC", name: " Test " }, p);
  assert.equal(encode(1.005, "-1.005"), "INKLOC1|1.01|-1.01|UTC|Test");
  assert.equal(encode("89.9999995", "-179.9999995", 6), "INKLOC1|90.000000|-180.000000|UTC|Test");
  assert.equal(encode("-0.004", -0), "INKLOC1|0.00|0.00|UTC|Test");
  assert.equal(encode(-4e-7, 5e-7, 6), "INKLOC1|0.000000|0.000001|UTC|Test");
  assert.equal(encode(" +.5 ", "-001.2"), "INKLOC1|0.50|-1.20|UTC|Test");
  assert.equal(encode("1.004999999999999999", "1.005000000000000001"), "INKLOC1|1.00|1.01|UTC|Test");
  assert.equal(parse(encode(-90, 180)).timezone, "UTC");
});

test("invalid coordinates, time zones, precision and display names identify the bad field", () => {
  const invalid = {
    latitude: ["", ".", null, false, "  ", "90.000000000000001", NaN, -90.0001, "1,2", "1e1"],
    longitude: [undefined, " -180.000000000000001 ", "180.001", 181, {}, Infinity, "0xFF"],
    timezone: ["", "UTC|A", "Mars/Base", "+02:00", "A".repeat(48), "America/New York", null],
    name: ["", "  ", "\u58a8\u6e7e", "A|B", "A\nB", "A".repeat(64), null],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) assert.throws(() => locationCode({ ...place, [field]: value }), { field });
  }
  for (const p of [0, 7, 1.5, "two", null, true]) {
    assert.throws(() => locationCode(place, p), { field: "precision" });
  }
  const longest = { ...place, name: "A".repeat(63), timezone: "Etc/GMT+5" };
  assert.deepEqual({ ...parse(locationCode(longest, 6)) }, longest);
});

test("suggest readable search names without silently changing typed names", () => {
  assert.equal(displayName(" M\u00e3ro Vale "), "Maro Vale");
  assert.equal(displayName("L\u2019A\u00ff-des-Brumes"), "L'Ay-des-Brumes");
  assert.equal(displayName("\u58a8\u6e7e"), "");
  assert.equal(displayName("A|B"), "");
  assert.equal(displayName(undefined), "");
  assert.throws(() => locationCode({ ...place, name: "Brum\u00e9a" }), { field: "name" });
});
