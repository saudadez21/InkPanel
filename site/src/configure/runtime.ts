import { crc32, FRAME_SIZE } from "../../../shared/pixels.js";
import { validEvents } from "../panel/calendar.ts";
import { hasDuplicateFields } from "./json.ts";
import { intervals, isZoneName, scheduleError } from "./schedule.ts";
import type { Config, Patch, SlotState } from "./types.ts";

export interface Device {
  device: string;
  board: string;
  firmware: string;
  width: number;
  height: number;
  capabilities: string[];
  permissions: string[];
}

export interface Status {
  uptime_ms: number;
  mode: string;
  activeTarget?: string | null;
  quiet?: boolean;
  has_ip: boolean;
  time_synced: boolean;
  network: string;
  ip: string | null;
  weather: string;
  weather_error: string | null;
  weather_last_s: number | null;
  weather_age_s: number | null;
  display: string;
  refresh: string | null;
  push: { active: boolean; state: string; frame: number };
  busy_ms: number | null;
  last_error: string | null;
  min_heap: number;
  largest_block: number;
  main_stack: number;
  usb_stack: number;
  forecast_stack: number;
  tx_dropped: number;
  revision: number;
  saved_revision: number;
  apply: string | null;
  config_issue: string | null;
  reset_id: number;
}

export interface Management {
  enabled: boolean;
  active: boolean;
  mdns: boolean;
  ip: string | null;
  hostname: string;
}

export interface NetworkJob {
  job: number;
  stage: string;
  elapsed_ms: number;
  ip: string | null;
  rssi: number | null;
  error: string | null;
  ssids?: string[];
}

interface Saved {
  saved: true;
  revision: number;
}

type Request = <T>(op: string, args: object, valid: (result: any) => unknown) => Promise<T>;

interface Options {
  onEvent?: (event: string) => void;
  onDisconnect?: (message: string) => void;
  signal?: AbortSignal;
  timeout?: number;
}

/** An open connection. What a device does not allow is missing. */
export interface Session {
  readonly info: Device;
  version: number;
  status(): Promise<Status>;
  close(): Promise<void>;
  readonly readOnlyReason?: string;
  config?(): Promise<Config | null>;
  listImages?(): Promise<{ revision: number; images: SlotState[] }>;
  readImage?(revision: number, slot: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array }>;
  save?(revision: number, patch: Patch): Promise<Saved>;
  saveImage?(revision: number, patch: Patch, bytes: Uint8Array, progress?: (fraction: number) => void): Promise<Saved>;
  clearImage?(revision: number, slot: number): Promise<Saved>;
  managementStatus?(): Promise<Management>;
  networkScan?(): Promise<NetworkJob>;
  networkTest?(revision: number, patch: Patch): Promise<NetworkJob>;
  networkStatus?(job: number): Promise<NetworkJob>;
  networkCancel?(job: number): Promise<NetworkJob>;
  prepareReset?(revision: number): Promise<{ reset_id: number; expires_ms: number }>;
  factoryReset?(revision: number, confirm: number): Promise<Saved>;
  resetSettings?(confirm: number): Promise<{ restart: true }>;
  refreshScreen?(): Promise<object>;
}

// The running board accepts line-delimited requests. Only the installer enters
// the bootloader. Runtime sessions never pulse the reset lines.
const VERSION = 1;
const MAX_REQUEST = 3072;
const MAX_LINE = 3072;
const CHUNK_SIZE = 400;
const panels = ["weather", "calendar", "image"];
export const IMAGE_SLOTS = 4;
const disconnected = "USB disconnected. Reconnect InkPanel and try again.";
const incompatible = "Check the selected port. If InkPanel is connected to this port, reload this page or update the firmware. This page requires InkPanel USB protocol 1.";
const writes = new Set(["config.set", "image.save", "image.delete", "config.recover", "system.reset"]);
const events = new Set([
  "station", "setup_ap", "weather_fetching", "weather_ready", "weather_failed",
  "display_refreshing", "display_full", "display_fast", "display_partial", "display_failed",
]);
const failures: Record<string, string> = {
  recovery_failed: "Could not verify the reset. Restart InkPanel and check Status before trying again.",
  confirmation_expired: "Reset confirmation expired. Review the settings and start again.",
  reset_incomplete: "Settings were reset. Restart InkPanel to retry photo removal, then check the settings.",
  config_unavailable: "Settings unavailable. Check Status before trying again.",
  stale_revision: "Settings changed elsewhere. Choose Revert to reload them.",
  stale_job: "The network check expired. Run it again.",
  busy: "InkPanel is busy. Finish any Wi-Fi setup session and try again.",
  invalid_config: "Check the network, location and display settings.",
  unavailable: "InkPanel is busy or settings are unavailable. Check Status and try again.",
  stale_frame: "Image transfer expired. Try again.",
  push_active: "A temporary USB picture is on the screen. Tap BOOT to end it, then try again.",
  image_missing: "No saved image. Choose a file first.",
  image_corrupt: "Could not verify the image. Choose Revert and try again.",
  image_incompatible: "The saved image uses a different format. Check the firmware version.",
  image_io: "Could not access image storage. Check the panel and reload settings.",
  image_full: "No free space to safely save the image.",
  invalid_chunk: "Image transfer interrupted. Check the USB connection and try again.",
  unconfirmed: "No confirmation. Check the settings before trying again.",
};

export class SettingsError extends Error {
  code: string;
  /** Milliseconds until a busy display accepts the next request. */
  retry: number;
  constructor(code: string, retry = 0) {
    super(Object.hasOwn(failures, code) ? failures[code] : "InkPanel reported an error (" + code + "). Check Status and try again.");
    this.code = code;
    this.retry = retry;
  }
}

const integer = (value: any, min: number, max = Number.MAX_SAFE_INTEGER) => Number.isInteger(value) && value >= min && value <= max;
const positive = (n: any) => integer(n, 1, 0x7fffffff);
// Newer firmware can add states and errors to protocol 1. Accept their names, but no free text.
const code = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(value);
export const isDeviceName = (name: unknown) => typeof name === "string" && /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/.test(name);
export const screenIntervals = [0, ...intervals];

function isCalendar(s: any) {
  return isZoneName(s.calendarZone) && typeof s.mondayStart === "boolean" && validEvents(s.calendarEvents);
}

export const isImageSlot = (slot: unknown) => integer(slot, 1, IMAGE_SLOTS);

function isImageList(result: any) {
  return positive(result?.revision) && Array.isArray(result.images) && result.images.length === IMAGE_SLOTS &&
    result.images.every(code);
}

function isConfig(result: any) {
  const s = result?.settings;
  const validText = (v: any, max: number) => typeof v === "string" && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
  return isImageList(result) && s && typeof s === "object" &&
    code(result.panel) && !scheduleError(s.schedule, code) && isCalendar(s) &&
    isImageSlot(s.imageSlot) && code(s.imageSource) &&
    !("password" in s || "apPassword" in s) && validText(s.ssid, 32) &&
    validText(s.name, 63) && s.name.trim() && validText(s.timezone, 47) && s.timezone &&
    Number.isFinite(s.latitude) && Math.abs(s.latitude) <= 90 &&
    Number.isFinite(s.longitude) && Math.abs(s.longitude) <= 180 &&
    integer(s.interval, 1) && integer(s.screenInterval, 0) &&
    integer(s.dateStyle, 0) && isDeviceName(s.deviceName) &&
    ["open", "dark", "fahrenheit", "clock12", "rotate180", "lanSetup"].every(k => typeof s[k] === "boolean");
}

function unsupportedSetting({ panel, settings: s }: Config) {
  if (!panels.includes(panel)) return "panel";
  if (scheduleError(s.schedule)) return "schedule";
  if (!["builtin", "custom"].includes(s.imageSource)) return "image source";
  if (!integer(s.interval, 15, 180)) return "weather fetch interval";
  if (!screenIntervals.includes(s.screenInterval)) return "screen interval";
  if (s.dateStyle > 2) return "date format";
}

export { crc32 };

const confirmed = (result: any) => result?.saved === true && positive(result.revision);

const access = {
  config: ["config.get", "config.set"],
  network: ["network.scan", "network.test", "network.status", "network.cancel"],
  management: ["management.status"],
  image: ["image.list", "image.save", "image.delete", "transfer.read", "transfer.write"],
  push: ["display.show", "display.resume", "display.refresh"],
  reset: ["system.reset.prepare", "system.reset"],
  recover: ["config.recover"],
};

export function isDevice(info: any) {
  const limits = info?.limits;
  if (limits?.request !== MAX_REQUEST || limits.response !== MAX_LINE || limits.frame !== FRAME_SIZE ||
      limits.chunk !== CHUNK_SIZE || limits.encoding !== "hex" || limits.slots !== IMAGE_SLOTS) return false;
  const { capabilities, permissions } = info;
  if (!Array.isArray(capabilities) || !Array.isArray(permissions) ||
      !["status", "monitor"].every(key => capabilities.includes(key)) ||
      !["hello", "status"].every(op => permissions.includes(op))) return false;
  const editable = capabilities.includes("config");
  if ((editable && capabilities.includes("recover")) || (!editable && capabilities.includes("reset"))) return false;
  if (!editable && (permissions.includes("image.read") || capabilities.includes("network") ||
      capabilities.includes("management") || capabilities.includes("push"))) return false;
  if (capabilities.includes("image") !== editable) return false;
  for (const [key, operations] of Object.entries(access)) {
    if (operations.some(op => permissions.includes(op) !== capabilities.includes(key))) return false;
  }
  return info?.device === "InkPanel" && info.board === "Seeed Studio XIAO ESP32-C6" &&
    typeof info.firmware === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(info.firmware) &&
    info.firmware.length <= 31 && info.width === 400 && info.height === 300 &&
    Array.isArray(info.panels) && panels.every(panel => info.panels.includes(panel));
}

export const memoryFields = ["min_heap", "largest_block", "main_stack", "usb_stack", "forecast_stack"] as const;

function address(ip: any) {
  return ip === null || (typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) &&
    ip.split(".").every(octet => Number(octet) <= 255));
}

function managementStatus(value: any) {
  return typeof value?.enabled === "boolean" && typeof value.active === "boolean" &&
    typeof value.mdns === "boolean" && address(value.ip) &&
    typeof value.hostname === "string" && value.hostname.endsWith(".local") && isDeviceName(value.hostname.slice(0, -6)) &&
    (!value.active || (value.enabled && value.ip !== null));
}

function networkJob(value: any) {
  return positive(value?.job) && code(value.stage) && integer(value.elapsed_ms, 0, 0xffffffff) &&
    address(value.ip) && (value.rssi === null || integer(value.rssi, -128, 0)) &&
    (value.stage === "failed" ? code(value.error) : value.error === null) &&
    (value.stage !== "done" || value.ip !== null || value.ssids !== undefined) &&
    (value.ssids === undefined || (value.stage === "done" && value.ip === null &&
      Array.isArray(value.ssids) && value.ssids.length <= 8 && value.ssids.every((ssid: any) =>
      typeof ssid === "string" && ssid.length > 0 && new TextEncoder().encode(ssid).length <= 32 &&
      !/[\x00-\x1f\x7f]/.test(ssid))));
}

function pushStatus(push: any) {
  if (typeof push?.active !== "boolean") return false;
  if (push.state === "idle") return push.frame === 0 && !push.active;
  if (!positive(push.frame)) return false;
  // Keep the last successful frame after resume or expiry.
  return code(push.state) && !(push.active && ["queued", "refreshing", "failed"].includes(push.state));
}

export function isStatus(value: any) {
  const count = (n: any) => Number.isSafeInteger(n) && n >= 0;
  return count(value?.uptime_ms) && ["mode", "network", "weather", "display"].every(key => code(value[key])) &&
    ["refresh", "last_error", "weather_error", "apply", "config_issue"].every(key => value[key] === null || code(value[key])) &&
    (value.activeTarget == null || code(value.activeTarget)) &&
    (value.quiet === undefined || typeof value.quiet === "boolean") &&
    typeof value.has_ip === "boolean" && typeof value.time_synced === "boolean" &&
    address(value.ip) && pushStatus(value.push) &&
    ["weather_last_s", "weather_age_s", "busy_ms"].every(key => value[key] === null || count(value[key])) &&
    memoryFields.every(field => integer(value[field], 0, 0xffffffff)) &&
    integer(value.tx_dropped, 0, 0xffffffff) &&
    integer(value.revision, 0, 0x7fffffff) && integer(value.saved_revision, 0, 0x7fffffff) &&
    (value.reset_id === 0 ||
      (positive(value.reset_id) && value.config_issue === "corrupt" &&
        value.last_error === "config_unavailable" && value.saved_revision === 0));
}

// Build a fresh report from validated codes and measurements only.
export function diagnostics(status: Status) {
  if (!isStatus(status)) throw new Error(incompatible);
  const fields = ["last_error", "network", "weather_error", "config_issue", "apply", "display", "refresh",
    "busy_ms", "tx_dropped", ...memoryFields] as const;
  return fields.map(key => key + ": " + (status[key] ?? "-")).join("\n");
}

// Frame bytes before decoding so a multibyte character split over reads is
// intact. Discard an oversized line through LF, including any JSON suffix.
function lines(accept: (line: string) => void) {
  const bytes = new Uint8Array(MAX_LINE + 1); // Optional CR before LF.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  return (chunk: Uint8Array) => {
    for (const byte of chunk) {
      if (byte !== 10) {
        if (size <= MAX_LINE) bytes[size++] = byte;
        else size = MAX_LINE + 2;
        continue;
      }
      const length = size - (bytes[size - 1] === 13 ? 1 : 0);
      size = 0;
      if (length <= 0 || length > MAX_LINE) continue;
      let line;
      try { line = decoder.decode(bytes.subarray(0, length)); } catch { continue; }
      accept(line);
    }
  };
}

async function deadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try { return await Promise.race([operation, timeout]); }
  finally { clearTimeout(timer); }
}

async function openChannel(port: SerialPort, { onEvent, onDisconnect, signal, timeout = 3500 }: Options) {
  signal?.throwIfAborted();
  const openError = "Could not open the USB port. Close other serial tools and check the cable.";
  const opening = port.open({ baudRate: 115200, bufferSize: 4096 });
  try {
    await deadline(opening, timeout, openError);
  } catch {
    // A timed-out open can still succeed later. Do not close a busy port
    // owned by someone else when open() rejected.
    opening.then(() => port.close()).catch(() => {});
    throw new Error(openError);
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let pending: { id: number; resolve: (result: any) => void; reject: (error: Error) => void } | null = null;
  let closing: Promise<void> | undefined;
  let ready = false;
  // Avoid matching an old reply still in the USB buffer after a reconnect.
  let id = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff;
  function close(): Promise<void> {
    if (closing) return closing;
    ready = false;
    signal?.removeEventListener("abort", abort);
    port.removeEventListener("disconnect", lost);
    pending?.reject(new Error(disconnected));
    // A write can stall on an unplugged cable. Unlock both streams even if
    // the OS never confirms the abort.
    reader?.cancel().catch(() => {});
    writer?.abort().catch(() => {});
    reader?.releaseLock();
    writer?.releaseLock();
    closing = deadline(port.close(), timeout, "Could not close USB. Reconnect the cable and reload this page.");
    return closing;
  }

  function abort() {
    close().catch(() => {});
  }

  function lost() {
    if (closing) return;
    const notify = ready;
    close().catch(() => {});
    if (notify) onDisconnect?.(disconnected);
  }

  const receive = lines(line => {
    if (closing || line[0] !== "{") return;
    let reply: any;
    try {
      reply = JSON.parse(line);
      if (hasDuplicateFields(line, reply)) return;
    } catch { return; }
    if ("event" in reply) {
      if (ready && reply.v === VERSION && !("id" in reply) && events.has(reply.event)) onEvent?.(reply.event);
      return;
    }
    if (!pending || reply.id !== pending.id) return;
    if (ready && reply.v === VERSION && reply.ok === false && code(reply.error) &&
        !["unconfirmed", "internal_error"].includes(reply.error)) {
      pending.reject(new SettingsError(reply.error, positive(reply.retry_after_ms) ? reply.retry_after_ms : 0));
      return;
    }
    if (reply.v !== VERSION || reply.ok !== true) {
      pending.reject(new Error(reply.error === "internal_error" ? "InkPanel could not read its status. Reconnect and retry." : incompatible));
      return;
    }
    pending.resolve(reply.result);
  });

  async function read() {
    while (!closing) {
      const { done, value } = await reader!.read();
      if (done) break;
      receive(value);
    }
  }

  const request: Request = async (op, args, valid) => {
    if (closing) throw new Error(disconnected);
    if (pending) throw new Error("A USB request is already in progress.");
    id = id % 0x7fffffff + 1;
    // Invalidate a truncated save before terminating its line on reconnect.
    const line = JSON.stringify({ v: VERSION, id, op, ...args });
    const encoder = new TextEncoder();
    if (encoder.encode(line).length > MAX_REQUEST) throw new SettingsError("invalid_config");
    const bytes = encoder.encode((op === "hello" ? "!\n" : "") + line + "\n");
    const response = new Promise<any>((resolve, reject) => { pending = { id, resolve, reject }; });
    const noReply = "No response. " + incompatible;
    try {
      const write = writer!.write(bytes).catch(() => { throw new Error(disconnected); });
      const [result] = await deadline(Promise.all([response, write]), timeout, noReply);
      if (closing) throw new Error(disconnected);
      if (!valid(result)) throw new Error(incompatible);
      return result;
    } catch (error) {
      if (writes.has(op) && (error as Error).message === noReply) {
        throw new SettingsError("unconfirmed");
      }
      if (error instanceof SettingsError && op !== "hello" && op !== "status") throw error;
      await close().catch(() => {});
      throw error instanceof TypeError ? new Error(incompatible) : error;
    } finally {
      pending = null;
    }
  };

  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    port.addEventListener("disconnect", lost);
    // Chromium on Windows can assert RTS on open. Release it before DTR
    // so closing the port cannot leave the ESP32-C6 in the reset sequence.
    for (const state of [{ requestToSend: false }, { dataTerminalReady: false }]) {
      await deadline(port.setSignals(state), timeout, openError);
      if (closing) throw new Error(disconnected);
    }
    reader = port.readable!.getReader();
    writer = port.writable!.getWriter();
    read().then(lost, lost);
    const info = await request<Device>("hello", {}, isDevice);
    ready = true;
    return { info, request, close };
  } catch (error) {
    await close().catch(() => {});
    throw error instanceof TypeError ? new Error(openError) : error;
  }
}

export async function openRuntime(port: SerialPort, options: Options = {}): Promise<Session> {
  let channel = await openChannel(port, options);
  let closed = false;
  let readOnlyReason: string | undefined;
  function close() {
    closed = true;
    return channel.close();
  }

  const request: Request = async (op, args, valid) => {
    if (closed) throw new Error(disconnected);
    if (readOnlyReason && op !== "status" && op !== "config.get") throw new Error(readOnlyReason);
    if (!channel.info.permissions.includes(op)) throw new SettingsError("unavailable");
    try {
      return await channel.request(op, args, valid);
    } catch (error) {
      if ((error as SettingsError).code !== "unconfirmed") throw error;
      // A timed-out write may have committed. Resynchronize the same port for
      // a readback by the caller. Never resend the original command.
      try {
        await channel.close();
        if (closed) throw new Error(disconnected);
        channel = await openChannel(port, options);
        if (closed) await channel.close();
      } catch {
        throw new Error(failures.unconfirmed);
      }
      throw error;
    }
  };

  // InkPanel forgets an unfinished download at the next one, so it can stop after any chunk.
  async function readImage(revision: number, slot: number, signal?: AbortSignal) {
    if (!isImageSlot(slot)) throw new SettingsError("invalid_config");
    const { frame, crc32: checksum } = await request<{ frame: number; crc32: string }>("image.read", { revision, slot }, result =>
      positive(result?.frame) && result.bytes === FRAME_SIZE &&
      typeof result.crc32 === "string" && /^[0-9a-f]{8}$/.test(result.crc32));
    const bytes = new Uint8Array(FRAME_SIZE);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { data } = await request<{ data: string }>("transfer.read", { frame, offset }, chunk =>
        chunk?.frame === frame && chunk.offset === offset && typeof chunk.data === "string" &&
        chunk.data.length === 2 * Math.min(CHUNK_SIZE, FRAME_SIZE - offset) && /^[0-9a-f]+$/.test(chunk.data));
      for (let i = 0; i < data.length; i += 2) bytes[offset++] = parseInt(data.slice(i, i + 2), 16);
    }
    if (crc32(bytes) !== checksum) throw new SettingsError("invalid_chunk");
    return { bytes };
  }

  async function saveImage(revision: number, patch: Patch, bytes: Uint8Array, progress?: (fraction: number) => void) {
    if (!(bytes instanceof Uint8Array) || bytes.length !== FRAME_SIZE || patch.panel !== "image" ||
        patch.imageSource !== "custom" || !isImageSlot(patch.imageSlot)) {
      throw new SettingsError("invalid_config");
    }
    const checksum = crc32(bytes);
    let frame: number | undefined;
    for (let offset = 0; offset < FRAME_SIZE; offset += CHUNK_SIZE) {
      const end = Math.min(offset + CHUNK_SIZE, FRAME_SIZE);
      let data = "";
      for (let i = offset; i < end; i++) data += bytes[i].toString(16).padStart(2, "0");
      const ack = await request<{ frame: number; crc32: string }>("transfer.write", { revision, frame, offset, data }, result =>
        positive(result?.frame) && (!frame || frame === result.frame) && result.offset === end);
      if (end === FRAME_SIZE && ack.crc32 !== checksum) throw new SettingsError("invalid_chunk");
      frame = ack.frame;
      progress?.(end / FRAME_SIZE);
    }
    return request<Saved>("image.save", { revision, slot: patch.imageSlot, frame, patch, crc32: checksum }, confirmed);
  }

  const session: Session = { get info() { return channel.info; }, get readOnlyReason() { return readOnlyReason; },
    version: VERSION, status: () => request<Status>("status", {}, isStatus), close };
  if (session.info.capabilities.includes("config")) {
    session.config = async () => {
      const snapshot = await request<Config>("config.get", {}, isConfig);
      const field = unsupportedSetting(snapshot);
      readOnlyReason = field ? "This page cannot edit the device's " + field + ". Status and diagnostics are available." : undefined;
      return field ? null : snapshot;
    };
    session.listImages = () => request("image.list", {}, isImageList);
    if (session.info.permissions.includes("image.read")) session.readImage = readImage;
    session.save = (revision, patch) => request("config.set", { revision, patch }, confirmed);
    session.saveImage = saveImage;
    session.clearImage = async (revision, slot) => {
      if (!isImageSlot(slot)) throw new SettingsError("invalid_config");
      return request("image.delete", { revision, slot }, confirmed);
    };
    if (session.info.capabilities.includes("management")) {
      session.managementStatus = () => request("management.status", {}, managementStatus);
    }
    if (session.info.capabilities.includes("network")) {
      session.networkScan = () => request("network.scan", {}, networkJob);
      session.networkTest = (revision, patch) => request("network.test", { revision, patch }, networkJob);
      session.networkStatus = job => request("network.status", { job }, result => networkJob(result) && result.job === job);
      session.networkCancel = job => request("network.cancel", { job }, result => networkJob(result) && result.job === job);
    }
    if (session.info.capabilities.includes("push")) {
      session.refreshScreen = () => request("display.refresh", {}, result => result && typeof result === "object");
    }
    if (session.info.capabilities.includes("reset")) {
      session.prepareReset = revision => request("system.reset.prepare", { revision },
        result => positive(result?.reset_id) && integer(result.expires_ms, 1, 60000));
      session.factoryReset = (revision, confirm) => request("system.reset", { revision, confirm }, confirmed);
    }
  } else if (session.info.capabilities.includes("recover")) {
    session.resetSettings = confirm => request("config.recover", { confirm }, result => result?.restart === true);
  }
  return session;
}
