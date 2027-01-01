// Puts a released USB package into public/firmware, where the Firmware page reads it.
//
//   npm run firmware -- path/to/InkPanel-v1.0.0-USB.zip
//
// Nothing is copied unless every file matches its checksum and the page's own checks.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { checkPackage } from "../../src/firmware/package.ts";

const SUMS = "SHA256SUMS.txt";
const NAMES = ["bootloader.bin", "partition-table.bin", "inkpanel.bin", "manifest.json", "licenses.txt", SUMS];

/** Read the files of a small ZIP. The package has no folders and no ZIP64 parts. */
export function unzip(zip) {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) throw Error("This is not a ZIP file.");
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const method = zip.readUInt16LE(at + 10), packed = zip.readUInt32LE(at + 20), size = zip.readUInt32LE(at + 24);
    const [name, extra, comment] = [28, 30, 32].map(offset => zip.readUInt16LE(at + offset));
    const local = zip.readUInt32LE(at + 42);
    const file = zip.toString("utf8", at + 46, at + 46 + name);
    if (files.has(file) || !NAMES.includes(file) || size > 4 << 20) throw Error("Unexpected file in the package: " + file);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + packed);
    files.set(file, method === 8 ? inflateRawSync(body, { maxOutputLength: size }) : Buffer.from(body));
    at += 46 + name + extra + comment;
  }
  return files;
}

/** Check a USB package. Returns its files and version. */
export async function verify(zip) {
  const files = unzip(zip);
  const missing = NAMES.filter(name => !files.has(name));
  if (missing.length) throw Error("Missing from the package: " + missing.join(", "));
  const sums = new Map(files.get(SUMS).toString().trim().split("\n").map(line => line.trim().split(/\s+/).reverse()));
  for (const name of NAMES) {
    if (name === SUMS) continue;
    if (sums.get(name) !== createHash("sha256").update(files.get(name)).digest("hex")) throw Error("Wrong checksum: " + name);
  }
  const { manifest } = await checkPackage(async name => new Uint8Array(files.get(name)));
  return { files, version: manifest.version };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [path] = process.argv.slice(2);
  if (!path) throw Error("Give the path of an InkPanel USB ZIP.");
  const zip = await readFile(path);
  const { files, version } = await verify(zip);
  const target = new URL("../../public/firmware/", import.meta.url);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const [name, data] of files) await writeFile(new URL(name, target), data);
  await writeFile(new URL("InkPanel-USB.zip", target), zip);
  console.log(`InkPanel ${version} is ready in public/firmware.`);
}
