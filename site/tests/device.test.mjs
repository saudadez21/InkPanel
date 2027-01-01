import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { crc32 } from "node:zlib";
import qrcode from "qrcode-generator";

import { wifiCases } from "../../tests/web/wifi-cases.mjs";
import { panelSettings } from "../src/configure/settings.ts";
import { startDevice } from "../src/configure/device.ts";
import { board, editableHello, hello, management, manual, recoveryHello, status } from "./runtime-fixture.mjs";

const saved = {
  revision: 7, panel: "weather", images: ["ready", "empty", "empty", "empty"],
  settings: {
    ssid: "Home", open: false, lanSetup: false, deviceName: "inkpanel",
    timezone: "America/New_York", name: "Ink Cove", latitude: 38.1234, longitude: -76.543,
    interval: 30, screenInterval: 0, dark: false, rotate180: false,
    dateStyle: 0, clock12: false, fahrenheit: false, imageSource: "builtin", imageSlot: 1,
    calendarZone: "America/New_York", calendarEvents: [], mondayStart: false,
    schedule: manual,
  },
};

function page(t) {
  const nodes = new Map();
  function field(id) {
    if (nodes.has(id)) return nodes.get(id);
    const classes = new Set();
    const node = {
      id, reportValidity() { return this.validity.valid; },
      value: "", selectedIndex: 0, hidden: false, disabled: false, checked: false,
      classList: {
        toggle(k, v) { if (v) classes.add(k); else classes.delete(k); },
        contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k),
      },
      options: [], add(o) { this.options.push(o); }, append() {},
      get selectedOptions() { return this.options.filter(o => o.value === String(this.value)); },
      get valueAsNumber() { return Number(this.value); },
      get validity() { return { valid: !this.required || Boolean(this.value) }; },
      contains() { return false; }, setCustomValidity() {}, focus() {}, addEventListener() {},
      removeAttribute(key) { delete this[key]; }, setAttribute() {}, querySelector: field, querySelectorAll: () => [],
      replaceChildren(...children) { this.options = children; },
      reset() {}, dataset: {}, style: {}, getBoundingClientRect: () => ({ width: 680, bottom: 300 }),
      showModal() { this.open = true; }, close() { this.open = false; },
      getContext: () => ({ fillRect() {}, clearRect() {}, putImageData() {}, createImageData: () => ({ data: new Uint8Array(480000) }) }),
    };
    nodes.set(id, node);
    return node;
  }
  const globals = {
    document: { getElementById: field, createElement: tag => field(Symbol(tag)), querySelector: field },
    window: { isSecureContext: true, addEventListener(type, fn) { this[type] = fn; } }, innerHeight: 800,
    navigator: {}, Option: class { constructor(textContent, value) { Object.assign(this, { textContent, value: String(value) }); } },
    DOMMatrix: class { scale() { return this; } multiply() { return this; } },
    ResizeObserver: class { observe() {} }, history: { replaceState: t.mock.fn() },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  field("cfg-panel").options = hello.panels.map(value => new Option(value, value));
  field("device-tabs").hidden = true;
  field("cfg-eventDate").required = true;
  const cfg = key => field("cfg-" + key);
  function input(key, value) {
    const target = cfg(key);
    if (typeof value === "boolean") target.checked = value;
    else if (["dateStyle", "fahrenheit", "clock12"].includes(key)) target.selectedIndex = value;
    else target.value = value;
    target.oninput?.();
    field("device-settings").oninput({ target });
  }
  return { field, cfg, input };
}

const cities = {
  "Ink Cove": "INKLOC1|38.1234|-76.543|America/New_York|Ink Cove",
  Paperhaven: "INKLOC1|37.1235|-77.7654|America/New_York|Paperhaven",
  Cloudfen: "INKLOC1|23.46|112.35|Asia/Shanghai|Cloudfen",
};
function choose(cfg, city) {
  cfg("code").value = cities[city];
  cfg("applyCode").onclick();
}

function initial() {
  return { panel: "image", images: ["empty", "empty", "empty", "empty"],
    settings: { ...saved.settings, ssid: "" } };
}

async function connect(t, respond, beforeConnect) {
  t.after(() => ui.field("device-disconnect").onclick());
  const ui = page(t);
  const active = structuredClone(saved);
  const { port, requests } = board(t, ({ request, op, reply, send }) => {
    if (op === "hello") reply.result = editableHello;
    if (op === "status") reply.result = {
      ...status, saved_revision: active.revision, revision: active.revision, tx_dropped: 12,
    };
    if (op === "config.get") reply.result = active;
    if (op === "system.reset.prepare") reply.result = { reset_id: 123, expires_ms: 60000 };
    if (respond(request, reply, active) !== false) send(JSON.stringify(reply) + "\n");
  });
  navigator.serial = { requestPort: async () => port };
  globalThis.confirm = t.mock.fn(() => true);
  t.after(() => delete globalThis.confirm);
  const preview = { update: t.mock.fn() };
  startDevice(() => {}, initial(), preview);
  await beforeConnect?.(ui);
  await ui.field("device-connect").onclick();
  assert.equal(ui.field("device-connection").textContent, "Connected");
  return { ...ui, requests, preview };
}

// Answers reads of saved pictures. Every byte of a picture is the number of its slot.
function readPicture({ op, slot, offset, frame }, reply) {
  if (op === "image.read") {
    const sum = crc32(Buffer.alloc(30000, slot)).toString(16).padStart(8, "0");
    reply.result = { frame: slot, bytes: 30000, crc32: sum };
  }
  if (op === "transfer.read") reply.result = { frame, offset, data: Buffer.alloc(400, frame).toString("hex") };
}

// A board that shows one of its saved pictures. `gate` can hold back or refuse a reply.
function pictures(images, gate = () => {}) {
  return (request, reply, active) => {
    const { op, patch } = request;
    if (op === "config.get" && active.revision === 7) {
      active.panel = "image";
      active.settings.imageSource = "custom";
      active.images = images;
    }
    if (op === "config.set") {
      Object.assign(active.settings, patch);
      reply.result = { saved: true, revision: ++active.revision };
    }
    readPicture(request, reply);
    return gate(request, reply);
  };
}

async function until(ready) {
  for (let i = 0; i < 2000; i++) {
    if (ready()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Nothing happened: " + ready);
}

const job = { job: 38, stage: "queued", elapsed_ms: 0, ip: null, rssi: null, error: null };
const connected = { ...job, elapsed_ms: 6260, ip: "192.0.2.16", rssi: -56 };

test("a new secured network can enable local management on first save, an open network cannot", async t => {
  const { cfg, input, requests } = await connect(t, ({ op }, reply, active) => {
    if (op === "config.get" && active.revision === 7) active.settings.ssid = "";
    if (op === "config.set") {
      Object.assign(active.settings, { ssid: "Office", lanSetup: true, deviceName: "desk-1" });
      reply.result = { revision: ++active.revision, saved: true };
    }
  });
  assert.equal(cfg("lanSetup").disabled, true);
  assert.match(cfg("lan-note").textContent, /password-protected/);
  input("ssid", "Office");
  input("open", true);
  assert.equal(cfg("lanSetup").disabled, true);
  assert.match(cfg("lan-note").textContent, /password-protected/);
  input("open", false);
  input("password", "test-fixture");
  assert.equal(cfg("lanSetup").disabled, false);
  assert.match(cfg("lan-note").textContent, /Anyone on this network/);
  input("lanSetup", true);
  input("deviceName", "desk-1");
  assert.equal(cfg("lan-tools").hidden, true);
  assert.equal(requests.length, 3);
  await cfg("save").onclick();
  assert.deepEqual(requests[3].patch, {
    deviceName: "desk-1", ssid: "Office", open: false, password: "test-fixture", lanSetup: true,
  });
  assert.equal(cfg("lan-tools").hidden, false);
});

test("the local link and QR follow mDNS and IP changes without writing settings", async t => {
  let live = { ...management };
  const { field, cfg, input, requests } = await connect(t, ({ op }, reply, active) => {
    active.settings.lanSetup = true;
    if (op === "management.status") reply.result = live;
  });
  const dark = new Set();
  cfg("lan-qr").getContext = () => ({
    fillRect(x, y, width) {
      if (this.fillStyle === "black") dark.add((x / width - 4) + "," + (y / width - 4));
      else dark.clear();
    },
  });
  function checkAddress(address) {
    assert.equal(cfg("lan-address").hidden, false);
    assert.equal(cfg("lan-link").href, address);
    const expected = qrcode(0, "M");
    expected.addData(address);
    expected.make();
    for (let row = 0; row < expected.getModuleCount(); row++) {
      for (let col = 0; col < expected.getModuleCount(); col++) {
        assert.equal(dark.has(col + "," + row), expected.isDark(row, col));
      }
    }
  }
  function checkCleared() {
    assert.equal(cfg("lan-qr").width, 0);
    assert.equal(cfg("lan-address").hidden, true);
    assert.equal(cfg("lan-link").href, undefined);
    assert.equal(cfg("lan-ip").href, undefined);
  }
  assert.equal(cfg("management").hidden, false);
  cfg("access").open = true;
  await cfg("access").ontoggle();
  checkAddress("http://192.0.2.5/");
  assert.equal(cfg("lan-ip").hidden, true);
  live = { ...management, mdns: true, ip: "192.0.2.6" };
  await cfg("lan-refresh").onclick();
  checkAddress("http://inkpanel.local/");
  assert.equal(cfg("lan-ip").href, "http://192.0.2.6/");
  assert.equal(cfg("network-change").hidden, true);
  input("password", "new-password");
  assert.equal(cfg("lanSetup").checked, true);
  assert.equal(cfg("network-change").hidden, false);
  checkCleared();
  input("password", "");
  assert.equal(cfg("network-change").hidden, true);
  await cfg("lan-refresh").onclick();
  checkAddress("http://inkpanel.local/");
  input("lanSetup", false);
  checkCleared();
  input("lanSetup", true);
  await cfg("lan-refresh").onclick();
  checkAddress("http://inkpanel.local/");
  cfg("access").open = false;
  cfg("access").ontoggle();
  checkCleared();
  cfg("access").open = true;
  await cfg("access").ontoggle();
  checkAddress("http://inkpanel.local/");
  await field("device-disconnect").onclick();
  checkCleared();
  assert.ok(requests.slice(3).every(r => r.op === "management.status"));
});

for (const [password, remainsEnabled] of [["original-password", true], ["new-password", false]]) {
  test(`saving ${remainsEnabled ? "the original" : "a different"} password lets the device decide LAN access`, async t => {
    const { cfg, input, requests } = await connect(t, ({ op, patch }, reply, active) => {
      if (op === "config.get" && active.revision === 7) active.settings.lanSetup = true;
      if (op === "config.set") {
        active.settings.lanSetup = patch.password === "original-password";
        reply.result = { saved: true, revision: ++active.revision };
      }
    });
    input("password", password);
    await cfg("save").onclick();
    assert.deepEqual(requests.find(r => r.op === "config.set").patch, { ssid: "Home", open: false, password });
    assert.equal(cfg("lanSetup").checked, remainsEnabled);
  });
}

test("the local address becomes available after the station connects without a manual refresh", async t => {
  let live = { ...management, active: false, ip: null };
  const { cfg } = await connect(t, ({ op }, reply, active) => {
    active.settings.lanSetup = true;
    if (op === "management.status") reply.result = live;
  });
  let retry;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 2000) retry = fn;
    else return schedule(fn, ms, ...args);
  });
  cfg("access").open = true;
  await cfg("access").ontoggle();
  assert.equal(cfg("lan-address").hidden, true);
  assert.match(cfg("lan-status").textContent, /Waiting/);
  live = management;
  await retry();
  assert.equal(cfg("lan-address").hidden, false);
  assert.equal(cfg("lan-status").textContent, "");
});

test("a network check queued during a failed management read releases the port", { timeout: 2000 }, async t => {
  const { field, cfg, requests } = await connect(t, ({ op }, reply, active) => {
    active.settings.lanSetup = true;
    if (op === "management.status") reply.result = { ...management, ip: "invalid" };
  });
  cfg("access").open = true;
  await Promise.all([cfg("access").ontoggle(), cfg("test").onclick()]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(field("device-connection").textContent, "Not connected");
  assert.equal(requests.at(-1).op, "management.status");
});

test("an imported name can merge over USB without granting LAN access", async t => {
  const { field, cfg, requests } = await connect(t, ({ op }, reply, active) => {
    if (op === "config.set") {
      active.settings.deviceName = "desk-1";
      reply.result = { revision: ++active.revision, saved: true };
    }
  }, ui => importDraft(ui.cfg, { deviceName: "desk-1" }));
  field("draft-keep").onclick();
  assert.equal(cfg("deviceName").value, "desk-1");
  assert.equal(cfg("lanSetup").checked, false);
  assert.equal(requests.length, 3);
  await cfg("save").onclick();
  assert.deepEqual(requests[3].patch, { deviceName: "desk-1" });
  await field("device-disconnect").onclick();
  assert.equal(cfg("deviceName").value, "inkpanel");
  assert.equal(cfg("access").hidden, true);
});

test("a fresh offline panel can scan, select a network and check the draft without saving", async t => {
  const { input, field, cfg, requests } = await connect(t, ({ op }, reply, active) => {
    active.settings.ssid = "";
    active.panel = "image";
    active.images[0] = "empty";
    if (op === "status") Object.assign(reply.result, {
      network: "disabled", has_ip: false, ip: null, time_synced: false, weather: "idle",
      weather_age_s: null, weather_last_s: null,
    });
    if (op === "network.scan") reply.result = job;
    if (op === "network.status") reply.result = { ...job, stage: "done", ssids: ["A & B", "<Guest>"] };
    if (op === "network.test") reply.result = { ...connected, stage: "done" };
  });
  assert.equal(cfg("imageSource").value, "builtin");
  assert.equal(field("device-network").textContent, "Wi-Fi off");
  assert.equal(field("device-clock").textContent, "Idle");
  assert.equal(cfg("wifi").open, false);
  assert.equal(cfg("test").disabled, true);
  input("panel", "weather");
  assert.equal(cfg("wifi").open, true);
  assert.equal(cfg("scan").hidden, false);
  await cfg("scan").onclick();
  assert.equal(cfg("nearby").hidden, false);
  assert.deepEqual(cfg("networks").options.map(o => o.value), ["", "A & B", "<Guest>"]);
  input("networks", "<Guest>");
  assert.equal(cfg("ssid").value, "<Guest>");
  assert.equal(cfg("nearby").hidden, true);
  input("open", true);
  choose(cfg, "Paperhaven");
  input("apPassword", "123456789012");
  await cfg("test").onclick();
  assert.deepEqual(requests.slice(3).map(r => r.op), ["network.scan", "network.status", "network.test"]);
  assert.equal(requests.at(-1).revision, saved.revision);
  assert.deepEqual(requests.at(-1).patch, { ssid: "<Guest>", open: true });
  choose(cfg, "Ink Cove");
  assert.match(cfg("result").textContent, /passed/);
  assert.match(cfg("measurements").textContent, /192\.0\.2\.16.*-56 dBm.*6\.3 s/);
  input("ssid", "Different");
  assert.equal(cfg("result").textContent, "");
  assert.equal(cfg("measurements").textContent, "");
});

test("typing a network or password neither replaces the local preview nor requests a USB frame", async t => {
  const { cfg, input, requests, preview } = await connect(t, () => {});
  const count = preview.update.mock.callCount();
  input("ssid", "Office");
  input("password", "office-test");
  assert.equal(preview.update.mock.callCount(), count);
  assert.equal(cfg("save").disabled, false);
  assert.equal(requests.length, 3);
});

test("Wi-Fi edits save directly without a preview or network check", async t => {
  const { cfg, input, requests } = await connect(t, ({ op }, reply, active) => {
    if (op !== "config.set") return;
    active.settings.ssid = "Office";
    reply.result = { revision: ++active.revision, saved: true };
  });
  input("ssid", "Office");
  input("password", "office-test");
  assert.equal(cfg("save").disabled, false);
  await cfg("save").onclick();
  assert.equal(requests[3].op, "config.set");
  assert.equal(requests[3].patch.ssid, "Office");
  assert.equal(requests[3].patch.password, "office-test");
  assert.equal(cfg("save").disabled, true);
  assert.equal(cfg("password").value, "");
});

test("an optional Wi-Fi check only blocks saving while the radio is in use", async t => {
  const { cfg, input, requests } = await connect(t, ({ op }, reply, active) => {
    if (op === "network.test") reply.result = { ...connected, stage: "time" };
    if (op === "network.status") reply.result = { ...connected, stage: "done" };
    if (op === "config.set") {
      active.settings.ssid = "Office";
      reply.result = { revision: ++active.revision, saved: true };
    }
  });
  input("ssid", "Office");
  input("password", "office-test");
  assert.equal(cfg("save").disabled, false);
  const check = cfg("test").onclick();
  assert.equal(cfg("save").disabled, true);
  await cfg("save").onclick();
  await check;
  assert.equal(requests.filter(r => r.op === "config.set").length, 0);
  assert.match(cfg("result").textContent, /Wi-Fi and time sync passed/);
  assert.doesNotMatch(cfg("result").textContent, /office-test/);
  assert.equal(cfg("password").value, "office-test");
  assert.equal(cfg("save").disabled, false);
  await cfg("save").onclick();
  const writes = requests.filter(r => r.op === "config.set");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].revision, saved.revision);
  assert.equal(writes[0].patch.password, "office-test");
  assert.equal(cfg("result").textContent, "");
});

for (const action of ["edit", "cancel", "disconnect"]) {
  test("network check allows " + action + " in flight and waits for radio cleanup", async t => {
    const { cfg, field, input, requests } = await connect(t, ({ op }, reply) => {
      if (op === "network.test") reply.result = { ...job, stage: "wifi" };
      if (op === "network.cancel") reply.result = { ...job, stage: "dhcp" };
      if (op === "network.status") reply.result = { ...job, stage: "cancelled" };
    });
    input("panel", "calendar");
    const check = cfg("test").onclick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cfg("cancel").hidden, false);
    assert.equal(cfg("scan").disabled, true);
    assert.equal(cfg("save").disabled, true);
    assert.equal(field("status-tab").disabled, true);
    assert.equal(requests.at(-1).op, "network.test");
    assert.deepEqual(requests.at(-1).patch, { ssid: "Home", open: false });
    if (action === "edit") input("ssid", "Study");
    if (action === "cancel") cfg("cancel").onclick();
    if (action === "disconnect") await field("device-disconnect").onclick();
    await check;
    assert.deepEqual(requests.slice(3).map(r => r.op), ["network.test", "network.cancel", "network.status"]);
    assert.equal(requests.at(-1).job, job.job);
    if (action === "disconnect") assert.equal(field("device-connection").textContent, "Not connected");
    else {
      assert.equal(field("status-tab").disabled, false);
      assert.equal(cfg("scan").disabled, false);
      assert.equal(cfg("save").disabled, false);
      assert.equal(cfg("ssid").value, action === "edit" ? "Study" : "Home");
      assert.equal(cfg("result").textContent, action === "edit" ? "" : "Cancelled. No settings changed.");
    }
  });
}

test("a stale trial preserves the edited SSID, clears the password and requires a reload", async t => {
  const { cfg, field, input } = await connect(t, ({ op }, reply, active) => {
    if (op === "network.test") {
      active.revision++;
      reply.result = { ...job, stage: "failed", error: "stale" };
    }
  });
  input("ssid", "Guest");
  input("password", "guest-test");
  await cfg("test").onclick();
  assert.equal(cfg("ssid").value, "Guest");
  assert.equal(cfg("password").value, "");
  assert.match(cfg("message").textContent, /Revert/);
  assert.equal(field("config-fields").disabled, true);
  assert.equal(cfg("reload").disabled, false);
});

test("Refresh screen asks once, waits its turn and says when to try again", async t => {
  let answer = {};
  const { field, requests } = await connect(t, ({ op }, reply) => {
    if (op === "display.refresh") {
      reply.result = {};
      Object.assign(reply, answer);
      if (!reply.ok) delete reply.result;
    }
  });
  const redraw = field("refresh-screen"), notice = field("device-notice");
  const sent = () => requests.filter(({ op }) => op === "display.refresh").length;
  assert.equal(redraw.hidden, false);

  field("status-tab").onclick();
  // Status is still being read. The refresh follows it, and a second click does nothing.
  const first = redraw.onclick();
  await Promise.all([first, redraw.onclick()]);
  assert.equal(sent(), 1);
  assert.equal(requests.at(-1).op, "status");
  assert.match(notice.textContent, /^Refresh requested/);
  assert.equal(redraw.disabled, false);

  for (const [error, retry, message] of [["busy", 124200, /recently.*in 2 min 5 s\.$/], ["busy", 1000, /is busy/], ["push_active", undefined, /Tap BOOT/]]) {
    answer = { ok: false, error, retry_after_ms: retry };
    await redraw.onclick();
    assert.match(notice.textContent, message);
    assert.equal(notice.classList.contains("success"), false);
    assert.equal(field("device-connection").textContent, "Connected");
  }
  assert.equal(sent(), 4);

  // The monitor keeps running beside it.
  answer = {};
  field("monitor").onclick();
  await redraw.onclick();
  assert.equal(field("monitor").textContent, "Stop monitor");
  assert.equal(field("device-refresh").disabled, true);
  assert.equal(sent(), 5);
});

test("deleting the active custom image offers the built-in landscape even offline", t => {
  const ui = page(t);
  const editor = panelSettings();
  globalThis.confirm = t.mock.fn(() => true);
  t.after(() => delete globalThis.confirm);
  editor.load({ ...saved, panel: "image", settings: { ...saved.settings, imageSource: "custom", ssid: "" } });
  assert.equal(ui.cfg("imageDelete").hidden, false);
  assert.deepEqual(editor.deletion(), { revision: saved.revision, slot: 1 });
  assert.match(globalThis.confirm.mock.calls[0].arguments[0], /built-in mountain/);
});

test("a conflicting save rereads settings and preserves the draft without revealing new values", async t => {
  const { input, field, cfg, requests } = await connect(t, ({ op }, reply, active) => {
    if (op !== "config.set") return;
    active.revision++;
    active.settings.ssid = "Other network";
    active.settings.dark = true;
    Object.assign(reply, { ok: false, error: "stale_revision" });
  });
  choose(cfg, "Paperhaven");
  await cfg("save").onclick();
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get", "config.set", "config.get"]);
  assert.match(cfg("message").textContent, /Wi-Fi, display/);
  assert.doesNotMatch(cfg("message").textContent, /Other network/);
  assert.equal(cfg("name").value, "Paperhaven");
  assert.equal(field("config-fields").disabled, true);
  assert.equal(cfg("reload").disabled, false);
  await cfg("reload").onclick();
  assert.equal(field("config-fields").disabled, false);
  assert.equal(cfg("name").value, "Ink Cove");
  assert.equal(cfg("ssid").value, "Other network");
});

for (const mode of ["cancel", "expired", "success", "lost", "incomplete"]) {
  test("USB factory reset " + mode + " respects the confirmation and never repeats a write", async t => {
    const { field, cfg, requests } = await connect(t, (request, reply, active) => {
      if (request.op !== "system.reset") return;
      active.revision++;
      active.images[0] = mode === "incomplete" ? "io" : "empty";
      active.settings.ssid = "";
      if (mode === "incomplete") Object.assign(reply, { ok: false, error: "reset_incomplete" });
      else reply.result = { saved: true, revision: active.revision };
      if (mode === "lost") return false;
    });
    field("status-tab").onclick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(field("tx_dropped").textContent, "12");
    assert.equal(field("factory-options").hidden, false);
    assert.equal(field("reset-options").hidden, true);
    if (mode === "lost") {
      const timeout = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", callback => timeout(callback, 50));
    }
    globalThis.confirm.mock.mockImplementation(() => {
      if (mode === "expired") {
        const late = Date.now() + 61000;
        t.mock.method(Date, "now", () => late);
      }
      return mode !== "cancel";
    });
    const reset = field("factory-reset");
    await Promise.all([reset.onclick(), reset.onclick()]);
    assert.equal(globalThis.confirm.mock.callCount(), 1);
    assert.match(globalThis.confirm.mock.calls[0].arguments[0], /Wi-Fi.*preferences.*photo.*hotspot password/);
    const ops = requests.slice(4);
    assert.equal(ops[0].op, "system.reset.prepare");
    assert.equal(ops[0].revision, 7);
    assert.equal(reset.disabled, false);
    const notice = field("device-notice");
    if (mode === "cancel" || mode === "expired") {
      assert.equal(ops.length, 1);
      if (mode === "expired") assert.match(notice.textContent, /expired/);
      return;
    }
    assert.deepEqual(ops.slice(1).map(r => r.op), [
      "system.reset", ...(mode === "lost" ? ["hello"] : []), "config.get", "status",
    ]);
    assert.equal(ops[1].confirm, 123);
    assert.equal(ops[1].revision, 7);
    assert.equal(cfg("ssid").value, "");
    assert.equal(notice.classList.contains("success"), mode === "success");
    assert.match(notice.textContent, { success: /reset complete/, lost: /No confirmation/, incomplete: /photo removal/ }[mode]);
  });
}

test("a newer device stays connected in Status when its settings cannot be edited", async t => {
  const newer = JSON.parse(await readFile(new URL("../../tests/protocol/newer.json", import.meta.url)));
  const { field, requests } = await connect(t, ({ op }, reply) => {
    reply.result = op === "config.get" ? newer.config : newer[op];
  });
  assert.equal(field("device-status").hidden, false);
  assert.equal(field("device-settings").hidden, true);
  assert.equal(field("device-tabs").hidden, true);
  assert.match(field("device-notice").textContent, /cannot edit.*panel/);
  await field("device-refresh").onclick();
  assert.equal(field("factory-options").hidden, true);
  assert.equal(field("refresh-screen").hidden, true);
  assert.match(field("device-network").textContent, /Roaming/);
  navigator.clipboard = { writeText: t.mock.fn() };
  await field("copy-diagnostics").onclick();
  assert.match(navigator.clipboard.writeText.mock.calls[0].arguments[0], /last_error: battery_low/);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get", "status"]);
});

test("damaged settings require a separately confirmed recovery and restart", async t => {
  const { field } = page(t);
  const requests = [];
  let issue = "newer";
  const port = new EventTarget();
  port.setSignals = t.mock.fn();
  let source;
  port.open = async () => {
    port.readable = new ReadableStream({ start(c) { source = c; } });
    port.writable = new WritableStream({ write(data) {
      const { op, id, v, confirm } = JSON.parse(new TextDecoder().decode(data).replace(/^!\n/, ""));
      requests.push(op);
      if (op === "config.recover") {
        assert.equal(issue, "corrupt");
        assert.equal(confirm, 75);
        issue = "restart";
      }
      const result = {
        hello: recoveryHello,
        status: { ...status, has_ip: false, time_synced: false, weather: "idle", weather_age_s: null,
          display: "idle", refresh: null, busy_ms: null, last_error: issue === "restart" ? null : "config_unavailable",
          revision: 0, saved_revision: 0, apply: null, config_issue: issue, reset_id: issue === "corrupt" ? 75 : 0 },
        "config.recover": { restart: true },
      }[op];
      source.enqueue(Buffer.from(JSON.stringify({ id, v, result, ok: true }) + "\n"));
    } });
  };
  port.close = async () => {};
  navigator.serial = { requestPort: async () => port };
  globalThis.confirm = t.mock.fn(() => false);
  t.after(() => delete globalThis.confirm);
  startDevice(() => {}, initial());
  await field("device-connect").onclick();
  assert.equal(field("reset-options").hidden, true);
  assert.match(field("recovery-hint").textContent, /newer firmware/);
  await field("reset-settings").onclick();
  assert.equal(globalThis.confirm.mock.callCount(), 0);
  issue = "corrupt";
  await field("device-refresh").onclick();
  assert.equal(field("reset-options").hidden, false);
  await field("reset-settings").onclick();
  assert.match(globalThis.confirm.mock.calls[0].arguments[0], /Wi-Fi.*photo/);
  assert.ok(!requests.includes("config.recover"));
  globalThis.confirm.mock.mockImplementation(() => true);
  await field("reset-settings").onclick();
  assert.equal(field("reset-options").hidden, true);
  assert.match(field("recovery-hint").textContent, /restart/);
  assert.deepEqual(requests, ["hello", "status", "status", "config.recover", "status"]);
  await field("device-disconnect").onclick();
});

test("no Web Serial still allows all three panels, with no network or save controls", t => {
  const { cfg, input, field } = page(t);
  const preview = { update: t.mock.fn() };
  startDevice(() => {}, initial(), preview);
  assert.equal(field("device-connect").hidden, true);
  assert.equal(field("device-settings").hidden, false);
  for (const key of ["wifi", "access", "save", "reload", "imageStorage"]) assert.equal(cfg(key).hidden, true);
  const frame = () => preview.update.mock.calls.at(-1).arguments[0];
  assert.equal(frame().panel, "image");
  assert.equal(frame().imageSource, "builtin");
  input("panel", "weather");
  input("dateStyle", 2);
  assert.equal(frame().dateStyle, 2);
  assert.equal(cfg("date-box").hidden, false);
  input("panel", "calendar");
  assert.equal(cfg("calendarZone-box").hidden, false);
  assert.equal(cfg("date-box").hidden, true);
  input("calendarZone", "UTC");
  assert.equal(frame().calendarZone, "UTC");
  cfg("eventAdd").onclick();
  input("eventDate", "2027-01-01");
  assert.deepEqual(frame().calendarEvents, [{ title: "", date: "2027-01-01", yearly: false }]);
  assert.equal(frame().panel, "calendar");
  assert.equal(cfg("wifi").hidden, true);
});

test("weather formatting updates the local draft without a USB round trip", async t => {
  const { cfg, input, requests, preview } = await connect(t, () => {});
  input("dateStyle", 2);
  input("fahrenheit", 1);
  input("clock12", 1);
  const draft = preview.update.mock.calls.at(-1).arguments[0];
  assert.equal(draft.dateStyle, 2);
  assert.equal(draft.fahrenheit, true);
  assert.equal(draft.clock12, true);
  assert.equal(cfg("save").disabled, false);
  input("panel", "calendar");
  assert.equal(cfg("date-box").hidden, true);
  assert.equal(cfg("weather").hidden, true);
  assert.equal(requests.length, 3);
});

test("weather timing edits save independently without redrawing the preview", t => {
  const { cfg, input } = page(t);
  const preview = { update: t.mock.fn() };
  const ui = panelSettings(null, preview);
  ui.load(saved);
  assert.deepEqual(cfg("screenInterval").options.map(o => Number(o.value)), [0, 15, 30, 60, 120, 180]);
  assert.equal(cfg("screenInterval").value, "0");
  input("screenInterval", "120");
  assert.deepEqual(ui.draft().patch, { screenInterval: 120 });
  input("interval", "45");
  assert.deepEqual(ui.draft().patch, { interval: 45, screenInterval: 120 });
  input("screenInterval", "0");
  assert.deepEqual(ui.draft().patch, { interval: 45 });
  assert.equal(preview.update.mock.callCount(), 1);
});

test("USB drops Guest credentials on every network change", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  for (const { target, guestOpen } of wifiCases) {
    ui.load(saved);
    input("ssid", "Guest");
    if (guestOpen) input("open", true);
    else input("password", "guest-test");
    input("ssid", target);
    assert.equal(cfg("password").value, "");
    assert.equal(cfg("open").checked, false);
    assert.equal(cfg("password").required, target !== "Home");
  }
});

test("Keep my changes only overlays edited fields on each fresh device snapshot", async t => {
  const { field, cfg, input, requests } = await connect(t, ({ op, patch }, reply, active) => {
    if (op === "config.get" && active.revision === 7) {
      active.panel = "image";
      Object.assign(active.settings, { name: "Queens", dark: true, fahrenheit: true });
    }
    if (op === "config.set") {
      active.panel = patch.panel;
      active.settings.dateStyle = patch.dateStyle;
      reply.result = { saved: true, revision: ++active.revision };
    }
  }, ui => {
    ui.input("panel", "weather");
    ui.input("dateStyle", 2);
  });
  assert.equal(field("draft-choice").open, true);
  field("draft-keep").onclick();
  assert.equal(cfg("name").value, "Queens");
  assert.equal(cfg("panel").value, "weather");
  assert.equal(cfg("dark").selectedIndex, 1);
  assert.equal(cfg("fahrenheit").selectedIndex, 1);
  assert.equal(cfg("ssid").value, "Home");
  assert.equal(requests.length, 3);
  await cfg("save").onclick();
  assert.deepEqual(requests[3].patch, { panel: "weather", dateStyle: 2 });
  input("password", "unused-value");
  input("apPassword", "exampleABC123");
  input("dateStyle", 1);
  await field("device-disconnect").onclick();
  assert.equal(cfg("dateStyle").selectedIndex, 1);
  assert.equal(cfg("password").value, "");
  assert.equal(cfg("apPassword").value, "");
  assert.equal(cfg("ssid").value, "");
  assert.equal(cfg("wifi").hidden, true);
  assert.equal(cfg("save").hidden, true);
});

test("a picked city brings its time zone, a manual label keeps the device coordinates", async t => {
  let count = 0;
  const { field, cfg, input } = await connect(t, ({ op }, reply, active) => {
    if (op !== "config.get") return;
    Object.assign(active.settings, ++count === 3
      ? { name: "Mistbay", latitude: 46.25, longitude: -121.75, timezone: "America/Los_Angeles" }
      : { name: "Inkport", latitude: 43.21, longitude: -86.54, timezone: "America/Chicago" });
  }, ui => {
    ui.input("panel", "weather");
    choose(ui.cfg, "Paperhaven");
  });
  field("draft-keep").onclick();
  assert.equal(cfg("name").value, "Paperhaven");
  assert.equal(cfg("timezone").value, "America/New_York");
  await field("device-disconnect").onclick();
  await field("device-connect").onclick();
  field("draft-load").onclick();
  await field("device-disconnect").onclick();
  input("name", "Home");
  await field("device-connect").onclick();
  field("draft-keep").onclick();
  assert.equal(cfg("name").value, "Home");
  assert.equal(cfg("latitude").valueAsNumber, 46.25);
  assert.equal(cfg("timezone").value, "America/Los_Angeles");
});

test("a new city moves the calendar and the schedule, and going back restores them", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load(saved);
  choose(cfg, "Cloudfen");
  assert.match(cfg("feedback").textContent, /Calendar and Schedule use it too/);
  assert.match(cfg("other-edits").textContent, /Calendar/);
  const { patch } = ui.draft();
  assert.deepEqual([patch.timezone, patch.calendarZone], ["Asia/Shanghai", "Asia/Shanghai"]);
  assert.deepEqual(patch.schedule, { ...manual, zone: "Asia/Shanghai" });
  input("timezone", "Asia/Tok");
  assert.equal(cfg("calendarZone").value, "Asia/Shanghai");
  input("timezone", "asia/tokyo");
  assert.equal(cfg("calendarZone").value, "Asia/Tokyo");
  choose(cfg, "Ink Cove");
  assert.equal(ui.draft(), undefined);
});

test("a typed zone stays linked after saving, including older mixed-case settings", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load(saved);
  input("timezone", "asia/shanghai");
  const { patch } = ui.draft();
  assert.deepEqual([patch.timezone, patch.calendarZone, patch.schedule.zone], Array(3).fill("Asia/Shanghai"));
  for (const timezone of [patch.timezone, "aSia/ShAnghai"]) {
    ui.load({ ...saved, settings: { ...saved.settings, ...patch, timezone } });
    assert.equal(ui.hasEdits(), false);
    choose(cfg, "Ink Cove");
    assert.equal(cfg("calendarZone").value, "America/New_York");
    assert.equal(cfg("scheduleZone").value, "America/New_York");
  }
  ui.load({ ...saved, settings: { ...saved.settings, timezone: "us/eastern", calendarZone: "US/Eastern" } });
  assert.equal(ui.hasEdits(), false);
  choose(cfg, "Cloudfen");
  assert.equal(cfg("calendarZone").value, "Asia/Shanghai");
  assert.equal(cfg("scheduleZone").value, "America/New_York");
});

test("a calendar or schedule with its own time zone keeps it when the city changes", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  const own = { ...saved, settings: { ...saved.settings, calendarZone: "UTC" } };
  ui.load(own);
  choose(cfg, "Cloudfen");
  assert.match(cfg("feedback").textContent, /Calendar stays on UTC\./);
  assert.ok(!("calendarZone" in ui.draft().patch));
  assert.equal(ui.draft().patch.schedule.zone, "Asia/Shanghai");
  // A zone chosen here counts too, also when it matched the city before.
  input("scheduleZone", "Europe/Berlin");
  choose(cfg, "Ink Cove");
  assert.match(cfg("feedback").textContent, /Calendar stays on UTC\. Schedule stays on Europe\/Berlin\./);
  assert.equal(ui.draft().patch.schedule.zone, "Europe/Berlin");
  ui.load({ ...own, settings: { ...own.settings, schedule: { ...manual, zone: "UTC" } } });
  choose(cfg, "Cloudfen");
  assert.match(cfg("feedback").textContent, /Calendar and Schedule stay on UTC\./);
});

const daily = { ...manual, mode: "schedule", entries: [{ at: "07:00", target: "weather" }], quietStart: "23:00", quietEnd: "06:30" };

test("offline quiet hours preserve the device's rotation, intervals, zone and daily switches", async t => {
  const plan = { ...daily, mode: "rotation", rotation: ["calendar", "builtin"], interval: 120,
    zone: "Europe/Berlin", quietStart: "", quietEnd: "" };
  const { field, cfg, requests } = await connect(t, ({ op, patch }, reply, active) => {
    if (op === "config.get" && active.revision === 7) active.settings.schedule = plan;
    if (op === "config.set") {
      active.settings.schedule = patch.schedule;
      reply.result = { saved: true, revision: ++active.revision };
    }
  }, ui => ui.input("quiet", true));
  field("draft-keep").onclick();
  await cfg("save").onclick();
  assert.deepEqual(requests.find(r => r.op === "config.set").patch, {
    schedule: { ...plan, quietStart: "23:00", quietEnd: "06:30" },
  });
});

test("offline additions retain existing events and daily switches in order", t => {
  const { input, cfg } = page(t);
  const ui = panelSettings();
  ui.load(initial());
  input("panel", "calendar");
  cfg("eventAdd").onclick();
  input("eventDate", "2028-03-12");
  input("eventTitle", "Lunch");
  input("scheduleMode", "schedule");
  cfg("addEntry").onclick();
  const event = { date: "2028-01-01", title: "New Year", yearly: true };
  const settings = { ...saved.settings, calendarEvents: [event], schedule: daily };
  const patch = ui.mergePatch({ ...saved, settings });
  assert.deepEqual(patch.calendarEvents, [event, { date: "2028-03-12", title: "Lunch", yearly: false }]);
  assert.deepEqual(patch.schedule, { ...daily, entries: [{ at: "06:30", target: "weather" }, ...daily.entries] });
});

test("keeping conflicting daily switches requires a choice before replacing the device list", t => {
  const { input, cfg } = page(t);
  const ui = panelSettings();
  ui.load(initial());
  input("scheduleMode", "schedule");
  cfg("addEntry").onclick();
  const entries = [{ at: "06:30", target: "calendar" }, ...daily.entries];
  const device = { ...saved, settings: { ...saved.settings, schedule: { ...daily, entries } } };
  globalThis.confirm = t.mock.fn(() => false);
  t.after(() => delete globalThis.confirm);
  assert.equal(ui.mergePatch(device), undefined);
  assert.match(confirm.mock.calls[0].arguments[0], /daily switches/);
  confirm.mock.mockImplementation(() => true);
  assert.deepEqual(ui.mergePatch(device).schedule, { ...daily, entries: [{ at: "06:30", target: "weather" }] });
});

for (const [name, device, zones] of [
  ["moves", {}, ["Asia/Shanghai", "Asia/Shanghai"]],
  ["keeps", { calendarZone: "UTC", schedule: { ...daily, zone: "Europe/Berlin" } }, ["UTC", "Europe/Berlin"]],
]) {
  test(`a city picked before connecting ${name} the zones of the device and never replaces its schedule`, async t => {
    const { field, cfg, requests } = await connect(t, ({ op, patch }, reply, active) => {
      if (op === "config.get" && active.revision === 7) Object.assign(active.settings, { schedule: daily, ...device });
      if (op === "config.set") {
        Object.assign(active.settings, patch);
        reply.result = { saved: true, revision: ++active.revision };
      }
    }, ui => {
      ui.input("panel", "weather");
      choose(ui.cfg, "Cloudfen");
    });
    field("draft-keep").onclick();
    assert.deepEqual([cfg("calendarZone").value, cfg("scheduleZone").value], zones);
    await cfg("save").onclick();
    const { patch } = requests.find(({ op }) => op === "config.set");
    assert.equal(patch.timezone, "Asia/Shanghai");
    assert.equal(patch.calendarZone, device.calendarZone ? undefined : "Asia/Shanghai");
    assert.deepEqual(patch.schedule, device.schedule ? undefined : { ...daily, zone: "Asia/Shanghai" });
  });
}

test("a calendar set back by hand before connecting does not follow the city", async t => {
  const { field, cfg } = await connect(t, () => {}, ui => {
    ui.input("panel", "weather");
    choose(ui.cfg, "Cloudfen");
    ui.input("calendarZone", "America/New_York");
  });
  field("draft-keep").onclick();
  assert.equal(cfg("timezone").value, "Asia/Shanghai");
  assert.equal(cfg("calendarZone").value, "America/New_York");
  assert.equal(cfg("scheduleZone").value, "Asia/Shanghai");
});

test("an imported calendar zone is used as it is, whatever the device has", async t => {
  const { field, cfg } = await connect(t, ({ op }, reply, active) => {
    if (op === "config.get") Object.assign(active.settings, { timezone: "America/Chicago", calendarZone: "America/Chicago" });
  }, async ui => {
    ui.input("panel", "weather");
    choose(ui.cfg, "Cloudfen");
    await importDraft(ui.cfg, { calendarZone: "America/Chicago" });
  });
  field("draft-keep").onclick();
  assert.equal(cfg("timezone").value, "Asia/Shanghai");
  assert.equal(cfg("calendarZone").value, "America/Chicago");
});

test("an imported display name preserves a picked city's time zone when merging over USB", async t => {
  const { field, cfg } = await connect(t, ({ op }, reply, active) => {
    if (op === "config.get") Object.assign(active.settings, {
      name: "Inkport", latitude: 43.21, longitude: -86.54, timezone: "America/Chicago",
    });
  }, async ui => {
    ui.input("panel", "weather");
    choose(ui.cfg, "Paperhaven");
    await importDraft(ui.cfg, { name: "Office" });
  });
  field("draft-keep").onclick();
  assert.equal(cfg("name").value, "Office");
  assert.equal(cfg("latitude").valueAsNumber, 37.1235);
  assert.equal(cfg("longitude").valueAsNumber, -77.7654);
  assert.equal(cfg("timezone").value, "America/New_York");
});

test("loading instead of merging discards local edits without writing", async t => {
  const { field, cfg, requests } = await connect(t, () => {}, ui => ui.input("panel", "calendar"));
  field("draft-load").onclick();
  assert.equal(cfg("panel").value, "weather");
  assert.equal(cfg("save").disabled, true);
  assert.equal(requests.length, 3);
});

test("calendar trial keeps the stored week start and does not change the device date", async t => {
  const { field, cfg, requests } = await connect(t, ({ op }, reply, active) => {
    if (op === "config.get") active.settings.mondayStart = true;
    if (op === "config.set") {
      active.panel = "calendar";
      reply.result = { saved: true, revision: ++active.revision };
    }
  }, ui => ui.input("panel", "calendar"));
  field("draft-keep").onclick();
  assert.equal(cfg("mondayStart").checked, true);
  await cfg("save").onclick();
  assert.deepEqual(requests[3].patch, { panel: "calendar" });
});

test("location codes and JSON imports use independent controls", t => {
  const { cfg } = page(t);
  const ui = panelSettings();
  ui.load(initial());
  cfg("importFile").click = t.mock.fn();
  cfg("code").value = "INKLOC1|34.56|138.12|Asia/Tokyo|Fogbay";
  cfg("applyCode").onclick();
  assert.equal(cfg("name").value, "Fogbay");
  assert.equal(cfg("importFile").click.mock.callCount(), 0);
  cfg("import").onclick();
  assert.equal(cfg("importFile").click.mock.callCount(), 1);
});

test("partial imports keep the active preview distinct from the manual panel", async t => {
  const { cfg, input } = page(t);
  const preview = { update: t.mock.fn() };
  const ui = panelSettings(undefined, preview);
  const value = initial();
  value.settings.schedule = { ...manual, mode: "rotation", rotation: ["calendar", "builtin"] };
  ui.load(value);
  input("panel", "calendar");
  await importDraft(cfg, { interval: 60 });
  assert.equal(cfg("panel").value, "calendar");
  assert.equal(preview.update.mock.calls.at(-1).arguments[0].panel, "calendar");
  assert.deepEqual(ui.mergePatch(value), { interval: 60 });
  await importDraft(cfg, { schedule: manual });
  assert.equal(cfg("panel").value, "image");
  assert.equal(preview.update.mock.calls.at(-1).arguments[0].panel, "image");
});

test("invalid hidden schedule rows do not block other modes or erase a saved list", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  const entries = [{ at: "06:30", target: "calendar" }];
  const rotation = ["builtin", "calendar"];
  ui.load({ ...saved, settings: { ...saved.settings, schedule: { ...manual, entries, rotation } } });
  input("scheduleMode", "schedule");
  cfg("addEntry").onclick();
  cfg("entries").options[1].options[0].value = "06:30";
  assert.equal(ui.draft(), undefined);
  input("scheduleMode", "rotation");
  assert.deepEqual(ui.draft().patch.schedule.entries, entries);
  cfg("rotation").options[1].options[0].value = "builtin";
  assert.equal(ui.draft(), undefined);
  input("scheduleMode", "manual");
  input("interval", "60");
  assert.deepEqual(ui.draft().patch, { interval: 60 });
  input("scheduleMode", "schedule");
  assert.match(cfg("scheduleIssue").textContent, /without repeats/);
});

test("daily switches validate times, retain the manual panel and allow an empty slot", t => {
  const { cfg, input, field } = page(t);
  const preview = { update: t.mock.fn() };
  const ui = panelSettings(undefined, preview);
  ui.load(saved);
  input("scheduleMode", "schedule");
  assert.equal(cfg("save").disabled, true);
  assert.match(cfg("scheduleIssue").textContent, /Add a time/);
  cfg("addEntry").onclick();
  cfg("addEntry").onclick();
  const [time, select] = cfg("entries").options[1].options;
  assert.match(select.options.find(o => o.value === "image2").textContent, /Empty/);
  time.value = "06:30";
  field("device-settings").oninput({ target: time });
  assert.equal(ui.draft(), undefined);
  assert.match(cfg("scheduleIssue").textContent, /without repeats/);
  time.value = "23:00";
  select.value = "image2";
  input("scheduleZone", "UTC");
  input("panel", "image");
  assert.equal(preview.update.mock.calls.at(-1).arguments[0].panel, "image");
  const schedule = { ...manual, mode: "schedule", zone: "UTC",
    entries: [{ at: "06:30", target: "weather" }, { at: "23:00", target: "image2" }] };
  assert.deepEqual(ui.draft().patch, { schedule });
  input("imageSource", "custom");
  cfg("imageSlots").options[1].onclick();
  assert.deepEqual(ui.draft().patch, { imageSlot: 2, imageSource: "custom", schedule });
  assert.deepEqual(saved.settings.schedule, manual);
  input("scheduleMode", "manual");
  assert.equal(ui.draft(), undefined);
});

test("rotation order survives offline import, USB save and readback", async t => {
  const schedule = { ...manual, mode: "rotation", rotation: ["image4", "calendar"], interval: 60 };
  const { cfg, requests, input, field } = await connect(t, ({ op, patch }, reply, active) => {
    if (op === "config.get" && active.revision === 7) active.settings.schedule = daily;
    if (op !== "config.set") return;
    active.settings.schedule = patch.schedule;
    reply.result = { saved: true, revision: ++active.revision };
  }, async ui => importDraft(ui.cfg, { schedule }));
  field("draft-keep").onclick();
  assert.equal(cfg("scheduleMode").value, "rotation");
  cfg("rotation").options[1].options[1].onclick();
  input("quiet", true);
  input("quietEnd", "23:00");
  assert.match(cfg("scheduleIssue").textContent, /different/);
  input("quietEnd", "06:30");
  await cfg("save").onclick();
  const expected = { ...schedule, rotation: ["calendar", "image4"], quietStart: "23:00", quietEnd: "06:30" };
  assert.deepEqual(requests.find(r => r.op === "config.set").patch, { schedule: expected });
  assert.equal(cfg("save").disabled, true);
});

test("schedule, quiet hours and data-only rotation need Wi-Fi but images can rotate offline", t => {
  const { cfg, input, field } = page(t);
  const ui = panelSettings();
  ui.load({ ...initial(), revision: 8 });
  input("scheduleMode", "rotation");
  cfg("addTarget").onclick();
  assert.equal(cfg("ssid").required, true);
  const choice = cfg("rotation").options[0].options[0];
  choice.value = "builtin";
  field("device-settings").oninput({ target: choice });
  assert.equal(cfg("ssid").required, false);
  assert.deepEqual(ui.draft().patch.schedule.rotation, ["builtin"]);
  input("quiet", true);
  assert.equal(cfg("ssid").required, true);
  input("quiet", false);
  input("scheduleMode", "schedule");
  assert.equal(cfg("ssid").required, true);
  input("scheduleMode", "manual");
  assert.equal(cfg("ssid").required, false);
});

test("calendar time zone is independent of weather in a rotation", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load({ ...saved, settings: { ...saved.settings, calendarZone: "UTC" } });
  input("scheduleMode", "rotation");
  cfg("addTarget").onclick();
  assert.equal(cfg("save").disabled, false);
  cfg("addTarget").onclick();
  assert.equal(cfg("save").disabled, false);
  assert.equal(cfg("scheduleIssue").hidden, true);
  input("panel", "calendar");
  assert.equal(cfg("calendarZone").value, "UTC");
  input("calendarZone", "Asia/Tokyo");
  assert.deepEqual(ui.draft().patch, {
    calendarZone: "Asia/Tokyo", schedule: { ...manual, mode: "rotation", rotation: ["weather", "calendar"] },
  });
});

test("edited panel fields survive tab changes, reverting them clears the draft", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load(saved);
  choose(cfg, "Paperhaven");
  input("panel", "calendar");
  assert.equal(cfg("calendarZone").value, saved.settings.calendarZone);
  assert.match(cfg("other-edits").textContent, /Weather/);
  input("panel", "weather");
  assert.equal(cfg("name").value, "Paperhaven");
  assert.equal(cfg("other-edits").hidden, true);
  choose(cfg, "Ink Cove");
  assert.equal(ui.hasEdits(), false);
  assert.equal(cfg("save").disabled, true);
  assert.equal(ui.draft(), undefined);
});

test("edit, reorder and remove countdowns without changing the saved snapshot", t => {
  const { cfg, input } = page(t);
  const preview = { update: t.mock.fn() };
  const ui = panelSettings(undefined, preview);
  const party = { title: "Party", date: "2028-02-29", yearly: true };
  const exam = { title: "Exam", date: "2028-02-29", yearly: false };
  ui.load({ ...saved, panel: "calendar", settings: { ...saved.settings, calendarEvents: [party] } });
  assert.equal(ui.draft(), undefined);
  cfg("eventList").options[0].onclick();
  assert.match(cfg("event-note").textContent, /February 28/);
  input("eventYearly", "never");
  assert.deepEqual(ui.draft().patch, { calendarEvents: [{ ...party, yearly: false }] });
  input("eventYearly", "yearly");
  assert.equal(ui.draft(), undefined);
  cfg("eventAdd").onclick();
  input("eventTitle", "Exam");
  assert.equal(ui.draft(), undefined);
  assert.deepEqual(preview.update.mock.calls.at(-1).arguments[0].calendarEvents, [party]);
  input("eventDate", "2028-02-29");
  cfg("eventUp").onclick();
  input("mondayStart", true);
  assert.deepEqual(ui.draft().patch, { calendarEvents: [exam, party], mondayStart: true });
  assert.deepEqual(ui.snapshot.settings.calendarEvents, [party]);
  assert.equal(cfg("eventUp").disabled, true);
  cfg("eventDown").onclick();
  assert.deepEqual(ui.draft().patch.calendarEvents, [party, exam]);
  cfg("eventRemove").onclick();
  assert.deepEqual(ui.draft().patch, { mondayStart: true });
  cfg("eventList").options[0].onclick();
  cfg("eventRemove").onclick();
  assert.deepEqual(ui.draft().patch, { calendarEvents: [], mondayStart: true });
});

test("switching panels preserves the current event, without including the preview date in a save", async t => {
  const { cfg, field, input, requests } = await connect(t, ({ op, patch }, reply, active) => {
    if (op !== "config.set") return;
    active.settings.calendarEvents = patch.calendarEvents;
    reply.result = { saved: true, revision: ++active.revision };
  });
  input("panel", "calendar");
  cfg("eventAdd").onclick();
  input("eventTitle", "School");
  input("eventDate", "2027-09-07");
  field("today").value = "2027-06-01";
  input("panel", "weather");
  assert.match(cfg("other-edits").textContent, /Calendar/);
  input("panel", "calendar");
  assert.equal(cfg("eventTitle").value, "School");
  input("eventYearly", "yearly");
  input("panel", "weather");
  await cfg("save").onclick();
  const writes = requests.filter(request => request.op === "config.set");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].patch, { calendarEvents: [{ title: "School", date: "2027-09-07", yearly: true }] });
  assert.equal(cfg("save").disabled, true);
});

test("an imported empty list explicitly clears board events and unrelated edits leave them untouched", async t => {
  const boardEvents = [{ title: "Birthday", date: "2008-02-29", yearly: true }];
  const { field, input, cfg, requests } = await connect(t, ({ op, patch }, reply, active) => {
    if (op === "config.get" && active.revision === 7) active.settings.calendarEvents = boardEvents;
    if (op === "config.set") {
      active.settings.calendarEvents = patch.calendarEvents;
      reply.result = { saved: true, revision: ++active.revision };
    }
  }, async ui => importDraft(ui.cfg, { calendarEvents: [] }));
  field("draft-keep").onclick();
  assert.match(cfg("other-edits").textContent, /Calendar/);
  await cfg("reload").onclick();
  assert.equal(cfg("other-edits").hidden, true);
  input("panel", "calendar");
  await importDraft(cfg, { mondayStart: true });
  assert.equal(cfg("mondayStart").checked, true);
  cfg("eventList").options[0].onclick();
  assert.equal(cfg("eventTitle").value, "Birthday");
  await importDraft(cfg, { calendarEvents: [] });
  await cfg("save").onclick();
  assert.deepEqual(requests.find(request => request.op === "config.set").patch,
    { panel: "calendar", calendarEvents: [], mondayStart: true });
});

test("the editor limits the list to eight and keeps errors visible across panel changes", t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load({ ...saved, panel: "calendar" });
  for (let i = 0; i < 8; i++) {
    cfg("eventAdd").onclick();
    input("eventTitle", "Event " + i);
    input("eventDate", "2027-01-01");
  }
  assert.equal(cfg("eventAdd").disabled, true);
  cfg("eventAdd").onclick();
  assert.equal(ui.draft().patch.calendarEvents.length, 8);
  input("eventDate", "");
  input("panel", "weather");
  assert.equal(ui.draft(), undefined);
  assert.match(cfg("message").textContent, /Calendar/);
  input("panel", "calendar");
  cfg("eventRemove").onclick();
  assert.equal(cfg("eventAdd").disabled, false);
  assert.equal(ui.draft().patch.calendarEvents.length, 7);
});

function pictureEditor(t) {
  const pageUI = page(t);
  const { cfg } = pageUI;
  const ctx = {
    save() {}, restore() {}, clearRect() {}, fillRect() {}, translate() {},
    rotate: t.mock.fn(), drawImage: t.mock.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(400 * 300 * 4).fill(128) }),
  };
  cfg("imageOriginal").getContext = () => ctx;
  const ui = panelSettings();
  ui.load({ ...saved, panel: "image" });
  const bitmap = () => ({ width: 600, height: 300, close: t.mock.fn() });
  globalThis.createImageBitmap = async file => {
    if (!file.decoded) throw new Error("Bad picture");
    return file.decoded;
  };
  t.after(() => delete globalThis.createImageBitmap);
  function read(name, decoded) {
    cfg("imageFile").files = [{ type: "image/png", name, decoded }];
    return cfg("imageFile").onchange();
  }
  return { ...pageUI, ui, read, bitmap, ctx };
}

test("picture presets, rotation and local comparison only save the processed pixels", async t => {
  const { cfg, input, ui, read, bitmap, ctx } = pictureEditor(t);
  const picture = bitmap();
  await read("page.png", picture);
  assert.equal(cfg("imagePreset").value, "photo");
  assert.deepEqual(ctx.drawImage.mock.calls.at(-1).arguments.slice(1), [-300, -150, 600, 300]);
  input("imagePreset", "document");
  assert.equal(cfg("imageFit").value, "contain");
  assert.equal(cfg("imageMode").value, "threshold");
  assert.equal(ctx.imageSmoothingEnabled, true);
  cfg("imageRotate").onclick();
  assert.equal(ctx.rotate.mock.calls.at(-1).arguments[0], Math.PI / 2);
  assert.deepEqual(ctx.drawImage.mock.calls.at(-1).arguments.slice(1), [-150, -75, 300, 150]);
  assert.equal(cfg("imageContrastControl").hidden, true);
  input("imagePreset", "pixel");
  assert.equal(cfg("imageMode").value, "nearest");
  assert.equal(cfg("imageContrastControl").hidden, false);
  assert.equal(ctx.imageSmoothingEnabled, false);
  input("imageThreshold", 129);
  cfg("imageCompare").onclick();
  assert.equal(cfg("imageOriginal").hidden, false);
  assert.deepEqual(ui.draft(), {
    revision: saved.revision, patch: { panel: "image", imageSource: "custom", imageSlot: 2 }, image: new Uint8Array(30000).fill(0x55),
  });
  cfg("imageDiscard").onclick();
  assert.equal(cfg("imageOriginal").hidden, true);
  assert.equal(cfg("imageCompare").hidden, true);
  assert.equal(picture.close.mock.callCount(), 1);
});

test("pinching the crop keeps its anchor and lifting one touch resumes the remaining drag", async t => {
  const { cfg, field, read, bitmap, ctx } = pictureEditor(t);
  const canvas = field("panel-frame");
  canvas.getBoundingClientRect = () => ({ left: 50, top: 10, width: 200, height: 150 });
  canvas.setPointerCapture = t.mock.fn();
  cfg("imageFile").matches = () => false;
  ctx.translate = t.mock.fn();
  const touch = (pointerId, clientX) => ({ pointerId, pointerType: "touch", clientX, clientY: 85, button: 0 });
  await read("photo.png", bitmap());
  canvas.onpointerdown(touch(1, 50));
  canvas.onpointerdown(touch(2, 100));
  canvas.onpointermove(touch(2, 150));
  assert.equal(cfg("imageZoom").valueAsNumber, 200);
  assert.deepEqual(ctx.translate.mock.calls.at(-1).arguments, [400, 150]);
  canvas.onpointerup(touch(2, 150));
  canvas.onlostpointercapture(touch(2, 150));
  canvas.onpointermove(touch(1, 75));
  assert.deepEqual(ctx.translate.mock.calls.at(-1).arguments, [450, 150]);
  canvas.onpointercancel(touch(1, 75));
  canvas.onpointermove(touch(1, 100));
  assert.deepEqual(ctx.translate.mock.calls.at(-1).arguments, [450, 150]);
});

test("a failed replacement retains the last picture, edits and upload", async t => {
  const { cfg, input, ui, read, bitmap } = pictureEditor(t);
  const original = bitmap();
  await read("first.png", original);
  input("imageZoom", 160);
  input("imageMode", "ordered");
  input("imageContrast", 20);
  const draft = ui.draft();
  const loading = read("broken.png");
  assert.equal(ui.draft(), undefined);
  assert.equal(cfg("save").disabled, true);
  await loading;
  assert.match(cfg("message").textContent, /Cannot read/);
  assert.equal(cfg("imageName").textContent, "first.png");
  assert.equal(cfg("imageZoom").value, 160);
  assert.equal(cfg("imageContrast").value, 20);
  assert.equal(cfg("imageMode").value, "ordered");
  assert.equal(original.close.mock.callCount(), 0);
  assert.deepEqual(ui.draft(), draft);
  assert.equal(cfg("save").disabled, false);
});

test("slow decodes cannot overwrite a newer file or a reset", async t => {
  const { cfg, ui, read, bitmap } = pictureEditor(t);
  const first = bitmap(), second = bitmap(), third = bitmap();
  let finish;
  const slow = read("slow.png", new Promise(resolve => { finish = resolve; }));
  await read("second.png", second);
  finish(first);
  await slow;
  assert.equal(cfg("imageName").textContent, "second.png");
  assert.equal(first.close.mock.callCount(), 1);
  const pending = read("third.png", third);
  ui.load(saved);
  await pending;
  for (const replaced of [second, third]) assert.equal(replaced.close.mock.callCount(), 1);
  assert.equal(cfg("imageTools").hidden, true);
  assert.equal(ui.hasEdits(), false);
});

test("switching when a picture is still decoding asks before dropping the file", async t => {
  const { cfg, input } = page(t);
  const ui = panelSettings();
  ui.load({ ...saved, panel: "image", settings: { ...saved.settings, imageSource: "custom" } });
  let finish;
  globalThis.confirm = t.mock.fn(() => false);
  globalThis.createImageBitmap = () => new Promise(resolve => { finish = resolve; });
  t.after(() => { delete globalThis.createImageBitmap; delete globalThis.confirm; });
  cfg("imageFile").files = [{ type: "image/png" }];
  const loading = cfg("imageFile").onchange();
  input("panel", "weather");
  assert.equal(cfg("panel").value, "image");
  assert.equal(cfg("save").disabled, true);
  globalThis.confirm.mock.mockImplementation(() => true);
  input("imageSource", "builtin");
  const close = t.mock.fn();
  finish({ close });
  await loading;
  assert.equal(cfg("imageSource").value, "builtin");
  assert.equal(close.mock.callCount(), 1);
  assert.equal(ui.draft().image, null);
});

test("a stored picture is read when its panel is opened, and stays after a save", async t => {
  const bytes = Buffer.alloc(30000, 0x12);
  const { cfg, input, requests, preview, field } = await connect(t, ({ op, offset, patch }, reply, active) => {
    if (op === "config.get") {
      active.panel = "image";
      active.settings.imageSource = "custom";
    }
    if (op === "config.set") {
      active.settings.ssid = patch.ssid;
      reply.result = { saved: true, revision: ++active.revision };
    }
    if (op === "image.read") reply.result = {
      frame: 15, bytes: bytes.length, crc32: crc32(bytes).toString(16).padStart(8, "0"),
    };
    if (op === "transfer.read") reply.result = { frame: 15, offset, data: bytes.subarray(offset, offset + 400).toString("hex") };
  });
  input("panel", "image");
  input("imageSource", "custom");
  await until(() => preview.update.mock.calls.at(-1).arguments[1]);
  assert.equal(requests[3].op, "image.read");
  assert.equal(requests[3].slot, 1);
  assert.deepEqual(preview.update.mock.calls.at(-1).arguments[1], new Uint8Array(bytes));
  assert.equal(cfg("imageRead").hidden, true);
  assert.ok(!requests.some(r => r.op === "display.preview" || r.op === "config.set"));
  input("ssid", "Office");
  input("password", "office-test");
  await cfg("save").onclick();
  assert.equal(cfg("password").value, "");
  assert.deepEqual(preview.update.mock.calls.at(-1).arguments[1], new Uint8Array(bytes));
  assert.equal(requests.filter(r => r.op === "image.read").length, 1);
  await field("device-disconnect").onclick();
  assert.equal(preview.update.mock.calls.at(-1).arguments[1], null);
});

test("a custom image draft keeps its slot when connecting to a different panel", async t => {
  const { cfg, field, requests, preview } = await connect(t, (request, reply, active) => {
    readPicture(request, reply);
    if (request.op === "config.get" && active.revision === 7) active.settings.imageSlot = 4;
    if (request.op === "config.set") {
      active.panel = request.patch.panel;
      active.settings.imageSlot = request.patch.imageSlot;
      active.settings.imageSource = request.patch.imageSource;
      reply.result = { saved: true, revision: ++active.revision };
    }
  }, ui => ui.input("imageSource", "custom"));
  field("draft-keep").onclick();
  const values = preview.update.mock.calls.at(-1).arguments[0];
  assert.equal(values.panel, "image");
  assert.equal(values.imageSlot, 1);
  assert.equal(cfg("save").disabled, false);
  await cfg("save").onclick();
  assert.deepEqual(requests.find(r => r.op === "config.set").patch, { panel: "image", imageSource: "custom", imageSlot: 1 });
  assert.ok(!requests.some(r => r.op === "transfer.write"));
  assert.equal(cfg("save").disabled, true);
});

const slotsRead = requests => requests.filter(r => r.op === "image.read").map(r => r.slot);

test("choosing a slot reads its picture once and forgets it on disconnect", async t => {
  const { cfg, field, requests, preview } = await connect(t, pictures(["ready", "empty", "ready", "corrupt"]));
  const slots = cfg("imageSlots").options;
  assert.deepEqual(slots.map(button => button.options[1].textContent), ["Saved", "Empty", "Saved", "Damaged"]);
  const frame = () => preview.update.mock.calls.at(-1).arguments[1];
  assert.equal(frame(), null);
  assert.match(preview.update.mock.calls.at(-1).arguments[2], /Loading/);
  await until(() => frame()?.[0] === 1);
  slots[1].onclick();
  assert.equal(frame(), null);
  assert.equal(preview.update.mock.calls.at(-1).arguments[2], "");
  assert.equal(cfg("save").disabled, true);
  assert.equal(cfg("imageStorage").hidden, true);
  slots[2].onclick();
  assert.equal(frame(), null);
  assert.equal(cfg("save").disabled, false);
  await until(() => frame()?.[0] === 3);
  assert.equal(cfg("imageRead").hidden, true);
  slots[3].onclick();
  assert.equal(frame(), null);
  assert.equal(cfg("save").disabled, true);
  assert.equal(cfg("imageDelete").hidden, false);
  slots[0].onclick();
  assert.equal(frame()[0], 1);
  assert.deepEqual(slotsRead(requests), [1, 3]);
  assert.equal(cfg("save").disabled, true);
  await field("device-disconnect").onclick();
  assert.equal(frame(), null);
  slots[2].onclick();
  assert.equal(frame(), null);
  assert.equal(cfg("imageStorage").hidden, true);
});

test("quick changes of the slot only finish the last picture", async t => {
  const { cfg, requests, preview } = await connect(t, pictures(["ready", "ready", "ready", "ready"]));
  const slots = cfg("imageSlots").options;
  for (const slot of slots.slice(1)) slot.onclick();
  await until(() => preview.update.mock.calls.at(-1).arguments[1]?.[0] === 4);
  assert.deepEqual(slotsRead(requests), [1, 4]);
  assert.ok(requests.filter(r => r.op === "transfer.read").length < 80);
  const shown = preview.update.mock.calls.map(call => call.arguments[1]?.[0]).filter(Boolean);
  assert.deepEqual([...new Set(shown)], [4]);
});

test("a save waits for the picture that is loading, then keeps it", async t => {
  const { cfg, field, requests, preview } = await connect(t, pictures(["ready", "empty", "ready", "empty"]));
  cfg("imageSlots").options[2].onclick();
  await until(() => requests.at(-1).op === "transfer.read" && requests.at(-1).frame === 3);
  await cfg("save").onclick();
  assert.equal(field("device-connection").textContent, "Connected");
  assert.deepEqual(requests.find(r => r.op === "config.set").patch, { imageSlot: 3 });
  assert.equal(preview.update.mock.calls.at(-1).arguments[1][0], 3);
  assert.deepEqual(slotsRead(requests), [1, 3]);
});

test("opening Status waits for the picture that is loading", async t => {
  const { field, requests, preview } = await connect(t, pictures(["ready", "empty", "empty", "empty"]));
  field("status-tab").onclick();
  await until(() => requests.filter(r => r.op === "status").length === 2);
  assert.equal(field("device-connection").textContent, "Connected");
  assert.equal(preview.update.mock.calls.at(-1).arguments[1][0], 1);
});

test("a picture that cannot be read offers another try", async t => {
  let broken = true;
  const { cfg, field, requests, preview } = await connect(t, pictures(["ready", "empty", "empty", "empty"], ({ op }, reply) => {
    if (op !== "image.read" || !broken) return;
    delete reply.result;
    Object.assign(reply, { ok: false, error: "image_corrupt" });
  }));
  await until(() => !cfg("imageRead").hidden);
  assert.equal(field("device-connection").textContent, "Connected");
  assert.notEqual(cfg("imageState").textContent, "");
  assert.match(preview.update.mock.calls.at(-1).arguments[2], /not loaded/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(slotsRead(requests), [1]);
  broken = false;
  cfg("imageRead").onclick();
  assert.equal(cfg("imageRead").hidden, true);
  assert.equal(cfg("imageState").textContent, "");
  await until(() => preview.update.mock.calls.at(-1).arguments[1]?.[0] === 1);
});

test("a cable pulled while a picture loads only disconnects", async t => {
  const { field, requests } = await connect(t, pictures(["ready", "empty", "empty", "empty"],
    ({ op, offset }) => op === "transfer.read" && offset === 4000 ? false : undefined));
  await until(() => requests.at(-1).offset === 4000);
  await field("device-disconnect").onclick();
  assert.equal(field("device-connection").textContent, "Not connected");
  assert.equal(field("device-notice").textContent, "");
});

test("switching upload destination preserves the crop and guards unavailable slots", async t => {
  const { cfg, ui, input, bitmap, read } = pictureEditor(t);
  ui.load({ ...saved, panel: "image", images: ["ready", "empty", "incompatible", "corrupt"] });
  await read("photo.png", bitmap());
  input("imageZoom", 205);
  const slots = cfg("imageSlots").options;
  assert.equal(ui.draft().patch.imageSlot, 2);
  slots[0].onclick();
  const initial = ui.draft().image;
  assert.match(cfg("save").textContent, /Replace.*1/);
  slots[1].onclick();
  assert.equal(cfg("imageZoom").value, 205);
  assert.equal(cfg("save").textContent, "Save & apply");
  assert.deepEqual(ui.draft().image, initial);
  assert.deepEqual(ui.draft().patch, { panel: "image", imageSource: "custom", imageSlot: 2 });
  slots[2].onclick();
  assert.equal(cfg("save").disabled, true);
  assert.equal(ui.draft(), undefined);
  slots[3].onclick();
  assert.match(cfg("save").textContent, /Replace.*4/);
  assert.equal(ui.draft().patch.imageSlot, 4);
  assert.equal(cfg("imageDelete").hidden, true);
  cfg("imageDiscard").onclick();
  assert.equal(cfg("imageDelete").hidden, false);
  assert.equal(ui.draft(), undefined);
});

test("a picture chosen from the landscape goes to a free slot, or replaces one when all are used", async t => {
  const { cfg, ui, bitmap, read } = pictureEditor(t);
  ui.load({ ...saved, panel: "image", images: ["ready", "ready", "empty", "empty"] });
  await read("photo.png", bitmap());
  assert.equal(ui.draft().patch.imageSlot, 3);
  assert.equal(cfg("save").textContent, "Save & apply");
  globalThis.confirm = t.mock.fn(() => true);
  t.after(() => delete globalThis.confirm);
  cfg("imageBuiltin").onclick();
  assert.equal(cfg("imageSource").value, "builtin");
  assert.equal(globalThis.confirm.mock.callCount(), 1);
  cfg("imageSlots").options[1].onclick();
  assert.equal(ui.draft().patch.imageSlot, 2);
  // Someone who has picked a slot means that slot.
  await read("photo.png", bitmap());
  assert.match(cfg("save").textContent, /Replace.*2/);
  ui.load({ ...saved, panel: "image", images: ["ready", "ready", "ready", "ready"] });
  await read("photo.png", bitmap());
  assert.match(cfg("save").textContent, /Replace.*1/);
});

test("deleting another slot does not promise a switch to built-in", async t => {
  const { cfg, requests } = await connect(t, (request, reply, active) => {
    const { op, slot } = request;
    readPicture(request, reply);
    if (op === "config.get" && active.revision === 7) {
      active.panel = "image";
      active.settings.imageSource = "custom";
      active.images[3] = "ready";
    }
    if (op === "image.delete") {
      active.images[slot - 1] = "empty";
      reply.result = { revision: ++active.revision, saved: true };
    }
  });
  const slots = cfg("imageSlots").options;
  slots[3].onclick();
  confirm.mock.mockImplementationOnce(() => false);
  await cfg("imageDelete").onclick();
  assert.ok(!requests.some(r => r.op === "image.delete"));
  await cfg("imageDelete").onclick();
  assert.match(confirm.mock.calls[1].arguments[0], /slot 4/);
  assert.doesNotMatch(confirm.mock.calls[1].arguments[0], /built-in/);
  assert.equal(requests.find(r => r.op === "image.delete").slot, 4);
  assert.equal(cfg("imageSource").value, "custom");
  assert.equal(slots[0].options[1].textContent, "Saved");
  assert.equal(slots[3].options[1].textContent, "Empty");
});

test("a second device supplies its own unedited preferences and access rights", async t => {
  let second = false;
  const { field, cfg, input, requests } = await connect(t, ({ op }, reply, active) => {
    if (op === "hello" && second) reply.result = {
      ...editableHello, permissions: editableHello.permissions.filter(p => p !== "image.read"),
    };
    if (op === "config.get") {
      active.images = second ? ["ready", "empty", "empty", "empty"] : Array(4).fill("incompatible");
      active.settings.name = second ? "Brooklyn" : "Queens";
      active.settings.ssid = second ? "Office" : "Guest";
    }
  });
  input("dateStyle", 2);
  input("password", "not-for-another-board");
  assert.equal(cfg("imageFile").disabled, true);
  await field("device-disconnect").onclick();
  assert.equal(cfg("imageFile").disabled, false);
  second = true;
  await field("device-connect").onclick();
  field("draft-keep").onclick();
  assert.equal(cfg("name").value, "Brooklyn");
  assert.equal(cfg("ssid").value, "Office");
  assert.equal(cfg("password").value, "");
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  input("panel", "image");
  input("imageSource", "custom");
  assert.equal(cfg("imageRead").hidden, true);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get", "hello", "status", "config.get"]);
});

test("leaving during a USB handshake closes the streams and preserves offline edits on return", async t => {
  const { field, cfg, input } = page(t);
  const started = Promise.withResolvers();
  const { port, requests } = board(t, ({ op, reply, send }) => {
    if (op === "hello" && requests.length === 1) {
      started.resolve();
      return;
    }
    reply.result = { hello: editableHello, status, "config.get": saved }[op];
    send(JSON.stringify(reply) + "\n");
  });
  const lock = t.mock.fn();
  navigator.serial = { requestPort: async () => port };
  startDevice(lock, initial());
  input("panel", "calendar");
  const connecting = field("device-connect").onclick();
  await started.promise;
  const leaving = window.pagehide();
  assert.equal(port.close.mock.callCount(), 1);
  await Promise.all([leaving, connecting]);
  assert.equal(field("device-connect").disabled, false);
  assert.equal(cfg("panel").value, "calendar");
  assert.deepEqual(lock.mock.calls.at(-1).arguments, [false]);
  await field("device-connect").onclick();
  assert.equal(field("draft-choice").open, true);
  await field("draft-cancel").onclick();
  assert.equal(port.close.mock.callCount(), 2);
  assert.deepEqual(requests.map(r => r.op), ["hello", "hello", "status", "config.get"]);
});

for (const disconnect of [false, true]) {
  test("pagehide releases USB during a check" + (disconnect ? " after Disconnect" : ""), { timeout: 1500 }, async t => {
    const started = Promise.withResolvers();
    const { cfg, field, requests } = await connect(t, ({ op }) => {
      if (op !== "network.test") return;
      started.resolve();
      return false;
    });
    const checking = cfg("test").onclick();
    await started.promise;
    const closing = disconnect && field("device-disconnect").onclick();
    await window.pagehide();
    await closing;
    assert.equal(field("device-connect").disabled, false);
    assert.equal(cfg("wifi").hidden, true);
    await checking;
    assert.equal(requests.at(-1).op, "network.test");
  });
}

test("an unplugged editor clears network secrets, keeps a visible date format edit and reconnects", async t => {
  const { cfg, field, input } = page(t);
  const { port, requests } = board(t, ({ op, reply, send }) => {
    reply.result = { hello: editableHello, status, "config.get": saved }[op];
    send(JSON.stringify(reply) + "\n");
  });
  navigator.serial = { requestPort: async () => port };
  startDevice(() => {}, initial());
  await field("device-connect").onclick();
  input("dateStyle", 2);
  input("password", "test-only");
  port.dispatchEvent(new Event("disconnect"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(port.close.mock.callCount(), 1);
  assert.equal(cfg("password").value, "");
  assert.equal(cfg("ssid").value, "");
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  await field("device-connect").onclick();
  assert.equal(field("draft-choice").open, true);
  field("draft-keep").onclick();
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.equal(cfg("password").value, "");
  assert.equal(cfg("ssid").value, "Home");
  await field("device-disconnect").onclick();
  assert.equal(port.close.mock.callCount(), 2);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get", "hello", "status", "config.get"]);
});

test("a port that finishes opening after navigation closes before the next connection", async t => {
  const { field } = page(t);
  const { port, requests } = board(t);
  const started = Promise.withResolvers();
  const opened = Promise.withResolvers();
  port.open.mock.mockImplementationOnce(() => {
    started.resolve();
    return opened.promise;
  });
  port.close.mock.mockImplementationOnce(async () => {});
  navigator.serial = { requestPort: async () => port };
  startDevice(() => {}, initial());
  const connecting = field("device-connect").onclick();
  await started.promise;
  const leaving = window.pagehide();
  assert.equal(field("device-connect").disabled, true);
  opened.resolve();
  await Promise.all([connecting, leaving]);
  assert.equal(field("device-connect").disabled, false);
  assert.equal(port.close.mock.callCount(), 1);
  assert.deepEqual(requests, []);
});

test("USB picker or merge cancellation keeps the draft and releases any open port", async t => {
  const { field, cfg, input } = page(t);
  let cancel = true;
  const { port, requests } = board(t, ({ op, reply, send }) => {
    reply.result = { hello: editableHello, status, "config.get": saved }[op];
    send(JSON.stringify(reply) + "\n");
  });
  navigator.serial = { async requestPort() {
    if (cancel) {
      cancel = false;
      throw new DOMException("Cancelled", "NotFoundError");
    }
    return port;
  } };
  startDevice(() => {}, initial());
  input("panel", "calendar");
  cfg("eventAdd").onclick();
  input("eventDate", "2028-02-29");
  await field("device-connect").onclick();
  assert.match(field("device-notice").textContent, /No port/);
  assert.equal(cfg("eventDate").value, "2028-02-29");
  await field("device-connect").onclick();
  assert.equal(field("draft-choice").open, true);
  await field("draft-cancel").onclick();
  assert.equal(cfg("eventDate").value, "2028-02-29");
  assert.equal(cfg("wifi").hidden, true);
  assert.equal(port.close.mock.callCount(), 1);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get"]);
});

async function importDraft(cfg, preferences) {
  cfg("importFile").files = [new Blob([JSON.stringify({ format: "inkpanel", version: 1, preferences })])];
  await cfg("importFile").onchange();
}

test("offline Reset asks only for unsaved edits and restores the original mountain", async t => {
  const { cfg, input } = page(t);
  const preview = { update: t.mock.fn(), reset: t.mock.fn() };
  let discard = false;
  globalThis.confirm = t.mock.fn(() => discard);
  t.after(() => delete globalThis.confirm);
  startDevice(() => {}, initial(), preview);
  cfg("reset").onclick();
  assert.equal(confirm.mock.callCount(), 0);
  input("panel", "weather");
  input("dateStyle", 2);
  cfg("reset").onclick();
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.match(confirm.mock.calls[0].arguments[0], /default settings/);
  discard = true;
  cfg("reset").onclick();
  assert.equal(confirm.mock.callCount(), 2);
  assert.equal(preview.reset.mock.callCount(), 2);
  assert.equal(cfg("panel").value, "image");
  assert.equal(cfg("imageSource").value, "builtin");
  assert.equal(cfg("dateStyle").selectedIndex, 0);
});

test("a partial import preserves network edits and omitted fields, with no USB writes", async t => {
  const { cfg, input, requests, preview } = await connect(t, () => {});
  input("ssid", "Studio");
  input("password", "test-only-value");
  input("apPassword", "testOnlyNew1");
  choose(cfg, "Paperhaven");
  await importDraft(cfg, { dateStyle: 2, dark: true });
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.equal(cfg("name").value, "Paperhaven");
  assert.equal(cfg("ssid").value, "Studio");
  assert.equal(cfg("password").value, "test-only-value");
  assert.equal(cfg("apPassword").value, "testOnlyNew1");
  const count = preview.update.mock.callCount();
  await importDraft(cfg, { interval: 60, screenInterval: 120 });
  assert.equal(cfg("interval").valueAsNumber, 60);
  assert.equal(cfg("screenInterval").value, "120");
  assert.equal(preview.update.mock.callCount(), count);
  await importDraft(cfg, { dateStyle: 0, lanSetup: true });
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.equal(cfg("lanSetup").checked, false);
  assert.equal(preview.update.mock.callCount(), count);
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get"]);
});

test("Revert fetches current settings, respects cancellation and never writes", async t => {
  let reads = 0;
  const { cfg, input, requests } = await connect(t, ({ op }, _, active) => {
    if (op === "config.get") active.settings.dateStyle = reads++;
  });
  await cfg("reload").onclick();
  assert.equal(cfg("dateStyle").selectedIndex, 1);
  assert.equal(confirm.mock.callCount(), 0);
  input("password", "password-edit");
  confirm.mock.mockImplementationOnce(() => false);
  await cfg("reload").onclick();
  assert.equal(cfg("password").value, "password-edit");
  assert.match(confirm.mock.calls[0].arguments[0], /reload settings from InkPanel/);
  assert.equal(reads, 2);
  await cfg("reload").onclick();
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.equal(cfg("password").value, "");
  assert.deepEqual(requests.map(r => r.op), ["hello", "status", "config.get", "config.get", "config.get"]);
});

test("importing a calendar with its own zone clears the missing picture warning", async t => {
  const { cfg, requests } = await connect(t, (_, __, active) => { active.images[0] = "empty"; });
  await importDraft(cfg, { panel: "image", imageSource: "custom" });
  assert.equal(cfg("save").disabled, true);
  assert.match(cfg("message").textContent, /custom image/);
  await importDraft(cfg, { panel: "calendar", calendarZone: "America/Chicago" });
  assert.equal(cfg("calendarZone").value, "America/Chicago");
  assert.equal(cfg("timezone").value, "America/New_York");
  assert.equal(cfg("save").disabled, false);
  assert.equal(requests.length, 3);
});

test("an explicit default in a file can override a device preference on connect", async t => {
  const { cfg, field, requests } = await connect(t, ({ op }, _, active) => {
    if (op === "config.get") Object.assign(active.settings, { dark: true, dateStyle: 2 });
  }, async ui => { await importDraft(ui.cfg, { dark: false }); });
  assert.equal(field("draft-choice").open, true);
  field("draft-keep").onclick();
  assert.equal(cfg("dark").selectedIndex, 0);
  assert.equal(cfg("dateStyle").selectedIndex, 2);
  assert.equal(cfg("save").disabled, false);
  assert.equal(requests.length, 3);
});
