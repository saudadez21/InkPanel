import { el } from "../dom.ts";
import { SettingsError, type NetworkJob, type Session } from "./runtime.ts";
import type { Draft } from "./types.ts";

const field = (key: string) => el("cfg-" + key);
const progress: Record<string, string> = {
  queued: "Waiting for InkPanel...",
  scanning: "Looking for 2.4 GHz networks...",
  wifi: "Joining Wi-Fi...",
  dhcp: "Getting an IP address...",
  dns: "Looking up the time server...",
  time: "Synchronizing the clock...",
};
const failures: Record<string, string> = {
  wifi: "Could not join Wi-Fi. Check the network name, password and signal.",
  dhcp: "Joined Wi-Fi but did not receive an IP address.",
  dns: "Wi-Fi connected. DNS lookup failed. Check internet access.",
  time: "Wi-Fi connected. InkPanel could not sync its clock.",
  timeout: "The check timed out. Try again.",
  disconnected: "Wi-Fi disconnected during the check.",
  busy: "InkPanel is busy. Finish any Wi-Fi setup session and try again.",
};

export function networkMessage(text = "", warning = false, result?: NetworkJob) {
  field("network-note").hidden = Boolean(text);
  const status = field("result");
  status.classList.toggle("warning", warning);
  if (status.textContent !== text) status.textContent = text;
  field("measurements").textContent = result ? [
    result.ip, result.rssi === null ? "" : result.rssi + " dBm", (result.elapsed_ms / 1000).toFixed(1) + " s",
  ].filter(Boolean).join(" / ") : "";
}

function nearby(ssids?: string[]) {
  if (!ssids?.length) {
    networkMessage("No networks found. Enter the network name manually.");
    return;
  }
  const list = field("networks");
  list.replaceChildren(new Option("Choose a network", ""), ...ssids.map(name => new Option(name, name)));
  field("nearby").hidden = false;
  networkMessage("Choose a network or enter its name manually.");
  list.focus();
}

// Serialize cancellation with the in-flight request. Keep polling until
// the firmware finishes restoring the saved network or turns Wi-Fi off.
export async function checkNetwork(session: Session, draft: Draft | null | undefined, signal: AbortSignal) {
  const scan = !draft;
  if (signal.aborted) return;
  if (scan) {
    field("nearby").hidden = true;
    field("networks").replaceChildren();
  }
  networkMessage(scan ? progress.scanning : progress.queued);
  const deadline = performance.now() + 95000;
  let result = scan ? await session.networkScan!() : await session.networkTest!(draft.revision, draft.patch);
  let cancelling = false;
  while (!["done", "failed", "cancelled"].includes(result.stage)) {
    if (performance.now() >= deadline) throw new SettingsError("stale_job");
    if (!signal.aborted) networkMessage(progress[result.stage] ?? "Checking the network...", false, result);
    if (!signal.aborted || cancelling) await new Promise(resolve => setTimeout(resolve, 500));
    if (signal.aborted && !cancelling) {
      cancelling = true;
      result = await session.networkCancel!(result.job);
    } else {
      result = await session.networkStatus!(result.job);
    }
  }
  if (signal.aborted) return;
  if (result.error === "stale") throw new SettingsError("stale_revision");
  if (result.stage === "cancelled") networkMessage("Cancelled. No settings changed.");
  else if (result.stage === "failed") {
    const message = scan && result.error === "wifi" ? "Scan failed. Enter a network name or try again." : failures[result.error!] ?? "The check failed. Try again.";
    networkMessage(message, true, result);
  }
  else if (scan) nearby(result.ssids);
  else networkMessage("Wi-Fi and time sync passed. No settings changed.", false, result);
}
