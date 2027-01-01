import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { openRuntime } from "../src/configure/runtime.ts";
import { board } from "./runtime-fixture.mjs";

test("the browser exchanges the same messages as the firmware protocol harness", async t => {
  const file = new URL("../../tests/protocol/session.jsonl", import.meta.url);
  const exchanges = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  // Reproduce test_protocol.c's stored image without storing 60 kB of hex in the fixture.
  const pixels = Buffer.from(Array.from({ length: 30000 }, (_, i) => i & 255));
  const events = [];
  let next = 0;
  const { port, requests } = board(t, ({ request, send }) => {
    const { id, op, offset } = request;
    if (op === "transfer.read") {
      const data = pixels.subarray(offset, offset + 400).toString("hex");
      send(JSON.stringify({ v: 1, id, ok: true, result: { frame: 1, offset, data } }) + "\n");
      return;
    }
    const exchange = exchanges[next++];
    for (const event of exchange.events ?? []) send(JSON.stringify(event) + "\n");
    send(JSON.stringify({ ...exchange.reply, id }) + "\n");
  });

  const device = await openRuntime(port, { onEvent: event => events.push(event) });
  t.after(() => device.close());
  const { saved_revision: revision } = await device.status();
  assert.deepEqual(events, ["station"]);
  const image = await device.readImage(revision, 1);
  assert.deepEqual(Buffer.from(image.bytes), pixels);
  const saved = await device.save(revision, { dark: true });
  await assert.rejects(device.save(revision, { dark: false }), { code: "stale_revision" });
  const ticket = await device.prepareReset(saved.revision);
  const reset = await device.factoryReset(saved.revision, ticket.reset_id);
  assert.equal(reset.revision, 44);
  const scan = await device.networkScan();
  assert.deepEqual((await device.networkStatus(scan.job)).ssids, ["Example"]);
  const check = await device.networkTest(reset.revision, { ssid: "Example", open: true });
  assert.equal((await device.networkCancel(check.job)).stage, "cancelled");

  assert.equal((await device.listImages()).revision, reset.revision);
  await assert.rejects(device.networkStatus(scan.job), { code: "stale_job" });
  await assert.rejects(device.readImage(0x7fffffff, 4), { code: "stale_revision" });

  // The browser chooses its own initial request ID on each connection.
  const commands = requests.filter(r => r.op !== "transfer.read");
  assert.equal(commands.length, exchanges.length);
  for (const [i, command] of commands.entries()) {
    assert.deepEqual(command, { ...exchanges[i].request, id: command.id });
  }
  const chunks = requests.filter(r => r.op === "transfer.read");
  assert.equal(chunks.length, 75);
  for (const [i, { id }] of chunks.entries()) {
    assert.deepEqual(chunks[i], { v: 1, id, op: "transfer.read", frame: 1, offset: 400 * i });
  }
});
