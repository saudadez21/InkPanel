import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import * as T from "three";
import { frame } from "./frame-model.mjs";
import { stageOf, steps, terminals } from "../src/assembly/steps.ts";

const file = name => new URL(name, import.meta.url);
const params = JSON.parse(await readFile(file("../../hardware/enclosure/parameters.json"), "utf8"));
const scene = frame;
const parts = scene.children;
const byPart = name => parts.filter(mesh => mesh.userData.part === name);

test("the assembly guide assigns each part once and includes the complete hardware set", () => {
  assert.match(scene.userData.license, /Adafruit Industries/);
  assert.match(scene.userData.license, /waveshare-4.2inch-epaper-cad/);
  assert.match(scene.userData.license, /seeed-xiao-esp32c6-cad.*Seeed Studio.*CC BY-SA 4.0/s);
  const used = new Set();
  for (const {userData: {part}} of parts) {
    assert.equal(steps.filter(step => step.match?.test(part)).length, 1, part);
    used.add(stageOf(part));
  }
  assert.equal(stageOf("xiao"), stageOf("bff")); // The XIAO is on the BFF before it is fastened.
  assert.equal(stageOf("bff_screw_x4"), stageOf("bff") + 1);
  assert.equal(used.size, steps.length - 1); // The last step joins the two assemblies.
  assert.equal(parts.filter(m => m.userData.role === "pmma").length, 17);
  for (const side of ["left", "right"]) {
    assert.equal(byPart("bff_rail_" + side).length, 1);
    for (let i = 1; i <= params.display_layers; i++) {
      assert.equal(byPart("display_rail_" + side + "_" + i).length, 1);
    }
  }
  for (const name of ["front_screw", "front_FF", "rear_MF", "rear_screw", "display_screw",
    "display_washer", "display_nut", "bff_screw", "bff_nut"]) {
    assert.equal(byPart(name + "_x4").length, 1, name);
  }
});

test("each signal in the wiring table highlights one lead on the same harness", async () => {
  const bom = await readFile(file("../../hardware/BOM.md"), "utf8");
  assert.equal(terminals.length, 8);
  assert.equal(byPart("display_plug").length, 1);
  const leads = parts.filter(m => m.userData.part.startsWith("lead_"));
  const rows = bom.split("\n").map(row => row.split("|").map(cell => cell.trim()));
  assert.deepEqual(leads.map(m => m.userData.role).sort(), terminals.map(([signal]) => signal).sort());
  for (const [signal, label] of terminals) {
    assert.ok(rows.some(([, a, b]) => a === signal && b === label), signal);
    assert.equal(byPart("lead_" + signal)[0].userData.role, signal);
    assert.equal(stageOf("lead_" + signal), stageOf("display_plug"));
  }
});

// Recover dimensions in mm in the untilted frame, using the carrier as the reference.
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.01, actual + " vs " + expected + " mm");
}

const untilt = new T.Matrix4().makeRotationX(T.MathUtils.degToRad(scene.userData.tilt));
function point(mesh, i) {
  return new T.Vector3().fromBufferAttribute(mesh.geometry.attributes.position, i)
    .applyMatrix4(mesh.matrixWorld).applyMatrix4(untilt).multiplyScalar(1000);
}
function bounds(name) {
  const box = new T.Box3();
  for (const mesh of byPart(name)) {
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) box.expandByPoint(point(mesh, i));
  }
  return box;
}

test("the frame sits on the desk with the posts and USB-C on the correct sides", () => {
  assert.equal(scene.userData.tilt, params.tilt_deg);
  near(new T.Box3().setFromObject(scene, true).min.y * 1000, 0);
  const carrier = bounds("carrier");
  near(carrier.max.z - carrier.min.z, params.sheet_mm);
  const front = bounds("front");
  const rear = bounds("rear");
  near(front.min.z - carrier.max.z, params.front_post);
  near(carrier.min.z - rear.max.z, params.rear_spacer);
  near(bounds("front_FF_x4").max.z, front.min.z);
  near(bounds("rear_MF_x4").min.z, rear.max.z);
  near(bounds("display_nut_x4").max.z, carrier.min.z);
  near(bounds("bff_nut_x4").min.z, carrier.max.z);
  near(bounds("xiao").max.x, params.bff_x + 11.845); // USB-C reaches 1.37 mm past the board
  assert.ok(bounds("xiao").max.z < carrier.min.z);
});

test("countersunk screw lengths include the head and reach the posts or clear the nuts", () => {
  const front = bounds("front_screw_x4");
  const rear = bounds("rear_screw_x4");
  const display = bounds("display_screw_x4");
  const bff = bounds("bff_screw_x4");
  near(front.max.z - front.min.z, params.frame_screw);
  near(rear.max.z - rear.min.z, params.frame_screw);
  near(display.max.z - display.min.z, params.display_screw);
  near(bff.max.z - bff.min.z, params.bff_screw);
  assert.ok(front.max.z > bounds("front").max.z && front.min.z < bounds("front").min.z);
  assert.ok(rear.min.z < bounds("rear").min.z && rear.max.z > bounds("rear").max.z);
  assert.ok(front.min.z > bounds("rear_MF_x4").max.z);
  assert.ok(display.min.z < bounds("display_nut_x4").min.z);
  assert.ok(bff.max.z > bounds("bff_nut_x4").max.z);
});

test("one blank face spans the Rev2.2 active area with upright glTF UVs", () => {
  const screens = parts.filter(m => m.geometry.attributes.uv);
  assert.equal(screens.length, 1);
  const [screen] = screens;
  assert.equal(screen.userData.part, "panel");
  assert.equal(screen.material.map, null);
  assert.equal(screen.geometry.index.count, 6);
  const carrier = bounds("carrier");
  const center = carrier.getCenter(new T.Vector3());
  const {uv} = screen.geometry.attributes;
  for (let i = 0; i < uv.count; i++) {
    const p = point(screen, i);
    near(p.x, (uv.getX(i) - .5) * 84.8);
    near(p.y - center.y, 3.6 + (.5 - uv.getY(i)) * 63.6);
    near(p.z - carrier.max.z, params.sheet_mm * params.display_layers + params.display_pcb / 2 + 2.41);
  }
});
