import assert from "node:assert/strict";
import test from "node:test";

import { connect } from "../src/firmware/serial.ts";
import { board } from "./board.mjs";
import { table } from "./partitions.mjs";

const app = Buffer.alloc(512);
app.set([0xe9, 1, 2, 0x20]);
app[12] = 13;
app[23] = 1;
app.writeUInt32LE(256, 28);
app.writeUInt32LE(0xabcd5432, 32);
app.write("0.1.0-dev.3", 48);
app.write("inkpanel", 80);
const bootloader = Buffer.alloc(21504, 0x23);
const firmware = { images: { bootloader, "partition-table": table(), app } };

test("install writes and verifies three separate images, then pulses RTS once", async t => {
  const { memory, writes, checks, port, signals } = board(t);
  const session = await connect(port);
  memory.fill(0x5a, 0x9000, 0x10000);
  memory.fill(0x96, 0x380000);
  const progress = [];
  await session.write(firmware, "install", amount => progress.push(amount));
  assert.deepEqual(writes, [[0, 21504], [0x8000, 3072], [0x10000, 512]]);
  assert.deepEqual(checks, writes);
  assert.ok(memory.subarray(0x9000, 0x10000).every(byte => byte === 0x5a));
  assert.ok(memory.subarray(0x380000).every(byte => byte === 0x96));
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(progress, progress.toSorted((a, b) => a - b));
  await session.close();
  await session.close();
  assert.deepEqual(signals.filter(s => "requestToSend" in s).map(s => s.requestToSend), [true, false]);
  assert.equal(port.close.mock.callCount(), 1);
});

test("update rechecks all three headers, writing only the app", async t => {
  const { memory, writes, checks, port } = board(t);
  memory.set(bootloader);
  memory.set(table(), 0x8000);
  memory.set(app, 0x10000);
  memory.write("0.1.0-dev.0", 0x10000 + 48);
  memory.fill(0x5a, 0x9000, 0x10000);
  memory.fill(0x96, 0x380000);
  const session = await connect(port);
  await session.write(firmware, "update");
  assert.deepEqual(writes, [[0x10000, 512]]);
  assert.deepEqual(checks, writes);
  assert.deepEqual(memory.subarray(0x10000, 0x10200), app);
  assert.ok(memory.subarray(0x9000, 0x10000).every(byte => byte === 0x5a));
  assert.ok(memory.subarray(0x380000).every(byte => byte === 0x96));
  await session.close();
});

for (const layout of ["dual-ota", "missing-userdata"]) {
  test(layout + " rejects updates and full installation leaves NVS and userdata ranges intact", async t => {
    const { memory, writes, port } = board(t);
    memory.set(bootloader);
    memory.set(table(layout), 0x8000);
    memory.set(app, 0x10000);
    memory.fill(0xab, 0x9000, 0x10000);
    memory.fill(0x76, 0x380000);
    const update = await connect(port);
    await assert.rejects(update.write(firmware, "update"), /Nothing was written/);
    assert.deepEqual(writes, []);

    const install = await connect(port);
    await install.write(firmware, "install");
    await install.close();
    assert.deepEqual(memory.subarray(0x8000, 0x8c00), table());
    assert.ok(memory.subarray(0x9000, 0x10000).every(byte => byte === 0xab));
    assert.ok(memory.subarray(0x380000).every(byte => byte === 0x76));
  });
}

for (const mode of ["install", "update"]) {
  test(mode + " with a full-size app stops at the userdata boundary", async t => {
    const { memory, writes, port } = board(t);
    memory.set(bootloader);
    memory.set(table(), 0x8000);
    memory.set(app, 0x10000);
    memory.fill(0x51, 0x9000, 0x10000);
    memory.fill(0xa7, 0x380000);
    const session = await connect(port);
    const full = Buffer.alloc(0x370000, 0x4d);
    full.set(app);
    await session.write({ images: { ...firmware.images, app: full } }, mode);
    await session.close();
    assert.deepEqual(writes.at(-1), [0x10000, 0x370000]);
    assert.equal(memory[0x37ffff], 0x4d);
    assert.ok(memory.subarray(0x9000, 0x10000).every(byte => byte === 0x51));
    assert.ok(memory.subarray(0x380000).every(byte => byte === 0xa7));
  });

  test(mode + " stops before any write if the app reaches into userdata", async t => {
    const { memory, writes, port } = board(t);
    memory.set(bootloader);
    memory.set(table(), 0x8000);
    memory.set(app, 0x10000);
    const session = await connect(port);
    const images = { ...firmware.images, app: Buffer.alloc(0x370004) };
    await assert.rejects(session.write({ images }, mode), /Invalid size/);
    assert.deepEqual(writes, []);
  });
}

for (const [description, options, reason] of [
  ["wrong chip", { chip: 5 }, /Wrong chip/],
  ["8 MiB", { id: 0x174046 }, /4 MiB/],
  ["unknown flash capacity", { id: 0xffffff }, /4 MiB/],
  ["secure boot", { flags: 1 }, /security/],
  ["secure download", { flags: 4 }, /security/],
  ["encrypted flash", { crypt: 1 }, /security/],
  ["missing stub", { noStub: true }, /flasher/],
]) {
  test("reject " + description + " before flashing", async t => {
    const { port, writes } = board(t, options);
    await assert.rejects(connect(port), reason);
    assert.deepEqual(writes, []);
    assert.equal(port.close.mock.callCount(), 1);
  });
}

for (const layout of ["blank", "unknown"]) {
  test("reject an app-only write with " + layout + " partition data", async t => {
    const { port, writes, memory } = board(t);
    if (layout === "unknown") {
      memory.set(bootloader);
      memory.set(table(), 0x8000);
      memory.set(app, 0x10000);
      memory[0x8010] ^= 1;
    }
    const session = await connect(port);
    await assert.rejects(session.write(firmware, "update"), /Nothing was written/);
    assert.deepEqual(writes, []);
    assert.equal(port.close.mock.callCount(), 1);
  });
}

test("fail before writing if the partition table exceeds one sector", async t => {
  const { port, writes } = board(t);
  const session = await connect(port);
  const images = { ...firmware.images, "partition-table": Buffer.alloc(4100) };
  await assert.rejects(session.write({ images }, "install"), /Invalid size/);
  assert.deepEqual(writes, []);
});

test("a bad on-device checksum prevents subsequent writes", async t => {
  const { port, writes } = board(t, { badWrite: true });
  const session = await connect(port);
  await assert.rejects(session.write(firmware, "install"), /MD5/);
  assert.deepEqual(writes, [[0, 21504]]);
  assert.equal(port.close.mock.callCount(), 1);
});

test("reject a corrupt inspection packet", async t => {
  const { port } = board(t, { badRead: true });
  const session = await connect(port);
  await assert.rejects(session.read(0x8000, 4096), /verification failed/);
  assert.equal(port.close.mock.callCount(), 1);
});

test("unplug during a read ACK releases the writer and port", async t => {
  const { port } = board(t, { unplug: true });
  const session = await connect(port);
  await assert.rejects(session.read(0x8000, 4096), /unplugged/);
  assert.equal(port.writable.locked, false);
  assert.equal(port.close.mock.callCount(), 1);
});
