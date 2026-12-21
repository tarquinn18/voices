import { createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MB = 1024 * 1024;
export const MAX_FILE_BYTES = 20 * MB;
export const FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const validStoredFileName = (name: unknown): name is string => typeof name === 'string' && /^[a-f0-9-]{36}\.bin$/.test(name);
export function safeAttachmentName(value: string) {
  return value.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 180) || 'file';
}
export class FileStorageError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class ChatFileStore {
  private bytes = 0;
  private reserved = 0;
  private active = 0;
  private sizes = new Map<string, number>();
  private pendingDeletes = new Set<string>();
  constructor(
    readonly directory: string,
    readonly capacity = 200 * MB,
    readonly minimumFree = 1024 * MB,
    private freeBytes = async () => {
      const disk = await fs.statfs(this.directory);
      return disk.bavail * disk.bsize;
    },
    private otherBytes = () => 0,
  ) { this.directory = path.resolve(directory); }

  async reconcile(keep: Set<string>, now = Date.now()) {
    await fs.mkdir(this.directory, { recursive: true });
    this.bytes = 0;
    this.sizes.clear();
    for (const name of await fs.readdir(this.directory)) {
      const file = path.join(this.directory, name);
      const stat = await fs.lstat(file);
      if (!stat.isFile()) continue;
      if (!validStoredFileName(name) || !keep.has(name) || now - stat.mtimeMs >= FILE_RETENTION_MS) {
        await fs.unlink(file);
      } else {
        this.bytes += stat.size;
        this.sizes.set(name, stat.size);
      }
    }
  }

  async upload(source: Readable, length: number) {
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FILE_BYTES) throw new FileStorageError(413, 'Файл должен быть от 1 байта до 20 МБ.');
    // Reserve synchronously before any await: simultaneous uploads cannot bypass quotas.
    if (this.active >= 2) throw new FileStorageError(429, 'Уже загружаются два файла. Попробуйте чуть позже.');
    if (this.allocatedBytes + this.otherBytes() + length > this.capacity) throw new FileStorageError(507, 'Место для файлов временно закончилось. Дождитесь очистки.');
    this.reserved += length;
    this.active++;
    const name = `${crypto.randomUUID()}.bin`;
    const temporary = path.join(this.directory, `${name}.part`);
    let written = 0;
    try {
      if (await this.freeBytes() - this.reserved < this.minimumFree) throw new FileStorageError(507, 'На сервере осталось мало свободного места.');
      const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        callback(written > length ? new FileStorageError(413, 'Размер файла превышает заявленный.') : null, chunk);
      } });
      await pipeline(source, counter, createWriteStream(temporary, { flags: 'wx' }));
      if (written !== length) throw new FileStorageError(400, 'Файл передан не полностью.');
      await fs.rename(temporary, path.join(this.directory, name));
      this.bytes += written;
      this.sizes.set(name, written);
      return { fileName: name, bytes: written };
    } finally {
      this.active--;
      this.reserved -= length;
      await fs.unlink(temporary).catch(() => undefined);
    }
  }

  async remove(name: string) {
    if (!validStoredFileName(name)) return;
    try { await fs.unlink(path.join(this.directory, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { this.pendingDeletes.add(name); console.error('Unable to delete attachment', error); return; } }
    this.pendingDeletes.delete(name);
    this.bytes -= this.sizes.get(name) ?? 0;
    this.sizes.delete(name);
  }

  get allocatedBytes() { return this.bytes + this.reserved; }
  async retryDeletes() { for (const name of this.pendingDeletes) await this.remove(name); }
}
