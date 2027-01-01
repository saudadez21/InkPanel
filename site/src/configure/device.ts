import { el } from "../dom.ts";
import { diagnostics, memoryFields, openRuntime, SettingsError, type Session, type Status } from "./runtime.ts";
import { applyProgress, describeChanges, recoveryHints, type Goal } from "./progress.ts";
import { targets } from "./schedule.ts";
import { usbError } from "../usb/errors.ts";
import { panelSettings } from "./settings.ts";
import { checkNetwork, networkMessage } from "./network.ts";
import { localManagement } from "./management.ts";
import type { Config, Draft, Preview, Target } from "./types.ts";

// Most errors here come from this site and carry a message for people.
const reason = (error: unknown) => (error as Error).message;
const code = (error: unknown) => (error as SettingsError).code;
const label = (name: string) => name[0].toUpperCase() + name.slice(1).replaceAll("_", " ");

function elapsed(seconds: number, precise = false) {
  if (seconds < 60) return seconds + " s";
  const hours = seconds < 3600 ? "" : Math.floor(seconds / 3600) + " h ";
  return hours + Math.floor(seconds / 60) % 60 + " min" + (precise ? " " + seconds % 60 + " s" : "");
}

function render(status: Status) {
  const age = status.weather_age_s;
  el("device-mode").textContent = status.config_issue ? "Recovery" : status.mode === "ap" ? "Hotspot setup" : label(status.mode);
  el("uptime").textContent = elapsed(Math.floor(status.uptime_ms / 1000), true);
  const states: Record<string, string> = {
    disabled: "Wi-Fi off", unconfigured: "No network configured", connecting: "Connecting",
    associated: "Waiting for IP", online: "Connected", retrying: "Reconnecting",
    setup: "Hotspot", checking: "Checking",
  };
  el("device-network").textContent = (states[status.network] ?? label(status.network)) + (status.ip ? " / " + status.ip : "");
  el("device-clock").textContent = status.time_synced ? "Synchronized" :
    status.network === "disabled" ? "Idle" : "Waiting for time";
  el("device-weather").textContent = label(status.weather) + (age === null ? "" : " / updated " + elapsed(age) + " ago");
  el("device-weather").title = status.weather_last_s ? new Date(status.weather_last_s * 1000).toLocaleString() : "";
  const content = status.push?.active ? "USB push" : status.activeTarget && (targets[status.activeTarget as Target] ?? label(status.activeTarget));
  el("device-display").textContent = [label(status.display), content, status.quiet && "Quiet hours"].filter(Boolean).join(" / ");
  el("device-apply").textContent = status.revision !== status.saved_revision ? "Pending" :
    status.apply ? label(status.apply) : "Unavailable";
  el("last-refresh").textContent = status.refresh ? label(status.refresh) : "None yet";
  el("busy-ms").textContent = status.busy_ms === null ? "Unavailable" : status.busy_ms + " ms";
  const hints: Record<string, string> = {
    wifi_failed: "Check Wi-Fi settings", config_unavailable: "Saved settings unavailable",
    weather_connection: "Weather service unreachable", weather_timeout: "Forecast timed out",
    weather_http: "Weather service error", weather_incomplete: "Incomplete forecast",
    weather_invalid: "Invalid or stale forecast",
  };
  el("weather-issue").hidden = !status.weather_error || status.weather_error === status.last_error;
  el("device-weather-error").textContent = status.weather_error ? hints[status.weather_error] || label(status.weather_error) : "";
  el("device-error").textContent = status.last_error ? hints[status.last_error] || label(status.last_error) : "None";
  for (const key of memoryFields) el(key).textContent = status[key] ? status[key] + " B" : "Unavailable";
  el("tx_dropped").textContent = String(status.tx_dropped);
  el("profile-recovery").hidden = !status.config_issue;
  el("recovery-hint").textContent = recoveryHints[status.config_issue!] || "";
}

export function startDevice(lockNavigation: (active: boolean) => void, defaults?: Config, preview?: Preview) {
  let session: Session | null = null, saving = false, monitoring = false, resetting = false;
  let attempt: AbortController | null = null, disconnecting: AbortController | null = null;
  let opening: Promise<Session> | null = null, reading: Promise<Status> | null = null;
  let latest: Status | null = null, tracking: Goal | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, poll: ReturnType<typeof setTimeout> | undefined;
  const connect = el("device-connect");
  const disconnect = el("device-disconnect");
  const refresh = el("device-refresh"), redraw = el("refresh-screen");
  const monitor = el("monitor");
  const log = el("events");
  const badge = el("device-connection");
  let probe: { controller: AbortController; task: Promise<void> } | null = null;
  let inspecting: Promise<void> | null = null;
  let picture: { slot: number; controller: AbortController; task: Promise<void> } | null = null;
  const access = el("cfg-access");
  const management = localManagement(refreshManagement);
  const editor = panelSettings(networkChanged => {
    stopTracking();
    if (!managementVisible()) management.clear();
    else if (el("cfg-lan-address").hidden && !el("cfg-lan-status").textContent) refreshManagement();
    if (networkChanged) {
      probe?.controller.abort();
      networkMessage();
    }
    loadPicture();
  }, preview, () => Boolean(session?.readImage), () => Boolean(session?.managementStatus));
  const choice = el("draft-choice");
  const settingsTab = el("settings-tab"), statusTab = el("status-tab");
  const reset = el("reset-settings"), factory = el("factory-reset");

  function showSettings(edit: boolean) {
    if (!edit) editor.cancelLookup();
    settingsTab.setAttribute("aria-pressed", String(edit));
    statusTab.setAttribute("aria-pressed", String(!edit));
    el("device-settings").hidden = !edit;
    el("device-status").hidden = edit;
    el("device-title").textContent = edit ? "Configure" : "Status";
    setMonitor(false);
    if (edit) {
      loadPicture();
      refreshManagement();
    } else management.clear();
  }

  function resolveDraft(current: Session, value: Config) {
    const resume = (keep: boolean) => {
      if (session !== current) return;
      choice.close();
      editor.lock(false);
      const patch = keep ? editor.mergePatch(value) : undefined;
      if (keep && !patch) {
        return release("Check the draft and reconnect.");
      }
      editor.load(value, { edits: patch });
      statusTab.disabled = false;
      loadPicture();
      refreshManagement();
      disconnect.focus();
    };
    el("draft-load").onclick = () => resume(false);
    el("draft-keep").onclick = () => resume(true);
    el("draft-cancel").onclick = choice.oncancel = () => release();
    statusTab.disabled = true;
    choice.showModal();
  }

  function notice(message: string, success = false) {
    el("device-notice").classList.toggle("success", success);
    el("device-notice").textContent = message;
    el("device-notice").hidden = !message;
  }

  if (defaults) editor.load(defaults);
  el("cfg-reset").onclick = () => {
    if (attempt || !defaults || !editor.discard()) return;
    preview?.reset?.();
    editor.load(defaults);
    editor.message("Default settings restored.");
  };
  showSettings(true);
  window.addEventListener("beforeunload", event => {
    if (editor.losesWork()) event.preventDefault();
  });
  if (!window.isSecureContext || !navigator.serial?.requestPort) {
    connect.hidden = true;
    if (!window.isSecureContext) {
      el("phone-help").textContent = "To connect over USB, open this page over HTTPS in a browser that supports serial ports, such as Chrome.";
    }
    badge.textContent = "USB not available";
    el("phone-help").hidden = false;
    return;
  }

  connect.disabled = false;
  access.ontoggle = () => access.open ? refreshManagement() : management.clear();

  function event(message: string) {
    if (!monitoring) return;
    const time = new Date().toTimeString().slice(0, 8);
    const line = document.createElement("div");
    line.textContent = time + "  " + message;
    log.append(line);
    if (log.childElementCount > 80) log.firstElementChild!.remove();
    log.scrollTop = log.scrollHeight;
  }

  function setMonitor(enabled: boolean) {
    clearTimeout(timer);
    monitoring = enabled;
    monitor.textContent = enabled ? "Stop monitor" : "Start monitor";
    monitor.setAttribute("aria-pressed", String(enabled));
    refresh.disabled = enabled;
    log.hidden = !enabled;
    log.replaceChildren();
    if (enabled) {
      event("Following device events");
      read();
    }
  }

  function stopTracking() {
    clearTimeout(poll);
    tracking = null;
  }

  // The monitor and save progress may need the same status. Keep one USB
  // transaction in flight and let user-initiated commands take priority.
  // A command given as "first" shares that turn, and the status shows its effect.
  function readStatus(current: Session, first?: () => Promise<void>) {
    if (!reading) {
      reading = (first ? first().then(() => current.status()) : current.status()).then(status => {
        if (session === current) {
          latest = status;
          render(status);
          el("reset-options").hidden = !current.resetSettings || status.config_issue !== "corrupt" || !status.reset_id;
          el("factory-options").hidden = !current.factoryReset || Boolean(status.config_issue || current.readOnlyReason);
        }
        return status;
      }).finally(() => {
        if (session !== current) return;
        reading = null;
        loadPicture();
      });
    }
    return reading;
  }

  function track(current: Session, active: Config) {
    const { mode, rotation } = active.settings.schedule;
    const target: Goal = tracking = {
      revision: active.revision, panel: mode === "manual" ? active.panel : null,
      rotation: mode === "rotation" ? rotation : null, images: active.images,
    };
    editor.message("Saved. Waiting for the panel...");
    const until = Date.now() + 60000;
    async function check() {
      if (target !== tracking) return;
      try {
        const status = await readStatus(current);
        if (target !== tracking) return;
        const progress = applyProgress(target, status);
        if (progress.pending && Date.now() >= until) {
          editor.message("Saved. Check Status for the display update.", true);
          stopTracking();
          loadPicture();
          return;
        }
        editor.message(progress.message, progress.warning);
        if (progress.pending) poll = setTimeout(check, 700);
        else {
          stopTracking();
          loadPicture();
          refreshManagement();
        }
      } catch (error) {
        if (session === current) await release("Saved. " + reason(error));
      }
    }
    check();
  }

  async function release(message = "", leaving = false) {
    // Page navigation may interrupt an explicit Disconnect mid-network-check.
    if (leaving) (attempt ?? disconnecting)?.abort();
    if (!attempt) return;
    disconnecting = attempt;
    attempt = null;
    if (saving) message = "Save not confirmed. Reconnect to check the saved settings.";
    if (resetting) message = "Reset not confirmed. Reconnect to check the saved settings.";
    saving = resetting = false;
    reset.disabled = factory.disabled = false;
    stopTracking();
    const pending = probe;
    probe = null;
    pending?.controller.abort();
    picture?.controller.abort();
    picture = null;
    networkMessage();
    management.clear();
    latest = reading = inspecting = null;
    el("copy-report").value = el("copy-status").textContent = "";
    el("copy-report").hidden = true;
    el("diagnostics").open = el("factory-options").open = false;
    if (choice.open) choice.close();
    choice.oncancel = el("draft-keep").onclick = el("draft-load").onclick = el("draft-cancel").onclick = null;
    editor.detach();

    setMonitor(false);
    disconnect.disabled = refresh.disabled = monitor.disabled = true;
    badge.textContent = "Disconnecting";
    const previous = session, connecting = opening;
    session = opening = null;
    // A page entering the back/forward cache can suspend network polling.
    // Close immediately there. A normal Disconnect waits for radio cleanup.
    if (pending && !leaving) await pending.task.catch(() => {});
    try {
      if (previous) await previous.close();
      else if (connecting) await (await connecting.catch(() => null))?.close();
    } catch { message = "USB did not close cleanly. Reconnect the cable and reload the page."; }
    disconnecting = null;
    lockNavigation(false);
    badge.classList.remove("linked");
    badge.textContent = "Not connected";
    el("device-tabs").hidden = disconnect.hidden = true;
    connect.hidden = false;
    showSettings(true);

    notice(message);
    connect.disabled = false;
    connect.focus();
  }

  async function read() {
    const current = session;
    if (!current || resetting) return;
    reset.disabled = factory.disabled = refresh.disabled = monitor.disabled = settingsTab.disabled = true;
    try {
      await (inspecting || picture?.task);
      if (current !== session) return;
      await readStatus(current);
      if (session !== current) return;
      if (monitoring) timer = setTimeout(read, 3000);
      refresh.disabled = monitoring;
      reset.disabled = factory.disabled = monitor.disabled = settingsTab.disabled = false;
    } catch (error) {
      if (session === current) await release(reason(error));
    }
  }

  async function readConfig(current: Session) {
    const snapshot = await current.config!();
    if (!snapshot && session === current) {
      stopTracking();
      if (editor.snapshot?.revision) editor.invalidate();
      el("device-tabs").hidden = el("factory-options").hidden = redraw.hidden = true;
      showSettings(false);
      notice(current.readOnlyReason!);
    }
    return snapshot;
  }

  async function conflict(current: Session) {
    management.clear();
    try {
      const actual = await readConfig(current);
      if (session !== current || !actual) return;
      const message = describeChanges(editor.snapshot, actual) + " Choose Revert to reload.";
      editor.invalidate();
      editor.message(message, true);
      if (!el("device-status").hidden) notice(message);
    } catch (error) {
      // Release may wait for a network check that waits for the caller.
      if (session === current) void release(reason(error));
    }
  }

  function managementVisible() {
    return session?.managementStatus && access.open && !el("device-settings").hidden && !el("cfg-lan-tools").hidden &&
      editor.snapshot?.settings.lanSetup;
  }

  // USB operations wait for an in-flight address lookup, but edits can continue.
  function refreshManagement(): Promise<void> | undefined {
    if (!managementVisible() || statusTab.disabled || reading || tracking) return;
    if (inspecting) return inspecting;
    if (picture) return picture.task.then(refreshManagement);
    const current = session!;
    inspecting = current.managementStatus!().then(status => {
      if (session === current && !statusTab.disabled && managementVisible()) management.update(status);
    }).catch(error => {
      if (session !== current) return;
      management.clear();
      if (error instanceof SettingsError) management.message(reason(error), true);
      // A network check may already be awaiting this read. Release waits
      // for that check to stop, so complete the read independently.
      else void release(reason(error));
    }).finally(() => {
      if (session !== current) return;
      inspecting = null;
      loadPicture();
    });
    return inspecting;
  }

  // Read the picture of the chosen slot in the background. Only the latest choice
  // matters. USB commands wait for the download, and it waits for them.
  function loadPicture() {
    const slot = editor.missingPixels;
    if (picture) {
      if (picture.slot !== slot && !statusTab.disabled) picture.controller.abort();
      return;
    }
    if (!slot || !session?.readImage || statusTab.disabled || el("device-settings").hidden ||
        reading || inspecting || tracking) return;
    const current = session, controller = new AbortController();
    const task = current.readImage!(editor.snapshot.revision!, slot, controller.signal).then(({ bytes }) => {
      if (session === current) editor.showImage(slot, bytes);
    }).catch(async error => {
      if (session !== current || controller.signal.aborted && error === controller.signal.reason) return;
      if (code(error) === "stale_revision") await conflict(current);
      else if (error instanceof SettingsError) editor.imageFailed(slot, reason(error));
      else void release(reason(error));
    }).finally(() => {
      if (session !== current) return;
      picture = null;
      loadPicture();
    });
    picture = { slot, controller, task };
  }

  async function runCheck(scan: boolean) {
    const current = session;
    if (!current?.networkTest || statusTab.disabled) return;
    const draft = scan ? null : editor.networkDraft();
    if (!scan && !draft) return;
    stopTracking();
    management.clear();
    statusTab.disabled = true;
    editor.checking(true);
    const controller = new AbortController();
    const task = Promise.resolve(reading || inspecting || picture?.task).then(() => {
      if (current === session && !controller.signal.aborted) return checkNetwork(current, draft, controller.signal);
    });
    probe = { controller, task };
    try {
      await task;
    } catch (error) {
      if (current !== session) return;
      if (code(error) === "stale_revision") {
        networkMessage();
        await conflict(current);
      } else if (error instanceof SettingsError) networkMessage(reason(error), true);
      else await release(reason(error));
    } finally {
      if (current === session) {
        probe = null;
        statusTab.disabled = false;
        editor.checking(false);
        loadPicture();
        refreshManagement();
      }
    }
  }

  el("cfg-scan").onclick = () => runCheck(true);
  el("cfg-test").onclick = () => runCheck(false);
  el("cfg-cancel").onclick = () => {
    if (!probe) return;
    probe.controller.abort();
    networkMessage("Cancelled. No settings changed.");
  };

  async function configure(op: string) {
    const current = session;
    if (!current?.config || statusTab.disabled) return;
    const reload = op === "config";
    const deleting = op === "clearImage";
    const draft: Partial<Draft> & { slot?: number } | null | undefined = reload ? null : deleting ? editor.deletion() : editor.draft();
    if (reload && !editor.discard()) return;
    if (!reload && !draft) return;

    if (op === "save" && draft?.image && editor.snapshot.images[draft.patch!.imageSlot! - 1] !== "empty" &&
        !confirm("Replace the image in slot " + draft.patch!.imageSlot + "? This cannot be undone.")) return;
    notice("");
    stopTracking();
    management.clear();
    let saved: { revision: number } | undefined;
    saving = op === "save" || deleting;
    statusTab.disabled = disconnect.disabled = true;
    editor.lock(true);
    try {
      await (reading || inspecting || picture?.task);
      if (session !== current) return;

      if (saving && draft) {
        editor.message(deleting ? "Deleting image..." : "Saving...");
        try {
          if (deleting) {
            saved = await current.clearImage!(draft.revision!, draft.slot!);
          } else if (draft.image) {
            saved = await current.saveImage!(draft.revision!, draft.patch!, draft.image, fraction => {
              if (session === current) editor.message(fraction === 1 ? "Saving..." :
                "Sending over USB " + Math.floor(fraction * 100) + "%");
            });
          } else {
            saved = await current.save!(draft.revision!, draft.patch!);
          }
        } catch (error) {
          if (code(error) !== "unconfirmed") throw error;
        }
        // An ACK can be lost after NVS has committed. Never repeat the save.
        if (session !== current) return;
        saving = !saved;
      }
      editor.message(saved ? "Saved. Reading settings..." : "Reading settings...");
      const active = await readConfig(current);
      if (session !== current || !active) return;
      if (saving && !saved && active.revision === draft?.revision) {
        editor.message("Settings unchanged. Check the draft and try again.", true);
        return;
      }
      const summary = describeChanges(editor.snapshot, active);
      networkMessage();
      const confirmed = saved?.revision === active.revision;
      const unchanged = reload && active.revision === editor.snapshot.revision;
      editor.load(active, {
        keepPanel: deleting && confirmed,
        keepPixels: unchanged || confirmed,
        upload: confirmed && draft?.image ? draft as Draft : null,
      });
      if (saved && saved.revision !== active.revision) {
        editor.message("Settings changed again after saving. " + summary, true);
        return;
      }
      if (reload) {
        editor.message("Device settings loaded.");
        return;
      }

      if (!saved) editor.message("Save not confirmed. " + summary + " Review the latest settings.", true);
      else if (deleting) editor.message("Saved image deleted.");
      else track(current, active);
    } catch (error) {
      if (session !== current) return;
      if (code(error) === "stale_revision") {
        saving = false;
        await conflict(current);
      } else if (error instanceof SettingsError) {
        if (saved ||
            saving && !["busy", "invalid_config", "invalid_chunk", "stale_frame"].includes(code(error))) editor.invalidate();
        editor.message((saved ? "Saved. " : "") + reason(error), true);
      } else {
        await release((saved ? "Saved. " : "") + reason(error));
      }
    } finally {
      if (session === current) {
        saving = false;
        editor.lock(false);
        statusTab.disabled = disconnect.disabled = false;
        loadPicture();
        refreshManagement();
      }
    }
  }

  connect.onclick = async () => {
    if (attempt || connect.disabled) return;
    const current = new AbortController();
    attempt = current;
    connect.disabled = true;
    editor.lock(true);
    lockNavigation(true);
    notice("");
    badge.textContent = "Choose a USB port";
    let port: SerialPort | undefined;
    try {
      port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a, usbProductId: 0x1001 }] });
      if (attempt !== current) return;
      badge.textContent = "Identifying InkPanel";
      opening = openRuntime(port, {
        signal: current.signal,
        onEvent: name => { if (attempt === current) event(label(name)); },
        onDisconnect: message => { if (attempt === current) release(message); },
      });
      const opened = await opening;
      if (attempt !== current) return;
      opening = null;
      session = opened;
      el("cfg-scan").hidden = el("cfg-network-tools").hidden = !session.networkTest;
      const first = await readStatus(session);
      if (attempt !== current) return;
      let value: Config | null = null;
      if (session.config) {
        badge.textContent = "Reading settings";
        value = await readConfig(session);
        if (attempt !== current) return;
      } else if (!first.config_issue) {
        notice("Settings are unavailable. Check Status before trying again.");
      }

      const { info, version } = session;
      el("device-version").textContent = "v" + info.firmware;
      el("device-details").textContent = info.board + " / " + info.width + "x" + info.height + " / Protocol v" + version;
      connect.hidden = true;
      el("device-tabs").hidden = !value;
      disconnect.hidden = false;
      showSettings(Boolean(value));
      badge.classList.add("linked");
      badge.textContent = "Connected";
      statusTab.disabled = settingsTab.disabled = disconnect.disabled = refresh.disabled = monitor.disabled = redraw.disabled = false;
      redraw.hidden = !session.refreshScreen || Boolean(session.readOnlyReason);
      if (value && editor.hasEdits()) {
        resolveDraft(opened, value);
      } else {
        if (value) {
          editor.load(value);
          loadPicture();
          refreshManagement();
        }
        disconnect.focus();
      }
    } catch (error) {
      if (attempt !== current) return;
      await release(usbError(error, Boolean(port)));
    }
  };
  refresh.onclick = read;
  el("copy-diagnostics").onclick = async () => {
    if (!latest) return;
    const current = session;
    const report = diagnostics(latest);
    const box = el("copy-report");
    box.hidden = true;
    try {
      await navigator.clipboard.writeText(report);
      if (current === session) el("copy-status").textContent = "Copied";
    } catch {
      if (current !== session) return;
      box.value = report;
      box.hidden = false;
      box.select();
      el("copy-status").textContent = "Copy the selected text.";
    }
  };
  function lockReset(active: boolean) {
    reset.disabled = factory.disabled = refresh.disabled = monitor.disabled = disconnect.disabled = settingsTab.disabled = redraw.disabled = active;
  }

  redraw.onclick = async () => {
    const current = session;
    if (!current?.refreshScreen || redraw.disabled || resetting) return;
    redraw.disabled = true;
    notice("");
    let refused = "";
    try {
      await (inspecting || picture?.task);
      while (session === current && reading) await reading;
      if (session !== current) return;
      await readStatus(current, () => current.refreshScreen!().then(() => {}, error => {
        if (!(error instanceof SettingsError)) throw error;
        // One second only means that InkPanel is occupied. Longer waits protect the display.
        refused = error.code === "busy" && error.retry > 1000 ?
          "The screen was refreshed recently. Try again in " + elapsed(Math.ceil(error.retry / 1000), true) + "." : reason(error);
      }));
      if (session === current) notice(refused || "Refresh requested. The screen can take up to three minutes.", !refused);
    } catch (error) {
      if (session === current) await release(reason(error));
    } finally {
      if (session === current) redraw.disabled = resetting;
    }
  };

  factory.onclick = async () => {
    const current = session;
    if (!current?.prepareReset || !editor.snapshot || factory.disabled || reading || resetting) return;
    stopTracking();
    setMonitor(false);
    lockReset(true);
    notice("");
    try {
      const revision = editor.snapshot.revision!;
      const start = Date.now();
      const token = await current.prepareReset(revision);
      if (session !== current || !confirm("Permanently erase Wi-Fi, preferences and all saved photos? This also resets the hotspot password and discards unsaved edits.")) return;
      if (Date.now() - start >= token.expires_ms) throw new SettingsError("confirmation_expired");
      resetting = true;
      let ack: { revision: number } | undefined, warning: string | undefined;
      try {
        ack = await current.factoryReset!(revision, token.reset_id);
      } catch (error) {
        if (!["reset_incomplete", "unconfirmed"].includes(code(error))) throw error;
        warning = reason(error);
      }
      if (session !== current) return;
      const actual = await readConfig(current);
      if (session !== current || !actual) return;
      networkMessage();
      editor.load(actual);
      await readStatus(current);
      if (session !== current) return;
      el("factory-options").open = false;
      if (warning) notice(warning);
      else if (actual.revision !== ack?.revision || actual.settings.ssid || actual.images.some(state => state !== "empty")) {
        notice("Reset not verified. Check settings and saved photos.");
      } else notice("Factory reset complete. Open Settings to set up InkPanel.", true);
    } catch (error) {
      if (session !== current) return;
      if (code(error) === "stale_revision") await conflict(current);
      else if (error instanceof SettingsError) notice(reason(error));
      else await release(reason(error));
    } finally {
      if (session === current) {
        resetting = false;
        lockReset(false);
      }
    }
  };

  reset.onclick = async () => {
    const current = session;
    const id = latest?.reset_id;
    if (!current?.resetSettings || !id || resetting || reading) return;
    if (!confirm("Reset Wi-Fi, the hotspot password and all preferences? Upload photos again after the reset.")) return;
    setMonitor(false);
    resetting = true;
    lockReset(true);
    notice("");
    try {
      try {
        await current.resetSettings(id);
      } catch (error) {
        if (code(error) !== "unconfirmed") throw error;
      }
      if (session !== current) return;
      const status = await readStatus(current);
      if (session === current && status.config_issue !== "restart") {
        notice("Reset not confirmed. Restart InkPanel and check Status.");
      }
    } catch (error) {
      if (session !== current) return;
      if (error instanceof SettingsError) notice(reason(error));
      else await release(reason(error));
    } finally {
      if (session === current) {
        resetting = false;
        lockReset(false);
      }
    }
  };
  monitor.onclick = () => setMonitor(!monitoring);
  el("cfg-reload").onclick = () => configure("config");
  el("cfg-imageRead").onclick = () => {
    editor.retryImage();
    loadPicture();
  };
  el("cfg-save").onclick = () => configure("save");
  el("cfg-imageDelete").onclick = () => configure("clearImage");
  settingsTab.onclick = () => showSettings(true);
  statusTab.onclick = () => {
    if (el("device-status").hidden) {
      showSettings(false);
      read();
    }
  };
  disconnect.onclick = () => release();
  window.addEventListener("pagehide", () => release("", true));
}
