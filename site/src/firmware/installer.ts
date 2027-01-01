import { usbError } from "../usb/errors.ts";
import { compareVersions, inspectDevice, loadFirmware, type Firmware, type ImageName, type Installed, type Mode } from "./package.ts";
import { connect, type Session } from "./serial.ts";

type View = "start" | "busy" | "review" | "result";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const regions: Record<ImageName, string> = { bootloader: "Bootloader", "partition-table": "partition table", app: "app" };
const buttons = ["connect", "write", "cancel", "configure", "again"];

/** Run the page. It connects first, looks at the board and then offers the write that fits. */
export async function startInstaller(keepPage: (active: boolean) => void) {
  const intro = el("text").textContent!;
  let firmware: Firmware | undefined;
  let port: SerialPort | null = null;
  let session: Session | null = null;
  let opening: Promise<Session> | null = null;
  let inspection: symbol | null = null;
  let device: Installed | null = null;
  let mode: Mode = "update";
  let view: View = "start";
  let unplugged = false;

  /** Change to a view. It shows only the buttons that are named. */
  function show(next: View, title: string, text: string, use: string[] = [], linked = Boolean(session)) {
    view = next;
    keepPage(view === "busy" || view === "review");
    el("status").textContent = linked ? "Connected" : "Not connected";
    el("status").classList.toggle("on", linked);
    el("title").textContent = title;
    el("text").textContent = text;
    el("text").classList.toggle("warning", false);
    for (const id of buttons) el(id).hidden = !use.includes(id);
    el("facts").hidden = view === "busy" || view === "result";
    el("board-row").hidden = el("write-row").hidden = view !== "review";
    el("working").hidden = view !== "busy";
    el("hint").hidden = view !== "start";
    el("consent").hidden = el("notice").hidden = true;
  }

  function ready() {
    show("start", "Firmware", intro, ["connect"]);
  }

  function notify(message: string) {
    el("notice").textContent = message;
    el("notice").hidden = false;
  }

  function progress(label: string, fraction?: number) {
    el("step").textContent = label;
    el("percent").textContent = fraction === undefined ? "" : Math.floor(fraction * 100) + "%";
    if (fraction === undefined) el("progress").removeAttribute("value");
    else el<HTMLProgressElement>("progress").value = fraction;
  }

  function result(title: string, text: string, success = false) {
    show("result", title, text, success ? ["configure", "again"] : ["again"]);
    if (success) el("status").textContent = "USB released";
    el("again").textContent = firmware ? "Back" : "Try again";
    el("again").classList.toggle("main", !success);
    el("title").focus();
  }

  async function load() {
    ready();
    el<HTMLButtonElement>("connect").disabled = true;
    el("latest").textContent = "Checking...";
    try {
      firmware = await loadFirmware();
    } catch (cause) {
      const error = cause as Error;
      result("Firmware unavailable", error instanceof SyntaxError ? "The list of firmware files is unreadable." :
        error instanceof TypeError || error.name === "TimeoutError" ?
          "Check the internet connection and try again." : error.message);
      return;
    }
    const { version } = firmware.manifest;
    el("latest").textContent = "v" + version;
    el<HTMLAnchorElement>("download").download = "InkPanel-v" + version + "-USB.zip";
    el<HTMLButtonElement>("connect").disabled = false;
  }

  // Close the same session used for inspection. Do not reopen or pick another
  // port between confirmation and writing, even if the first one disconnects.
  async function release() {
    const active = session, pending = opening;
    port = session = device = inspection = opening = null;
    // Navigation can happen while esptool is opening the port. In that case
    // the abandoned inspection still owns the port until connect settles.
    if (active) await active.close();
    else if (pending) await (await pending.catch(() => null))?.close();
  }

  /** Say what is on the board and what will be written. Nothing has been written yet. */
  function review() {
    const { layout, version, canUpdate } = device!;
    const target = firmware!.manifest.version;
    const same = version === target;
    const older = version !== null && compareVersions(target, version) < 0;
    // Only an update leaves everything but the app alone. Any other board may hold
    // someone's data, even one without firmware, because only parts of it were read.
    const risky = !canUpdate || older;
    const use = ["write", "cancel"];
    if (older) {
      show("review", "Older version", "This would replace a newer version. Settings and pictures stay on the board, but the older version may not be able to read them." +
        (canUpdate ? "" : " The bootloader is not the one this version expects either, so back up the board first."), use);
    } else if (layout === "blank") {
      show("review", "Ready to install", "No firmware was found on this board. Installing may overwrite other data on it.", use);
    } else if (risky) {
      show("review", "Back up first", layout === "factory" ?
        "The bootloader or app is not the one this version expects. Installing skips InkPanel's settings and pictures, but back up the board first." :
        "This board has other software or a different layout. Installing may overwrite settings, pictures or other data.", use);
    } else {
      show("review", same ? "Up to date" : "Ready to update",
        (same ? "This version is already installed. You can install it again. " : "") + "Settings and pictures stay on the board.", use);
    }
    el("text").classList.toggle("warning", risky);
    el("installed").textContent = version ? "v" + version : layout === "blank" ? "None found" : "Unknown";
    const names = firmware!.manifest[mode].write.map(name => regions[name]).join(", ");
    el("files").textContent = names[0].toUpperCase() + names.slice(1);
    el("consent").hidden = !risky;
    el<HTMLInputElement>("ack").checked = false;
    el<HTMLButtonElement>("write").disabled = risky;
    el("write").textContent = older ? "Install older version" : mode === "install" ? "Install" : same ? "Reinstall" : "Update";
    el("title").focus();
  }

  async function choose() {
    if (view !== "start" || !firmware) return;
    const current = inspection = Symbol();
    const active = () => inspection === current;
    unplugged = false;
    show("busy", "Connecting", "The display does not update while InkPanel is connected here.");
    progress("Choose the Espressif port");
    try {
      const selected = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] });
      if (!active()) return;
      port = selected;
      opening = connect(port, label => { if (active()) progress(label); });
      const opened = await opening;
      if (!active()) return;
      opening = null;
      session = opened;
      if (unplugged) throw new Error("USB disconnected.");
      show("busy", "Connecting", el("text").textContent!);
      progress("Checking what is installed");
      const installed = await inspectDevice(firmware, session.read);
      if (!active()) return;
      if (unplugged) throw new Error("USB disconnected.");
      device = installed;
      // An update needs the same bootloader and partition table, so only the app is left to write.
      mode = device.canUpdate ? "update" : "install";
      review();
    } catch (error) {
      if (!active()) return;
      const message = usbError(error, Boolean(port), unplugged);
      await release().catch(() => {});
      ready();
      notify(message);
      el("connect").focus();
    }
  }

  async function write() {
    if (view !== "review" || !session || (!el("consent").hidden && !el<HTMLInputElement>("ack").checked)) return;
    const blank = device!.layout === "blank";
    inspection = null;
    show("busy", mode === "install" ? "Installing" : "Updating", "Keep USB connected and this tab open until InkPanel restarts.");
    progress("Preparing", 0);
    try {
      await session.write(firmware!, mode, (fraction, label) => progress(label, fraction));
    } catch (error) {
      await release().catch(() => {});
      result("Installation stopped", usbError(error, true, unplugged) + " Connect again to repeat the installation.");
      return;
    }
    progress("Restarting", 1);
    const { version } = firmware!.manifest;
    try {
      await release();
    } catch {
      result("Restart InkPanel", "v" + version + " is installed. Unplug the cable and plug it in again.");
      return;
    }
    const next = mode === "install" ? "To set up InkPanel, choose the USB port again in Configure." :
      "Choose the USB port again in Configure to review the saved settings.";
    result("Installed", (blank ? "Without saved settings, InkPanel shows a mountain landscape. " : "InkPanel is restarting. ") + next, true);
  }

  async function cancel() {
    if (!inspection) return;
    show("busy", "Disconnecting", "");
    progress("Restarting without changes");
    try {
      await release();
      ready();
      el("connect").focus();
    } catch (error) {
      result("Disconnected", (error as Error).message);
    }
  }

  el("connect").onclick = choose;
  el("write").onclick = write;
  el("cancel").onclick = cancel;
  el("ack").onchange = () => { el<HTMLButtonElement>("write").disabled = !el<HTMLInputElement>("ack").checked; };
  el("again").onclick = () => {
    if (!firmware) return load();
    ready();
    el("connect").focus();
  };
  navigator.serial.addEventListener("disconnect", async event => {
    if (event.target !== port) return;
    unplugged = true;
    if (view !== "review") return;
    show("busy", "Disconnected", "");
    await release().catch(() => {});
    result("USB disconnected", "Nothing was written. Plug InkPanel in and connect again.");
  });
  window.addEventListener("beforeunload", event => {
    if (port && (view === "busy" || view === "review")) event.preventDefault();
  });
  // A confirmed write owns the session through verification and restart.
  // Do not race it with a second reset if the user leaves during flashing.
  window.addEventListener("pagehide", cancel);
  return load();
}
