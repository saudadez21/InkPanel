import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";

import { diagnostics, isStatus, openRuntime } from "../src/configure/runtime.ts";
import { applyProgress, describeChanges } from "../src/configure/progress.ts";
import { board, editableHello, hello, management, manual, recoveryHello, status } from "./runtime-fixture.mjs";

test("a saved revision is distinct from a completed frame, setup or a later save", () => {
  const target = { revision: 12, panel: "weather" };
  const state = { ...status, saved_revision: 12, revision: 11, apply: "shown" };
  const check = changes => applyProgress(target, { ...state, ...changes });
  assert.ok(check({}).pending);
  state.revision = 12;
  for (const apply of ["connecting", "syncing", "fetching", "refreshing", "waiting"]) {
    assert.ok(check({ apply }).pending, apply);
  }
  assert.equal(check({ saved_revision: 13 }).warning, true);
  assert.equal(check({ apply: "failed" }).warning, true);
  assert.match(check({ apply: "failed", last_error: "wifi_failed" }).message, /Wi-Fi/);
  assert.match(check({ has_ip: false }).message, /cached/);
  assert.match(check({ apply: "setup" }).message, /setup/);
  assert.match(check({ apply: "skipped" }).message, /skipped/);
  assert.match(check({}).message, /updated/);
  assert.match(check({ weather: "failed", last_error: "weather_failed" }).message, /No new forecast/);
  assert.doesNotMatch(check({ activeTarget: "calendar", weather: "failed", last_error: "weather_failed" }).message, /forecast/);
  assert.match(check({ weather: "failed", apply: "waiting", last_error: "weather_timeout" }).message, /timed out/);
  for (const apply of ["waiting", "connecting", "syncing", "shown", "skipped"]) {
    const expired = check({ weather: "expired", has_ip: false, apply });
    assert.ok(expired.warning);
    assert.match(expired.message, /Forecast expired/);
  }
  target.panel = "image";
  assert.match(check({ apply: "connecting" }).message, /Loading image/);
  assert.match(check({ apply: "refreshing" }).message, /Updating the display/);
  assert.ok(check({ apply: null }).pending);
  assert.match(check({ activeTarget: "weather", has_ip: false }).message, /cached/);
  assert.equal(check({ activeTarget: "image4", has_ip: false }).warning, undefined);
});

test("a rotation waiting only for empty slots gives an actionable hint", () => {
  const target = { revision: 7, panel: null, rotation: ["image4", "image2"], images: ["ready", "empty", "ready", "empty"] };
  const state = { ...status, activeTarget: null, apply: "waiting" };
  const result = applyProgress(target, state);
  assert.ok(result.warning && !result.pending);
  assert.match(result.message, /picture.*selected slots/);
  assert.ok(applyProgress(target, { ...state, revision: 6 }).pending);
  assert.ok(applyProgress({ ...target, rotation: null }, state).pending);
  const mixed = { ...target, rotation: ["image2", "weather"] };
  assert.match(applyProgress(mixed, { ...state, apply: "no_wifi" }).message, /Add a Wi-Fi network/);
  for (const other of ["image1", "builtin", "calendar", "weather"]) {
    assert.ok(applyProgress({ ...target, rotation: ["image2", other] }, state).pending);
  }
  assert.match(applyProgress(target, { ...state, activeTarget: "image2", apply: "shown" }).message, /updated/);
});

test("status requires every field, including idle measurements and recovery state", () => {
  const idle = {
    ...status, uptime_ms: 0, has_ip: false, time_synced: false, weather: "idle", weather_age_s: null,
    display: "idle", refresh: null, busy_ms: null, revision: 0, saved_revision: 0, apply: null,
  };
  assert.match(diagnostics(idle), /forecast_stack: 0/);
  assert.ok(isStatus({ ...status, weather: "expired" }));
  assert.ok(isStatus({ ...status, activeTarget: null, quiet: true }));
  assert.ok(isStatus({ ...status, activeTarget: "builtin", quiet: false }));
  assert.ok(!isStatus({ ...status, activeTarget: "Image 5" }));
  assert.ok(!isStatus({ ...status, quiet: 1 }));
  for (const key of Object.keys(idle)) {
    const incomplete = { ...idle };
    delete incomplete[key];
    assert.throws(() => diagnostics(incomplete), /protocol 1/, key);
  }
  assert.throws(() => diagnostics({ ...status, reset_id: 42 }), /protocol 1/);
});

test("push status distinguishes an active frame from its last outcome", () => {
  const check = push => isStatus({ ...status, push });
  assert.ok(check(status.push));
  for (const state of ["shown", "skipped"]) {
    assert.ok(check({ frame: 1, active: true, state }));
    assert.ok(check({ frame: 1, active: false, state }));
  }
  for (const state of ["queued", "refreshing", "failed"]) {
    assert.ok(check({ frame: 0x7fffffff, active: false, state }));
    assert.equal(check({ frame: 1, active: true, state }), false);
  }
  for (const frame of [0, -1, 0x80000000, "1", 1.5]) {
    assert.equal(check({ frame, active: true, state: "shown" }), false);
  }
  for (const push of [null, {}, { ...status.push, frame: 1 }, { ...status.push, active: true },
    { frame: 1, active: "true", state: "shown" }, { frame: 1, active: false, state: "Not a state" }]) {
    assert.equal(check(push), false);
  }
});

test("diagnostics copy only validated codes and numeric measurements", () => {
  const extra = {
    ssid: "Home", password: "secret", apPassword: "hotspot", hostname: "example.local",
    latitude: 30.5, longitude: -71.25, name: "City", image: "bytes", events: ["raw serial text"],
    activeTarget: "image2", quiet: true, schedule: { zone: "America/New_York" },
  };
  const known = { ...status, last_error: "busy_timeout", min_heap: 10000, usb_stack: 2500, tx_dropped: 5 };
  const output = diagnostics({ ...known, ...extra, ip: "192.0.2.20" });
  assert.equal(output, diagnostics(known));
  assert.match(output, /busy_timeout/);
  assert.match(output, /busy_ms: 1610/);
  assert.match(output, /usb_stack: 2500/);
  assert.match(output, /tx_dropped: 5/);
  assert.match(output, /network: online/);
  assert.doesNotMatch(output, /192\.0\.2/);
  for (const tx_dropped of [-1, 0.5, 0x100000000, "5"]) {
    assert.throws(() => diagnostics({ ...known, tx_dropped }), /protocol 1/);
  }
  for (const key of ["min_heap", "last_error", "apply", "config_issue", "busy_ms", "network", "ip", "weather_last_s", "weather_error"]) {
    assert.throws(() => diagnostics({ ...known, [key]: "raw serial text" }), /protocol 1/);
  }
});

test("damaged settings can be reset once and a lost ACK is followed by a status read", async t => {
  let recovered = false;
  const { port, requests } = board(t, ({ op, reply, send, request }) => {
    if (op === "hello" && !recovered) reply.result = recoveryHello;
    if (op === "config.recover") {
      assert.equal(request.confirm, 41);
      recovered = true;
      return;
    }
    if (op === "status") reply.result = { ...status, revision: 0, saved_revision: 0, apply: null,
      config_issue: recovered ? "restart" : "corrupt", last_error: recovered ? null : "config_unavailable",
      reset_id: recovered ? 0 : 41 };
    send(JSON.stringify(reply) + "\n");
  });
  const session = await openRuntime(port, { timeout: 50 });
  const current = await session.status();
  assert.equal(current.config_issue, "corrupt");
  assert.doesNotMatch(diagnostics(current), /reset_id/);
  await assert.rejects(session.resetSettings(current.reset_id), { code: "unconfirmed" });
  assert.equal((await session.status()).config_issue, "restart");
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.recover", "hello", "status"]);
  await session.close();
});

const idleSignals = [{ requestToSend: false }, { dataTerminalReady: false }];

test("exchange read-only requests with reset lines released before the handshake", async t => {
  const events = [];
  const { port, requests } = board(t, ({ reply, op, send, line }) => {
    assert.deepEqual(port.setSignals.mock.calls.map(call => call.arguments[0]), idleSignals);
    if (op === "hello") assert.ok(line.startsWith("!\n"));
    const stale = JSON.stringify({ ...reply, id: 0, ok: false });
    const record = JSON.stringify(reply).padEnd(3072) + "\r\n";
    send("ESP LOG\n{}\n{invalid json}\n" + stale + "\n");
    send(Buffer.from([0xff, 0xee, 10]));
    send("inkpanel: password\ninkpanel: station SECRET\ninkpanel: station\n");
    send('{"v":2,"event":"station"}\n{"v":1,"event":"not_an_event"}\n');
    send('{"v":1,"id":0,"event":"station"}\n{"v":1,"event":"weather_ready"}\n');
    for (const byte of Buffer.from(record)) send([byte]);
  });
  const device = await openRuntime(port, { onEvent: e => events.push(e) });
  assert.deepEqual(device.info, hello);
  assert.equal(device.version, 1);
  assert.equal(device.config, undefined);
  assert.equal(device.readImage, undefined);
  assert.equal(device.save, undefined);
  assert.equal(device.saveImage, undefined);
  assert.equal(device.clearImage, undefined);
  assert.equal(device.prepareReset, undefined);
  assert.equal(device.factoryReset, undefined);
  assert.equal(device.resetSettings, undefined);
  assert.deepEqual(await device.status(), status);
  assert.deepEqual(events, ["weather_ready"]);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status"]);
  assert.notEqual(requests[0].id, requests[1].id);
  await device.close();
  await device.close();
  assert.equal(port.setSignals.mock.callCount(), 2);
  assert.equal(port.close.mock.callCount(), 1);
});

for (const problem of ["rejection", "timeout", "abort"]) {
  test("signal setup " + problem + " closes the port before any handshake", async t => {
    const { port, requests } = board(t);
    const cancel = new AbortController();
    port.setSignals.mock.mockImplementationOnce(async () => {
      if (problem === "timeout") return new Promise(() => {});
      if (problem === "abort") cancel.abort();
      else throw new Error("Signals unavailable");
    });
    await assert.rejects(openRuntime(port, { signal: cancel.signal, timeout: 50 }));
    assert.equal(port.setSignals.mock.callCount(), 1);
    assert.equal(port.close.mock.callCount(), 1);
    assert.deepEqual(requests, []);
  });
}

test("validated JSON events arrive between requests and do not expose log contents", async t => {
  const events = [];
  const { port, send } = board(t);
  const device = await openRuntime(port, { onEvent: event => events.push(event) });
  send('{"v":1,"event":"display_full","ssid":"SECRET"}\n{"v":1,"event":"SECRET"}\n');
  send('{"v":1,"event":"display_failed","event":"display_full"}\n{"v":1,"event":"station"}\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["display_full", "station"]);
  await device.close();
});

test("skip an oversized line through LF without accepting a false reply", async t => {
  const { port } = board(t, ({ send, reply }) => {
    const invalid = JSON.stringify({ ...reply, ok: false });
    send(invalid.padEnd(3073) + "\n" + "x".repeat(3600));
    send(invalid + "\n" + JSON.stringify(reply) + "\n");
  });
  const device = await openRuntime(port);
  assert.deepEqual(device.info, hello);
  await device.close();
});

test("ignore repeated fields, including escaped keys inside a save confirmation", async t => {
  const { port } = editable(t, ({ op }, reply, send) => {
    if (op !== "config.set") return;
    const ack = JSON.stringify({ ...reply, result: { saved: true, revision: 99 } });
    send(ack.replace('"id":', '"id":0,"id":') + "\n");
    send(ack.replace('"saved":', '"\\u0073aved":false,"saved":') + "\n");
  });
  const session = await openRuntime(port);
  t.after(() => session.close());
  assert.equal((await session.save(config.revision, { dark: true })).revision, config.revision + 1);
});

test("allow one request at a time and reject commands after close", async t => {
  const { port, requests } = board(t);
  const device = await openRuntime(port);
  const reading = device.status();
  await assert.rejects(device.status(), /already in progress/);
  assert.deepEqual(await reading, status);
  await device.close();
  await assert.rejects(device.status(), /disconnected/);
  assert.equal(requests.length, 2);
});

for (const [problem, override] of [
  ["wrong version", { v: 2 }],
  ["unsupported command", { ok: false, error: "unknown_operation" }],
  ["malformed identity", { result: { ...hello, width: 800 } }],
  ["weather-only firmware", { result: { ...hello, panels: ["weather"] } }],
  ["missing image panel", { result: { ...hello, panels: ["weather", "calendar"] } }],
  ["missing status capability", { result: { ...hello, capabilities: ["monitor", "config"] } }],
  ["missing monitor capability", { result: { ...hello, capabilities: ["status", "config"] } }],
  ["incompatible slot count", { result: { ...hello, limits: { ...hello.limits, slots: 1 } } }],
  ["missing image list permission", { result: { ...editableHello,
    permissions: editableHello.permissions.filter(op => op !== "image.list") } }],
  ["missing limits", { result: { ...hello, limits: undefined } }],
  ["incompatible chunk size", { result: { ...hello, limits: { ...hello.limits, chunk: 512 } } }],
  ["unknown encoding", { result: { ...hello, limits: { ...hello.limits, encoding: "raw" } } }],
  ["missing permissions", { result: { ...hello, permissions: undefined } }],
  ["missing status permission", { result: { ...hello, permissions: ["hello"] } }],
  ["partial transfer access", { result: { ...editableHello,
    permissions: editableHello.permissions.filter(op => op !== "transfer.write") } }],
  ["incomplete network access", { result: { ...editableHello,
    permissions: editableHello.permissions.filter(op => op !== "network.cancel") } }],
  ["incomplete push access", { result: { ...editableHello,
    permissions: editableHello.permissions.filter(op => op !== "display.resume") } }],
  ["unadvertised push", { result: { ...editableHello,
    capabilities: editableHello.capabilities.filter(key => key !== "push") } }],
  ["push without transfer access", { result: { ...hello, capabilities: [...hello.capabilities, "push"],
    permissions: [...hello.permissions, "display.show", "display.resume", "display.refresh"] } }],
  ["unadvertised reset", { result: { ...hello, permissions: [...hello.permissions, "system.reset"] } }],
]) {
  test(problem + " releases USB with no bootloader fallback", async t => {
    const { port, requests } = board(t, ({ send, reply }) => send(JSON.stringify({ ...reply, ...override }) + "\n"));
    await assert.rejects(openRuntime(port), /protocol 1/);
    assert.deepEqual(port.setSignals.mock.calls.map(call => call.arguments[0]), idleSignals);
    assert.equal(port.close.mock.callCount(), 1);
    assert.deepEqual(requests.map(r => r.op), ["hello"]);
  });
}

// Protocol 1 as later firmware could extend it. The Python client uses the same sample.
test("newer firmware keeps USB connected and names what this page does not know", async t => {
  const newer = JSON.parse(await readFile(new URL("../../tests/protocol/newer.json", import.meta.url)));
  const events = [];
  const { port, send } = editable(t, ({ op }, reply) => {
    if (op === "hello") reply.result = newer.hello;
    if (op === "status") reply.result = newer.status;
    if (op === "config.set") {
      delete reply.result;
      Object.assign(reply, newer.error);
    }
    if (op === "network.scan") reply.result = newer.job;
    if (op === "network.status") reply.result = newer.failed;
    if (op === "config.get") {
      reply.result.images = newer.config.images;
      reply.result.layout = newer.config.layout;
      reply.result.settings.brightness = newer.config.settings.brightness;
      reply.result.settings.calendarZone = newer.config.settings.calendarZone;
    }
  });
  const session = await openRuntime(port, { onEvent: event => events.push(event) });
  assert.deepEqual(await session.status(), newer.status);
  assert.match(diagnostics(newer.status), /last_error: battery_low\nnetwork: roaming/);
  assert.equal((await session.config()).images[3], "archived");
  assert.equal((await session.networkScan()).stage, "portal");
  assert.equal((await session.networkStatus(3)).error, "captive_portal");
  await assert.rejects(session.save(config.revision, { dark: true }), { code: "battery_low", message: /battery_low/ });
  for (const event of newer.events) send(JSON.stringify(event) + "\n");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["station"]);
  assert.equal(port.close.mock.callCount(), 0);
  await session.close();
});

test("new setting choices leave only status and diagnostics available", async t => {
  for (const [changes, field] of [
    [{ panel: "news" }, "panel"],
    [{ schedule: { ...manual, mode: "sunrise" } }, "schedule"],
    [{ schedule: { ...manual, rotation: ["news"] } }, "schedule"],
    [{ imageSource: "remote" }, "image source"],
    [{ interval: 240 }, "weather fetch interval"],
    [{ screenInterval: 45 }, "screen interval"],
    [{ dateStyle: 3 }, "date format"],
  ]) {
    const { port, requests } = editable(t, ({ op }, reply) => {
      if (op === "config.get") Object.assign("panel" in changes ? reply.result : reply.result.settings, changes);
    });
    const session = await openRuntime(port);
    assert.equal(await session.config(), null);
    assert.match(session.readOnlyReason, new RegExp(field));
    await assert.rejects(session.save(config.revision, { dark: true }), /cannot edit/);
    assert.deepEqual(await session.status(), status);
    assert.deepEqual(requests.map(r => r.op), ["hello", "config.get", "status"]);
    await session.close();
  }
});

test("reject unknown status data without reflecting error strings", async t => {
  const { port } = board(t, ({ send, reply, op }) => {
    if (op === "status") reply.result = { ...status, last_error: "password SECRET" };
    send(JSON.stringify(reply) + "\n");
  });
  const device = await openRuntime(port);
  await assert.rejects(device.status(), error => !error.message.includes("SECRET") && /protocol 1/.test(error.message));
  assert.equal(port.close.mock.callCount(), 1);
});

for (const stall of ["write", "read"]) {
  test("timeout covers stalled " + stall + " and releases both stream locks", { timeout: 1000 }, async t => {
    const { port } = board(t, () => stall === "write" ? new Promise(() => {}) : undefined);
    await assert.rejects(openRuntime(port, { timeout: 25 }), /No response/);
    assert.equal(port.readable.locked || port.writable.locked, false);
    assert.equal(port.close.mock.callCount(), 1);
  });
}

test("unplug while reading status, then reconnect to the same port", async t => {
  let unplug = true;
  const { port } = board(t, ({ send, reply, op }) => {
    if (unplug && op === "status") port.dispatchEvent(new Event("disconnect"));
    else send(JSON.stringify(reply) + "\n");
  });
  const onDisconnect = t.mock.fn();
  const device = await openRuntime(port, { onDisconnect });
  await assert.rejects(device.status(), /disconnected/);
  assert.equal(onDisconnect.mock.callCount(), 1);
  unplug = false;
  const next = await openRuntime(port, { onDisconnect });
  assert.deepEqual(await next.status(), status);
  await next.close();
  assert.equal(onDisconnect.mock.callCount(), 1);
  assert.deepEqual(port.setSignals.mock.calls.map(call => call.arguments[0]), [...idleSignals, ...idleSignals]);
  assert.equal(port.close.mock.callCount(), 2);
});

test("busy port is never closed by the failed session", async t => {
  const { port } = board(t);
  port.open = async () => { throw new Error("Port already open"); };
  await assert.rejects(openRuntime(port), /Close other serial tools/);
  assert.equal(port.setSignals.mock.callCount(), 0);
  assert.equal(port.close.mock.callCount(), 0);
});

const config = {
  revision: 4101, panel: "weather", images: ["empty", "empty", "empty", "empty"],
  settings: {
    ssid: "Cafe \u2600", open: true, name: "Ink Cove", latitude: 38.1234, longitude: -76.543,
    timezone: "America/New_York", fahrenheit: false, clock12: false, dateStyle: 0,
    dark: false, rotate180: false, interval: 30, screenInterval: 0, lanSetup: false,
    deviceName: "inkpanel",
    schedule: manual,
    calendarZone: "America/New_York", calendarEvents: [], mondayStart: false, imageSource: "custom", imageSlot: 3,
  },
};
const raster = Buffer.from(Array.from({ length: 30000 }, (_, i) => i % 256));

function editable(t, handler = () => {}) {
  return board(t, ({ op, reply, send, request }) => {
    if (op === "hello") {
      send('{"v":1,"id":0,"ok":false,"error":"invalid_request"}\n');
      reply.result = editableHello;
    }
    if (op === "config.get") reply.result = structuredClone(config);
    if (op === "image.read") reply.result = { frame: 512, bytes: 30000, crc32: checksum };
    if (op === "transfer.read") {
      const { offset } = request;
      reply.result = { frame: 512, offset, data: raster.subarray(offset, offset + 400).toString("hex") };
    }
    if (op === "config.set") reply.result = { saved: true, revision: config.revision + 1 };
    if (handler(request, reply, send) === false) return;
    const record = Buffer.from(JSON.stringify(reply) + "\n");
    for (let i = 0; i < record.length; i += 59) send(record.subarray(i, i + 59));
  });
}

test("USB settings require a valid numeric screen interval", async t => {
  for (const value of [undefined, "60", -1, null, 1.5]) {
    const { port } = editable(t, ({ op }, reply) => {
      if (op === "config.get") reply.result.settings.screenInterval = value;
    });
    const session = await openRuntime(port);
    await assert.rejects(session.config(), /protocol 1/);
  }
});

test("management status rejects invalid addresses and inconsistent state", async t => {
  for (const patch of [
    { hostname: "wrong.local/path" }, { ip: "192.0.2.5@other" }, { ip: null },
    { enabled: false }, { mdns: "false" }, { active: 1 },
  ]) {
    const { port } = editable(t, ({ op }, reply) => {
      if (op === "management.status") reply.result = { ...management, ...patch };
    });
    const session = await openRuntime(port);
    await assert.rejects(session.managementStatus(), /protocol 1/);
    assert.equal(port.close.mock.callCount(), 1);
  }
});

test("management unavailable leaves the USB editor connected", async t => {
  const { port } = editable(t, ({ op }, reply) => {
    if (op === "management.status") Object.assign(reply, { ok: false, error: "unavailable" });
  });
  const session = await openRuntime(port);
  await assert.rejects(session.managementStatus(), { code: "unavailable" });
  assert.deepEqual(await session.config(), config);
  await session.close();
});

test("reject invalid network progress without echoing data or accepting another job", async t => {
  for (const extra of [
    { job: 12 }, { stage: "SECRET" }, { error: "SECRET" }, { ip: "192.0.2.256" },
    { rssi: 140 }, { elapsed_ms: -1 }, { stage: "done", ssids: ["a".repeat(33)] },
    { stage: "done", ssids: ["\n"] }, { stage: "failed", error: null }, { stage: "done" },
  ]) {
    const { port } = editable(t, ({ op }, reply) => {
      if (op === "network.status") reply.result = {
        job: 11, stage: "wifi", ip: null, rssi: null, elapsed_ms: 0, error: null, ...extra,
      };
    });
    const session = await openRuntime(port);
    await assert.rejects(session.networkStatus(11), e => /protocol 1/.test(e.message) && !e.message.includes("SECRET"));
    assert.equal(port.close.mock.callCount(), 1);
  }
});

test("busy and expired network jobs do not close the USB editor", async t => {
  const { port } = editable(t, ({ op }, reply) => {
    if (op.startsWith("network.")) Object.assign(reply, { ok: false, error: op === "network.scan" ? "busy" : "stale_job" });
  });
  const session = await openRuntime(port);
  await assert.rejects(session.networkScan(), { code: "busy" });
  await assert.rejects(session.networkCancel(8), { code: "stale_job" });
  assert.deepEqual(await session.config(), config);
  await session.close();
});

test("download the saved image in order, then save settings explicitly", async t => {
  const { port, requests } = editable(t);
  const session = await openRuntime(port);
  assert.deepEqual(await session.config(), config);
  const patch = { name: "Custom", dark: true, dateStyle: 1 };
  const result = await session.readImage(config.revision, 3);
  assert.deepEqual(Buffer.from(result.bytes), raster);
  assert.equal(requests.length, 3 + 75);
  assert.deepEqual(requests.slice(0, 3).map(r => r.op), ["hello", "config.get", "image.read"]);
  assert.equal(requests[2].revision, config.revision);
  assert.equal(requests[2].slot, 3);
  for (const [i, req] of requests.slice(3).entries()) {
    assert.deepEqual(req, { v: 1, id: req.id, op: "transfer.read", frame: 512, offset: i * 400 });
  }
  assert.deepEqual(await session.save(config.revision, patch), { saved: true, revision: 4102 });
  assert.equal(requests.at(-1).op, "config.set");
  assert.deepEqual(requests.at(-1).patch, patch);
  assert.equal(requests.at(-1).revision, config.revision);
  await session.close();
});

test("a changed pixel rejects the entire download and permits a new read", async t => {
  let corrupt = true;
  const { port, requests } = editable(t, ({ op, offset }, reply) => {
    if (corrupt && op === "transfer.read" && offset === 0) {
      reply.result.data = "80" + reply.result.data.slice(2);
      corrupt = false;
    }
  });
  const session = await openRuntime(port);
  await assert.rejects(session.readImage(config.revision, 3), { code: "invalid_chunk" });
  assert.deepEqual(Buffer.from((await session.readImage(config.revision, 3)).bytes), raster);
  assert.equal(requests.some(r => r.op === "config.set"), false);
  await session.close();
});

const calendar = {
  calendarZone: "America/New_York",
  calendarEvents: [{ date: "2028-02-29", title: "Leap day", yearly: true }], mondayStart: false,
};

test("conflict notices compare event values and their order without exposing titles", () => {
  const events = [calendar.calendarEvents[0], { title: "Private", date: "2028-02-29", yearly: false }];
  const old = { ...config, settings: { ...config.settings, calendarEvents: events } };
  const copy = structuredClone(old);
  assert.doesNotMatch(describeChanges(old, copy), /calendar/);
  copy.settings.calendarEvents.reverse();
  assert.match(describeChanges(old, copy), /calendar/);
  assert.doesNotMatch(describeChanges(old, copy), /Private|Leap day/);
});

function calendarBoard(t, fields = {}, panel = "calendar") {
  return editable(t, ({ op }, reply) => {
    if (op === "config.get") {
      reply.result.panel = panel;
      Object.assign(reply.result.settings, calendar, fields);
    }
  });
}

test("save a calendar change at the current revision without any image transfer", async t => {
  const { port, requests } = calendarBoard(t);
  const session = await openRuntime(port);
  const current = await session.config();
  assert.equal(current.panel, "calendar");
  assert.deepEqual(current.settings, { ...config.settings, ...calendar });
  const patch = { panel: "calendar", ...calendar, calendarZone: "UTC", mondayStart: true };
  await session.save(current.revision, patch);
  assert.deepEqual(requests.map(r => r.op), ["hello", "config.get", "config.set"]);
  assert.equal(requests.at(-1).revision, current.revision);
  assert.deepEqual(requests.at(-1).patch, patch);
  await session.close();
});

test("all eight escaped events fit in one request alongside other preferences", async t => {
  const { port, requests } = calendarBoard(t);
  const session = await openRuntime(port);
  const current = await session.config();
  const patch = {
    ...current.settings, panel: "calendar", mondayStart: true,
    name: '"'.repeat(63), ssid: '"'.repeat(32), password: '"'.repeat(63),
    schedule: { ...manual, mode: "schedule", quietStart: "23:00", quietEnd: "06:30",
      entries: Array.from({ length: 8 }, (_, i) => ({ at: "0" + i + ":30", target: "calendar" })),
      rotation: ["calendar", "weather", "builtin", "image1", "image2", "image3", "image4"] },
    calendarEvents: Array.from({ length: 8 }, (_, i) => ({ title: '"'.repeat(24), date: "2028-02-2" + i, yearly: false })),
  };
  await session.save(current.revision, patch);
  assert.deepEqual(requests.at(-1).patch, patch);
  await session.close();
});

const checksum = crc32(raster).toString(16).padStart(8, "0");

test("a changed byte of valid hex fails the whole-frame CRC", async t => {
  const { port, requests } = editable(t, ({ op, offset }, reply) => {
    if (op !== "transfer.read" || offset !== 7600) return;
    const data = reply.result.data;
    reply.result.data = (data[0] === "0" ? "1" : "0") + data.slice(1);
  });
  const session = await openRuntime(port);
  t.after(() => session.close());
  await assert.rejects(session.readImage(config.revision, 1), { code: "invalid_chunk" });
  assert.equal(requests.at(-1).offset, 29600);
});
const imagePatch = { panel: "image", imageSource: "custom", imageSlot: 3, dark: true, rotate180: false };

function imageBoard(t, handler = () => {}) {
  return editable(t, (request, reply, send) => {
    const { op, offset, data } = request;
    if (op === "config.get") {
      reply.result.panel = "image";
      reply.result.images[2] = "ready";
      Object.assign(reply.result.settings, calendar, { ssid: "", open: false });
    }
    if (op === "transfer.write") {
      reply.result = { offset: offset + data.length / 2, frame: 42 };
      if (reply.result.offset === raster.length) reply.result.crc32 = checksum;
    }
    if (op === "image.save" || op === "image.delete") reply.result = { saved: true, revision: 4102 };
    return handler(request, reply, send);
  });
}

test("upload one offline frame, verify its checksum, and commit once", async t => {
  const { port, requests } = imageBoard(t);
  const session = await openRuntime(port);
  const current = await session.config();
  assert.equal(current.images[2], "ready");
  assert.equal(current.settings.ssid, "");
  const progress = [];
  const result = await session.saveImage(current.revision, imagePatch, raster, n => progress.push(n));
  assert.deepEqual(result, { saved: true, revision: 4102 });
  assert.equal(progress.length, 75);
  assert.equal(progress.at(-1), 1);
  assert.equal(requests.length, 78);
  for (const [i, request] of requests.slice(2, -1).entries()) {
    const offset = 400 * i;
    const data = raster.subarray(offset, offset + 400).toString("hex");
    assert.deepEqual(request, { v: 1, id: request.id, op: "transfer.write", revision: 4101, ...(i ? { frame: 42 } : {}), offset, data });
  }
  assert.deepEqual(requests.at(-1), {
    v: 1, id: requests.at(-1).id, op: "image.save", revision: 4101, slot: 3, patch: imagePatch, frame: 42, crc32: checksum,
  });
  await session.close();
});

test("listing pictures validates every slot without transferring a frame", async t => {
  const images = ["empty", "ready", "io", "incompatible"];
  const { port, requests } = imageBoard(t, ({ op }, reply) => {
    if (op === "image.list") reply.result = { revision: config.revision, images };
  });
  const session = await openRuntime(port);
  assert.deepEqual(await session.listImages(), { revision: config.revision, images });
  assert.deepEqual(requests.map(r => r.op), ["hello", "image.list"]);
  images[3] = "not-a-state";
  await assert.rejects(session.listImages(), /protocol 1/);
});

test("select built-in or saved images without touching image storage", async t => {
  for (const [imageSource, state] of [["builtin", "empty"], ["builtin", "ready"], ["custom", "ready"]]) {
    const { port, requests } = imageBoard(t, ({ op }, reply) => {
      if (op === "config.get") {
        reply.result.images[2] = state;
        reply.result.settings.imageSource = imageSource;
      }
    });
    const session = await openRuntime(port);
    const current = await session.config();
    assert.equal(current.settings.imageSource, imageSource);
    assert.equal(current.images[2], state);
    const patch = { ...imagePatch, imageSource };
    await session.save(current.revision, patch);
    assert.deepEqual(requests.map(r => r.op), ["hello", "config.get", "config.set"]);
    assert.deepEqual(requests.at(-1).patch, patch);
    await session.close();
  }
});

test("nonempty storage without a usable photo remains inspectable without writes", async t => {
  for (const image of ["corrupt", "incompatible", "io", "full"]) {
    const { port, requests } = editable(t, ({ op }, reply) => {
      if (op === "config.get") reply.result.images[2] = image;
    });
    const session = await openRuntime(port);
    assert.equal((await session.config()).images[2], image);
    assert.deepEqual(requests.map(r => r.op), ["hello", "config.get"]);
    await session.close();
  }
});

test("reject invalid sources, image size or panel before sending any pixels", async t => {
  const { port, requests } = imageBoard(t);
  const session = await openRuntime(port);
  await assert.rejects(session.saveImage(4101, imagePatch, raster.subarray(1)), { code: "invalid_config" });
  await assert.rejects(session.saveImage(4101, { panel: "weather" }, raster), { code: "invalid_config" });
  for (const imageSlot of [0, 5, 1.1, "1", undefined, null]) {
    await assert.rejects(session.readImage(4101, imageSlot), { code: "invalid_config" });
    await assert.rejects(session.clearImage(4101, imageSlot), { code: "invalid_config" });
    await assert.rejects(session.saveImage(4101, { ...imagePatch, imageSlot }, raster), { code: "invalid_config" });
  }
  for (const imageSource of ["builtin", undefined, null, "other"]) {
    await assert.rejects(session.saveImage(4101, { ...imagePatch, imageSource }, raster), { code: "invalid_config" });
  }
  assert.deepEqual(requests.map(r => r.op), ["hello"]);
  await session.close();
});

for (const failure of ["wrong offset", "frame changed", "bad checksum", "disconnect", "conflict"]) {
  test("skip image commit after " + failure, async t => {
    const { port, requests } = imageBoard(t, ({ op, offset }, reply) => {
      if (op !== "transfer.write" || offset === 0) return;
      if (failure === "wrong offset") reply.result.offset++;
      if (failure === "frame changed") reply.result.frame++;
      if (failure === "bad checksum" && reply.result.crc32) reply.result.crc32 = "ffffffff";
      if (failure === "disconnect") port.dispatchEvent(new Event("disconnect"));
      if (failure === "conflict") Object.assign(reply, { ok: false, error: "stale_revision" });
    });
    const session = await openRuntime(port);
    await assert.rejects(session.saveImage(4101, imagePatch, raster));
    assert.equal(requests.filter(r => r.op === "transfer.write").length, failure === "bad checksum" ? 75 : 2);
    assert(!requests.some(r => r.op === "image.save"));
    await session.close();
  });
}

for (const operation of ["image.save", "image.delete"]) {
  test("re-read config when " + operation + " loses its acknowledgement", async t => {
    const { port, requests } = imageBoard(t, ({ op }) => op !== operation);
    const session = await openRuntime(port, { timeout: 35 });
    const write = operation === "image.save" ? session.saveImage(4101, imagePatch, raster) : session.clearImage(4101, 4);
    await assert.rejects(write, { code: "unconfirmed" });
    assert.equal((await session.config()).images[2], "ready");
    assert.deepEqual(requests.slice(-3).map(r => r.op), [operation, "hello", "config.get"]);
    const writes = requests.filter(r => r.op === operation);
    assert.equal(writes.length, 1);
    if (operation === "image.delete") {
      assert.deepEqual(writes[0], { v: 1, id: writes[0].id, op: operation, revision: 4101, slot: 4 });
    }
    await session.close();
  });
}

test("calendar can omit a countdown or name and weather can retain a different zone", async t => {
  for (const [panel, fields] of [
    ["calendar", { calendarEvents: [] }],
    ["calendar", { calendarZone: "Asia/Tokyo" }],
    ["calendar", { calendarEvents: [{ date: "2000-02-29", title: "", yearly: false }] }],
    ["calendar", { calendarEvents: Array(8).fill({ date: "2000-02-29", title: '"'.repeat(24), yearly: true }), mondayStart: true }],
    ["weather", { calendarZone: "Asia/Shanghai" }],
  ]) {
    const { port } = calendarBoard(t, fields, panel);
    const session = await openRuntime(port);
    assert.equal((await session.config()).panel, panel);
    await session.close();
  }
});

test("reject inconsistent calendar profiles before enabling the editor", async t => {
  for (const fields of [
    { mondayStart: "false" }, { calendarEvents: {} }, { calendarEvents: [null] },
    { calendarEvents: Array(9).fill(calendar.calendarEvents[0]) },
    ...[{ date: "2027-02-29" }, { date: "2027-04-31" }, { date: "2027-1-1" },
      { date: "1999-12-31" }, { date: "2100-01-01" }, { date: "" },
      { title: "a".repeat(25) }, { title: "Moon \u2600" }, { title: null },
      { yearly: "yearly" }, { extra: "field" },
    ].map(bad => ({ calendarEvents: [{ ...calendar.calendarEvents[0], ...bad }] })),
    { calendarZone: "Europe London" },
  ]) {
    const { port } = calendarBoard(t, fields);
    const session = await openRuntime(port);
    await assert.rejects(session.config(), /protocol 1/);
    assert.equal(port.close.mock.callCount(), 1);
  }
});

test("recover from a conflict or expired image transfer without reconnecting", async t => {
  const { port, requests } = editable(t, ({ op }, reply) => {
    if (["config.set", "transfer.read"].includes(op)) {
      reply.ok = false;
      reply.error = op === "config.set" ? "stale_revision" : "stale_frame";
    }
  });
  const session = await openRuntime(port);
  await assert.rejects(session.readImage(1, 1), { code: "stale_frame" });
  await assert.rejects(session.save(1, { dark: false }), { code: "stale_revision" });
  await assert.rejects(session.save(1, { name: "\u2600".repeat(1030) }), { code: "invalid_config" });
  assert.deepEqual(await session.config(), config);
  assert.deepEqual(requests.map(r => r.op), ["hello", "image.read", "transfer.read", "config.set", "config.get"]);
  await session.close();
});

test("a lost save reply reopens the same port to inspect status and settings without retry", async t => {
  let late;
  const { port, requests } = editable(t, ({ op }, reply, send) => {
    if (op === "config.set") {
      late = JSON.stringify(reply) + "\n";
      return false;
    }
    if (op === "status") send(late);
  });
  const session = await openRuntime(port, { timeout: 30 });
  await assert.rejects(session.save(config.revision, { dark: true }), { code: "unconfirmed" });
  assert.deepEqual(await session.status(), status);
  assert.deepEqual(await session.config(), config);
  assert.deepEqual(requests.map(r => r.op), ["hello", "config.set", "hello", "status", "config.get"]);
  await session.close();
});

for (const [name, operation, corrupt] of [
  ["unredacted settings", "config.get", r => { r.settings.password = "SECRET"; }],
  ["unsafe device name", "config.get", r => { r.settings.deviceName = "desk.local"; }],
  ["malformed panel", "config.get", r => { r.panel = ""; }],
  ["missing calendar fields", "config.get", r => { delete r.settings.calendarEvents; }],
  ["missing schedule", "config.get", r => { delete r.settings.schedule; }],
  ["invalid schedule", "config.get", r => { r.settings.schedule.mode = "rotation"; }],
  ["missing week start flag", "config.get", r => { delete r.settings.mondayStart; }],
  ["missing image states", "config.get", r => { delete r.images; }],
  ["incomplete image list", "config.get", r => { r.images.pop(); }],
  ["missing slot", "config.get", r => { delete r.settings.imageSlot; }],
  ["invalid slot", "config.get", r => { r.settings.imageSlot = 5; }],
  ["unknown image state", "config.get", r => { r.images[3] = "Not a state"; }],
  ["missing image source", "config.get", r => { delete r.settings.imageSource; }],
  ["malformed image source", "config.get", r => { r.settings.imageSource = 4; }],
  ["bad revision", "config.get", r => { r.revision = -1; }],
  ...[-1, 1.5].map(id => ["invalid date format " + id, "config.get", r => { r.settings.dateStyle = id; }]),
  ["invalid image size", "image.read", r => { r.bytes++; }],
  ["missing image checksum", "image.read", r => { delete r.crc32; }],
  ["noncanonical checksum", "image.read", r => { r.crc32 = "ABCDEF12"; }],
  ["wrong frame", "transfer.read", r => { r.frame++; }],
  ["wrong offset", "transfer.read", r => { r.offset += 400; }],
  ["non-hex bytes", "transfer.read", r => { r.data = "zz".repeat(400); }],
  ["truncated chunk", "transfer.read", r => { r.data = r.data.slice(2); }],
  ["negative confirmation", "config.set", r => { r.saved = false; }],
]) {
  test("reject " + name, async t => {
    const { port } = editable(t, ({ op }, reply) => { if (op === operation) corrupt(reply.result); });
    const session = await openRuntime(port);
    const method = { "transfer.read": "readImage", "image.read": "readImage", "config.get": "config", "config.set": "save" }[operation];
    await assert.rejects(session[method](4101, method === "readImage" ? 1 : {}), e => /protocol 1/.test(e.message) && !e.message.includes("SECRET"));
    assert.equal(port.close.mock.callCount(), 1);
  });
}
