import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { table } from "./partitions.mjs";

export const base = new URL("https://example.test/InkPanel/firmware/");
export const hash = bytes => createHash("sha256").update(bytes).digest();

export function image(boot = false, version = "0.1.0-dev.3") {
  const size = boot ? 80 : 256;
  const bytes = Buffer.alloc(32 + size + 16 + 32);
  bytes.set([0xe9, 1, 2, 0x20]);
  bytes[12] = 13;
  bytes[23] = 1;
  bytes.writeUInt32LE(size, 28);
  if (boot) {
    bytes[32] = 0x50;
    bytes.write("v6.1.1", 40);
  } else {
    bytes.writeUInt32LE(0xabcd5432, 32);
    bytes.write(version, 48);
    bytes.write("inkpanel", 80);
    bytes.write("v6.1.1", 144);
  }
  bytes[bytes.length - 33] = bytes.subarray(32, 32 + size).reduce((a, b) => a ^ b, 0xef);
  bytes.set(hash(bytes.subarray(0, -32)), bytes.length - 32);
  return bytes;
}

export function fixture(t) {
  const files = { "bootloader.bin": image(true), "partition-table.bin": table(), "inkpanel.bin": image() };
  function entry(file, offset) {
    return { file, offset, size: files[file].length, sha256: hash(files[file]).toString("hex") };
  }
  const manifest = {
    schema: 1, board: "seeed-xiao-esp32c6", chip: "esp32c6", flash_bytes: 0x400000,
    layout: "inkpanel-4m-factory-512k", version: "0.1.0-dev.3",
    images: {
      bootloader: entry("bootloader.bin", 0),
      "partition-table": entry("partition-table.bin", 0x8000),
      app: entry("inkpanel.bin", 0x10000),
    },
    install: { write: ["bootloader", "partition-table", "app"] },
    update: { require_match: ["bootloader", "partition-table"], write: ["app"] },
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.ok(url.href.startsWith(base.href));
    const name = url.href.slice(base.href.length);
    requests.push(name);
    if (name === "manifest.json") return Response.json(manifest);
    return files[name] ? new Response(files[name]) : new Response(null, { status: 404 });
  });
  return { files, manifest, requests };
}
