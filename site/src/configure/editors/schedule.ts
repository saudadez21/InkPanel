import type { Find } from "../../dom.ts";
import type { Entry, PanelName, Schedule, Target } from "../types.ts";
import { dailyError, intervals, maxEntries, needsWifi, rotationError, scheduleError, targets } from "../schedule.ts";
import { zonePicker } from "./zone.ts";

const modes: Record<string, string> = { manual: "Manual", schedule: "Daily", rotation: "Rotation" };

interface Row {
  node: HTMLElement;
  select: HTMLSelectElement;
  time?: HTMLInputElement;
}

function button(label: string, symbol: string, action: () => void) {
  const control = document.createElement("button");
  control.type = "button";
  control.title = label;
  control.setAttribute("aria-label", label);
  control.textContent = symbol;
  control.onclick = action;
  return control;
}

export function scheduleEditor(field: Find, changed: (change: { display: boolean }) => void) {
  const mode = field("scheduleMode"), zone = zonePicker(field("scheduleZone")), interval = field("intervalRotation");
  const quiet = field("quiet"), start = field("quietStart"), end = field("quietEnd");
  const entries: Row[] = [], rotation: Row[] = [];
  let baseline: Pick<Schedule, "entries" | "rotation"> = { entries: [], rotation: [] };
  for (const value of intervals) interval.add(new Option(value + " min", String(value)));

  function value(): Schedule {
    // Keep incomplete rows editable when switching modes, but don't let a
    // hidden error block another mode or overwrite a saved list.
    const daily = entries.map(row => ({ at: row.time!.value, target: row.select.value as Target }) satisfies Entry);
    const cycle = rotation.map(row => row.select.value as Target);
    return {
      mode: mode.value as Schedule["mode"],
      zone: zone.value,
      entries: mode.value !== "schedule" && dailyError(daily) ? baseline.entries : daily,
      rotation: mode.value !== "rotation" && rotationError(cycle) ? baseline.rotation : cycle,
      interval: Number(interval.value),
      quietStart: quiet.checked ? start.value : "",
      quietEnd: quiet.checked ? end.value : "",
    };
  }

  function row(target: string, at?: string): Row {
    const node = document.createElement("div"), select = document.createElement("select");
    for (const [key, label] of Object.entries(targets)) select.add(new Option(label, key));
    select.value = target;
    if (at === undefined) return { node, select };
    const time = document.createElement("input");
    time.type = "time";
    time.value = at;
    time.required = true;
    return { node, select, time };
  }

  function render(rows: Row[]) {
    const daily = rows === entries;
    const list = field(daily ? "entries" : "rotation");
    const add = field(daily ? "addEntry" : "addTarget");
    add.disabled = rows.length >= (daily ? maxEntries : Object.keys(targets).length);
    list.replaceChildren(...rows.map(({ node, time, select }, i) => {
      const number = i + 1;
      select.setAttribute("aria-label", (daily ? "Daily panel " : "Rotation panel ") + number);
      const remove = button("Remove " + (daily ? "time " : "panel ") + number, "\u00d7", () => {
        rows.splice(i, 1);
        render(rows);
        changed({ display: false });
        (rows[i]?.select ?? add).focus();
      });
      if (daily) {
        time!.setAttribute("aria-label", "Switch time " + number);
        node.replaceChildren(time!, select, remove);
      } else {
        const up = button("Move panel " + number + " up", "\u2191", () => {
          rows.splice(i - 1, 0, rows.splice(i, 1)[0]);
          render(rows);
          changed({ display: false });
          select.focus();
        });
        up.disabled = i === 0;
        node.replaceChildren(select, up, remove);
      }
      return node;
    }));
  }

  field("addEntry").onclick = () => {
    const previous = entries.at(-1)?.time!.value;
    let at = "06:30";
    if (previous) {
      const [h, m] = previous.split(":").map(Number);
      const next = Math.min(1439, h * 60 + m + 180);
      at = previous === "23:59" ? "" : String(Math.floor(next / 60)).padStart(2, "0") + ":" + String(next % 60).padStart(2, "0");
    }
    const target = entries.at(-1)?.select.value === "weather" ? "calendar" : "weather";
    entries.push(row(target, at));
    render(entries);
    changed({ display: false });
    entries.at(-1)!.time!.focus();
  };
  field("addTarget").onclick = () => {
    const next = Object.keys(targets).find(key => !rotation.some(item => item.select.value === key))!;
    rotation.push(row(next));
    render(rotation);
    changed({ display: false });
    rotation.at(-1)!.select.focus();
  };

  function load(s: Schedule) {
    baseline = s;
    mode.value = s.mode;
    zone.value = s.zone;
    interval.value = String(s.interval);
    quiet.checked = Boolean(s.quietStart);
    start.value = s.quietStart || "23:00";
    end.value = s.quietEnd || "06:30";
    entries.length = rotation.length = 0;
    for (const { target, at } of s.entries) entries.push(row(target, at));
    for (const target of s.rotation) rotation.push(row(target));
    render(entries);
    render(rotation);
  }

  function issue() {
    if (quiet.checked && (!start.value || !end.value)) return "Set both times for quiet hours.";
    return scheduleError(value());
  }

  function update(slots: string[] | null) {
    const daily = mode.value === "schedule";
    const auto = mode.value !== "manual";
    field("daily").hidden = !daily;
    field("cycle").hidden = mode.value !== "rotation";
    field("quietHours").hidden = !quiet.checked;
    field("scheduleClock").hidden = !daily && !quiet.checked;
    const hint = field("scheduleHint");
    hint.hidden = !auto;
    hint.textContent = daily ? "The daily schedule controls which panel appears." :
      "The display follows the rotation order.";
    const problem = issue();
    const summary = field("scheduleSummary");
    summary.textContent = problem ? "Check settings" : modes[mode.value] + (quiet.checked ? " + quiet hours" : "");
    summary.classList.toggle("warning", Boolean(problem));
    const note = field("scheduleIssue");
    note.textContent = problem;
    note.hidden = !problem;
    for (const { select } of [...entries, ...rotation]) {
      for (const option of select.options) {
        if (!option.value.startsWith("image")) continue;
        const state = slots?.[Number(option.value.slice(-1)) - 1];
        option.textContent = targets[option.value as Target] + (state ? " / " + state : "");
      }
    }
  }

  return {
    load, update, value, issue, needsWifi: (panel: PanelName) => needsWifi(value(), panel),
    get zone() { return zone.value; },
    set zone(id: string) { zone.value = id; },
  };
}
