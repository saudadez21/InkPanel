import assert from "node:assert/strict";

export const hello = {
  device: "InkPanel", board: "Seeed Studio XIAO ESP32-C6", firmware: "0.1.0",
  width: 400, height: 300, panels: ["weather", "calendar", "image"], capabilities: ["status", "monitor"],
  permissions: ["hello", "status"],
  limits: { request: 3072, response: 3072, frame: 30000, chunk: 400, encoding: "hex", slots: 4 },
};
export const manual = {
  mode: "manual", zone: "America/New_York", entries: [], rotation: [],
  interval: 30, quietStart: "", quietEnd: "",
};
export const recoveryHello = {
  ...hello, capabilities: [...hello.capabilities, "recover"], permissions: [...hello.permissions, "config.recover"],
};
export const editableHello = {
  ...hello, capabilities: [...hello.capabilities, "config", "image", "reset", "network", "management", "push"],
  permissions: [...hello.permissions, "config.get", "config.set", "transfer.read", "transfer.write",
    "image.list", "image.read", "image.save", "image.delete", "system.reset.prepare", "system.reset",
    "network.scan", "network.test", "network.status", "network.cancel",
    "management.status", "display.show", "display.resume", "display.refresh"],
};

export const management = {
  enabled: true, active: true, hostname: "inkpanel.local", ip: "192.0.2.5", mdns: false,
};

export const status = {
  uptime_ms: 25000, mode: "normal", has_ip: true, time_synced: true,
  network: "online", ip: "192.0.2.5", weather_last_s: 1798761600, weather_error: null,
  weather: "ready", weather_age_s: 3, display: "ready", refresh: "full",
  push: { frame: 0, active: false, state: "idle" },
  busy_ms: 1610, last_error: null, min_heap: 64000, largest_block: 32768,
  main_stack: 2048, usb_stack: 2500, forecast_stack: 0,
  revision: 7, saved_revision: 7, apply: "shown", config_issue: null, reset_id: 0, tx_dropped: 0,
};

export function board(t, respond) {
  const port = new EventTarget();
  const requests = [];
  let controller;
  const send = text => controller.enqueue(Buffer.from(text));
  port.setSignals = t.mock.fn();
  port.open = t.mock.fn(async () => {
    port.readable = new ReadableStream({ start(input) { controller = input; } });
    port.writable = new WritableStream({
      write(bytes) {
        const line = new TextDecoder().decode(bytes);
        assert.ok(line.endsWith("\n"));
        const request = JSON.parse(line.replace(/^!\n/, ""));
        assert.ok(bytes.length <= hello.limits.request + 1);
        requests.push(request);
        const { id, op } = request;
        assert.equal(request.v, 1);
        if (["hello", "status", "config.get", "management.status"].includes(op)) assert.deepEqual(request, { id, op, v: 1 });
        assert.ok(Number.isInteger(id) && id >= 1 && id <= 0x7fffffff);
        const reply = { v: 1, id, ok: true, result: op === "hello" ? hello : status };
        if (respond) return respond({ op, reply, send, line, request });
        send(JSON.stringify(reply) + "\n");
      },
    });
  });
  port.close = t.mock.fn(async () => {
    assert.equal(port.readable.locked || port.writable.locked, false);
  });
  return { port, requests, send };
}
