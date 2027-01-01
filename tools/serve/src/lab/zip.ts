import { createReadStream, createWriteStream } from 'node:fs';
import { open, mkdir, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';

/**
 * A ZIP reader for the Film Lab's roll uploads (docs/lab.md, "Uploading
 * a roll"). Written here rather than taken from npm: it needs only what the
 * iOS Files app, Finder and Windows Explorer write (stored and deflated
 * entries, ZIP64 for archives or files over 4 GB), and every safety rule
 * lives in one short file that can be read in full. Nothing in it trusts
 * the archive: names are checked before anything is written, sizes are
 * enforced while inflating rather than believed, and every entry's CRC is
 * verified before it counts.
 */

export class ZipError extends Error {}

export interface ZipEntry {
  /** The name as stored, `/`-separated, NFC. */
  readonly name: string;
  readonly directory: boolean;
  readonly symlink: boolean;
  readonly encrypted: boolean;
  /** 0 stored, 8 deflated; anything else is refused at extraction. */
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly localHeaderOffset: number;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_COMMENT = 0xffff;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new ZipError('The archive ends early: it may be incomplete.');
  return buffer;
}

/** A 64-bit little-endian field as a safe number, or an error. */
function u64(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new ZipError('A size in the archive is impossible.');
  return Number(value);
}

/** CP437 for the printable ASCII range; anything else is refused rather than guessed. */
function decodeName(raw: Buffer, utf8: boolean): string {
  if (utf8) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    return text.normalize('NFC');
  }
  for (const byte of raw) {
    if (byte > 0x7e) return new TextDecoder('utf-8', { fatal: true }).decode(raw).normalize('NFC');
  }
  return raw.toString('latin1');
}

/**
 * The central directory, which is the archive's own index: read from the
 * end of the file, never by scanning local headers (which can lie, and
 * which a crafted archive can interleave).
 */
export async function readCentralDirectory(path: string, maxEntries: number): Promise<ZipEntry[]> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size < 22) throw new ZipError('This is not a ZIP archive.');
    const tailLength = Math.min(size, 22 + MAX_COMMENT);
    const tail = await readAt(file, size - tailLength, tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      throw new ZipError('This is not a ZIP archive, or it was cut off during the upload.');
    }
    if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0) {
      throw new ZipError('Split or spanned archives are not supported.');
    }
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    const eocdPosition = size - tailLength + eocd;
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocdPosition < 20) throw new ZipError('The ZIP64 index is missing.');
      const locator = await readAt(file, eocdPosition - 20, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR)
        throw new ZipError('The ZIP64 index is missing.');
      const recordOffset = u64(locator, 8);
      const record = await readAt(file, recordOffset, 56);
      if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new ZipError('The ZIP64 index is damaged.');
      count = u64(record, 32);
      cdSize = u64(record, 40);
      cdOffset = u64(record, 48);
    }
    if (count > maxEntries) {
      throw new ZipError(
        `The archive lists ${String(count)} entries; the limit is ${String(maxEntries)}.`,
      );
    }
    if (cdOffset + cdSize > size) throw new ZipError('The archive index points past its end.');
    const cd = await readAt(file, cdOffset, cdSize);
    const entries: ZipEntry[] = [];
    let p = 0;
    for (let n = 0; n < count; n += 1) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL) {
        throw new ZipError('The archive index is damaged.');
      }
      const versionMadeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      let compressedSize = cd.readUInt32LE(p + 20);
      let uncompressed = cd.readUInt32LE(p + 24);
      const nameLength = cd.readUInt16LE(p + 28);
      const extraLength = cd.readUInt16LE(p + 30);
      const commentLength = cd.readUInt16LE(p + 32);
      const disk = cd.readUInt16LE(p + 34);
      const external = cd.readUInt32LE(p + 38);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      const end = p + 46 + nameLength + extraLength + commentLength;
      if (end > cd.length) throw new ZipError('The archive index is damaged.');
      const name = decodeName(cd.subarray(p + 46, p + 46 + nameLength), (flags & 0x800) !== 0);
      // ZIP64 extra field: only the fields whose 32-bit slot is saturated are present, in order.
      let extra = p + 46 + nameLength;
      const extraEnd = extra + extraLength;
      while (extra + 4 <= extraEnd) {
        const id = cd.readUInt16LE(extra);
        const length = cd.readUInt16LE(extra + 2);
        if (id === 0x0001) {
          let q = extra + 4;
          const limit = q + length;
          const next = (): number => {
            if (q + 8 > limit) throw new ZipError('A ZIP64 entry is damaged.');
            const value = u64(cd, q);
            q += 8;
            return value;
          };
          if (uncompressed === 0xffffffff) uncompressed = next();
          if (compressedSize === 0xffffffff) compressedSize = next();
          if (localHeaderOffset === 0xffffffff) localHeaderOffset = next();
        }
        extra += 4 + length;
      }
      if (disk !== 0 && disk !== 0xffff) throw new ZipError('Split archives are not supported.');
      const madeOnUnix = versionMadeBy >> 8 === 3 || versionMadeBy >> 8 === 19;
      const mode = madeOnUnix ? external >>> 16 : 0;
      entries.push({
        name,
        directory: name.endsWith('/') || name.endsWith('\\'),
        symlink: (mode & S_IFMT) === S_IFLNK,
        encrypted: (flags & 0x1) !== 0,
        method,
        crc,
        compressedSize,
        size: uncompressed,
        localHeaderOffset,
      });
      p = end;
    }
    return entries;
  } finally {
    await file.close();
  }
}

/**
 * A stored name as a safe relative path, or null if it isn't one: no
 * absolute paths or drive letters, no `..`, no empty or dot segments, no
 * control characters. Backslashes are separators (Windows' own zips).
 */
export function safeRelativePath(name: string): string | null {
  const unified = name.replaceAll('\\', '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(unified)) return null;
  const parts = unified.split('/').filter((part) => part !== '');
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === '.' || part === '..' || part.length > 255) return null;
  }
  return parts.join('/');
}

/** Counts bytes through the stream and stops the moment there are more than promised. */
class Limit extends Transform {
  seen = 0;
  crc = 0;
  private readonly max: number;
  constructor(max: number) {
    super();
    this.max = max;
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.seen += chunk.length;
    if (this.seen > this.max) {
      done(
        new ZipError(
          'An entry inflates to more than the archive says: refused as a possible zip bomb.',
        ),
      );
      return;
    }
    this.crc = crc32(chunk, this.crc);
    done(null, chunk);
  }
}

/**
 * Writes one entry to `target`, which must not exist yet (`wx`: nothing is
 * ever overwritten). Mode 0640: never executable. Returns the bytes written;
 * throws if the data is longer or shorter than the index says, or the CRC
 * doesn't match.
 */
export async function extractEntry(
  archivePath: string,
  entry: ZipEntry,
  target: string,
  onData?: (chunk: Buffer) => void,
): Promise<number> {
  if (entry.encrypted) throw new ZipError(`${entry.name} is encrypted.`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new ZipError(`${entry.name} uses a compression method this importer doesn't read.`);
  }
  const file = await open(archivePath, 'r');
  let dataStart: number;
  try {
    const header = await readAt(file, entry.localHeaderOffset, 30);
    if (header.readUInt32LE(0) !== LOCAL)
      throw new ZipError(`${entry.name}: the archive is damaged.`);
    dataStart = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const { size } = await file.stat();
    if (dataStart + entry.compressedSize > size)
      throw new ZipError(`${entry.name}: the archive is cut off.`);
  } finally {
    await file.close();
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o750 });
  const source =
    entry.compressedSize === 0
      ? null
      : createReadStream(archivePath, {
          start: dataStart,
          end: dataStart + entry.compressedSize - 1,
        });
  const limit = new Limit(entry.size);
  if (onData) limit.on('data', onData);
  const out = createWriteStream(target, { flags: 'wx', mode: 0o640 });
  if (source === null) {
    if (entry.size !== 0 && entry.method === 0)
      throw new ZipError(`${entry.name}: the archive is damaged.`);
    const empty = Readable.from([]);
    await (entry.method === 8
      ? pipeline(empty, createInflateRaw(), limit, out)
      : pipeline(empty, limit, out));
  } else if (entry.method === 8) {
    await pipeline(source, createInflateRaw(), limit, out);
  } else {
    await pipeline(source, limit, out);
  }
  if (limit.seen !== entry.size)
    throw new ZipError(`${entry.name} is shorter than the archive says.`);
  if (limit.crc >>> 0 !== entry.crc >>> 0)
    throw new ZipError(`${entry.name} fails its checksum: the archive is damaged.`);
  return limit.seen;
}

/** join() that cannot leave `root`: a belt to safeRelativePath's braces. */
export function within(root: string, relative: string): string {
  const path = join(root, relative);
  if (path !== root && !path.startsWith(root.endsWith('/') ? root : `${root}/`)) {
    throw new ZipError('A path escapes the staging directory.');
  }
  return path;
}
