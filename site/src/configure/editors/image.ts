import { el } from "../../dom.ts";
import { imageRect, packImage } from "../../../../shared/image-filters.js";

const WIDTH = 400, HEIGHT = 300;

export function imageEditor(changed: (error?: string) => void, canImport: () => unknown) {
  const field = (key = "") => el("cfg-image" + key);
  const file = field("File"), zoom = field("Zoom"), level = field("Threshold");
  const fit = field("Fit"), mode = field("Mode"), preset = field("Preset"), contrast = field("Contrast");
  const canvas = el("panel-frame");
  const original = field("Original"), compare = field("Compare");
  const ctx = original.getContext("2d", { willReadFrequently: true })!;
  const pointers = new Map<number, { x: number; y: number }>();
  let source: ImageBitmap | null = null, pending: object | null = null;
  let pinch: { zoom: number; span: number; dx: number; dy: number } | null = null;
  let turns = 0, x = 0, y = 0;

  function showOriginal(show: boolean) {
    original.hidden = !show;
    compare.setAttribute("aria-pressed", String(show));
  }

  function center() {
    x = y = 0;
    zoom.value = "100";
  }

  function applyPreset() {
    const photo = preset.value === "photo";
    fit.value = photo ? "cover" : "contain";
    mode.value = photo ? "dither" : preset.value === "pixel" ? "nearest" : "threshold";
    level.value = "128";
    contrast.value = "0";
    center();
    showOriginal(false);
  }

  function reset() {
    turns = 0;
    preset.value = "photo";
    applyPreset();
  }

  function clear() {
    pointers.clear();
    pending = pinch = null;
    source?.close();
    source = null;
    file.value = "";
    field("Name").textContent = "Drop or paste";
    field("Tools").hidden = field("Discard").hidden = compare.hidden = true;
    canvas.removeAttribute("tabindex");
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    reset();
  }

  function render() {
    if (!source) return;
    const sideways = turns % 2;
    const { width, height } = source;
    const rect = imageRect(sideways ? height : width, sideways ? width : height,
      fit.value, zoom.valueAsNumber / 100, x, y);
    x = rect.dx;
    y = rect.dy;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.save();
    ctx.imageSmoothingEnabled = preset.value !== "pixel";
    ctx.imageSmoothingQuality = "high";
    ctx.translate(rect.x + rect.w / 2, rect.y + rect.h / 2);
    ctx.rotate(turns * Math.PI / 2);
    const w = sideways ? rect.h : rect.w, h = sideways ? rect.w : rect.h;
    ctx.drawImage(source, -w / 2, -h / 2, w, h);
    ctx.restore();

    const threshold = mode.value === "threshold";
    el("cfg-zoomValue").value = zoom.value + "%";
    el("cfg-toneLabel").textContent = threshold ? "Threshold" : "Brightness";
    el("cfg-toneValue").value = threshold ? level.value : String(level.valueAsNumber - 128);
    // With a single threshold, changing contrast only moves the same cutoff.
    field("ContrastControl").hidden = threshold;
    field("ContrastValue").value = contrast.value;
    return packImage(ctx.getImageData(0, 0, WIDTH, HEIGHT).data, mode.value, level.valueAsNumber, threshold ? 0 : contrast.valueAsNumber);
  }

  async function read(files: FileList) {
    if (!files.length || !canImport()) return;
    if (files.length !== 1) {
      pending = null;
      return changed("Choose one image at a time.");
    }
    const selected = files[0];
    const request = {};
    pending = request;
    changed();
    let decoded: ImageBitmap;
    try {
      if (!["image/png", "image/jpeg", "image/webp"].includes(selected.type)) throw new Error();
      decoded = await createImageBitmap(selected);
    } catch {
      if (pending !== request) return;
      pending = null;
      changed("Cannot read this file. Choose a PNG, JPEG or WebP.");
      return;
    }
    if (pending !== request) return decoded.close();
    pointers.clear();
    pending = pinch = null;
    source?.close();
    source = decoded;
    reset();
    field("Name").textContent = selected.name || "Pasted image";
    field("Tools").hidden = field("Discard").hidden = compare.hidden = false;
    changed();
  }

  file.onchange = () => {
    const loaded = read(file.files!);
    file.value = "";
    return loaded;
  };
  window.addEventListener("paste", event => {
    const files = event.clipboardData?.files;
    if (!files?.length || !canImport() || (event.target as HTMLElement).isContentEditable ||
        (event.target as HTMLElement).closest?.("textarea, input:not([type=range],[type=file]), dialog")) return;
    event.preventDefault();
    read(files);
  });
  for (const area of [field(), el("panel-preview")]) {
    area.ondragover = event => {
      if (!event.dataTransfer!.types.includes("Files")) return;
      event.preventDefault();
      if (canImport()) area.classList.add("over");
    };
    area.ondragleave = () => area.classList.remove("over");
    area.ondrop = event => {
      event.preventDefault();
      area.classList.remove("over");
      read(event.dataTransfer!.files);
    };
  }

  compare.onclick = () => showOriginal(Boolean(original.hidden));
  field("Rotate").onclick = () => {
    turns = (turns + 1) % 4;
    [x, y] = [-y, x];
    changed();
  };
  field("Reset").onclick = () => { reset(); changed(); };
  field("Discard").onclick = () => { clear(); changed(); };
  preset.oninput = applyPreset;
  fit.oninput = center;
  mode.oninput = () => { level.value = "128"; showOriginal(false); };
  contrast.oninput = level.oninput = () => showOriginal(false);

  const movable = () => canvas.tabIndex === 0 && !file.matches(":disabled");
  function pair() {
    const [a, b] = pointers.values();
    return {
      span: Math.hypot(a.x - b.x, a.y - b.y),
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
    };
  }
  function point(e: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width - .5) * WIDTH,
      y: ((e.clientY - rect.top) / rect.height - .5) * HEIGHT,
    };
  }
  canvas.onpointerdown = e => {
    if (!movable() || e.button !== 0 || pointers.size >= 2 || (pointers.size && e.pointerType !== "touch")) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, point(e));
    if (pointers.size === 2) {
      const center = pair();
      pinch = { zoom: zoom.valueAsNumber, span: Math.max(1, center.span), dx: center.x - x, dy: center.y - y };
    }
  };
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = e => {
    if (pointers.delete(e.pointerId)) pinch = null;
  };
  canvas.onpointermove = e => {
    const previous = pointers.get(e.pointerId);
    if (!previous || !movable()) return;
    const next = point(e);
    pointers.set(e.pointerId, next);
    if (pinch) {
      // The range input clamps and snaps the zoom. Keep the same image point
      // between the fingers, including when the slider reaches a limit.
      const center = pair();
      zoom.value = String(pinch.zoom * center.span / pinch.span);
      const scale = zoom.valueAsNumber / pinch.zoom;
      x = center.x - pinch.dx * scale;
      y = center.y - pinch.dy * scale;
    } else {
      x += next.x - previous.x;
      y += next.y - previous.y;
    }
    changed();
  };
  canvas.onkeydown = e => {
    if (!movable() || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const distance = e.shiftKey ? 10 : 1;
    x += distance * (Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft"));
    y += distance * (Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp"));
    changed();
  };

  return {
    render, clear,
    get loading() { return !!pending; },
    get ready() { return !!source; },
  };
}
