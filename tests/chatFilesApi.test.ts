import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('file API requires room authentication, persists attachments and deletes bytes with the message', { timeout: 20000 }, async () => {
  const mock = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ participants: [{ identity: 'alice', name: 'Alice' }] }));
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const mockAddress = mock.address(); assert.ok(mockAddress && typeof mockAddress !== 'string');
  const portProbe = createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const address = portProbe.address(); assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => portProbe.close(() => resolve()));
  const data = await mkdtemp(path.join(tmpdir(), 'voices-file-api-'));
  const secret = 'test-secret-for-voices-api-integration';
  const child = spawn(process.execPath, [path.join(process.cwd(), '.test-dist/server/index.js')], {
    env: { ...process.env, NODE_ENV: 'test', PORT: String(address.port), CHAT_DATA_PATH: path.join(data, 'chat.json'),
      LIVEKIT_API_KEY: 'testkey', LIVEKIT_API_SECRET: secret, LIVEKIT_URL: `ws://127.0.0.1:${mockAddress.port}`,
      LIVEKIT_INTERNAL_URL: `http://127.0.0.1:${mockAddress.port}`, CHAT_FILES_MIN_FREE_MB: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let logs = ''; child.stdout.on('data', chunk => { logs += String(chunk); }); child.stderr.on('data', chunk => { logs += String(chunk); });
  function token(roomId: string, identity = 'alice') {
    const body = Buffer.from(JSON.stringify({ roomId, identity, expiresAt: Date.now() + 60000 })).toString('base64url');
    return `Bearer ${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
  }
  const base = `http://127.0.0.1:${address.port}`;
  const auth = { Authorization: token('room-1') };
  try {
    for (let attempt = 0; !logs.includes('Call app is listening'); attempt++) {
      assert.ok(attempt < 100 && child.exitCode === null, logs || 'Server startup timeout');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await fetch(`${base}/api/chat/file`, { method: 'POST' })).status, 401);
    const upload = await fetch(`${base}/api/chat/file`, { method: 'POST', headers: { ...auth,
      'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('../Тест.txt') }, body: 'hello world' });
    assert.equal(upload.status, 201, await upload.clone().text());
    const message = await upload.json() as { id: string; attachment: { name: string; bytes: number; url: string } };
    assert.equal(message.attachment.name, 'Тест.txt');
    assert.equal(message.attachment.bytes, 11);
    assert.equal((await fetch(base + message.attachment.url)).status, 401);
    assert.equal((await fetch(base + message.attachment.url, { headers: { Authorization: token('room-2') } })).status, 404);
    const download = await fetch(base + message.attachment.url, { headers: auth });
    assert.equal(await download.text(), 'hello world');
    assert.match(download.headers.get('Content-Disposition')!, /attachment/);
    assert.equal(download.headers.get('Cache-Control'), 'private, no-store');
    const saved = JSON.parse(await readFile(path.join(data, 'chat.json'), 'utf8'));
    assert.equal(saved[0].attachment.bytes, 11);
    const post = (url: string, text: string, authorization = auth.Authorization) => fetch(base + url, {
      method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'room-1', text }),
    });
    assert.equal((await post(`/api/chat/${message.id}/edit`, 'text')).status, 400);
    const original = await (await post('/api/chat', 'before')).json();
    const editUrl = `/api/chat/${original.id}/edit`;
    assert.equal((await post(editUrl, 'after', token('room-1', 'bob'))).status, 403);
    assert.equal((await post(editUrl, 'after', token('room-2'))).status, 404);
    assert.equal((await post(editUrl, '  ')).status, 400);
    const edited = await (await post(editUrl, 'after')).json();
    assert.deepEqual(edited, { ...original, text: 'after' });
    assert.equal((await fetch(`${base}/api/chat/${original.id}`, { method: 'DELETE', headers: auth })).status, 204);
    assert.equal((await fetch(`${base}/api/chat/${message.id}`, { method: 'DELETE', headers: { Authorization: token('room-1', 'bob') } })).status, 403);
    assert.equal((await fetch(`${base}/api/chat/${message.id}`, { method: 'DELETE', headers: auth })).status, 204);
    assert.equal((await fetch(base + message.attachment.url, { headers: auth })).status, 404);
    await assert.rejects(readFile(path.join(data, 'files', saved[0].attachment.fileName)));
    // A forged-looking URL cannot escape the private attachment directory.
    assert.equal((await fetch(`${base}/api/chat/files/not-a-message`, { headers: auth })).status, 404);
  } finally {
    child.kill();
    mock.closeAllConnections();
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
});
