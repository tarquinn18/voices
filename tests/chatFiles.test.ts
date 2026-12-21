import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, writeFile, utimes, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ChatFileStore, FileStorageError, FILE_RETENTION_MS, MAX_FILE_BYTES, safeAttachmentName } from '../server/chatFiles.js';

const directory = () => mkdtemp(path.join(tmpdir(), 'voices-files-'));
test('streams, accounts for capacity, deletes files and reconciles restart leftovers', async () => {
  const dir = await directory();
  const store = new ChatFileStore(dir, 10, 0, async () => 1000);
  await store.reconcile(new Set());
  const stored = await store.upload(Readable.from(['hello']), 5);
  assert.equal(await readFile(path.join(dir, stored.fileName), 'utf8'), 'hello');
  await assert.rejects(store.upload(Readable.from(['123456']), 6), (e: unknown) => e instanceof FileStorageError && e.status === 507);
  await writeFile(path.join(dir, 'orphan.part'), 'partial');
  const restarted = new ChatFileStore(dir, 10, 0, async () => 1000);
  await restarted.reconcile(new Set([stored.fileName]));
  assert.deepEqual(await readdir(dir), [stored.fileName]);
  await restarted.remove(stored.fileName);
  await restarted.upload(Readable.from(['1234567890']), 10);
});

test('quota reservations block simultaneous oversubscription and low free disk rejects upload', async () => {
  const dir = await directory();
  const store = new ChatFileStore(dir, 10, 0, async () => 1000);
  await store.reconcile(new Set());
  const pending = new PassThrough();
  const first = store.upload(pending, 8);
  await assert.rejects(store.upload(Readable.from(['123']), 3), (e: unknown) => e instanceof FileStorageError && e.status === 507);
  pending.end('12345678'); await first;
  const low = new ChatFileStore(dir, 100, 100, async () => 100);
  await assert.rejects(low.upload(Readable.from(['x']), 1), (e: unknown) => e instanceof FileStorageError && e.status === 507);
});

test('rejects large, partial and interrupted uploads without leaving files or leaked quota', async () => {
  const dir = await directory();
  const store = new ChatFileStore(dir, MAX_FILE_BYTES * 2, 0, async () => MAX_FILE_BYTES * 3);
  await store.reconcile(new Set());
  await assert.rejects(store.upload(Readable.from([]), MAX_FILE_BYTES + 1));
  await assert.rejects(store.upload(Readable.from(['x']), 2));
  await assert.rejects(store.upload(Readable.from(['long']), 1));
  const broken = new Readable({ read() { this.destroy(new Error('interrupted')); } });
  await assert.rejects(store.upload(broken, 2));
  assert.deepEqual(await readdir(dir), []);
  await store.upload(Readable.from(['ok']), 2);
});

test('removes expired attachments on restart, even if a stale message refers to them', async () => {
  const dir = await directory();
  const name = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.bin';
  await writeFile(path.join(dir, name), 'expired');
  const old = new Date(Date.now() - FILE_RETENTION_MS - 1000);
  await utimes(path.join(dir, name), old, old);
  await new ChatFileStore(dir).reconcile(new Set([name]));
  assert.deepEqual(await readdir(dir), []);
  assert.equal(safeAttachmentName('../../bad\r\nname.exe'), 'badname.exe');
});
