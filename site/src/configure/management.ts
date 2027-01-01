import qrcode from "qrcode-generator";
import { el } from "../dom.ts";
import type { Management } from "./runtime.ts";

const field = (name: string) => el("cfg-lan-" + name);

function drawQR(url: string) {
  const canvas = field("qr");
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  const size = 5;
  canvas.width = canvas.height = size * (count + 8);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "black";
  for (let y = 0; y < count; y++) {
    for (let x = 0; x < count; x++) {
      if (qr.isDark(y, x)) ctx.fillRect(size * (x + 4), size * (y + 4), size, size);
    }
  }
}

export function localManagement(refresh: () => void) {
  let retry: ReturnType<typeof setTimeout> | undefined, checks = 0;
  field("refresh").onclick = refresh;

  function message(text: string, warning = false) {
    field("status").textContent = text;
    field("status").classList.toggle("warning", warning);
  }

  function clearAddress() {
    field("address").hidden = true;
    field("qr").width = 0;
    for (const key of ["link", "ip"]) {
      field(key).removeAttribute("href");
      field(key).textContent = "";
    }
  }

  function clear() {
    clearTimeout(retry);
    checks = 0;
    clearAddress();
    message("");
  }

  function update(status: Management) {
    clearTimeout(retry);
    clearAddress();
    if (status.active) {
      checks = 0;
      message("");
      const ip = "http://" + status.ip + "/";
      const address = status.mdns ? "http://" + status.hostname + "/" : ip;
      field("link").href = field("link").textContent = address;
      field("ip").hidden = !status.mdns;
      if (status.mdns) field("ip").href = field("ip").textContent = ip;
      drawQR(address);
      field("address").hidden = false;
    } else if (!status.enabled) {
      checks = 0;
      message("Local management is off. Choose Revert to reload.");
    } else if (checks < 10) {
      checks++;
      message("Waiting for Wi-Fi...");
      retry = setTimeout(refresh, 2000);
    } else {
      message("Offline. Refresh after Wi-Fi connects.");
    }
  }

  return { clear, message, update };
}
