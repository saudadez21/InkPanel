import { validEvent, validEvents } from "../panel/calendar.ts";
import { eventEditor } from "./editors/calendar.ts";
import { draftFiles } from "./files.ts";
import { samePreference, validatePreferences } from "./preferences.ts";
import { dailyError, rotationError } from "./schedule.ts";
import { scheduleEditor } from "./editors/schedule.ts";
import { zonePicker } from "./editors/zone.ts";
import { zoneName } from "../place/code.ts";
import { weatherPlace } from "./editors/place.ts";
import { IMAGE_SLOTS, isDeviceName, screenIntervals } from "./runtime.ts";
import { imageEditor } from "./editors/image.ts";
import { el, type Field } from "../dom.ts";
import type { Config, Draft, PanelName, Patch, Preferences, Preview, Schedule, Settings } from "./types.ts";

/** What an edit affects besides the draft. */
interface Change {
  display?: boolean;
  network?: boolean;
}

const field = (key: string) => el("cfg-" + key);
const flags = ["fahrenheit", "clock12", "dark", "rotate180"] as const;
const placeKeys = ["name", "latitude", "longitude", "timezone"];
const timingKeys = ["interval", "screenInterval"];
const weatherKeys = [...placeKeys, ...timingKeys, "dateStyle", "fahrenheit", "clock12"];
const eventKeys = ["calendarEvents", "mondayStart", "calendarZone"];
const choiceKeys = ["panel", "imageSource", "imageSlot"];
const nonVisual = [...timingKeys, "rotate180", "deviceName", "schedule"];
const slotLabels: Record<string, string> = { empty: "Empty", ready: "Saved", corrupt: "Damaged", incompatible: "Blocked", io: "Error", full: "Full" };
const slotWarnings: Record<string, string> = {
  corrupt: "This picture is damaged. Replace or delete it.",
  incompatible: "Unsupported image storage format.",
  io: "Image storage unavailable.",
  full: "No space for another image.",
};
const byteCount = (value: string) => new TextEncoder().encode(value).length;
// Older settings can have a manually typed weather zone alongside the correctly cased device names.
const sameZone = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Compare only editable panel preferences. No USB state or credentials cross connections.
function differences(config: Config, values: Preferences): Partial<Preferences> {
  const base: Record<string, unknown> = { ...config.settings, panel: config.panel };
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => !samePreference(value, base[key])));
}

export function panelSettings(onEdit?: ((networkChanged: boolean) => void) | null, preview?: Preview, canReadImage = () => false, canManage = () => false) {
  const form = el("device-settings");
  const ssid = field("ssid"), password = field("password"), open = field("open");
  const lan = field("lanSetup");
  const screenInterval = field("screenInterval");
  for (const minutes of screenIntervals) screenInterval.add(new Option(minutes ? minutes + " min" : "Each forecast", String(minutes)));
  const deviceName = field("deviceName");
  const location = weatherPlace(field, placeChanged, zoneNote);
  const panel = field("panel"), zone = zonePicker(field("calendarZone"));
  const choices = form.querySelectorAll<HTMLButtonElement>("[data-choice]");
  const tabs = el("panels").querySelectorAll<HTMLButtonElement>("button");
  const events = eventEditor(field, changed), monday = field("mondayStart");
  const schedule = scheduleEditor(field, changed);
  const source = field("imageSource"), screen = el("panel-frame");

  // Set by load(), before anything can be edited.
  let config!: Config, active!: PanelName, activeSource!: string, imageSlot!: number, manualPanel!: PanelName;
  let image: Uint8Array | null | undefined, defaultName: string | undefined;
  const savedPixels = new Map<number, Uint8Array>();
  const unreadable = new Map<number, string>();
  // The slot was picked by the page, so a better one may be picked after connecting.
  let autoSlot = false;
  let busy = false, stale = false, checking = false;
  // Calendar and Schedule move to the time zone of a new city, unless they have one of their own.
  const linked = new Set<"calendarZone" | "schedule">();
  const connected = () => Boolean(config?.revision);
  const imported = new Set<string>();
  const cancelFiles = draftFiles(field, () => {
    const error = schedule.issue();
    if (error) throw new Error(error);
    return preferences();
  }, applyPreferences, message);
  const manual = () => field("scheduleMode").value === "manual";
  const customImage = () => panel.value === "image" && source.value === "custom";
  const imageState = () => config.images[imageSlot - 1];
  const writable = (state = imageState()) => ["ready", "empty", "corrupt"].includes(state);
  /** The slot whose picture belongs on the screen but is still only on the device. */
  const missingPixels = () => connected() && customImage() && !busy && !stale && !checking && !image && !editor.loading &&
    canReadImage() && imageState() === "ready" && !savedPixels.has(imageSlot) && !unreadable.has(imageSlot) ? imageSlot : null;
  const missingImage = () => editor.loading || (customImage() && (image ? !writable() : manual() && imageState() !== "ready"));
  const editor = imageEditor(error => {
    if (!config || panel.value !== "image" || stale) return;
    if (editor.ready && source.value !== "custom") {
      // A picture chosen from the landscape goes to a free slot, not over a saved one.
      const free = config.images.indexOf("empty");
      if (imageState() !== "empty" && free >= 0) imageSlot = free + 1;
      autoSlot = true;
      activeSource = source.value = "custom";
    }
    if (busy) {
      // A file can finish loading while a board is being connected. It is part of the draft then.
      update();
      draw();
      actions();
    } else changed();
    if (error) message(error, true);
  }, () => config && !form.hidden && panel.value === "image" && !busy && !stale && !field("imageFile").disabled);

  const slots = Array.from({ length: IMAGE_SLOTS }, (_, i) => {
    const button = document.createElement("button"), label = document.createElement("small");
    button.type = "button";
    button.replaceChildren("Slot " + (i + 1), label);
    button.onclick = () => {
      if (panel.value !== "image" || busy || stale || editor.loading || (customImage() && imageSlot === i + 1)) return;
      // The file stays in the editor when choosing a different destination.
      imageSlot = i + 1;
      autoSlot = false;
      unreadable.delete(imageSlot);
      choosePanel("image", "custom");
    };
    return { button, label };
  });
  field("imageSlots").replaceChildren(...slots.map(entry => entry.button));
  field("imageBuiltin").onclick = () => choosePanel("image", "builtin");
  for (const button of choices) button.onclick = () => {
    const key = button.dataset.choice!;
    field(key).selectedIndex = Number(button.value);
    changed({ display: !nonVisual.includes(key) });
  };

  // Keep the saved spelling on load. Browsers can resolve an alias to another name.
  function weatherZone() {
    const input = field("timezone").value;
    return input === config.settings.timezone ? input : zoneName(input);
  }

  function preferences(): Preferences {
    const values = {
      deviceName: deviceName.value,
      panel: manual() ? panel.value as PanelName : manualPanel,
      imageSource: source.value as Preferences["imageSource"], imageSlot,
      dateStyle: field("dateStyle").selectedIndex,
      interval: field("interval").valueAsNumber, screenInterval: Number(screenInterval.value),
      name: field("name").value, timezone: weatherZone() || field("timezone").value,
      latitude: field("latitude").valueAsNumber, longitude: field("longitude").valueAsNumber,
      calendarZone: zone.value, calendarEvents: events.values, mondayStart: monday.checked,
      schedule: schedule.value(),
    } as Preferences;
    for (const key of flags) values[key] = field(key).selectedIndex === 1;
    return values;
  }

  function draw() {
    image = customImage() ? editor.render() : null;
    if (image) screen.tabIndex = 0;
    else screen.removeAttribute("tabindex");
    const values = preferences();
    values.panel = panel.value as PanelName;
    // A new event without a valid date stays in the draft, off the month grid.
    values.calendarEvents = values.calendarEvents.filter(validEvent);
    const hint = editor.loading ? "Reading file..." :
      imageState() !== "ready" ? "" :
      !canReadImage() ? "Image saved on device." :
      unreadable.has(imageSlot) ? "Saved image not loaded." : "Loading the saved image...";
    preview?.update(values, customImage() ? image || savedPixels.get(imageSlot) || null : null, customImage() ? hint : "");
  }

  function linkZones() {
    linked.clear();
    const place = weatherZone();
    if (sameZone(zone.value, place)) linked.add("calendarZone");
    if (sameZone(schedule.zone, place)) linked.add("schedule");
  }

  function placeChanged() {
    const next = weatherZone();
    const saved = config.settings;
    if (next && linked.has("calendarZone")) zone.value = sameZone(next, saved.calendarZone) ? saved.calendarZone : next;
    if (next && linked.has("schedule")) schedule.zone = sameZone(next, saved.schedule.zone) ? saved.schedule.zone : next;
    changed();
  }

  function zoneNote() {
    const place = weatherZone();
    const apart = [["Calendar", zone.value], ["Schedule", schedule.zone]].filter(([, id]) => !sameZone(id, place));
    if (!apart.length) return "Calendar and Schedule use it too.";
    if (apart.length === 2 && zone.value === schedule.zone) return "Calendar and Schedule stay on " + zone.value + ".";
    return apart.map(([name, id]) => name + " stays on " + id + ".").join(" ");
  }

  function hasEdits(except: string[] = []) {
    return Boolean(config && (editor.loading || image || location.pending ||
      Object.keys(differences(config, preferences())).some(key => !except.includes(key))));
  }

  function networkChanged() {
    const stored = config.settings;
    return ssid.value !== stored.ssid || open.checked !== stored.open || Boolean(password.value);
  }

  function dirty(except?: string[]) {
    if (hasEdits(except)) return true;
    if (!config || !connected()) return false;
    return networkChanged() || lan.checked !== config.settings.lanSetup || Boolean(field("apPassword").value);
  }

  function message(text: string, error = false) {
    field("message").classList.toggle("warning", error);
    field("message").textContent = text;
  }

  function lock(active: boolean) {
    if (!config) return;
    busy = active;
    if (busy || stale) location.cancel();
    if (busy || stale || checking) cancelFiles();
    el("config-fields").disabled = busy || stale;
    field("scan").disabled = field("imageDelete").disabled = checking;
    field("test").disabled = checking || !ssid.value;
    field("cancel").hidden = !checking;
    field("lan-tools").inert = checking;
    field("reload").disabled = busy || checking;
    actions();
  }

  function actions() {
    const blocked = busy || stale || checking;
    const slots = connected() ? config.images.map((state, i) => image && imageSlot === i + 1 ? "New" : slotLabels[state] ?? "Unknown") : null;
    schedule.update(slots);
    field("import").disabled = field("reset").disabled = blocked;
    field("export").disabled = busy;
    field("imageRead").disabled = blocked || editor.loading;
    field("imageRead").hidden = !customImage() || !unreadable.has(imageSlot) || Boolean(image);
    field("imageDelete").hidden = !customImage() || !["ready", "corrupt", "io"].includes(imageState()) || Boolean(image || editor.loading);
    field("imageStorage").hidden = !connected() || (field("imageDelete").hidden && field("imageRead").hidden);
    field("imageFile").disabled = customImage() ? !writable() : !config.images.some(state => writable(state));
    const other = field("other-edits");
    const panels: string[] = [];
    if (connected()) {
      const changes = differences(config, preferences());
      const edited = (keys: string[]) => keys.some(key => Object.hasOwn(changes, key));
      if (panel.value !== "weather" && edited(weatherKeys)) panels.push("Weather");
      if (panel.value !== "calendar" && edited(eventKeys)) panels.push("Calendar");
      if (panel.value !== "image" && edited(["imageSource", "imageSlot"])) panels.push("Image");
    }
    other.hidden = panels.length === 0;
    other.textContent = panels.length ? "Also saves changes to " + panels.join(" and ") + "." : "";
    field("save").textContent = image && imageState() !== "empty" ? "Replace image in slot " + imageSlot : "Save & apply";
    field("save").disabled = !connected() || blocked || missingImage() || Boolean(schedule.issue()) || !dirty();
  }

  function update() {
    const stored = config.settings;
    const offlineEditor = !connected();
    field("reset").hidden = !offlineEditor;
    for (const key of ["wifi", "hotspot", "save", "reload"]) field(key).hidden = offlineEditor;
    field("access").hidden = offlineEditor && !imported.has("deviceName");
    field("management").hidden = offlineEditor || !canManage();
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.panel === panel.value));
    for (const button of choices) button.setAttribute("aria-pressed", String(field(button.dataset.choice!).selectedIndex === Number(button.value)));
    field("accessSummary").textContent = deviceName.value;
    const changed = stored.ssid && ssid.value !== stored.ssid;
    const keep = stored.ssid && !changed && !stored.open;
    const offline = panel.value === "image";
    ssid.required = schedule.needsWifi(panel.value as PanelName) || Boolean(stored.ssid);
    field("network").textContent = ssid.value || (ssid.required ? "Required" : "Optional");
    field("test").disabled = checking || !ssid.value;
    const replacing = stored.lanSetup && (changed || open.checked !== stored.open);
    field("network-change").hidden = !stored.lanSetup || !networkChanged();
    if (lan.disabled && stored.lanSetup && !replacing) lan.checked = true;
    lan.disabled = replacing || !ssid.value || open.checked;
    if (lan.disabled) lan.checked = false;
    field("lan-note").textContent = replacing ? "Save your Wi-Fi changes before enabling local management again." :
      lan.disabled ? "Choose a password-protected Wi-Fi network first." :
      "Anyone on this network can change display settings, preview saved pictures and add photos to empty slots.";
    field("lan-tools").hidden = !stored.lanSetup || !lan.checked || networkChanged() || deviceName.value !== stored.deviceName;
    open.disabled = !ssid.required && !ssid.value;
    password.disabled = field("secret").hidden = open.checked || open.disabled;
    password.required = Boolean(ssid.value) && !keep && !open.checked;
    password.placeholder = keep ? "Leave blank to keep current" : "Enter Wi-Fi password";
    const calendar = panel.value === "calendar";
    field("calendarZone-box").hidden = field("calendar").hidden = !calendar;
    field("image").hidden = !offline;
    if (offline) {
      field("imageBuiltin").disabled = editor.loading;
      field("imageBuiltin").setAttribute("aria-pressed", String(!customImage()));
      slots.forEach(({ button, label }, i) => {
        button.disabled = editor.loading;
        button.setAttribute("aria-pressed", String(customImage() && i + 1 === imageSlot));
        label.hidden = offlineEditor;
        label.textContent = slotLabels[config.images[i]] ?? "Unknown";
      });
      field("imageState").textContent = customImage() ? slotWarnings[imageState()] || unreadable.get(imageSlot) || "" : "";
    }
    const weather = panel.value === "weather";
    field("place-box").hidden = field("weather").hidden = !weather;
    field("date-box").hidden = field("formats").hidden = !weather;
    if (!weather) location.cancel();
  }

  function choosePanel(kind: PanelName, nextSource = source.value) {
    if (!config || busy || stale) return;
    if (active === "image" && (image || editor.loading) &&
        (kind !== active || nextSource !== activeSource)) {
      if (!confirm("Discard the selected image and its edits?")) {
        panel.value = active;
        source.value = activeSource;
        return;
      }
      editor.clear();
      if (kind !== "image") {
        nextSource = config.settings.imageSource;
        imageSlot = config.settings.imageSlot;
      }
    }
    active = panel.value = kind;
    activeSource = source.value = nextSource;
    if (!ssid.value) field("wifi").open = connected() && schedule.needsWifi(kind);
    changed();
  }

  for (const tab of tabs) tab.onclick = () => choosePanel(tab.dataset.panel as PanelName);

  function fillPreferences(s: Preferences, previewPanel = s.panel) {
    deviceName.value = s.deviceName;
    manualPanel = s.panel;
    active = panel.value = previewPanel;
    activeSource = source.value = s.imageSource;
    imageSlot = s.imageSlot;
    zone.value = s.calendarZone;
    events.load(s.calendarEvents);
    schedule.load(s.schedule);
    monday.checked = s.mondayStart;
    field("interval").value = String(s.interval);
    screenInterval.value = String(s.screenInterval);
    for (const key of ["dateStyle", ...flags] as const) field(key).selectedIndex = Number(s[key]);
    linkZones();
  }

  function applyPreferences(patch: Partial<Preferences>) {
    if (busy || stale || checking) return;
    const merged = validatePreferences({ ...preferences(), ...patch });
    // In automatic mode the tab is independent of the saved manual panel.
    const tab = merged.schedule.mode !== "manual" && !Object.hasOwn(patch, "panel") ? active : merged.panel;
    const changeTab = tab !== active;
    if ((image || editor.loading) && (tab !== "image" || merged.imageSource !== "custom")) {
      if (!confirm("Discard the selected image and its edits?")) return;
      editor.clear();
    }
    // Preserve explicit file choices even if they match the offline defaults.
    if (!connected()) for (const key of Object.keys(patch)) imported.add(key);
    if (Object.hasOwn(patch, "imageSlot")) autoSlot = false;
    if (placeKeys.some(key => Object.hasOwn(patch, key))) {
      location.load(merged, location.selected || placeKeys.every(key => Object.hasOwn(patch, key)));
    }
    fillPreferences(merged, tab);
    if (connected() && !ssid.value) field("wifi").open = schedule.needsWifi(panel.value as PanelName);
    changed({ display: changeTab || Object.keys(patch).some(key => !nonVisual.includes(key)) });
    if (missingImage() && !editor.loading) message("Choose a custom image or a saved slot.", true);
    else message("Draft updated from file.");
  }

  function load(value: Config, { edits, keepPixels, upload }: { edits?: Patch; keepPixels?: boolean; upload?: Draft | null } = {}) {
    cancelFiles();
    imported.clear();
    if (!edits) {
      editor.clear();
      autoSlot = false;
    }
    const tab = active, keepTab = Boolean(edits);
    // A picture chosen before connecting keeps its place on the page and its slot.
    const draftImage = Boolean(edits && image);
    edits ??= {};
    config = value;
    if (!connected()) defaultName = value.settings.deviceName;
    stale = checking = false;
    image = null;
    unreadable.clear();
    if (!keepPixels) savedPixels.clear();
    if (upload?.image) savedPixels.set(upload.patch.imageSlot!, upload.image);
    value.images.forEach((state, i) => {
      if (state !== "ready") savedPixels.delete(i + 1);
    });
    const s = { ...value.settings, panel: value.panel, ...edits } as Settings & Preferences;
    location.load(s, placeKeys.every(key => Object.hasOwn(edits, key)));
    // A city picked before connecting moves the zones of this device by the same rule.
    const old = value.settings, next = old.timezone !== s.timezone && zoneName(s.timezone);
    if (next && !Object.hasOwn(edits, "calendarZone") && sameZone(old.calendarZone, old.timezone)) s.calendarZone = next;
    if (draftImage) {
      const free = value.images.indexOf("empty");
      if (autoSlot && value.images[imageSlot - 1] !== "empty" && free >= 0) imageSlot = free + 1;
      Object.assign(s, { imageSource: "custom", imageSlot });
    }
    // An automatic schedule chooses the panel, so stay on the one being edited.
    fillPreferences(s, draftImage ? "image" : keepTab && s.schedule.mode !== "manual" ? tab : s.panel);
    clearNetworks();
    ssid.value = s.ssid;
    open.checked = s.open;
    password.value = field("apPassword").value = "";
    lan.checked = s.lanSetup;
    field("wifi").open = connected() && !s.ssid && schedule.needsWifi(panel.value as PanelName);
    update();
    draw();
    lock(false);
    message("");
  }

  function detach() {
    cancelFiles();
    if (!config) return;
    if (!connected()) {
      lock(false);
      return;
    }
    const { panel, settings } = config;
    deviceName.value = defaultName ?? "";
    config = { panel, settings: { ...settings, ssid: "", open: false, lanSetup: false, deviceName: deviceName.value },
      images: Array(IMAGE_SLOTS).fill("empty") };
    ssid.value = password.value = field("apPassword").value = "";
    lan.checked = open.checked = false;
    savedPixels.clear();
    unreadable.clear();
    stale = checking = false;
    clearNetworks();
    for (const key of ["wifi", "access"]) field(key).open = false;
    update();
    draw();
    lock(false);
    message("");
  }

  function validate(keys: readonly string[]) {
    for (const key of keys) {
      const input = field(key);
      if (input.validity.valid || input.disabled) continue;
      if (weatherKeys.includes(key) && panel.value !== "weather") {
        message("Check your edits in Weather.", true);
        return false;
      }
      const details = input.closest("details");
      if (details) details.open = true;
      input.reportValidity();
      return false;
    }
    return true;
  }

  function networkPatch(patch: Patch) {
    update();
    const n = byteCount(password.value);
    password.setCustomValidity(n && (n < 8 || n > 63) ? "Use 8 to 63 bytes." : "");
    ssid.setCustomValidity(byteCount(ssid.value) > 32 ? "Use at most 32 bytes." : "");
    if (!validate(["ssid", "password"])) return false;
    if (ssid.value) {
      patch.ssid = ssid.value;
      patch.open = open.checked;
      if (!open.checked && password.value) patch.password = password.value;
    }
    return true;
  }

  function networkDraft(): Draft | undefined {
    if (!connected() || busy || stale || checking || !ssid.value) return;
    const patch: Patch = {};
    if (networkPatch(patch)) return { revision: config.revision!, patch };
  }

  function panelPatch(merging = false): Patch | undefined {
    if (schedule.issue()) {
      field("schedule").open = true;
      message(schedule.issue(), true);
      return;
    }
    const values = preferences();
    const patch: Patch = differences(config, values);
    deviceName.setCustomValidity(isDeviceName(values.deviceName) ? "" : "Use 1 to 24 lowercase letters, numbers or internal hyphens.");
    if (!validate(["deviceName"])) return;
    if (editor.loading) {
      message("Wait for the image to finish loading.", true);
      return;
    }
    if (panel.value === "weather" || location.pending ||
        weatherKeys.some(key => Object.hasOwn(patch, key))) {
      if (!location.draft(config.settings.timezone, validate)) {
        // The reason is shown beside the field, which is out of sight here.
        if (panel.value !== "weather") message("Choose Weather and finish the location. Then save.", true);
        return;
      }
      if (!validate(timingKeys)) return;
    }
    if (!validEvents(values.calendarEvents)) {
      if (panel.value === "calendar") events.validate();
      else message("Check your edits in Calendar.", true);
      return;
    }
    // Offline edits can select the default slot or panel even when the device differs.
    if (image || (merging && manual() && customImage() && (patch.panel || patch.imageSource || patch.imageSlot))) {
      Object.assign(patch, { panel: "image", imageSource: "custom", imageSlot });
    }
    return patch;
  }

  function mergePatch(device: Config): Patch | undefined {
    const patch: Record<string, unknown> | undefined = panelPatch(true);
    if (!patch) return;
    const values = preferences() as unknown as Record<string, unknown>;
    for (const key of imported) patch[key] = values[key];
    // A picked city includes its time zone even if the previous city shared it.
    if (location.selected && placeKeys.some(key => Object.hasOwn(patch, key))) {
      for (const key of placeKeys) patch[key] = values[key];
    }
    const base = config.settings;
    const stored = device.settings;
    if (!imported.has("calendarZone")) {
      if (linked.has("calendarZone")) delete patch.calendarZone;
      else if (Object.hasOwn(patch, "timezone") && sameZone(base.calendarZone, base.timezone)) patch.calendarZone = values.calendarZone;
    }
    // An explicit file import replaces its lists. For hand edits, keep both sets
    // of additions when they fit. Ask before replacing a separately edited list.
    const conflicts: string[] = [];
    function mergeList<T>(name: string, before: T[], edited: T[], current: T[], combine: (items: T[]) => T[] | null): T[] {
      if (samePreference(before, edited)) return current;
      if (samePreference(before, current) || samePreference(edited, current)) return edited;
      if (edited.length > before.length && samePreference(edited.slice(0, before.length), before)) {
        const added = edited.slice(before.length);
        const combined = combine([...current, ...added]);
        if (combined && !added.some(item => current.some(other => samePreference(item, other)))) return combined;
      }
      conflicts.push(name);
      return edited;
    }
    if (patch.calendarEvents && !imported.has("calendarEvents")) {
      patch.calendarEvents = mergeList("calendar events", base.calendarEvents, events.values, stored.calendarEvents,
        items => validEvents(items) ? items : null);
    }
    if (!imported.has("schedule")) {
      const edited = schedule.value(), prior = base.schedule, current = stored.schedule;
      const merged: Schedule = { ...current };
      if (edited.mode !== prior.mode) merged.mode = edited.mode;
      if (edited.interval !== prior.interval) merged.interval = edited.interval;
      if (edited.quietStart !== prior.quietStart || edited.quietEnd !== prior.quietEnd) {
        merged.quietStart = edited.quietStart;
        merged.quietEnd = edited.quietEnd;
      }
      const city = typeof patch.timezone === "string" && zoneName(patch.timezone);
      if (linked.has("schedule")) {
        if (city && city !== stored.timezone && sameZone(current.zone, stored.timezone)) merged.zone = city;
      } else if (edited.zone !== prior.zone || (city && sameZone(prior.zone, base.timezone))) {
        merged.zone = edited.zone;
      }
      merged.entries = mergeList("daily switches", prior.entries, edited.entries, current.entries, items => {
        items.sort((a, b) => a.at.localeCompare(b.at));
        return dailyError(items) ? null : items;
      });
      merged.rotation = mergeList("rotation order", prior.rotation, edited.rotation, current.rotation,
        items => rotationError(items) ? null : items);
      if (samePreference(merged, current)) delete patch.schedule;
      else patch.schedule = merged;
    }
    if (conflicts.length && !confirm("Replace the device's " + conflicts.join(" and ") + " with your draft when you save?")) return;
    return patch;
  }

  function draft(): Draft | undefined {
    if (!connected() || busy || stale || checking || missingImage()) return;
    const patch = panelPatch();
    if (!patch) return;
    if (networkChanged() || (!ssid.value && ssid.required)) {
      if (!networkPatch(patch)) return;
    }
    if (!validate(["apPassword"])) return;
    if (field("apPassword").value) patch.apPassword = field("apPassword").value;
    if (!lan.disabled && lan.checked !== config.settings.lanSetup) patch.lanSetup = lan.checked;
    if (!Object.keys(patch).length) return;
    return { revision: config.revision!, patch, image };
  }

  function deletion() {
    if (!connected() || busy || stale || checking || !customImage() || field("imageDelete").hidden) return;
    let prompt = "Permanently delete the image in slot " + imageSlot + "?";
    if (dirty()) prompt += " Unsaved edits will be lost.";
    if (config.settings.schedule.mode === "manual" && config.panel === "image" &&
        config.settings.imageSource === "custom" && config.settings.imageSlot === imageSlot) {
      prompt += " The panel will show the built-in mountain landscape.";
    }
    if (confirm(prompt)) return { revision: config.revision!, slot: imageSlot };
  }

  function changed({ display = true, network = false }: Change = {}) {
    if (!config || busy || stale) return;
    cancelFiles();
    update();
    if (display) draw();
    actions();
    message("");
    onEdit?.(network);
  }

  form.onsubmit = e => e.preventDefault();
  form.oninput = event => {
    let target = event.target as Field;
    if (!config || busy || stale || target === field("imageFile") || target === field("importFile") || field("place-box").contains(target)) return;
    events.input(target);
    if (target === field("networks")) {
      if (!target.value || ssid.value === target.value) return;
      ssid.value = target.value;
      target = ssid;
    }
    if (target === panel || target === source) {
      choosePanel(panel.value as PanelName, source.value);
      return;
    }
    if (target === ssid) {
      clearNetworks();
      const same = ssid.value === config.settings.ssid;
      open.checked = same && config.settings.open;
      lan.checked = same && config.settings.lanSetup;
      password.value = "";
    }
    if (target === open) password.value = "";
    if (target === field("calendarZone") || target === field("scheduleZone")) linkZones();
    const network = target === ssid || target === password || target === open;
    const display = !network && !field("schedule").contains(target) && !["lanSetup", "apPassword", ...nonVisual]
      .some(key => target === field(key));
    changed({ display, network });
  };

  function clearNetworks() {
    field("nearby").hidden = true;
    field("networks").replaceChildren();
  }

  return {
    load, detach, mergePatch, draft, networkDraft, deletion, lock, message, cancelLookup: location.cancel,
    hasEdits: () => imported.size > 0 || hasEdits(),
    /** Leaving would lose work. Looking at another panel or saved picture is not work. */
    losesWork: () => dirty(choiceKeys),
    checking(value: boolean) {
      checking = value;
      lock(busy);
    },
    get missingPixels() { return missingPixels(); },
    get snapshot() { return config; },
    showImage(slot: number, bytes: Uint8Array) {
      savedPixels.set(slot, bytes);
      draw();
      actions();
    },
    imageFailed(slot: number, reason: string) {
      unreadable.set(slot, reason);
      update();
      draw();
      actions();
    },
    retryImage() {
      unreadable.delete(imageSlot);
      update();
      draw();
      actions();
    },
    invalidate() {
      stale = true;
      password.value = field("apPassword").value = "";
      lock(false);
    },
    discard() {
      return !dirty() || confirm(connected() ? "Discard your edits and reload settings from InkPanel?" :
        "Discard your edits and restore the default settings?");
    },
  };
}
