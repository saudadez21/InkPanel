import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { ESPLoader, Transport } from "esptool-js";

const digest = data => createHash("md5").update(data).digest();

// Run real esptool-js chip detection, compressed writes, readFlash and MD5
// verification against an in-memory stub. No serial port or build is needed.
export function board(t, options = {}) {
  const memory = Buffer.alloc(0x400000, 0xff);
  const frames = [], writes = [], checks = [], signals = [];
  const port = {
    getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }),
    open: t.mock.fn(),
    close: t.mock.fn(),
    setSignals: async state => signals.push(state),
    writable: new WritableStream({
      write() {
        if (options.unplug) throw new Error("cable unplugged");
      },
    }),
  };
  t.mock.method(ESPLoader.prototype, "openAndSync", async function () {
    await this.transport.connect(this.romBaudrate);
  });
  t.mock.method(ESPLoader.prototype, "runStub", function () {
    this.IS_STUB = !options.noStub;
  });
  t.mock.method(ESPLoader.prototype, "readFlashId", () => options.id ?? 0x164046);
  t.mock.method(Transport.prototype, "read", () => frames.shift());
  let offset, size, blocks, chunks;
  t.mock.method(ESPLoader.prototype, "checkCommand", function (label, op, packet) {
    const data = Buffer.from(packet);
    assert.equal(frames.length, 0, "previous READ_FLASH checksum must be consumed");
    switch (op) {
      case this.ESP_GET_SECURITY_INFO: {
        const info = Buffer.alloc(20);
        info[0] = options.flags ?? 0;
        info[4] = options.crypt ?? 0;
        info[12] = options.chip ?? 13;
        return info;
      }
      case this.ESP_READ_FLASH: {
        const start = data.readUInt32LE(0);
        const bytes = memory.subarray(start, start + data.readUInt32LE(4));
        for (let i = 0; i < bytes.length; i += 4096) frames.push(bytes.subarray(i, i + 4096));
        frames.push(options.badRead ? Buffer.alloc(16) : digest(bytes));
        return 0;
      }
      case this.ESP_FLASH_DEFL_BEGIN:
        size = data.readUInt32LE(0);
        blocks = data.readUInt32LE(4);
        chunks = [];
        offset = data.readUInt32LE(12);
        memory.fill(0xff, offset, offset + Math.ceil(size / 4096) * 4096);
        writes.push([offset, size]);
        break;
      case this.ESP_FLASH_DEFL_DATA: {
        // A real application spans many packets in a single zlib stream.
        assert.equal(data.readUInt32LE(4), chunks.length);
        chunks.push(data.subarray(16, 16 + data.readUInt32LE(0)));
        if (chunks.length < blocks) break;
        const bytes = inflateSync(Buffer.concat(chunks));
        assert.equal(bytes.length, size);
        memory.set(bytes, offset);
        break;
      }
      case this.ESP_FLASH_DEFL_END:
        break;
      case this.ESP_SPI_FLASH_MD5: {
        const start = data.readUInt32LE(0), length = data.readUInt32LE(4);
        checks.push([start, length]);
        return options.badWrite ? Buffer.alloc(16) : digest(memory.subarray(start, start + length));
      }
      default:
        assert.fail("Unexpected command: " + label);
    }
    return 0;
  });
  return { memory, writes, checks, port, signals };
}
