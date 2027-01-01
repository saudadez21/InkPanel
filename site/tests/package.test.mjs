import assert from "node:assert/strict";
import test from "node:test";

import { compareVersions, inspectDevice, loadFirmware } from "../src/firmware/package.ts";
import { base, fixture, hash, image } from "./firmware-fixture.mjs";
import { table } from "./partitions.mjs";

test("validate all three binaries from the same site subdirectory", async t => {
  const { files, manifest } = fixture(t);
  const result = await loadFirmware(base);
  assert.deepEqual(result.manifest, manifest);
  for (const [key, entry] of Object.entries(manifest.images)) {
    assert.deepEqual(result.images[key], new Uint8Array(files[entry.file]));
  }
});

test("reject incompatible targets, write plans, paths and sizes before fetching binaries", async t => {
  const { manifest, requests } = fixture(t);
  const original = structuredClone(manifest);
  for (const change of [
    m => m.schema++,
    m => m.chip = "esp32",
    m => m.board = "other",
    m => m.flash_bytes *= 2,
    m => m.layout = "dual-ota",
    m => m.layout = "inkpanel-4m-factory-256k",
    m => m.version = "../1.0.0",
    m => m.images.app.file = "https://example.org/inkpanel.bin",
    m => m.images.app.size = 0x370001,
    m => m.images.app.offset = 0x380000,
    m => m.images.app.offset = 0x9000,
    m => m.images.bootloader.size = 0x8001,
    m => m.images["partition-table"].offset++,
    m => m.images.nvs = {},
    m => m.images.userdata = {},
    m => m.install.write.pop(),
    m => m.install.write.push("userdata"),
    m => m.update.write = ["userdata"],
    m => m.update.write.push("bootloader"),
    m => m.update.require_match.pop(),
    m => m.install.erase_all = true,
  ]) {
    Object.assign(manifest, structuredClone(original));
    change(manifest);
    await assert.rejects(loadFirmware(base), /package|plan|entry/);
  }
  assert.ok(requests.every(name => name === "manifest.json"));
});

test("reject a missing download and a failed checksum", async t => {
  const { files } = fixture(t);
  files["inkpanel.bin"][50] ^= 1;
  await assert.rejects(loadFirmware(base), /Checksum/);
  delete files["inkpanel.bin"];
  await assert.rejects(loadFirmware(base), /download/);
});

test("reject wrong tables, chips and versions even with updated file hashes", async t => {
  const { files, manifest } = fixture(t);
  for (const layout of ["dual-ota", "missing-userdata"]) {
    files["partition-table.bin"] = table(layout);
    manifest.images["partition-table"].sha256 = hash(files["partition-table.bin"]).toString("hex");
    await assert.rejects(loadFirmware(base), /partition table/);
  }
  files["partition-table.bin"] = table();
  manifest.images["partition-table"].sha256 = hash(files["partition-table.bin"]).toString("hex");
  manifest.version = "1.0.0";
  await assert.rejects(loadFirmware(base), /version/);
  manifest.version = "0.1.0-dev.3";
  files["inkpanel.bin"][12] = 0;
  manifest.images.app.sha256 = hash(files["inkpanel.bin"]).toString("hex");
  await assert.rejects(loadFirmware(base), /ESP32-C6/);
});

function reader(boot, partitions, app) {
  return async (offset, size) => {
    assert.ok(offset + size <= 0x9000 || (offset === 0x10000 && size <= 288));
    const bytes = new Uint8Array(size).fill(0xff);
    const data = new Map([[0, boot], [0x8000, partitions], [0x10000, app]]).get(offset);
    if (data) bytes.set(data.subarray(0, size));
    return bytes;
  };
}

test("accept an earlier InkPanel app only with the same factory table and bootloader", async t => {
  fixture(t);
  const firmware = await loadFirmware(base);
  const app = image(false, "0.1.0-dev.1");
  const boot = image(true);
  const read = reader(boot, table(), app);
  assert.deepEqual(await inspectDevice(firmware, read), {
    layout: "factory", bootMatches: true, canUpdate: true, version: "0.1.0-dev.1",
  });
  boot[60] ^= 1;
  assert.equal((await inspectDevice(firmware, read)).canUpdate, false);
  boot[60] ^= 1;
  app.write("not-ours", 80);
  assert.deepEqual(await inspectDevice(firmware, read), {
    layout: "factory", bootMatches: true, canUpdate: false, version: null,
  });
  const empty = await inspectDevice(firmware, reader(boot, table()));
  assert.equal(empty.canUpdate, false);
});

test("only erased headers with an erased partition table count as blank", async t => {
  fixture(t);
  const firmware = await loadFirmware(base);
  const damaged = table();
  damaged[18] ^= 1;
  for (const [read, layout] of [
    [reader(), "blank"],
    [reader(image(true)), "incompatible"],
    [reader(undefined, undefined, image()), "incompatible"],
    [reader(image(true), damaged, image()), "incompatible"],
    [reader(image(true), table("dual-ota"), image()), "incompatible"],
    [reader(image(true), table("missing-userdata"), image()), "incompatible"],
  ]) {
    assert.deepEqual(await inspectDevice(firmware, read), {
      layout, bootMatches: false, canUpdate: false, version: null,
    });
  }
});

test("propagate an incomplete read or disconnected port", async t => {
  fixture(t);
  const firmware = await loadFirmware(base);
  await assert.rejects(inspectDevice(firmware, async () => new Uint8Array(100)), /Incomplete/);
  await assert.rejects(inspectDevice(firmware, async () => { throw new Error("unplugged"); }), /unplugged/);
});

test("versions compare like semantic versions", () => {
  const order = ["0.1.0-alpha", "0.1.0-alpha.1", "0.1.0-alpha.beta", "0.1.0-dev.3", "0.1.0-dev.10", "0.1.0-dev.10.1", "0.1.0", "0.1.1-dev.1", "0.2.0", "0.10.0", "1.0.0"];
  for (const [i, a] of order.entries()) for (const [j, b] of order.entries()) {
    assert.equal(Math.sign(compareVersions(a, b)), Math.sign(i - j), `${a} and ${b}`);
  }
});
