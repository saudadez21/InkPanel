import { keepPage } from "../usb/navigation.ts";

const $ = (id: string) => document.getElementById(id)!;

async function start() {
  // Browsers without Web Serial never download the USB code.
  if (!window.isSecureContext || !navigator.serial || !window.crypto?.subtle) {
    $("status").textContent = "USB not available";
    $("text").textContent = `To install over USB, open this page${window.isSecureContext ? "" : " over HTTPS"} on a computer in a browser that supports serial ports, such as Chrome. ` +
      "You can also download the files and install from the command line.";
    $("facts").hidden = $("connect").hidden = $("hint").hidden = true;
    return;
  }
  try {
    const { startInstaller } = await import("./installer.ts");
    await startInstaller(keepPage);
  } catch {
    $("text").textContent = "The page did not load completely. Check your connection and reload it.";
  }
}
start();
