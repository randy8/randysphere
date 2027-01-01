import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { setPriority } from 'node:os';
import { basename, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { LabConfig } from './config.ts';
import { knownStocks, type Roll } from './library.ts';
import type { LabStore } from './store.ts';
import {
  extractEntry,
  readCentralDirectory,
  safeRelativePath,
  within,
  ZipError,
  type ZipEntry,
} from './zip.ts';

/**
 * Roll uploads (docs/lab.md, "Uploading a roll"). A phone sends a ZIP of a
 * roll (or the scans themselves) in numbered pieces small enough for
 * Cloudflare; each piece is recorded only once it is on disk and matches
 * its SHA-256, so an interrupted upload resumes by sending only what's
 * missing. Once every piece is in, the server takes it from there with the
 * page closed: it unpacks into a private staging directory
 * (private/lab-uploads/, never served), keeps only real images the
 * pipeline reads, drops anything already in the archive, and hands the
 * rest to `import-roll` in tools/pipeline, which places the roll in
 * originals/ and builds its previews like any ingest. No AI call anywhere.
 *
 * Only the production process takes uploads or runs imports (the deploy's
 * candidate shares the database but never touches the files).
 */

export class UploadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ImportState =
  'uploading' | 'queued' | 'extracting' | 'importing' | 'done' | 'failed' | 'cancelled' | 'expired';

const ACTIVE: readonly ImportState[] = ['uploading', 'queued', 'extracting', 'importing', 'failed'];

/** What the pipeline reads (tools/pipeline/src/sources.ts SOURCE_EXTENSIONS). */
export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.webp']);
/** Images it doesn't: named in the report rather than silently dropped. */
const UNSUPPORTED_IMAGES = new Set([
  '.bmp',
  '.heic',
  '.heif',
  '.avif',
  '.dng',
  '.cr2',
  '.cr3',
  '.nef',
  '.arw',
  '.raf',
  '.orf',
  '.rw2',
  '.gif',
]);
const MAX_LOOSE_FILES = 400;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG = 60;

/** Finder, iOS and Windows droppings: never photographs. */
export function isJunk(relative: string): boolean {
  const parts = relative.split('/');
  const name = parts[parts.length - 1] ?? '';
  return (
    parts.some((part) => part === '__MACOSX' || part.startsWith('.')) ||
    name.startsWith('._') ||
    /^(thumbs\.db|desktop\.ini|icon\r?)$/i.test(name)
  );
}

/** The format the first bytes say, whatever the name says. */
export function sniff(head: Buffer): 'jpeg' | 'png' | 'tiff' | 'webp' | 'zip' | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (
    head.length >= 8 &&
    head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png';
  }
  if (head.length >= 4) {
    const sig = head.subarray(0, 4).toString('hex');
    if (sig === '49492a00' || sig === '4d4d002a' || sig === '49492b00' || sig === '4d4d002b')
      return 'tiff';
    if (sig === '504b0304' || sig === '504b0506') return 'zip';
  }
  if (
    head.length >= 12 &&
    head.toString('latin1', 0, 4) === 'RIFF' &&
    head.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

async function readHead(path: string): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(12);
    const { bytesRead } = await handle.read(buffer, 0, 12, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** A roll name from a file name: `Roll 12 (Portra).zip` → `roll-12-portra`. */
export function slugify(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, max);
}

export interface ImportReport {
  /** The single top folder the archive wrapped everything in, removed. */
  folder?: string;
  ignored: number;
  unsupported: string[];
  links: string[];
  notImages: string[];
  duplicates: { file: string; existing: string }[];
  /** Set when every photograph was already in the archive. */
  already?: string;
}

interface ImportRow {
  id: string;
  fingerprint: string;
  slug: string;
  film_stock: string;
  notes: string;
  state: ImportState;
  stage: string;
  done: number;
  total: number;
  message: string;
  report_json: string;
  photos: number;
  dismissed: number;
  created_at: number;
  updated_at: number;
}

interface FileRow {
  import_id: string;
  idx: number;
  name: string;
  size: number;
  chunk_size: number;
  chunks: number;
}

export interface ImportView {
  id: string;
  slug: string;
  filmStock: string;
  notes: string;
  state: ImportState;
  stage: string;
  done: number;
  total: number;
  message: string;
  report: ImportReport;
  photos: number;
  rolls: string[];
  createdAt: number;
  updatedAt: number;
  files: {
    idx: number;
    name: string;
    size: number;
    chunkSize: number;
    chunks: number;
    received: number[];
  }[];
}

/** Runs tools/pipeline's import-roll; a test seam. Resolves to its exit code. */
export type RunImport = (
  args: readonly string[],
  onEvent: (event: Record<string, unknown>) => void,
) => Promise<number>;

export interface ImporterOptions {
  readonly store: LabStore;
  readonly root: string;
  /** private/lab-uploads: parts and staging, mode 0700, never served. */
  readonly uploadsDir: string;
  readonly worker: boolean;
  readonly loadConfig: () => Promise<LabConfig>;
  readonly loadRolls: () => Promise<Roll[]>;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
  readonly now?: () => number;
  readonly runImport?: RunImport;
}

class Cancelled extends Error {}

/** Counts and hashes a piece as it streams to disk; refuses one byte more than promised. */
class Piece extends Transform {
  seen = 0;
  readonly hash = createHash('sha256');
  private readonly max: number;
  constructor(max: number) {
    super();
    this.max = max;
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.seen += chunk.length;
    if (this.seen > this.max) {
      done(new UploadError(400, 'This piece is larger than expected.'));
      return;
    }
    this.hash.update(chunk);
    done(null, chunk);
  }
}

export class Importer {
  private readonly options: ImporterOptions;
  private running = false;
  private again = false;
  private readonly cancelling = new Set<string>();
  private cleanupTimer: NodeJS.Timeout | null = null;
  private idle: Promise<void> = Promise.resolve();

  constructor(options: ImporterOptions) {
    this.options = options;
  }

  private get db() {
    return this.options.store.db;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Production only: pick up what a restart interrupted, and clear out the abandoned. */
  start(): void {
    if (!this.options.worker) return;
    // An unpack interrupted part-way starts over (its staging is rebuilt);
    // an import interrupted in the pipeline carries on where it was.
    this.db
      .prepare(`UPDATE imports SET state = 'queued', stage = '' WHERE state = 'extracting'`)
      .run();
    this.kick();
    void this.cleanup();
    this.cleanupTimer = setInterval(() => void this.cleanup(), 60 * 60 * 1000);
    this.cleanupTimer.unref();
  }

  stop(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  /** For tests: wait until nothing is being processed. */
  async settle(): Promise<void> {
    while (this.running) await this.idle;
  }

  private dir(id: string): string {
    return join(this.options.uploadsDir, id);
  }

  private partPath(id: string, idx: number): string {
    return join(this.dir(id), `part-${String(idx)}`);
  }

  private row(id: string): ImportRow {
    if (!/^[0-9a-f]{16}$/.test(id)) throw new UploadError(404, 'no such upload');
    const row = this.db.prepare('SELECT * FROM imports WHERE id = ?').get(id) as
      ImportRow | undefined;
    if (!row) throw new UploadError(404, 'no such upload');
    return row;
  }

  private files(id: string): FileRow[] {
    return this.db
      .prepare('SELECT * FROM import_files WHERE import_id = ? ORDER BY idx')
      .all(id) as unknown as FileRow[];
  }

  private received(id: string, idx: number): number[] {
    return (
      this.db
        .prepare(
          'SELECT chunk FROM import_chunks WHERE import_id = ? AND file_idx = ? ORDER BY chunk',
        )
        .all(id, idx) as { chunk: number }[]
    ).map((r) => r.chunk);
  }

  private set(id: string, fields: Partial<Omit<ImportRow, 'id'>>): void {
    const keys = Object.keys(fields);
    const values = keys.map((k) => fields[k as keyof typeof fields] as string | number);
    this.db
      .prepare(
        `UPDATE imports SET ${[...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`,
      )
      .run(...values, this.now(), id);
  }

  private async view(row: ImportRow, rolls?: Roll[]): Promise<ImportView> {
    const all = row.state === 'done' ? (rolls ?? (await this.options.loadRolls())) : [];
    return {
      id: row.id,
      slug: row.slug,
      filmStock: row.film_stock,
      notes: row.notes,
      state: row.state,
      stage: row.stage,
      done: row.done,
      total: row.total,
      message: row.message,
      report: JSON.parse(row.report_json) as ImportReport,
      photos: row.photos,
      rolls: all.filter((r) => r.batch === row.slug).map((r) => r.key),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      files: this.files(row.id).map((f) => ({
        idx: f.idx,
        name: f.name,
        size: f.size,
        chunkSize: f.chunk_size,
        chunks: f.chunks,
        received: row.state === 'uploading' ? this.received(row.id, f.idx) : [],
      })),
    };
  }

  /** Whether a roll name is free: not in originals/, not a manifest, not claimed by another upload. */
  private async nameTaken(slug: string, exceptId: string | null): Promise<boolean> {
    const exists = async (path: string): Promise<boolean> =>
      stat(path).then(
        () => true,
        () => false,
      );
    if (await exists(join(this.options.root, 'originals', slug))) return true;
    if (await exists(join(this.options.root, 'generated', 'albums', `${slug}.json`))) return true;
    const claimed = this.db
      .prepare(
        `SELECT id FROM imports WHERE slug = ? AND state IN ('uploading', 'queued', 'extracting', 'importing', 'failed')`,
      )
      .all(slug) as { id: string }[];
    return claimed.some((r) => r.id !== exceptId);
  }

  private async checkName(slug: string, exceptId: string | null): Promise<void> {
    if (!SLUG.test(slug) || slug.length > MAX_SLUG) {
      throw new UploadError(400, 'A roll name is lowercase letters, digits and single hyphens.');
    }
    if (await this.nameTaken(slug, exceptId)) {
      throw new UploadError(409, `There is already a roll called ${slug}. Choose another name.`);
    }
  }

  private async suggestName(slug: string): Promise<string> {
    for (let n = 2; n < 100; n += 1) {
      const candidate = `${slug.slice(0, MAX_SLUG - 4)}-${String(n)}`;
      if (!(await this.nameTaken(candidate, null))) return candidate;
    }
    return '';
  }

  private requireWorker(): void {
    if (!this.options.worker) {
      throw new UploadError(503, 'Uploads go to the live server only.');
    }
  }

  async list(): Promise<{
    imports: ImportView[];
    stocks: string[];
    worker: boolean;
    chunkBytes: number;
    maxUploadBytes: number;
  }> {
    const labConfig = await this.options.loadConfig();
    const config = labConfig.uploads;
    const rows = this.db
      .prepare(
        `SELECT * FROM imports WHERE dismissed = 0 AND state != 'expired' ORDER BY created_at DESC LIMIT 30`,
      )
      .all() as unknown as ImportRow[];
    const rolls = await this.options.loadRolls();
    return {
      imports: await Promise.all(rows.map((row) => this.view(row, rolls))),
      stocks: knownStocks(labConfig, rolls),
      worker: this.options.worker,
      chunkBytes: config.chunkBytes,
      maxUploadBytes: config.maxUploadBytes,
    };
  }

  /**
   * Starts an upload, or finds the one these same files already started
   * (same names, sizes and dates: choosing the file again after Safari lost
   * the page resumes instead of starting over).
   */
  async create(
    body: Record<string, unknown>,
  ): Promise<{ import?: ImportView; already?: string; suggestion?: string }> {
    this.requireWorker();
    const config = (await this.options.loadConfig()).uploads;
    const raw = Array.isArray(body['files']) ? (body['files'] as unknown[]) : [];
    if (raw.length === 0) throw new UploadError(400, 'Choose a ZIP or some scans.');
    const files = raw.map((f) => {
      const file = f as Record<string, unknown>;
      const name = basename(cleanText(file['name'], 255).replaceAll('\\', '/'));
      const size = file['size'];
      const lastModified = file['lastModified'];
      if (name === '' || typeof size !== 'number' || !Number.isInteger(size) || size < 1) {
        throw new UploadError(400, 'Each file needs a name and a size.');
      }
      return { name, size, lastModified: typeof lastModified === 'number' ? lastModified : 0 };
    });
    const zips = files.filter((f) => extname(f.name).toLowerCase() === '.zip');
    if (zips.length > 0 && files.length > 1) {
      throw new UploadError(400, 'A ZIP is one roll: upload each archive on its own.');
    }
    if (zips.length === 0) {
      if (files.length > MAX_LOOSE_FILES) {
        throw new UploadError(
          400,
          `Up to ${String(MAX_LOOSE_FILES)} scans at a time; ZIP a larger roll.`,
        );
      }
      const unusable = files.filter((f) => !IMAGE_EXTENSIONS.has(extname(f.name).toLowerCase()));
      if (unusable.length > 0) {
        throw new UploadError(
          400,
          `${unusable
            .map((f) => f.name)
            .slice(0, 3)
            .join(', ')}: only TIFF, JPEG, PNG and WebP scans (or a ZIP of them).`,
        );
      }
    }
    const total = files.reduce((sum, f) => sum + f.size, 0);
    if (total > config.maxUploadBytes) {
      throw new UploadError(
        413,
        `That is ${gb(total)}; the limit is ${gb(config.maxUploadBytes)}.`,
      );
    }
    await mkdir(this.options.uploadsDir, { recursive: true, mode: 0o700 });
    const free = await freeBytes(this.options.uploadsDir);
    // An archive needs room for itself and for what it unpacks to (at least its own size again).
    const needed = total * (zips.length > 0 ? 2 : 1) + config.minFreeBytes;
    if (free < needed) {
      throw new UploadError(507, `Not enough disk space: ${gb(free)} free, ${gb(needed)} needed.`);
    }

    const fingerprint = createHash('sha256').update(JSON.stringify(files)).digest('hex');
    const active = this.db
      .prepare(
        `SELECT * FROM imports WHERE fingerprint = ? AND state IN ('uploading', 'queued', 'extracting', 'importing', 'failed')`,
      )
      .get(fingerprint) as ImportRow | undefined;
    if (active) return { import: await this.view(active) };
    const finished = this.db
      .prepare(
        `SELECT * FROM imports WHERE fingerprint = ? AND state = 'done' ORDER BY updated_at DESC`,
      )
      .get(fingerprint) as ImportRow | undefined;
    if (finished && body['again'] !== true)
      return { already: finished.slug, import: await this.view(finished) };

    const requested = cleanText(body['slug'], 100);
    const slug = requested === '' ? slugify(files[0]?.name ?? '') : requested;
    if (slug === '') throw new UploadError(400, 'Give the roll a name.');
    try {
      await this.checkName(slug, null);
    } catch (error) {
      if (error instanceof UploadError && error.status === 409) {
        return { suggestion: await this.suggestName(slug) };
      }
      throw error;
    }
    const filmStock = cleanText(body['filmStock'], 80);
    const notes = [
      ['Camera', cleanText(body['camera'], 120)],
      ['Location', cleanText(body['location'], 160)],
      ['Date', cleanText(body['date'], 40)],
    ]
      .filter(([, value]) => value !== '')
      .map(([label, value]) => `${label ?? ''}: ${value ?? ''}`)
      .join('. ');

    const id = randomBytes(8).toString('hex');
    const now = this.now();
    this.options.store.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO imports (id, fingerprint, slug, film_stock, notes, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'uploading', ?, ?)`,
        )
        .run(id, fingerprint, slug, filmStock, notes, now, now);
      for (const [idx, file] of files.entries()) {
        this.db
          .prepare(
            'INSERT INTO import_files (import_id, idx, name, size, chunk_size, chunks) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            id,
            idx,
            file.name,
            file.size,
            config.chunkBytes,
            Math.ceil(file.size / config.chunkBytes),
          );
      }
    });
    await mkdir(this.dir(id), { recursive: true, mode: 0o700 });
    this.options.log('lab_upload_started', { id, slug, files: files.length, bytes: total });
    return { import: await this.view(this.row(id)) };
  }

  /** One piece of one file, streamed to its place in the part file. */
  async putChunk(
    req: IncomingMessage,
    id: string,
    idx: number,
    chunk: number,
  ): Promise<{ received: number; complete: boolean }> {
    this.requireWorker();
    guardWrite(req, 'application/octet-stream');
    const row = this.row(id);
    if (row.state !== 'uploading') throw new UploadError(409, 'This upload is not taking pieces.');
    const file = this.files(id).find((f) => f.idx === idx);
    if (!file || !Number.isInteger(chunk) || chunk < 0 || chunk >= file.chunks) {
      throw new UploadError(404, 'no such piece');
    }
    const expected = Math.min(file.chunk_size, file.size - chunk * file.chunk_size);
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== expected) {
      throw new UploadError(400, 'This piece is the wrong size.');
    }
    const digest = String(req.headers['x-chunk-sha256'] ?? '');
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new UploadError(400, 'Each piece needs its SHA-256.');

    // Create the part file if this is its first piece; every piece then writes in place at its offset.
    const part = this.partPath(id, idx);
    await (await open(part, constants.O_WRONLY | constants.O_CREAT, 0o600)).close();
    const piece = new Piece(expected);
    // flush: fsync before the stream closes, so a recorded piece is really on disk.
    await pipeline(
      req,
      piece,
      createWriteStream(part, { flags: 'r+', start: chunk * file.chunk_size, flush: true }),
    );
    if (piece.seen !== expected) throw new UploadError(400, 'This piece arrived incomplete.');
    if (piece.hash.digest('hex') !== digest)
      throw new UploadError(400, 'This piece was damaged in transit.');

    this.db
      .prepare('INSERT OR IGNORE INTO import_chunks (import_id, file_idx, chunk) VALUES (?, ?, ?)')
      .run(id, idx, chunk);
    this.set(id, {});
    const received = this.received(id, idx).length;
    const missing = this.files(id).some((f) => this.received(id, f.idx).length < f.chunks);
    if (!missing) {
      this.set(id, { state: 'queued', stage: '' });
      this.options.log('lab_upload_received', { id, slug: row.slug });
      this.kick();
    }
    return { received, complete: !missing };
  }

  async rename(id: string, body: Record<string, unknown>): Promise<ImportView> {
    this.requireWorker();
    const row = this.row(id);
    if (!['uploading', 'queued', 'failed'].includes(row.state)) {
      throw new UploadError(409, 'The name can only change before the import starts.');
    }
    const slug = cleanText(body['slug'], 100);
    await this.checkName(slug, id);
    this.set(id, { slug });
    return this.view(this.row(id));
  }

  async retry(id: string): Promise<ImportView> {
    this.requireWorker();
    const row = this.row(id);
    if (row.state !== 'failed') throw new UploadError(409, 'Only a failed import can be retried.');
    for (const f of this.files(id)) {
      const present = await stat(this.partPath(id, f.idx)).then(
        (s) => s.size === f.size,
        () => false,
      );
      if (!present || this.received(id, f.idx).length < f.chunks) {
        throw new UploadError(410, 'The uploaded files are gone; upload the roll again.');
      }
    }
    await this.checkName(row.slug, id);
    this.set(id, { state: 'queued', stage: '', message: '', done: 0, total: 0 });
    this.kick();
    return this.view(this.row(id));
  }

  async cancel(id: string): Promise<ImportView> {
    this.requireWorker();
    const row = this.row(id);
    if (row.state === 'importing') {
      throw new UploadError(
        409,
        'The roll is being added to the archive; it can no longer be stopped.',
      );
    }
    if (row.state === 'extracting') {
      this.cancelling.add(id);
    } else if (['uploading', 'queued', 'failed'].includes(row.state)) {
      this.set(id, { state: 'cancelled', stage: '' });
      await rm(this.dir(id), { recursive: true, force: true });
      this.options.log('lab_upload_cancelled', { id });
    }
    return this.view(this.row(id));
  }

  dismiss(id: string): { ok: true } {
    const row = this.row(id);
    if (!['done', 'cancelled', 'expired'].includes(row.state)) {
      throw new UploadError(409, 'Only finished uploads can be cleared.');
    }
    this.set(id, { dismissed: 1 });
    return { ok: true };
  }

  // --- The queue: one import at a time, in the production process only.

  kick(): void {
    if (!this.options.worker) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.idle = this.pump().finally(() => {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  private async pump(): Promise<void> {
    for (;;) {
      const row = this.db
        .prepare(
          `SELECT * FROM imports WHERE state IN ('queued', 'extracting', 'importing')
           ORDER BY state = 'importing' DESC, created_at LIMIT 1`,
        )
        .get() as ImportRow | undefined;
      if (!row) return;
      await this.process(row);
    }
  }

  private async process(row: ImportRow): Promise<void> {
    try {
      if (row.state !== 'importing') {
        const kept = await this.unpack(row);
        if (kept === 0) return;
      }
      await this.adopt(this.row(row.id));
    } catch (error) {
      if (error instanceof Cancelled) {
        this.cancelling.delete(row.id);
        this.set(row.id, { state: 'cancelled', stage: '' });
        await rm(this.dir(row.id), { recursive: true, force: true });
        return;
      }
      const message =
        error instanceof ZipError || error instanceof UploadError
          ? error.message
          : 'The import stopped unexpectedly; see the server log.';
      if (!(error instanceof ZipError || error instanceof UploadError)) console.error(error);
      this.set(row.id, { state: 'failed', stage: '', message });
      this.options.log('lab_import_failed', { id: row.id, message });
    }
  }

  private async archiveIds(): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    const dir = join(this.options.root, 'generated', 'albums');
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      try {
        const manifest = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
          photos?: { sourceId?: unknown; file?: unknown }[];
        };
        for (const photo of manifest.photos ?? []) {
          if (typeof photo.sourceId === 'string')
            ids.set(photo.sourceId, `${name.slice(0, -5)}/${String(photo.file)}`);
        }
      } catch {
        // Unreadable manifests are ingest's to report.
      }
    }
    return ids;
  }

  /** Unpacks into staging/tree; returns how many photographs are left to import. */
  private async unpack(row: ImportRow): Promise<number> {
    const { id } = row;
    const config = (await this.options.loadConfig()).uploads;
    this.set(id, { state: 'extracting', stage: 'extracting', done: 0, total: 0, message: '' });
    const staging = join(this.dir(id), 'staging');
    const tree = join(staging, 'tree');
    await rm(staging, { recursive: true, force: true });
    await mkdir(tree, { recursive: true, mode: 0o750 });

    type Item =
      | { kind: 'zip'; archive: string; entry: ZipEntry; rel: string; size: number }
      | { kind: 'file'; part: string; rel: string; size: number };
    const items: Item[] = [];
    const report: ImportReport = {
      ignored: 0,
      unsupported: [],
      links: [],
      notImages: [],
      duplicates: [],
    };
    for (const file of this.files(id)) {
      const part = this.partPath(id, file.idx);
      const present = await stat(part).then(
        (s) => s.size === file.size,
        () => false,
      );
      if (!present)
        throw new UploadError(410, 'The uploaded files are gone; upload the roll again.');
      const format = sniff(await readHead(part));
      if (extname(file.name).toLowerCase() === '.zip' || format === 'zip') {
        if (format !== 'zip') throw new ZipError(`${file.name} is not a ZIP archive.`);
        const entries = await readCentralDirectory(part, config.maxFiles * 4);
        for (const entry of entries) {
          // The archive's own top folder, as some download services write it: nothing to extract.
          if (entry.name === '/' && entry.size === 0) continue;
          const rel = safeRelativePath(entry.name);
          if (rel === null) {
            throw new ZipError(
              `Refused: the archive names a file outside the roll (${entry.name.slice(0, 80)}).`,
            );
          }
          if (entry.directory || isJunk(rel)) {
            if (!entry.directory) report.ignored += 1;
            continue;
          }
          if (entry.symlink) {
            report.links.push(rel);
            continue;
          }
          const ext = extname(rel).toLowerCase();
          if (IMAGE_EXTENSIONS.has(ext))
            items.push({ kind: 'zip', archive: part, entry, rel, size: entry.size });
          else if (UNSUPPORTED_IMAGES.has(ext)) report.unsupported.push(rel);
          else report.ignored += 1;
        }
      } else {
        const rel = safeRelativePath(file.name);
        if (rel === null) throw new UploadError(400, `${file.name} is not a usable file name.`);
        items.push({ kind: 'file', part, rel, size: file.size });
      }
    }
    if (items.length > config.maxFiles) {
      throw new ZipError(
        `The upload holds ${String(items.length)} photographs; the limit is ${String(config.maxFiles)}.`,
      );
    }
    const unpacked = items.reduce((sum, item) => sum + item.size, 0);
    if (unpacked > config.maxExtractedBytes) {
      throw new ZipError(
        `The archive unpacks to ${gb(unpacked)}; the limit is ${gb(config.maxExtractedBytes)}.`,
      );
    }
    const free = await freeBytes(this.options.uploadsDir);
    if (free - unpacked < config.minFreeBytes) {
      throw new UploadError(
        507,
        `Not enough disk space to unpack: ${gb(free)} free, ${gb(unpacked + config.minFreeBytes)} needed.`,
      );
    }
    // A folder zipped whole (what iOS and Finder do) wraps everything in one directory: the roll is its contents.
    const firsts = new Set(items.map((item) => item.rel.split('/')[0]));
    if (items.length > 0 && firsts.size === 1 && items.every((item) => item.rel.includes('/'))) {
      const folder = [...firsts][0] ?? '';
      report.folder = folder;
      const strip = (rel: string): string =>
        rel.startsWith(`${folder}/`) ? rel.slice(folder.length + 1) : rel;
      for (const item of items) item.rel = strip(item.rel);
      report.unsupported = report.unsupported.map(strip);
      report.links = report.links.map(strip);
    }
    const names = new Set<string>();
    for (const item of items) {
      if (names.has(item.rel)) throw new ZipError(`The archive holds ${item.rel} twice.`);
      names.add(item.rel);
    }

    const known = await this.archiveIds();
    const seen = new Map<string, string>();
    const kept: string[] = [];
    this.set(id, { total: items.length });
    for (const [index, item] of items.entries()) {
      if (this.cancelling.has(id)) throw new Cancelled();
      const target = within(tree, item.rel);
      if (item.kind === 'zip') {
        await extractEntry(item.archive, item.entry, target);
      } else {
        await mkdir(join(target, '..'), { recursive: true, mode: 0o750 });
        // A reflink where the filesystem has them (btrfs): no second copy on disk.
        await copyFile(item.part, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
      const format = sniff(await readHead(target));
      if (format === null || format === 'zip') {
        report.notImages.push(item.rel);
        await rm(target, { force: true });
      } else {
        const sourceId = (await hashFile(target)).slice(0, 16);
        const existing = known.get(sourceId) ?? seen.get(sourceId);
        if (existing !== undefined) {
          report.duplicates.push({ file: item.rel, existing });
          await rm(target, { force: true });
        } else {
          seen.set(sourceId, `${row.slug}/${item.rel}`);
          kept.push(item.rel);
        }
      }
      this.set(id, { done: index + 1, report_json: JSON.stringify(report) });
    }
    this.set(id, { report_json: JSON.stringify(report) });

    if (kept.length === 0) {
      const fromArchive = report.duplicates.filter((d) => !d.existing.startsWith(`${row.slug}/`));
      if (fromArchive.length > 0 && fromArchive.length === report.duplicates.length) {
        // Every photograph is already in the archive: this roll was imported
        // before. Nothing to do, and nothing is duplicated.
        const batches = new Set(fromArchive.map((d) => d.existing.split('/')[0] ?? ''));
        report.already = [...batches].join(', ');
        this.set(id, {
          state: 'done',
          stage: '',
          report_json: JSON.stringify(report),
          message: `Every photograph is already in the archive (${report.already}). Nothing was added.`,
        });
        await rm(this.dir(id), { recursive: true, force: true });
        return 0;
      }
      throw new UploadError(422, 'No photographs the pipeline reads were found.');
    }
    await writeFile(join(staging, 'expect.json'), JSON.stringify(kept));
    this.set(id, { state: 'importing', stage: 'validating', done: 0, total: kept.length });
    return kept.length;
  }

  /** Hands staging/tree to tools/pipeline's import-roll and follows it. */
  private async adopt(row: ImportRow): Promise<void> {
    const { id } = row;
    const config = (await this.options.loadConfig()).uploads;
    const staging = join(this.dir(id), 'staging');
    const args = [
      join(this.options.root, 'tools', 'pipeline', 'src', 'cli.ts'),
      'import-roll',
      '--staged',
      join(staging, 'tree'),
      '--slug',
      row.slug,
      '--expect',
      join(staging, 'expect.json'),
      '--film-stock',
      row.film_stock,
      '--notes',
      row.notes,
      '--concurrency',
      String(config.encodeConcurrency),
    ];
    let final: Record<string, unknown> | null = null;
    const code = await (this.options.runImport ?? this.spawnImport.bind(this))(args, (event) => {
      switch (event['event']) {
        case 'waiting':
          this.set(id, { stage: 'waiting' });
          break;
        case 'validated':
          this.set(id, {
            stage: 'validating',
            done: Number(event['done']),
            total: Number(event['total']),
          });
          break;
        case 'placed':
        case 'resumed':
          this.set(id, { stage: 'previews', done: 0 });
          break;
        case 'encoded':
          this.set(id, {
            stage: 'previews',
            done: Number(event['done']),
            total: Number(event['total']),
          });
          break;
        case 'done':
        case 'error':
          final = event;
          break;
        default:
          break;
      }
    });
    const last = final as Record<string, unknown> | null;
    if (code === 0 && last?.['event'] === 'done') {
      this.set(id, { state: 'done', stage: '', photos: Number(last['photos'] ?? 0), message: '' });
      await rm(this.dir(id), { recursive: true, force: true });
      this.options.log('lab_import_done', { id, slug: row.slug, photos: last['photos'] });
      return;
    }
    const message =
      typeof last?.['message'] === 'string' ? last['message'] : 'The import stopped unexpectedly.';
    throw new UploadError(500, message);
  }

  private spawnImport(
    args: readonly string[],
    onEvent: (event: Record<string, unknown>) => void,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      // Only what node needs: no API keys or session secrets reach the pipeline.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: process.env['HOME'] ?? '',
        LANG: process.env['LANG'] ?? 'C.UTF-8',
      };
      const child = spawn(process.execPath, args, {
        cwd: this.options.root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child.pid !== undefined) {
        try {
          setPriority(child.pid, 10);
        } catch {
          // Lower priority is a courtesy, not a requirement.
        }
      }
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const event = JSON.parse(line) as unknown;
          if (typeof event === 'object' && event !== null)
            onEvent(event as Record<string, unknown>);
        } catch {
          // Not one of ours.
        }
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 && stderr !== '') console.error(stderr);
        resolve(code ?? 1);
      });
    });
  }

  /** Deletes uploads nobody has touched for `keepHours`, and directories no upload owns. */
  async cleanup(): Promise<number> {
    if (!this.options.worker) return 0;
    const config = (await this.options.loadConfig()).uploads;
    const cutoff = this.now() - config.keepHours * 3600 * 1000;
    const stale = this.db
      .prepare(
        `SELECT id FROM imports WHERE state IN ('uploading', 'failed', 'cancelled') AND updated_at < ?`,
      )
      .all(cutoff) as { id: string }[];
    for (const { id } of stale) {
      await rm(this.dir(id), { recursive: true, force: true });
      this.set(id, { state: 'expired', stage: '' });
      this.options.log('lab_upload_expired', { id });
    }
    const live = new Set(
      (
        this.db
          .prepare(`SELECT id FROM imports WHERE state IN (${ACTIVE.map(() => '?').join(', ')})`)
          .all(...ACTIVE) as {
          id: string;
        }[]
      ).map((r) => r.id),
    );
    for (const name of await readdir(this.options.uploadsDir).catch(() => [] as string[])) {
      if (!live.has(name))
        await rm(join(this.options.uploadsDir, name), { recursive: true, force: true });
    }
    return stale.length;
  }
}

async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
}

function gb(bytes: number): string {
  return bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.ceil(bytes / 1024 ** 2)} MB`;
}

/**
 * The same rule as every lab write (lab.ts readJson): never from another
 * site. A cross-site form can't send application/octet-stream without a
 * preflight this server never answers; Origin and Sec-Fetch-Site are
 * checked besides, and the session cookie is SameSite=Lax.
 */
export function guardWrite(req: IncomingMessage, type: string): void {
  if (!(req.headers['content-type'] ?? '').startsWith(type))
    throw new UploadError(415, `${type} only`);
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new UploadError(403, 'cross-site');
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'null') {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      // Refused below.
    }
    if (host !== req.headers.host) throw new UploadError(403, 'cross-origin');
  }
}
