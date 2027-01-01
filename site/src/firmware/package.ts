export type ImageName = "bootloader" | "partition-table" | "app";
type Bytes = Uint8Array<ArrayBuffer>;
export type Images = Record<ImageName, Bytes>;
export type Mode = "install" | "update";

export interface Manifest {
  version: string;
  images: Record<ImageName, {file: string, offset: number, size: number, sha256: string}>;
  install: {write: ImageName[]};
  update: {require_match: ImageName[], write: ImageName[]};
}

export interface Firmware {
  manifest: Manifest;
  images: Images;
}

/** What is on the connected board. */
export interface Installed {
  /** "blank" has no partition table and no firmware where they belong. Other data may still be there. */
  layout: "blank" | "factory" | "incompatible";
  bootMatches: boolean;
  canUpdate: boolean;
  version: string | null;
}

export type Read = (offset: number, length: number) => Promise<Bytes>;

// Keep the browser's write limits independent of the downloaded manifest.
// Sector-aligned limits leave NVS/PHY at 0x9000 and userdata at 0x380000 untouched.
export const IMAGES: Readonly<Record<ImageName, Readonly<{file: string, offset: number, limit: number}>>> = Object.freeze({
  bootloader: Object.freeze({ file: "bootloader.bin", offset: 0, limit: 0x8000 }),
  "partition-table": Object.freeze({ file: "partition-table.bin", offset: 0x8000, limit: 0x1000 }),
  app: Object.freeze({ file: "inkpanel.bin", offset: 0x10000, limit: 0x370000 }),
});

// SHA-256 of the current IDF table and checksum record padded to one erased sector.
const FACTORY = "2370384e8dd40c8cf3e23248596bb98c63af2cdd8395006d8ad48ed82a571319";
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;

/** Below zero if version a is older than b, above zero if it is newer. Follows semver.org, section 11. */
export function compareVersions(a: string, b: string) {
  const split = (version: string) => {
    const [, core, pre] = /^([^-]*)-?(.*)$/.exec(version)!;
    return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const x = split(a), y = split(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  // A release is newer than its previews.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]], [m, n] = [p, q].map(part => /^\d+$/.test(part));
    if (p === q) continue;
    if (m && n && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    if (!m) return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

async function digest(bytes: Bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function equal(a: ArrayLike<unknown>, b: ArrayLike<unknown>) {
  return a.length === b.length && Array.prototype.every.call(a, (value, i) => value === b[i]);
}

function keys(object: unknown, names: string[]) {
  return object && typeof object === "object" && Object.keys(object).length === names.length &&
    names.every(name => Object.hasOwn(object, name));
}

// The file is checked before it is trusted, so its type is not known yet.
function checkManifest(m: any): asserts m is Manifest {
  const names = Object.keys(IMAGES);
  if (!keys(m, ["schema", "board", "chip", "flash_bytes", "layout", "version", "images", "install", "update"]) ||
      m.schema !== 1 || m.board !== "seeed-xiao-esp32c6" || m.chip !== "esp32c6" ||
      m.flash_bytes !== 0x400000 || m.layout !== "inkpanel-4m-factory-512k" ||
      typeof m.version !== "string" || m.version.length > 31 || !VERSION.test(m.version)) {
    throw new Error("This firmware package does not match the 4 MiB InkPanel.");
  }
  if (!keys(m.images, names) || !keys(m.install, ["write"]) ||
      !keys(m.update, ["require_match", "write"]) ||
      !Array.isArray(m.install.write) || !equal(m.install.write, names) ||
      !Array.isArray(m.update.write) || !equal(m.update.write, ["app"]) ||
      !Array.isArray(m.update.require_match) || !equal(m.update.require_match, ["bootloader", "partition-table"])) {
    throw new Error("The USB write plan is invalid.");
  }
  for (const [name, expected] of Object.entries(IMAGES)) {
    const image = m.images[name];
    if (!keys(image, ["file", "offset", "size", "sha256"]) ||
        image.file !== expected.file || image.offset !== expected.offset ||
        !Number.isInteger(image.size) || image.size < 1 || image.size > expected.limit ||
        typeof image.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(image.sha256)) {
      throw new Error("Invalid firmware entry for " + expected.file + ".");
    }
  }
}

function validHeader(bytes: Bytes) {
  // IDF image header: magic, segment count, DIO, 4 MiB / 80 MHz, C6 chip ID, hash.
  return bytes[0] === 0xe9 && bytes[1] >= 1 && bytes[1] <= 16 &&
    bytes[2] === 2 && bytes[3] === 0x20 && bytes[12] === 13 && bytes[13] === 0 && bytes[23] === 1;
}

function word(bytes: Bytes, offset: number) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function appVersion(bytes: Bytes) {
  // esp_app_desc_t starts after the 24-byte header and the first segment header.
  if (!validHeader(bytes) || word(bytes, 28) < 256 || word(bytes, 28) > IMAGES.app.limit - 32 ||
      word(bytes, 28) % 4 || word(bytes, 32) !== 0xabcd5432) return null;
  const field = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 32)).replace(/\0+$/, "");
  const version = field(48);
  return field(80) === "inkpanel" && version.length <= 31 && VERSION.test(version) ? version : null;
}

async function checkExecutable(bytes: Bytes, name: ImageName) {
  const error = new Error("Invalid ESP32-C6 image in " + IMAGES[name].file + ".");
  if (bytes.length < 64 || !validHeader(bytes) || word(bytes, 28) < (name === "app" ? 256 : 80)) {
    throw error;
  }
  let cursor = 24;
  let checksum = 0xef;
  for (let i = 0; i < bytes[1]; i++) {
    if (cursor + 8 > bytes.length - 32) throw error;
    const size = word(bytes, cursor + 4);
    cursor += 8;
    const end = cursor + size;
    if (size % 4 || end >= bytes.length - 32) throw error;
    while (cursor < end) checksum ^= bytes[cursor++];
  }
  // The checksum is followed by an embedded SHA-256 covering the entire image.
  if ((cursor | 15) !== bytes.length - 33 || checksum !== bytes.at(-33) ||
      !equal(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.subarray(0, -32))), bytes.subarray(-32))) {
    throw error;
  }
}

async function download(base: URL, name: string): Promise<Bytes> {
  const response = await fetch(new URL(name, base), {
    cache: "no-store", mode: "same-origin", credentials: "omit", redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Could not download " + name + ". Try again.");
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadFirmware(base = new URL("./firmware/", document.baseURI)): Promise<Firmware> {
  return checkPackage(name => download(base, name));
}

/** Read the files of a USB package and check that they are whole and belong together. */
export async function checkPackage(get: (name: string) => Promise<Bytes>): Promise<Firmware> {
  const manifest: unknown = JSON.parse(new TextDecoder().decode(await get("manifest.json")));
  checkManifest(manifest);
  const images = {} as Images;
  await Promise.all((Object.keys(IMAGES) as ImageName[]).map(async name => {
    const { file } = IMAGES[name];
    const bytes = await get(file);
    const expected = manifest.images[name];
    if (bytes.length !== expected.size || await digest(bytes) !== expected.sha256) {
      throw new Error("Checksum or size mismatch for " + file + ". Reload the firmware.");
    }
    if (name === "partition-table") {
      const sector = new Uint8Array(4096).fill(0xff);
      sector.set(bytes);
      if (![3072, 4096].includes(bytes.length) || await digest(sector) !== FACTORY) {
        throw new Error("The firmware package contains an incompatible partition table.");
      }
    } else {
      await checkExecutable(bytes, name);
    }
    images[name] = bytes;
  }));
  if (appVersion(images.app) !== manifest.version || images.bootloader[32] !== 0x50 ||
      !equal(images.bootloader.subarray(40, 72), images.app.subarray(144, 176))) {
    throw new Error("The firmware files and version do not belong to the same InkPanel build.");
  }
  return { manifest, images };
}

export async function inspectDevice({ images }: Pick<Firmware, "images">, read: Read): Promise<Installed> {
  async function readExact(offset: number, length: number) {
    const bytes = await read(offset, length);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
      throw new Error("Incomplete USB read. Reconnect the board and try again.");
    }
    return bytes;
  }

  const table = await readExact(0x8000, 4096);
  const result: Installed = { layout: "incompatible", bootMatches: false, canUpdate: false, version: null };
  if (table.every(byte => byte === 0xff)) {
    // A missing table alone does not make a partially written board blank. This only
    // samples the board, so it never proves that the rest of the flash is empty.
    const boot = await readExact(0, 288);
    const app = await readExact(0x10000, 288);
    if (boot.every(byte => byte === 0xff) && app.every(byte => byte === 0xff)) result.layout = "blank";
    return result;
  }
  if (await digest(table) !== FACTORY) return result;

  // Only inspect the installed app descriptor. An update replaces the whole app.
  const bootMatches = equal(await readExact(0, images.bootloader.length), images.bootloader);
  const version = appVersion(await readExact(0x10000, 288));
  return { layout: "factory", bootMatches, canUpdate: bootMatches && version !== null, version };
}
