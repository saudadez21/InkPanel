import tallMeta from "../assets/home/tall/film.json?url";
import tallFilm from "../assets/home/tall/film.webp?url";
import wideMeta from "../assets/home/wide/film.json?url";
import wideFilm from "../assets/home/wide/film.webp?url";
import { stream, unpack, type Film, type Picture } from "./frames";
import { loadPanels, type Panels, type Title } from "./panels";
import { createScreen, TRIM } from "./screen";

type View = "wide" | "tall";
const FILMS = { wide: { meta: wideMeta, film: wideFilm }, tall: { meta: tallMeta, film: tallFilm } };

const canvas = document.querySelector<HTMLCanvasElement>("#film")!;
const main = document.querySelector<HTMLElement>("#top")!;
const cue = document.querySelector<HTMLElement>("#cue")!;
const still = matchMedia("(prefers-reduced-motion: reduce)");
// Words above the device instead of beside it. The styles in index.astro ask the same.
const upright = matchMedia("(max-aspect-ratio: 11/10), (max-width: 559px)");
const ramp = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// What the screen shows from each point of the scroll.
const PROGRAMME: [number, "title" | "weather" | "calendar" | "painting"][] = [[0, "title"], [2.12, "weather"], [3.08, "calendar"], [4.05, "painting"]];
const REFRESH = 1200;
// With reduced motion the film rests on one picture per chapter.
const RESTS = [0, 1.9, 2.8, 3.6, 6];

const words = [...document.querySelectorAll<HTMLElement>("[data-at]")].map(el => {
  const [from, to] = el.dataset.at!.split(" ").map(Number);
  return { el, from, to, on: -1 };
});
const nav = document.querySelector<HTMLElement>("nav")!;
const [brand, links] = nav.children as unknown as HTMLElement[];
const sides = [...main.querySelectorAll<HTMLElement>(".side")];
const ending = main.querySelector<HTMLElement>(".over")!;
const footer = main.querySelector<HTMLElement>("footer")!;

// The page is plain and readable until this script turns it into the film. Whatever
// the film needs and cannot get turns it back.
let screen: ReturnType<typeof createScreen> = null;
try { screen = createScreen(canvas); } catch (error) { console.warn(error); }
main.classList.toggle("film", Boolean(screen));

interface Reel {
  name: View;
  meta: Film | null;
  /** Frames that have arrived. */
  count: number;
  blobs: Blob[];
  full: Map<number, Picture>;
  rough: Map<number, Picture>;
  busy: Set<number>;
  stop: AbortController;
}

interface Ink {
  now: HTMLCanvasElement | null;
  was: HTMLCanvasElement | null;
  from: number;
}

// "film" is on the screen. When the window changes shape, "next" loads and then takes over.
let panels: Panels | undefined, film: Reel | undefined, next: Reel | undefined, length = 6, at = 0, last = 0, pending = 0;
let ink: Ink = { now: null, was: null, from: -1e9 };

/** Screens scrolled, on the film's own scale. */
const unit = () => (main.offsetHeight - canvas.clientHeight) / (parseFloat(getComputedStyle(main).getPropertyValue("--screens")) - 1);
const place = () => Math.max(0, scrollY / unit());

function rest(s: number) {
  return RESTS.reduce((a, b) => Math.abs(b - s) < Math.abs(a - s) ? b : a);
}

// ---- the film ----

let broken = 0;
const FULL = 14; // decoded pictures to keep at full size
// Every fourth frame comes first in the file. That is enough for visitors who ask for less
// data, or for less motion and so see only the rests.
const thrifty = still.matches || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;

function open(name: View) {
  next?.stop.abort();
  next = undefined;
  if (film?.name === name) return;
  const f: Reel = next = { name, meta: null, count: 0, blobs: [], full: new Map(), rough: new Map(), busy: new Set(), stop: new AbortController() };
  const used = () => f === film || f === next;
  (async () => {
    const meta: Film = f.meta = await (await fetch(FILMS[name].meta, { signal: f.stop.signal })).json();
    await stream(FILMS[name].film, meta, (i, blob) => {
      f.blobs[i] = blob;
      if (thrifty && ++f.count >= meta.pack.length / 4) f.stop.abort();
      else if (!thrifty) f.count++;
      if (!used()) return;
      if (i % 8 === 0) decode(f, i, true);
      if (f === film) wake();
    }, f.stop.signal);
  })().catch(error => {
    if (error.name === "AbortError" || !used()) return;
    console.warn(error);
    // With every eighth frame the story is still whole. Another film can also stay.
    if (f === film ? !f.meta || f.count < f.meta.pack.length / 8 : !film) plain();
  });
}

/** Put a film on the screen as soon as it has something to show. */
function start(f: Reel) {
  film?.stop.abort();
  for (const set of film ? [film.full, film.rough] : []) for (const picture of set.values()) picture.close();
  film = f;
  next = undefined;
  length = f.meta!.length;
  screen?.use(f.meta!);
  plan(f.name);
}

async function decode(f: Reel, i: number, rough = false) {
  const key = rough ? -1 - i : i, into = rough ? f.rough : f.full;
  if (!f.meta || !f.blobs[i] || into.has(i) || f.busy.has(key)) return;
  f.busy.add(key);
  try {
    const [w, h] = f.meta.size;
    const picture = await unpack(f.blobs[i], rough ? [w / 2, h * .75] : undefined);
    if (f !== film && f !== next) return picture.close();
    into.set(i, picture);
    if (f === next) start(f);
    wake();
  } catch (error) {
    if (f !== film && f !== next) return;
    delete f.blobs[i];
    if (++broken > 4 && !canvas.classList.contains("ready")) { console.warn(error); plain(); }
  } finally { f.busy.delete(key); }
}

/** Return the lower frame index, capped at the penultimate frame for interpolation. */
function floor(stops: number[], s: number) {
  let a = 0, b = stops.length - 1;
  while (b - a > 1) { const m = (a + b) >> 1; stops[m] <= s ? a = m : b = m; }
  return a;
}

/** The middle and the height of the panel in a frame. */
function panel({ track }: Film, i: number) {
  const [ax, ay, bx, by, cx, cy, dx, dy] = track[i];
  return [(ax + bx + cx + dx) / 4, (ay + by + cy + dy) / 4, (cy + dy - ay - by) / 2];
}

/** The same at any point of the scroll, on a curve through the frames, so that the camera starts and stops gently. */
function panelAt(film: Film, s: number) {
  const { stops } = film, a = floor(stops, s), b = a + 1, gap = stops[b] - stops[a], t = Math.min(1, Math.max(0, (s - stops[a]) / gap));
  const speed = (i: number) => {
    const l = Math.max(0, i - 1), r = Math.min(stops.length - 1, i + 1), from = panel(film, l);
    return panel(film, r).map((v, k) => (v - from[k]) / (stops[r] - stops[l]) * gap);
  };
  const to = panel(film, b), leave = speed(a), arrive = speed(b);
  return panel(film, a).map((v, k) => v + (to[k] - v) * t * t * (3 - 2 * t) + leave[k] * t * (1 - t) ** 2 - arrive[k] * t * t * (1 - t));
}

/** The frame to show: the nearest one, or while the camera moves away the next one, which has all of the picture that is needed. */
function choose(film: Film, s: number) {
  const a = floor(film.stops, s), b = a + 1;
  if (panel(film, b)[2] < panel(film, a)[2] * .99) return s > film.stops[a] ? b : a;
  return s - film.stops[a] < film.stops[b] - s ? a : b;
}

/** Between two frames the camera has already moved on. This moves and scales the whole picture with it, so that the device glides instead of stepping. */
function glide(film: Film, i: number, s: number, [x, y, across, down]: Box): Box {
  const [cx, cy, size] = panel(film, i), [px, py, now] = panelAt(film, s), k = size / now, w = across * k, h = down * k;
  const [left, top] = TRIM;
  return [between(Math.min(left, x), Math.max(1 - left, x + across) - w, cx + (x - px) * k), between(Math.min(top, y), Math.max(1 - top, y + down) - h, cy + (y - py) * k), w, h];
}

/** The best picture there is for a frame, and what to fetch next. */
function pick(film: Reel, want: number, ahead: number): [number, Picture] | null {
  for (let k = 0; k < 7 && film.busy.size < 5; k++) decode(film, want + k * ahead);
  decode(film, want - ahead);
  const ready = film.full.get(want);
  if (ready) return [want, ready];
  let best: [number, Picture, number] | null = null;
  for (const set of [film.full, film.rough]) for (const [i, picture] of set) {
    const d = Math.abs(i - want) + (set === film.rough ? .5 : 0);
    if (!best || d < best[2]) best = [i, picture, d];
  }
  return best && [best[0], best[1]];
}

// ---- where the picture lies in the window ----

/** Bounds use [left, top, right, bottom] and views use [x, y, width, height], all normalized. */
type Box = [number, number, number, number];
const SHAPE = { wide: 16 / 9, tall: 3 / 5 };
// Where things are in the films: the title in the first picture, then the device beside
// the words, by day and at night.
const TITLE = { wide: [.38, .55, .875, .85], tall: [.13, .7, .83, .865], slim: [.205, .72, .74, .84] } satisfies Record<string, Box>;
const DEVICE = {
  wide: { day: [.385, .09, .885, .92], night: [.415, .13, .89, .945] },
  tall: { day: [.145, .43, .855, .83], night: [.18, .455, .85, .845] },
} satisfies Record<View, Record<string, Box>>;
// From here on the device touches no edge of the picture.
const CLEAR = { wide: 1.3, tall: 1.15 };
const EDGE = .04;

const shape = () => canvas.width / canvas.height;
const title = (name: View): Title => name === "tall" && shape() < .44 ? "slim" : name;
const between = (low: number, high: number, x: number) => Math.min(Math.max(low, high), Math.max(Math.min(low, high), x));

/** Fill the viewport, zooming out only as needed to fit the subject in the available space. */
function aim(name: View, box: Box, room: Box, start?: (size: number, axis: 0 | 1) => number): Box {
  const wide = shape() / SHAPE[name], most = Math.min((1 - 2 * TRIM[0]) / wide, 1 - 2 * TRIM[1]), fill = [most * wide, most];
  const need = ([0, 1] as const).map(i => (box[i + 2] - box[i]) / Math.max(.01, room[i + 2] - room[i]));
  const grow = Math.max(1, need[0] / fill[0], need[1] / fill[1]);
  const [x, y] = ([0, 1] as const).map(i => {
    const size = fill[i] * grow;
    const middle = start?.(size, i) ?? (box[i] + box[i + 2] - size * (room[i] + room[i + 2])) / 2;
    return between(box[i + 2] - size * room[i + 2], box[i] - size * room[i], between(TRIM[i], 1 - TRIM[i] - size, middle));
  });
  return [x, y, fill[0] * grow, fill[1] * grow];
}

/** The same view without anything from past the edges of the picture. */
function inside([x, y, across, down]: Box): Box {
  const [left, top] = TRIM, over = Math.max(1, across / (1 - 2 * left), down / (1 - 2 * top)), w = across / over, h = down / over;
  return [between(left, 1 - left - w, x + (across - w) / 2), between(top, 1 - top - h, y + (down - h) / 2), w, h];
}

/** The room that the words leave for the device: beside them or below them, wherever it can be larger.
    In a very low window it may go under the toolbar or behind the footer rather than become tiny. */
function room(name: View, box: Box, texts: HTMLElement[], foot = 0): Box {
  const { clientWidth: w, clientHeight: h } = canvas, gap = EDGE * Math.min(w, h);
  // On a phone the bottom of the stage can lie under the toolbar of the browser.
  const bottom = (unit() - Math.max(foot, 0) - gap) / h;
  const right = Math.max(...texts.map(el => el.offsetLeft + el.offsetWidth)), top = (Math.max(...texts.map(el => el.offsetTop + el.offsetHeight)) + gap) / h;
  const low = Math.max(bottom, foot ? top + .3 : Math.min(top + .5, 1 - gap / h));
  const beside: Box = [(right + gap) / w, (nav.offsetHeight + gap / 2) / h, 1 - texts[0].offsetLeft / w, bottom], below: Box = [gap / w, top, 1 - gap / w, low];
  return aim(name, box, beside)[2] < aim(name, box, below)[2] ? beside : below;
}

let views: Record<"title" | "day" | "night", Box>;
function plan(name: View) {
  const { day, night } = DEVICE[name];
  views = {
    title: aim(name, TITLE[title(name)], [.05, .05, .95, .95 * unit() / canvas.clientHeight], (size, axis) => name === "wide" && !axis ? .955 - size : (1 - size) / 2),
    day: aim(name, day, room(name, day, sides)),
    night: aim(name, night, room(name, night, [ending], footer.offsetHeight - parseFloat(getComputedStyle(footer).paddingTop))),
  };
}

/** The part of the picture to show at a point of the scroll. The device reaches past the edges
    of the first pictures, so what lies beyond them stays out of sight until it is clear of them. */
function view(name: View, film: Film, s: number): Box {
  // The view keeps pace with the camera, so that the device makes one move to its place.
  const [first, now, last] = [0, s, 1.5].map(s => Math.log(panelAt(film, s)[2]));
  const steps: [Box, number][] = [[inside(views.title), ramp(.1, .4, s)], [inside(views.day), Math.min(1, (first - now) / (first - last))], [views.day, ramp(CLEAR[name], CLEAR[name] + .35, s)], [views.night, ramp(3.7, 4.9, s)]];
  return steps.reduce((from, [to, part]) => from.map((v, i) => v + (to[i] - v) * part) as Box, views.title);
}

function trim(film: Reel, want: number) {
  if (film.full.size <= FULL) return;
  const far = [...film.full.keys()].sort((a, b) => Math.abs(b - want) - Math.abs(a - want));
  for (const i of far.slice(0, film.full.size - FULL)) { film.full.get(i)?.close(); film.full.delete(i); }
}

// ---- every frame ----

function wake() { if (main.classList.contains("film")) pending ||= requestAnimationFrame(frame); }

/** Give up the film. The words then stand on the page one after the other, with still pictures. */
function plain() {
  if (!main.classList.contains("film")) return;
  const s = place();
  main.classList.remove("film");
  film?.stop.abort();
  next?.stop.abort();
  film = next = undefined;
  clearTimeout(turning);
  cancelAnimationFrame(pending);
  resize?.disconnect();
  canvas.classList.remove("ready");
  canvas.parentElement!.removeAttribute("style");
  for (const el of [brand, links, ...words.map(w => w.el)]) {
    el.removeAttribute("style");
    el.classList.remove("lit");
  }
  // Stay at the part that was in view.
  if (s >= .5) words.reduce((a, b) => b.from <= s ? b : a).el.scrollIntoView({ block: "center", behavior: "instant" });
}

function frame(now: number) {
  pending = 0;
  const goal = Math.min(length, still.matches ? rest(place()) : place());
  const dt = Math.min(.05, Math.max(0, now - (last || now)) / 1000 || .016);
  last = now;
  const before = at;
  // Follow the scroll closely, and take the steps out of a mouse wheel.
  at = still.matches || Math.abs(goal - at) < .0008 ? goal : at + (goal - at) * (1 - Math.exp(-dt * 11));
  speak(at);
  brand.style.opacity = String(ramp(.9, 1.3, at));
  brand.style.pointerEvents = at > 1 ? "" : "none";
  cue.style.opacity = String(1 - ramp(.03, .22, at));
  if (!screen || !film?.meta || !panels) return;

  const key = PROGRAMME.findLast(([s]) => at >= s)![1];
  const opening = panels.title(title(film.name));
  const show = key === "title" ? opening.ink : panels[key];
  if (ink.now !== show) ink = ink.now && !still.matches ? { now: show, was: ink.now, from: now } : { now: show, was: show, from: -1e9 };
  const phase = Math.min(1, (now - ink.from) / REFRESH);

  const want = choose(film.meta, at);
  const best = pick(film, want, goal < before ? -1 : 1);
  if (best) {
    const [index, picture] = best;
    screen.draw({
      index, picture, before: ink.was ?? show, after: show, phase,
      view: glide(film.meta, index, at, view(film.name, film.meta, at)), fine: opening.fine, brush: 1 - ramp(.75, 1.45, at),
    });
    canvas.classList.add("ready");
    const [l, r] = film.meta.bar[index];
    brand.classList.toggle("lit", at > 2 && l < (brand.classList.contains("lit") ? .22 : .16));
    links.classList.toggle("lit", at > 2 && r < (links.classList.contains("lit") ? .22 : .16));
  }
  trim(film, want);
  if (at !== goal || phase < 1) wake();
  else last = 0;
}

/** Fade each group of words in and out around its part of the film. */
function speak(s: number) {
  for (const w of words) {
    const last = w.to >= length;
    const show = ramp(w.from, w.from + .22, s) * (last ? 1 : 1 - ramp(w.to - .2, w.to, s));
    const first = w.from === 0;
    const o = first ? 1 : show;
    if (o === w.on) continue;
    w.on = o;
    w.el.style.opacity = String(o);
    w.el.style.pointerEvents = o > .5 ? "auto" : "none";
    if (!still.matches) w.el.style.transform = `translateY(${((1 - ramp(w.from, w.from + .3, s)) * 34 - (last ? 0 : ramp(w.to - .25, w.to, s) * 34)).toFixed(1)}px)`;
  }
}

let spot = 0, screenful = unit(), turning = 0;

/** Remember the place in the story. A window that changes its height would otherwise jump to another chapter. */
function scrolled() {
  if (unit() === screenful) spot = place();
  wake();
}

function fit() {
  // The panel pictures can finish loading after the film has given way to the plain page.
  if (!main.classList.contains("film")) return;
  if (unit() !== screenful) {
    screenful = unit();
    scrollTo({ top: spot * screenful, behavior: "instant" });
  }
  const { width, height } = canvas.getBoundingClientRect();
  const name: View = upright.matches ? "tall" : "wide";
  const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(4.5e6 / (width * height)));
  const w = Math.round(width * ratio), h = Math.round(height * ratio);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  // Wait for a window that is being resized to settle.
  clearTimeout(turning);
  if (film) turning = window.setTimeout(open, 200, name);
  else if (next?.name !== name) open(name);
  plan(film?.name ?? name);
  // The still picture behind the canvas shows the same part.
  const [x, y, across, down] = views.title, poster = canvas.parentElement!.style;
  poster.backgroundSize = `${100 / across}% ${100 / down}%`;
  poster.backgroundPosition = `${x / (1 - across || 1) * 100}% ${y / (1 - down || 1) * 100}%`;
  // A new size empties the canvas, so draw before the window shows it.
  cancelAnimationFrame(pending);
  frame(performance.now());
}

let resize: ResizeObserver | undefined;
if (screen) {
  at = spot = place();
  speak(at);
  addEventListener("scroll", scrolled, { passive: true });
  still.addEventListener("change", wake);
  resize = new ResizeObserver(fit);
  resize.observe(canvas);
  fit();
  loadPanels().then(p => { panels = p; fit(); }).catch(error => { console.warn(error); plain(); });
  canvas.addEventListener("webglcontextlost", plain);
  // Nobody should wait longer than this for the first picture.
  setTimeout(() => { if (!canvas.classList.contains("ready")) plain(); }, 15000);
}

// Words that are out of sight stay readable to assistive technology. Focus brings them into view.
for (const { el, from, to } of words) el.addEventListener("focusin", () => {
  if (main.classList.contains("film") && (at < from || at > to)) scrollTo({ top: (to >= length ? length : (from + to) / 2) * unit() });
});

// Jumping to the end should land on the finished scene, not on the top of a section.
document.querySelector(".skip")?.addEventListener("click", e => {
  e.preventDefault();
  scrollTo({ top: document.documentElement.scrollHeight, behavior: still.matches ? "auto" : "smooth" });
  document.querySelector<HTMLElement>("#make .button")?.focus({ preventScroll: true });
});
brand.addEventListener("click", e => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  scrollTo({ top: 0, behavior: still.matches ? "auto" : "smooth" });
});
