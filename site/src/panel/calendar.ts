export interface CalendarEvent {
  title: string;
  date: string;
  yearly: boolean;
}

export const MAX_EVENTS = 8;

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^20\d\d-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validEvent(event: any): event is CalendarEvent {
  return event !== null && typeof event === "object" && Object.keys(event).length === 3 &&
    validDate(event.date) && typeof event.yearly === "boolean" &&
    typeof event.title === "string" && /^[\x20-\x7e]{0,24}$/.test(event.title);
}

export function validEvents(events: unknown): events is CalendarEvent[] {
  return Array.isArray(events) && events.length <= MAX_EVENTS && events.every(validEvent);
}
