import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { unzip, verify } from "../tools/firmware/unpack.mjs";
import { fixture } from "./firmware-fixture.mjs";

/** A ZIP like the released one: each file compressed, without folders. */
function zip(files) {
  const parts = [], list = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const body = deflateRawSync(data), head = Buffer.alloc(30), entry = Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50, 0);
    entry.writeUInt32LE(0x02014b50, 0);
    for (const [block, at] of [[head, 8], [entry, 10]]) {
      block.writeUInt16LE(8, at);
      block.writeUInt32LE(crc32(data), at + 6);
      block.writeUInt32LE(body.length, at + 10);
      block.writeUInt32LE(data.length, at + 14);
      block.writeUInt16LE(name.length, at + 18);
    }
    entry.writeUInt32LE(offset, 42);
    parts.push(head, Buffer.from(name), body);
    list.push(entry, Buffer.from(name));
    offset += head.length + name.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...list, end]);
}

function release(t) {
  const { files, manifest } = fixture(t);
  const all = { ...files, "manifest.json": Buffer.from(JSON.stringify(manifest)), "licenses.txt": Buffer.from("MIT") };
  all["SHA256SUMS.txt"] = Buffer.from(Object.entries(all)
    .map(([name, data]) => createHash("sha256").update(data).digest("hex") + "  " + name + "\n").join(""));
  return all;
}

test("a complete USB package is accepted with its files unchanged", async t => {
  const files = release(t);
  const { version, files: read } = await verify(zip(files));
  assert.equal(version, "0.1.0-dev.3");
  for (const [name, data] of Object.entries(files)) assert.ok(read.get(name).equals(data), name);
});

test("a changed, missing or extra file stops the copy", async t => {
  const files = release(t);
  const changed = Buffer.from(files["inkpanel.bin"]);
  changed[50] ^= 1;
  await assert.rejects(verify(zip({ ...files, "inkpanel.bin": changed })), /Wrong checksum: inkpanel.bin/);
  const { "licenses.txt": _, ...rest } = files;
  await assert.rejects(verify(zip(rest)), /Missing/);
  assert.throws(() => unzip(zip({ ...files, "../index.html": Buffer.from("x") })), /Unexpected file/);
  assert.throws(() => unzip(Buffer.from("no zip")), /not a ZIP/);
});
