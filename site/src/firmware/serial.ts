import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ESPLoader, Transport } from "esptool-js";
import { IMAGES, inspectDevice, type Firmware, type ImageName, type Mode, type Read } from "./package.ts";

type Report = (fraction: number, label: string) => void;

/** An open board. Everything goes through the same connection until close. */
export interface Session {
  read: Read;
  write(firmware: Pick<Firmware, "images">, mode: Mode, report?: Report): Promise<void>;
  close(): Promise<void>;
}

// In esptool-js 0.7.1 a rejected stream write can leave the writer locked
// and block disconnect(). Always release it, even when the USB cable is pulled.
class UsbTransport extends Transport {
  async write(packet: Uint8Array) {
    const writer = this.device.writable?.getWriter();
    if (!writer) throw new Error("USB disconnected. Reconnect the board and try again.");
    try {
      await writer.write(this.slipWriter(packet));
    } finally {
      writer.releaseLock();
    }
  }
}

// MD5 here is the ESP flasher stub's transfer checksum. The package itself
// has already been checked against SHA-256 in loadFirmware().
const checksum = (data: Uint8Array) => bytesToHex(md5(data));

async function flash(loader: ESPLoader, firmware: Pick<Firmware, "images">, mode: Mode, report: Report) {
  const names = mode === "install" ? Object.keys(IMAGES) as ImageName[] : ["app"] as const;
  const files = names.map(name => {
    const data = firmware.images[name];
    const { offset, limit } = IMAGES[name];
    if (!(data instanceof Uint8Array) || !data.length || data.length % 4 || data.length > limit) {
      throw new Error("Invalid size for " + IMAGES[name].file + ".");
    }
    return { data, address: offset };
  });
  const size = files.reduce((sum, file) => sum + file.data.length, 0);
  await loader.writeFlash({
    fileArray: files,
    flashMode: "keep",
    flashFreq: "keep",
    flashSize: "keep",
    eraseAll: false,
    // The stub receives the exact uncompressed length. Uncompressed mode
    // would pad a small partition table to a full 16 KiB transport block.
    compress: true,
    calculateMD5Hash: checksum,
    reportProgress(index, written, total) {
      const done = files.slice(0, index).reduce((sum, file) => sum + file.data.length, 0);
      const progress = (done + files[index].data.length * written / total) / size;
      const verb = written === total ? "Verifying " : "Writing ";
      report(0.97 * progress, verb + IMAGES[names[index]].file);
    },
  });
  report(1, "Firmware verified");
}

// The caller obtains the port during a user gesture. Hold the same port and
// loader from inspection through confirmation so a different board cannot
// silently replace the inspected device.
export async function connect(port: SerialPort, onStatus: (label: string) => void = () => {}): Promise<Session> {
  const transport = new UsbTransport(port);
  const loader = new ESPLoader({
    transport,
    baudrate: 115200,
    serialOptions: { bufferSize: 65536 },
    terminal: { clean() {}, write() {}, writeLine() {} },
  });
  loader.FLASH_READ_TIMEOUT = 5000;
  let closed = false;
  let writing = false;

  async function close() {
    if (closed) return;
    closed = true;
    if (!transport.baudrate) return; // The port never opened.
    try {
      try {
        // esptool-js 0.7.1 HardReset releases RTS but does not assert it.
        await transport.setDTR(false);
        await transport.setRTS(true);
        await loader.after("hard_reset", true);
      } finally {
        await transport.disconnect();
      }
    } catch (error) {
      throw new Error("Could not restart the board. Reconnect USB and press RESET.", { cause: error });
    }
  }

  async function fail(error: unknown): Promise<never> {
    await close().catch(() => {}); // Preserve the original error after unplugging.
    throw error;
  }

  async function read(offset: number, length: number) {
    if (closed) throw new Error("The USB connection is closed.");
    const region = Object.values(IMAGES).find(image => image.offset === offset);
    if (!region || !Number.isInteger(length) || length < 1 || length > region.limit) {
      throw new Error("Invalid device inspection range.");
    }
    try {
      const data = await loader.readFlash(offset, length);
      // READ_FLASH ends with a separate checksum frame. Version 0.7.1
      // leaves it pending after the last data ACK. Consume it before reuse.
      const digest = await transport.read(loader.FLASH_READ_TIMEOUT);
      if (data.length !== length || bytesToHex(digest) !== checksum(data)) {
        throw new Error("USB read verification failed. Reconnect the board and try again.");
      }
      return data as Uint8Array<ArrayBuffer>;
    } catch (error) {
      return fail(error);
    }
  }

  async function write(firmware: Pick<Firmware, "images">, mode: Mode, onProgress: Report = () => {}) {
    if (closed || writing) throw new Error("Reconnect the board before writing again.");
    writing = true;
    try {
      if (mode === "update") {
        onProgress(0, "Rechecking installed firmware");
        if (!(await inspectDevice(firmware, read)).canUpdate) {
          throw new Error("This is not the board that was checked. Nothing was written.");
        }
      } else if (mode !== "install") {
        throw new Error("Unknown USB operation.");
      }
      await flash(loader, firmware, mode, onProgress);
    } catch (error) {
      return fail(error);
    }
  }

  try {
    onStatus("Connecting to the bootloader");
    // Default reset selects the USB-Serial/JTAG sequence on the XIAO.
    await loader.detectChip("default_reset", 3);
    if (loader.chip.CHIP_NAME !== "ESP32-C6" || loader.chip.IMAGE_CHIP_ID !== 13) {
      throw new Error("Wrong chip. Connect a XIAO ESP32-C6.");
    }
    const { parsedFlags, flashCryptCnt } = await loader.getSecurityInfo();
    if (parsedFlags.SECURE_BOOT_EN || parsedFlags.SECURE_DOWNLOAD_ENABLE || flashCryptCnt !== 0) {
      throw new Error("This installer does not support boards with flash security enabled.");
    }
    onStatus("Checking flash capacity");
    await loader.runStub();
    if (!loader.IS_STUB) throw new Error("Could not start the ESP32-C6 USB flasher.");
    if (await loader.detectFlashSize() !== "4MB") {
      throw new Error("Could not confirm 4 MiB of flash. Check the selected board.");
    }
    return { read, write, close };
  } catch (error) {
    return fail(error);
  }
}
