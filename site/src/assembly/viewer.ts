import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { lightStudio } from "../model/finish.ts";
import { loadModel } from "../model/load.ts";
import { stageOf, steps, type View } from "./steps.ts";

/** The camera buttons. An empty name is the angle that belongs to the step. */
export type Preset = "" | "front" | "back" | "side" | "manual";
type Point = [number, number, number];
type Pose = [azimuth: number, elevation: number, zoom: number, target: Point, turn?: number, pullback?: number];

const rad = T.MathUtils.degToRad;
const frame: Point = [0, 66, -13], stand: Point = [0, 15, -10], device: Point = [0, 57, -10];
const base = .64;
// Azimuth, elevation, zoom, target in mm, then optional turn and pullback
// as the parts separate. A user-selected angle stays put.
const poses: Record<View, Pose> = {
  start: [-30, 28, 1.06, frame],
  reverse: [163, 5, 1.12, [8, 66, -14], -34],
  board: [157, 3, 1.81, [36, 65, -19], -40, .25],
  secure: [24, 15, 1.42, [26, 65, -14], 52, .12],
  rails: [-23, 25, 1.06, frame, -31, .08],
  display: [152, 9, 1.16, frame, -78, .12],
  wire: [143, 7, 1.56, [32, 66, -17], 8, .15],
  posts: [62, 24, .94, frame, 7, .08],
  bezel: [-22, 21, .97, frame, -34, .08],
  rear: [155, 9, .98, [0, 62, -18], -31, .08],
  stand: [-34, 36, 1.19, stand],
  complete: [-25, 18, .92, device, -40, .92],
};

// Two steps work on both sides of the plate. They start at this angle, then turn to the
// one above. The time is in ms from the first part, and motionFor has the parts' times.
const turns: Partial<Record<View, {from: Pose, at: number}>> = {
  secure: {from: [150, 4, 1.81, [36, 65, -19]], at: 950},
  display: {from: [26, 24, 1.08, frame], at: 1250},
};
const travel = 720; // ms for one part to reach its place

/** A part starts this far from its place and moves there after the delay in ms. */
type Move = [offset: T.Vector3, delay: number];

// A step's slider and animation use the same offsets. The plug and all
// eight leads move together, even when a single lead is highlighted.
function motionFor(part: string, view: View, layer: number, normal: T.Vector3, up: T.Vector3): Move[] {
  const axial = (mm: number, delay = 0): Move => [normal.clone().multiplyScalar(mm * .001), delay];
  // The XIAO plugs into the BFF, then both go onto the spacers.
  if (part === "bff") return [axial(0), axial(-17, 850)];
  if (part === "xiao") return [axial(-22), axial(-17, 850)];
  return [moveFor(part, view, layer, axial, up)];
}

function moveFor(part: string, view: View, layer: number, axial: (mm: number, delay?: number) => Move, up: T.Vector3): Move {
  if (view === "stand") return [up.clone().multiplyScalar(part.startsWith("brace") ? .029 : 0), 420];
  if (view === "wire") return [new T.Vector3(.022, 0, 0), 0];
  if (layer) return axial(7 * layer, 270 + (layer - 1) * 260);
  if (part.startsWith("bff_nut")) return axial(11, 1750);
  if (part.startsWith("bff_screw")) return axial(-15);
  if (part.startsWith("display_washer")) return axial(8);
  if (part.startsWith("display_screw")) return axial(31, 320);
  if (part.startsWith("display_nut")) return axial(-12, 2050);
  if (part.startsWith("front_FF")) return axial(18, 310);
  if (part.startsWith("rear_MF")) return axial(-18);
  if (part.startsWith("rear_screw")) return axial(-30, 300);
  if (part.startsWith("front_screw")) return axial(30, 300);
  if (part.startsWith("bff_rail") || part === "rear") return axial(-17);
  return axial(17);
}

// The last step separates the entire device along three axes.
function separation(part: string, view: View, layer: number): [depth: number, rise: number, right?: number] {
  switch (view) {
    case "start": return [0, 0];
    case "reverse": return [-10, 0];
    case "board": return [part === "xiao" ? -57 : -24, 0];
    case "secure":
      return [part.startsWith("bff_nut") ? 7 : -39, 0];
    case "rails": return [layer ? layer * 5 : 34, 0];
    case "display":
      if (part.startsWith("display_nut")) return [-14, 0];
      return [part.startsWith("display_washer") ? 41 : 53, 0];
    case "wire": return [0, 0, 44];
    case "posts": return [part.startsWith("rear_") ? -24 : 24, 0];
    case "bezel": return [part === "front" ? 61 : 75, 0];
    case "rear": return [part === "rear" ? -70 : -84, 0];
    case "stand": return [0, part.startsWith("brace") ? -21 : -40];
    case "complete": return [0, 0];
  }
}

interface Piece {
  obj: T.Mesh;
  part: string;
  role: string;
  stage: number;
  view: View;
  layer: number;
  rest: T.Vector3;
  material: T.Mesh["material"];
  motion: ReturnType<typeof motionFor>;
  spread: ReturnType<typeof separation>;
}

/** One camera move. Angles are in radians and distances in metres. */
interface Flight {
  from: T.Vector3;
  to: T.Vector3;
  a: number;
  end: number;
  p: number;
  polar: number;
  r: number;
  radius: number;
  time: number;
  duration: number;
}

export type Viewer = Awaited<ReturnType<typeof createViewer>>;

export async function createViewer(canvas: HTMLCanvasElement, start: number, onCamera: (name: Preset) => void) {
  const context = canvas.getContext("webgl2", {alpha: true, antialias: true});
  if (!context) throw new Error("WebGL 2 unavailable");
  const model = await loadModel();
  const tilt: number = model.userData.tilt;
  const normal = new T.Vector3(0, Math.sin(rad(tilt)), Math.cos(rad(tilt)));
  const up = new T.Vector3(0, normal.z, -normal.y);
  const nodes: Piece[] = [];
  model.traverse(obj => {
    if (!(obj instanceof T.Mesh)) return;
    const {part, role} = obj.userData as {part: string, role: string};
    const stage = stageOf(part);
    const view = steps[stage].view;
    const layer = part.startsWith("display_rail_") ? Number(part.at(-1)) : 0;
    nodes.push({
      obj, part, role, stage, view, layer, rest: obj.position.clone(), material: obj.material,
      motion: motionFor(part, view, layer, normal, up), spread: separation(part, view, layer),
    });
  });

  const renderer = new T.WebGLRenderer({canvas, context, alpha: true, antialias: true});
  renderer.toneMapping = T.NeutralToneMapping;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(16, 1, .008, 2);
  const orbit = new OrbitControls(camera, canvas);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const env = lightStudio(renderer, scene);
  scene.add(model);
  const accent = new T.MeshStandardMaterial({
    color: 0xe99248, roughness: .49, metalness: .12, emissive: 0x4f1d01,
  });
  const railColors = [0xc36726, 0xf3a45d, 0xc56d29, 0xea934e].map(color => {
    const mat = accent.clone();
    mat.color.setHex(color);
    return mat;
  });
  const signal = new T.MeshBasicMaterial({color: 0xff821d});
  const dimWire = new T.MeshStandardMaterial({color: 0x55534d});

  orbit.minDistance = .083;
  orbit.maxDistance = 1.55;
  orbit.enableDamping = !reduced.matches;
  orbit.dampingFactor = .19;
  orbit.rotateSpeed = .64;
  orbit.zoomSpeed = .85;
  orbit.cursor.set(0, .06, -.01);
  orbit.maxTargetRadius = .18;
  const events = new AbortController();
  const observer = new ResizeObserver(resize);
  let flight: Flight | null = null, animation: number | null = null, request = 0, disposed = false, changed = true;
  let turnAt = 0; // When the camera turns to the other side in this step. 0 if it does not, or has.
  let index = start, explode = 0, wire = "", dragged = false, view: Preset = "";

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    // The model stands in the middle of what the header and the buttons leave.
    const style = getComputedStyle(canvas);
    const above = parseFloat(style.getPropertyValue("--above")), below = parseFloat(style.getPropertyValue("--below"));
    const span = Math.max(.168, .194 * h / w, .128 * h / Math.max(120, h - above - below));
    camera.aspect = w / h;
    camera.setViewOffset(w, h, 0, (below - above) / 2, w, h);
    camera.fov = T.MathUtils.radToDeg(2 * Math.atan(span / (2 * base)));
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(devicePixelRatio * 1.2, 2, Math.sqrt(2100000 / (w * h))));
    renderer.setSize(w, h, false);
    schedule();
  }

  function schedule() {
    if (!disposed && !request) request = requestAnimationFrame(draw);
  }

  function spreadCamera(name: Preset, amount: number) {
    const [,,,, turn = 0, distance = 0] = poses[steps[index].view];
    return {yaw: name ? 0 : turn * amount, scale: 1 + distance * amount};
  }

  /** Move the camera and return how long it takes. */
  function aim(name: Preset = "", instant = false, from?: Pose, time = 0) {
    turnAt = 0;
    orbit.enableDamping = false;
    orbit.update();
    orbit.enableDamping = !reduced.matches;
    view = name;
    const preset = steps[index].view;
    const center = preset === "stand" ? stand : preset === "complete" ? device : frame;
    const [az, el, zoom, target]: Pose = from ?? (!name || name === "manual" ? poses[preset] : [
      {front: 0, back: 180, side: 90}[name], name === "front" ? tilt : name === "back" ? -tilt : 14,
      preset === "stand" ? 1.25 : .91, center,
    ]);
    const {yaw, scale} = spreadCamera(name, explode);
    const a = orbit.getAzimuthalAngle(), delta = rad(az + yaw) - a;
    const end = a + Math.atan2(Math.sin(delta), Math.cos(delta));
    flight = {
      from: orbit.target.clone(), to: new T.Vector3(...target).multiplyScalar(.001),
      a, end, p: orbit.getPolarAngle(), polar: rad(90 - el), r: orbit.getDistance(),
      radius: base / zoom * scale, time: performance.now(),
      duration: instant || reduced.matches ? 0 : time || 440 + Math.abs(end - a) * 88,
    };
    onCamera(name);
    schedule();
    return flight.duration;
  }

  function moveCamera(f: Flight, now: number) {
    const t = f.duration && !reduced.matches ? T.MathUtils.smoothstep(now - f.time, 0, f.duration) : 1;
    orbit.target.lerpVectors(f.from, f.to, t);
    camera.position.setFromSphericalCoords(
      T.MathUtils.lerp(f.r, f.radius, t), T.MathUtils.lerp(f.p, f.polar, t),
      T.MathUtils.lerp(f.a, f.end, t)).add(orbit.target);
    if (t === 1) flight = null;
    else schedule();
  }

  function paint(now: number) {
    let moving = false;
    const preset = steps[index].view;
    for (const node of nodes) {
      const {obj, stage, part, role, material, rest, motion, spread, layer} = node;
      obj.visible = preset === "stand" ? node.view === "stand" : stage <= index;
      obj.position.copy(rest);
      obj.material = material;
      if (!obj.visible) continue;
      if (preset === "complete") {
        if (explode) {
          const [depth, rise, right = 0] = spread;
          const scale = explode * .001;
          obj.position.addScaledVector(normal, depth * scale).addScaledVector(up, rise * scale);
          obj.position.x += right * scale;
        } else if (animation && node.view !== "stand") {
          const t = T.MathUtils.smootherstep(now - animation, 0, 950);
          moving ||= t < 1;
          obj.position.addScaledVector(up, .023 * (1 - t));
        }
        continue;
      }
      if (stage !== index) continue;
      const elapsed = now - (animation ?? 0);
      let t = 1; // The last move, which decides the highlight.
      for (const [offset, delay] of motion) {
        t = animation ? T.MathUtils.smootherstep(elapsed, delay, delay + travel) : 1;
        moving ||= t < 1;
        obj.position.addScaledVector(offset, explode || 1 - t);
      }
      const [[, first]] = motion;
      if (animation && first > 0 && elapsed < first && preset !== "stand") obj.visible = false;
      if (preset === "wire") {
        if (part.startsWith("lead_") && wire) obj.material = role === wire ? signal : dimWire;
        continue;
      }
      const highlight = role !== "panel" && part !== "xiao" && (
        layer || ["reverse", "display", "posts", "secure"].includes(preset) ||
        part.startsWith("brace") || part.includes("screw") ||
        (animation && t < .87 && ["board", "rails", "bezel", "rear"].includes(preset)));
      if (highlight) obj.material = layer ? railColors[layer - 1] : accent;
    }
    if (!moving) animation = null;
    if (moving) schedule();
  }

  function draw(now: number) {
    request = 0;
    if (turnAt && animation && now - animation >= turnAt) aim("", false, undefined, 900);
    if (flight) moveCamera(flight, now);
    orbit.update();
    if (animation || changed) {
      paint(now);
      changed = false;
    }
    renderer.render(scene, camera);
    if (!flight && !animation) canvas.dataset.settled = String(index + 1);
  }

  function show(next: number, replay = false) {
    const refocus = !replay && steps[index].view !== steps[next].view;
    if (explode && !refocus) separate(0);
    index = next;
    wire = "";
    explode = 0;
    const plays = !reduced.matches && index > 0;
    const both = plays ? turns[steps[index].view] : undefined;
    const wait = both ? aim("", false, both.from) : refocus ? aim() : 0;
    if (both) turnAt = both.at;
    changed = true;
    delete canvas.dataset.settled;
    // The camera is almost still before the first part moves.
    animation = plays ? performance.now() + wait * .85 : null;
    schedule();
  }

  function zoom(delta: number) {
    flight = null;
    turnAt = 0;
    if (delta > 0) orbit.dollyIn(1 / 1.24);
    else orbit.dollyOut(1 / 1.24);
    schedule();
  }

  function separate(amount: number) {
    if (!index) return;
    if (turnAt) aim("", true);
    animation = null;
    if (flight) {
      flight.duration = 0;
      moveCamera(flight, performance.now());
    }
    const from = spreadCamera(view, explode);
    const to = spreadCamera(view, amount);
    camera.position.sub(orbit.target)
      .multiplyScalar(to.scale / from.scale)
      .applyAxisAngle(camera.up, rad(to.yaw - from.yaw))
      .add(orbit.target);
    explode = amount;
    changed = true;
    schedule();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    events.abort();
    cancelAnimationFrame(request);
    observer.disconnect();
    orbit.dispose();
    for (const node of nodes) node.obj.geometry.dispose();
    const materials = new Set(nodes.flatMap(node => node.material));
    for (const mat of [...materials, ...railColors, accent, signal, dimWire]) mat.dispose();
    env.dispose();
    renderer.dispose();
  }

  orbit.addEventListener("start", () => { flight = null; turnAt = 0; dragged = true; });
  orbit.addEventListener("end", () => { dragged = false; });
  orbit.addEventListener("change", () => {
    if (dragged) {
      view = "manual";
      onCamera("");
    }
    schedule();
  });
  canvas.addEventListener("pointerdown", () => canvas.focus({preventScroll: true}), {signal: events.signal});
  reduced.addEventListener("change", () => {
    orbit.enableDamping = !reduced.matches;
    if (reduced.matches) {
      if (turnAt) aim("", true);
      animation = null;
      changed = true;
      schedule();
    }
  }, {signal: events.signal});
  observer.observe(canvas);
  resize();
  aim("", true);
  return {
    show, zoom, aim, separate, dispose,
    selectWire(name: string) {
      wire = name;
      changed = true;
      schedule();
    },
  };
}
