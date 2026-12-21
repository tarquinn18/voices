import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rename, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createAndroidReleaseReader } from '../server/androidRelease.js';

test('release fingerprint changes on atomic replacement even at the same size and timestamp', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voices-release-'));
  const file = path.join(directory, 'Voices.apk');
  await writeFile(file, 'first');
  const original = await stat(file);
  const release = createAndroidReleaseReader(file);
  const first = await release();
  assert.equal(first.sha256, createHash('sha256').update('first').digest('hex'));
  assert.equal(first.bytes, 5);
  assert.equal(first.downloadUrl, '/api/android/apk');
  const replacement = path.join(directory, 'Voices.next.apk');
  await writeFile(replacement, 'other');
  await utimes(replacement, original.atime, original.mtime);
  await rename(replacement, file);
  const next = await release();
  assert.equal(next.bytes, first.bytes);
  assert.notEqual(next.sha256, first.sha256);
  assert.equal(next.sha256, createHash('sha256').update('other').digest('hex'));
});

test('a missing release recovers when the APK is published', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voices-release-'));
  const file = path.join(directory, 'Voices.apk');
  const release = createAndroidReleaseReader(file);
  await assert.rejects(release());
  await writeFile(file, 'published');
  assert.equal((await release()).bytes, 9);
});
