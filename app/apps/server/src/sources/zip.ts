import { inflateRawSync } from "node:zlib";

/**
 * A minimal, read-only ZIP reader for uploaded exports. Dependency-free and
 * deliberately strict: it reads the central directory, supports only the two
 * methods real exports use (0 stored, 8 deflate), refuses encrypted entries and
 * ZIP64, and enforces caps on the entry count and the TOTAL inflated size (each
 * inflate is bounded by `maxOutputLength`, so a zip bomb stops at the cap
 * instead of exhausting memory). Nothing is ever written to disk: entries are
 * returned as buffers keyed by their (normalised) name.
 */

export class ZipError extends Error {}

export interface ZipLimits {
  maxEntries: number;
  maxTotalBytes: number;
  /** Largest single inflated entry; defaults to maxTotalBytes. */
  maxEntryBytes?: number;
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const EOCD = 0x06054b50;
const CEN = 0x02014b50;
const LOC = 0x04034b50;

/**
 * Read every entry whose name passes `want` (directories are skipped).
 * Throws ZipError on a malformed or over-limit archive.
 */
export function readZip(buf: Buffer, want: (name: string) => boolean, limits: ZipLimits): ZipEntry[] {
  if (buf.length < 22) throw new ZipError("Not a zip archive");
  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("Not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError("ZIP64 archives are not supported");
  if (count > limits.maxEntries) throw new ZipError(`The archive has more than ${limits.maxEntries} entries`);
  if (cdOffset + cdSize > buf.length) throw new ZipError("Corrupt zip central directory");
  const maxEntry = Math.min(limits.maxEntryBytes ?? limits.maxTotalBytes, limits.maxTotalBytes);

  // Pass 1: the central directory, wanted entries only.
  const wanted: Array<{ name: string; method: number; compSize: number; size: number; start: number; localOffset: number }> = [];
  let p = cdOffset;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) throw new ZipError("Corrupt zip central directory");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen);
    const name = (flags & 0x800 ? rawName.toString("utf8") : rawName.toString("latin1"))
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || !want(name)) continue;
    if (flags & 0x1) throw new ZipError("Encrypted zip entries are not supported");
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError("ZIP64 archives are not supported");
    }
    if (size > maxEntry) throw new ZipError("An entry is larger than the per-file limit");
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOC) {
      throw new ZipError("Corrupt zip entry");
    }
    const lName = buf.readUInt16LE(localOffset + 26);
    const lExtra = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lName + lExtra;
    if (start + compSize > buf.length || start + compSize > cdOffset) throw new ZipError("Corrupt zip entry");
    wanted.push({ name, method, compSize, size, start, localOffset });
  }
  // Entries may not share or overlap their bytes: several directory entries
  // pointing at one deflate stream is the classic way to multiply a bomb.
  const byOffset = wanted.slice().sort((a, b) => a.localOffset - b.localOffset);
  for (let k = 1; k < byOffset.length; k++) {
    if (byOffset[k].localOffset < byOffset[k - 1].start + byOffset[k - 1].compSize) {
      throw new ZipError("Overlapping zip entries");
    }
  }

  // Pass 2: inflate, each bounded by what is left of the total.
  const out: ZipEntry[] = [];
  let total = 0;
  for (const w of wanted) {
    const raw = buf.subarray(w.start, w.start + w.compSize);
    const remaining = limits.maxTotalBytes - total;
    if (w.size > remaining) throw new ZipError("The archive expands past the size limit");
    let data: Buffer;
    if (w.method === 0) data = Buffer.from(raw);
    else if (w.method === 8) {
      try {
        // +1 so an entry that lies about its size trips the check below.
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(remaining, w.size + 1)) });
      } catch {
        throw new ZipError("The archive expands past the size limit or is corrupt");
      }
    } else throw new ZipError(`Unsupported zip compression method ${w.method}`);
    if (data.length !== w.size) throw new ZipError("Corrupt zip entry (size mismatch)");
    total += data.length;
    out.push({ name: w.name, data });
  }
  return out;
}
