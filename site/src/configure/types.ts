import type { CalendarEvent } from "../panel/calendar.ts";
import type { Place } from "../place/code.ts";

export type PanelName = "weather" | "calendar" | "image";
export type Target = "weather" | "calendar" | "builtin" | "image1" | "image2" | "image3" | "image4";
export type SlotState = "empty" | "ready" | "corrupt" | "incompatible" | "io" | "full";

export interface Entry {
  at: string;
  target: Target;
}

export interface Schedule {
  mode: "manual" | "schedule" | "rotation";
  zone: string;
  entries: Entry[];
  rotation: Target[];
  interval: number;
  quietStart: string;
  quietEnd: string;
}

/** What a settings file may hold. */
export interface Preferences extends Place {
  deviceName: string;
  panel: PanelName;
  imageSource: "builtin" | "custom";
  imageSlot: number;
  dark: boolean;
  rotate180: boolean;
  interval: number;
  screenInterval: number;
  dateStyle: number;
  fahrenheit: boolean;
  clock12: boolean;
  calendarZone: string;
  mondayStart: boolean;
  calendarEvents: CalendarEvent[];
  schedule: Schedule;
}

export interface Settings extends Omit<Preferences, "panel"> {
  ssid: string;
  open: boolean;
  lanSetup: boolean;
}

/** The settings of a device, or the defaults from the firmware. Those have no revision. */
export interface Config {
  revision?: number;
  panel: PanelName;
  images: SlotState[];
  settings: Settings;
}

/** Changes to save. Passwords are only ever sent, never read back. */
export type Patch = Partial<Preferences & Pick<Settings, "ssid" | "open" | "lanSetup"> & { password: string; apPassword: string }>;

export interface Draft {
  revision: number;
  patch: Patch;
  image?: Uint8Array | null;
}

export interface Preview {
  update(patch: Preferences, image?: Uint8Array | null, placeholder?: string): unknown;
  reset?(): void;
}
