import type { Find } from "../../dom.ts";
import { MAX_EVENTS, validEvent, type CalendarEvent } from "../../panel/calendar.ts";

// One editor follows the selected row. The array is replaced on every edit,
// so a preview or connected device snapshot never changes under the caller.
export function eventEditor(field: Find, changed: () => void) {
  const list = field("eventList"), editor = field("eventEditor"), add = field("eventAdd");
  const title = field("eventTitle"), date = field("eventDate"), repeat = field("eventYearly");
  const up = field("eventUp"), down = field("eventDown");
  let events: CalendarEvent[] = [], selected = -1;
  let rows: { button: HTMLButtonElement; name: HTMLElement; when: HTMLElement }[] = [];

  function summary(i: number) {
    const event = events[i], row = rows[i];
    row.name.textContent = event.title.trim() || "Event " + (i + 1);
    row.when.textContent = event.date ? event.date + (event.yearly ? " / Yearly" : "") : "Choose a date";
    if (i === selected) {
      field("event-note").textContent = event.yearly && event.date.endsWith("-02-29") ?
        "February 28 in non-leap years." : "";
    }
  }

  function show(index: number) {
    selected = index;
    const active = events[index];
    add.disabled = events.length >= MAX_EVENTS;
    field("eventCount").textContent = events.length + " / " + MAX_EVENTS;
    editor.hidden = !active;
    if (active) {
      title.value = active.title;
      date.value = active.date;
      repeat.value = active.yearly ? "yearly" : "never";
      up.hidden = down.hidden = events.length === 1;
      up.disabled = index === 0;
      down.disabled = index === events.length - 1;
    }
    const children: HTMLElement[] = [];
    rows = events.map((_, i) => {
      const button = document.createElement("button");
      const name = document.createElement("span"), when = document.createElement("small");
      button.type = "button";
      button.setAttribute("aria-expanded", String(index === i));
      button.setAttribute("aria-controls", editor.id);
      button.replaceChildren(name, when);
      button.onclick = () => {
        show(i === selected ? -1 : i);
        rows[i].button.focus();
      };
      children.push(button);
      if (i === selected) children.push(editor);
      return { button, name, when };
    });
    if (!active) children.push(editor);
    list.replaceChildren(...children);
    events.forEach((_, i) => summary(i));
  }

  function validate() {
    const invalid = events.findIndex(event => !validEvent(event));
    if (invalid === -1) return true;
    if (selected !== invalid) show(invalid);
    (!date.validity.valid ? date : title).reportValidity();
    return false;
  }

  add.onclick = () => {
    if (events.length >= MAX_EVENTS || !validate()) return;
    events = [...events, { date: "", title: "", yearly: false }];
    show(events.length - 1);
    title.focus();
    changed();
  };

  function move(step: number) {
    const next = selected + step;
    if (!events[selected] || !events[next]) return;
    events = events.slice();
    [events[selected], events[next]] = [events[next], events[selected]];
    show(next);
    rows[next].button.focus();
    changed();
  }
  up.onclick = () => move(-1);
  down.onclick = () => move(1);
  field("eventRemove").onclick = () => {
    if (!events[selected]) return;
    const index = selected;
    events = events.filter((_, i) => i !== index);
    show(-1);
    (rows[index]?.button || rows.at(-1)?.button || add).focus();
    changed();
  };

  return {
    load(items: CalendarEvent[]) {
      events = items;
      show(-1);
    },
    input(target: EventTarget | null) {
      if (selected < 0 || ![title, date, repeat].includes(target as typeof title)) return;
      const event = { title: title.value, date: date.value, yearly: repeat.value === "yearly" };
      events = events.map((prev, i) => i === selected ? event : prev);
      summary(selected);
    },
    validate,
    get values() { return events; },
  };
}
