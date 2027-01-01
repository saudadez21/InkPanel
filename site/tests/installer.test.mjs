import assert from "node:assert/strict";
import test from "node:test";
import { startInstaller } from "../src/firmware/installer.ts";
import { usbError } from "../src/usb/errors.ts";
import { board } from "./board.mjs";
import { base, fixture, image } from "./firmware-fixture.mjs";

// Use the same in-memory serial board and verified downloads as the lower-level tests.
function page(t) {
  const { files } = fixture(t);
  const { port, memory, writes, checks } = board(t);
  const fields = new Map();
  function field(id) {
    if (!fields.has(id)) fields.set(id, {
      textContent: "", classList: { toggle() {} }, removeAttribute() {}, focus() {},
    });
    return fields.get(id);
  }
  const serial = {
    requestPort: t.mock.fn(async () => port),
    addEventListener(type, listener) { this[type] = listener; },
  };
  const lock = t.mock.fn();
  const globals = {
    document: { baseURI: new URL("../firmware.html", base), getElementById: field },
    window: { addEventListener(type, fn) { this[type] = fn; } }, navigator: { serial },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  function agree() {
    field("ack").checked = true;
    field("ack").onchange();
  }
  return { field, files, port, serial, writes, memory, checks, lock, agree };
}

test("update reviews installed and target versions, then releases USB before offering setup", async t => {
  const { field, port, memory, writes, files, lock } = page(t);
  memory.set(files["bootloader.bin"]);
  memory.set(files["partition-table.bin"], 0x8000);
  memory.set(image(false, "0.1.0-dev.1"), 0x10000);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("installed").textContent, "v0.1.0-dev.1");
  assert.equal(field("latest").textContent, "v0.1.0-dev.3");
  assert.equal(field("files").textContent, "App");
  assert.equal(field("text").textContent, "Settings and pictures stay on the board.");
  assert.equal(writes.length, 0);
  const closing = Promise.withResolvers();
  const released = Promise.withResolvers();
  port.close.mock.mockImplementation(() => {
    closing.resolve();
    return released.promise;
  });
  const writing = field("write").onclick();
  await closing.promise;
  assert.equal(field("configure").hidden, true);
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [true]);
  released.resolve();
  await writing;
  assert.deepEqual(writes.map(([offset]) => offset), [0x10000]);
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [false]);
  assert.equal(field("configure").hidden, false);
  assert.match(field("text").textContent, /USB port.*Configure.*review the saved settings/);
  assert.doesNotMatch(field("text").textContent, /mountain/);
});

test("leaving during the port picker invalidates the selection even after returning", async t => {
  const { field, serial, port, lock, writes } = page(t);
  await startInstaller(lock);
  const picker = Promise.withResolvers();
  serial.requestPort.mock.mockImplementationOnce(() => picker.promise);
  const pending = field("connect").onclick();
  await window.pagehide();
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [false]);
  await field("connect").onclick();
  picker.resolve(port);
  await pending;
  assert.equal(port.open.mock.callCount(), 1);
  assert.equal(field("write").hidden, false);
  await window.pagehide();
  assert.equal(port.close.mock.callCount(), 1);
  assert.equal(writes.length, 0);
});

test("navigation waits for a late installer open to release the port and skips review", async t => {
  const { field, port, lock, writes } = page(t);
  await startInstaller(lock);
  const started = Promise.withResolvers(), opened = Promise.withResolvers();
  port.open.mock.mockImplementationOnce(() => {
    started.resolve();
    return opened.promise;
  });
  const connecting = field("connect").onclick();
  await started.promise;
  const leaving = window.pagehide();
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [true]);
  opened.resolve();
  await Promise.all([leaving, connecting]);
  assert.equal(port.close.mock.callCount(), 1);
  assert.equal(field("connect").hidden, false);
  assert.equal(field("write").hidden, true);
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [false]);
  assert.equal(writes.length, 0);
});

test("a confirmed write keeps exclusive access through verification if the page is hidden", async t => {
  const { field, port, lock, writes, checks, agree } = page(t);
  await startInstaller(lock);
  await field("connect").onclick();
  agree();
  const writing = field("write").onclick();
  await window.pagehide();
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [true]);
  assert.equal(port.close.mock.callCount(), 0);
  await writing;
  assert.deepEqual(checks, writes);
  assert.equal(writes.length, 3);
  assert.equal(port.close.mock.callCount(), 1);
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [false]);
});

test("a blank board installation explains the mountain before USB configuration", async t => {
  const { field, agree } = page(t);
  await startInstaller(() => {});
  await field("connect").onclick();
  agree();
  await field("write").onclick();
  assert.equal(field("configure").hidden, false);
  assert.match(field("text").textContent, /mountain landscape.*To set up InkPanel.*USB port.*Configure/);
});

test("an unknown layout offers only a full installation and asks for a backup", async t => {
  const { field, memory, writes, checks, lock } = page(t);
  memory[0x8000] = 1;
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("installed").textContent, "Unknown");
  assert.equal(field("files").textContent, "Bootloader, partition table, app");
  assert.match(field("text").textContent, /may overwrite/);
  assert.equal(field("consent").hidden, false);
  assert.equal(field("write").disabled, true);
  await field("write").onclick();
  assert.equal(writes.length, 0);
  field("ack").checked = true;
  field("ack").onchange();
  await field("write").onclick();
  assert.deepEqual(writes.map(([offset]) => offset), [0, 0x8000, 0x10000]);
  assert.deepEqual(checks, writes);
  assert.equal(field("configure").hidden, false);
  assert.match(field("text").textContent, /To set up InkPanel.*USB port.*Configure/);
  assert.doesNotMatch(field("text").textContent, /mountain/);
});

test("known partitions with a different bootloader still require installation consent", async t => {
  const { field, memory, files, writes, lock } = page(t);
  memory.set(files["partition-table.bin"], 0x8000);
  memory.set(image(), 0x10000);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.match(field("text").textContent, /skips InkPanel's settings and pictures.*back up/);
  assert.equal(field("write").disabled, true);
  await field("cancel").onclick();
  assert.equal(writes.length, 0);
  assert.equal(field("connect").hidden, false);
});

test("blank board review handles unplugging, then a failed port release on retry", async t => {
  const { field, port, serial, writes, lock, agree } = page(t);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("installed").textContent, "None found");
  assert.equal(field("consent").hidden, false);
  await serial.disconnect({ target: port });
  assert.equal(writes.length, 0);
  assert.equal(field("title").textContent, "USB disconnected");
  assert.equal(field("configure").hidden, true);
  field("again").onclick();
  await field("connect").onclick();
  agree();
  port.close.mock.mockImplementation(() => { throw new Error("unplugged"); });
  await field("write").onclick();
  assert.equal(field("title").textContent, "Restart InkPanel");
  assert.equal(field("configure").hidden, true);
});

test("download failure, canceled picker and busy port give distinct retry paths", async t => {
  const { field, serial, port, lock, writes } = page(t);
  fetch.mock.mockImplementationOnce(() => { throw new TypeError("Failed to fetch"); });
  await startInstaller(lock);
  assert.equal(serial.requestPort.mock.callCount(), 0);
  assert.match(field("text").textContent, /internet connection/);
  await field("again").onclick();
  serial.requestPort.mock.mockImplementationOnce(() => { throw new DOMException("", "NotFoundError"); });
  await field("connect").onclick();
  assert.match(field("notice").textContent, /No port/);
  port.open.mock.mockImplementationOnce(() => { throw new DOMException("", "NetworkError"); });
  await field("connect").onclick();
  assert.match(field("notice").textContent, /busy/);
  assert.equal(port.close.mock.callCount(), 0);
  assert.equal(writes.length, 0);
  port.open.mock.mockImplementationOnce(async () => {
    await serial.disconnect({ target: port });
    throw new DOMException("", "NetworkError");
  });
  await field("connect").onclick();
  assert.match(field("notice").textContent, /disconnected/);
  assert.match(usbError(new DOMException("", "SecurityError"), false), /Allow serial/);
  assert.equal(usbError(new Error("Wrong chip.")), "Wrong chip.");
});

test("the installed version can be written again, app only", async t => {
  const { field, memory, files, writes, lock } = page(t);
  memory.set(files["bootloader.bin"]);
  memory.set(files["partition-table.bin"], 0x8000);
  memory.set(image(), 0x10000);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("title").textContent, "Up to date");
  assert.equal(field("write").textContent, "Reinstall");
  assert.equal(field("consent").hidden, true);
  assert.equal(writes.length, 0);
  await field("write").onclick();
  assert.deepEqual(writes.map(([offset]) => offset), [0x10000]);
  assert.equal(field("title").textContent, "Installed");
});

test("a board without firmware is not called empty, and data on it needs consent", async t => {
  const { field, memory, writes, lock, agree } = page(t);
  // Far from the parts that are read before the installation.
  memory[0x20000] = 0x41;
  await startInstaller(lock);
  await field("connect").onclick();
  assert.match(field("text").textContent, /No firmware was found.*may overwrite/);
  assert.doesNotMatch(field("text").textContent, /empty/);
  assert.equal(field("write").disabled, true);
  await field("write").onclick();
  assert.equal(writes.length, 0);
  assert.equal(memory[0x20000], 0x41);
  agree();
  await field("write").onclick();
  assert.equal(writes.length, 3);
});

test("going back to an older version is named as such and needs consent", async t => {
  const { field, memory, files, writes, lock, agree } = page(t);
  memory.set(files["bootloader.bin"]);
  memory.set(files["partition-table.bin"], 0x8000);
  memory.set(image(false, "0.1.0-dev.10"), 0x10000);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("title").textContent, "Older version");
  assert.equal(field("write").textContent, "Install older version");
  assert.equal(field("write").disabled, true);
  await field("write").onclick();
  assert.equal(writes.length, 0);
  agree();
  await field("write").onclick();
  assert.deepEqual(writes.map(([offset]) => offset), [0x10000]);
});

test("a newer app with another bootloader is an older version and a full installation at once", async t => {
  const { field, memory, files, writes, lock } = page(t);
  memory.set(files["partition-table.bin"], 0x8000);
  memory.set(image(false, "0.1.0-dev.10"), 0x10000);
  await startInstaller(lock);
  await field("connect").onclick();
  assert.equal(field("title").textContent, "Older version");
  assert.match(field("text").textContent, /newer version.*back up/);
  assert.equal(field("files").textContent, "Bootloader, partition table, app");
  assert.equal(field("write").textContent, "Install older version");
  assert.equal(field("write").disabled, true);
  assert.equal(writes.length, 0);
});
