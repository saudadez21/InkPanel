import { icons } from "./icons.ts";
import { steps, type Step } from "./steps.ts";
import type { Preset, Viewer } from "./viewer.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = document.querySelector<HTMLElement>(".stage")!;
const canvas = $<HTMLCanvasElement>("model");
const picker = $<HTMLDialogElement>("picker");
const slider = $("explode").querySelector("input")!;
const next = $("next"), previous = $<HTMLButtonElement>("previous");
const signals = document.querySelectorAll<HTMLButtonElement>("#signals button");
const presets = document.querySelectorAll<HTMLElement>("[data-view]");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const pad = (n: number) => String(n).padStart(2, "0");
let current = hashStep();
let viewer: Viewer | null = null;
let selected = "";
let closed = false;

function hashStep() {
  const n = Number(location.hash.match(/^#step-(\d+)$/)?.[1]) || 1;
  return Math.min(steps.length, Math.max(1, n)) - 1;
}

function go(index: number, replay = false) {
  if (index < 0 || index >= steps.length) return;
  current = index;
  selected = "";
  const hash = "#step-" + (index + 1);
  if (location.hash !== hash) history.replaceState(null, "", hash);
  describe();
  viewer?.show(index, replay);
  if (getComputedStyle(stage).position === "relative" && stage.getBoundingClientRect().top < -45) {
    stage.scrollIntoView({block: "start", behavior: "instant"});
  }
}

function updateReplay() {
  $("replay").hidden = !viewer || current === 0 || reduced.matches;
}

function partList(parts: Step["parts"]) {
  const rows = parts.map(([name, qty, icon]) =>
    `<div class="row">
      <svg aria-hidden="true" viewBox="0 0 32 26"><path d="${icons[icon]}"/></svg>
      <span>${name}</span><span class="qty">${qty}</span>
    </div>`);
  return '<div class="key"><span>Parts</span><span>Qty</span></div>' + rows.join("");
}

function describe() {
  const step = steps[current];
  const last = current === steps.length - 1;
  const wiring = step.view === "wire";
  document.title = `${step.title} | InkPanel`;
  $("title").textContent = step.title;
  $("counter").textContent = "Step " + pad(current + 1) + " / " + steps.length;
  $("instruction").textContent = step.text;
  updateReplay();
  previous.disabled = current === 0;
  next.querySelector("span")!.textContent = last ? "Install firmware" : "Next";
  stage.querySelector<HTMLElement>(".hint")!.hidden = current > 0;
  $("explode").hidden = !current || !viewer;
  slider.setAttribute("aria-label", last ? "Explode entire assembly" : "Explode current step");
  slider.value = "0";
  $("parts").hidden = wiring;
  $("parts").innerHTML = wiring ? "" : partList(step.parts);
  $("wiring").hidden = !wiring;
  for (const container of [$("progress"), $("list")]) {
    for (const [i, button] of Array.from(container.children).entries()) {
      button.classList.toggle("done", i < current);
      if (i === current) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
  }
  for (const button of signals) {
    button.setAttribute("aria-pressed", "false");
    button.disabled = !viewer;
  }
}

for (const [i, button] of [...$("progress").children].entries()) (button as HTMLElement).onclick = () => go(i);
for (const [i, button] of [...$("list").children].entries()) {
  (button as HTMLElement).onclick = () => {
    picker.close();
    go(i);
  };
}

for (const button of signals) {
  const name = button.dataset.signal!;
  button.onclick = () => {
    selected = selected === name ? "" : name;
    for (const item of signals) item.setAttribute("aria-pressed", String(item === button && !!selected));
    viewer?.selectWire(selected);
  };
  button.onpointerenter = event => {
    if (event.pointerType === "mouse") viewer?.selectWire(name);
  };
  button.onpointerleave = () => viewer?.selectWire(selected);
}

previous.onclick = () => go(current - 1);
next.onclick = () => {
  if (current < steps.length - 1) go(current + 1);
  else location.href = next.dataset.after!;
};
$("replay").onclick = () => go(current, true);
$("contents").onclick = () => {
  picker.showModal();
  ($("list").children[current] as HTMLElement).focus();
};
$("close").onclick = () => picker.close();
picker.addEventListener("click", event => {
  if (event.target !== picker) return;
  const rect = picker.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom) picker.close();
});
for (const button of presets) button.onclick = () => viewer?.aim(button.dataset.view as Preset);
for (const button of document.querySelectorAll<HTMLElement>("[data-zoom]")) {
  button.onclick = () => viewer?.zoom(Number(button.dataset.zoom));
}
$("reset").onclick = () => viewer?.aim();
slider.oninput = () => viewer?.separate(slider.valueAsNumber / 100);
reduced.addEventListener("change", updateReplay);
// The address keeps the step, so that it survives a reload.
document.querySelector<HTMLElement>(".skip")!.onclick = event => {
  event.preventDefault();
  $("title").focus();
};
window.addEventListener("hashchange", () => {
  if (/^#step-\d+$/.test(location.hash)) go(hashStep());
});
window.addEventListener("keydown", event => {
  if (picker.open || event.ctrlKey || event.metaKey || event.altKey || event.target === slider) return;
  switch (event.key) {
    case "ArrowRight": go(current + 1); break;
    case "ArrowLeft": go(current - 1); break;
    case "Home": viewer?.aim(); break;
    case "=": case "+": viewer?.zoom(1); break;
    case "-": viewer?.zoom(-1); break;
    default: return;
  }
  event.preventDefault();
});

function textOnly() {
  stage.dataset.state = "error";
  $("notice").textContent = "3D preview unavailable. All steps are available in text.";
  $("notice").hidden = false;
  viewer?.dispose();
  viewer = null;
  describe();
}

canvas.addEventListener("webglcontextlost", textOnly);
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  closed = true;
  viewer?.dispose();
});
describe();
try {
  const {createViewer} = await import("./viewer.ts");
  const initial = current;
  const loaded = await createViewer(canvas, initial, name => {
    for (const button of presets) {
      button.setAttribute("aria-pressed", String(button.dataset.view === name));
    }
  });
  if (closed || stage.dataset.state === "error") {
    loaded.dispose();
  } else {
    viewer = loaded;
    if (initial !== current) viewer.show(current);
    $("notice").hidden = true;
    canvas.tabIndex = 0;
    stage.dataset.state = "ready";
    describe();
  }
} catch (error) {
  console.error(error);
  textOnly();
}
