import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('room admission and authenticated file API', { timeout: 20000 }, async t => {
  const pairs = new Map<string, { name: string; maxParticipants: number; numParticipants: number }>();
  const mock = createServer(async (_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (_request.url?.endsWith('/ListRooms') || _request.url?.endsWith('/CreateRoom')) {
      let raw = '';
      for await (const chunk of _request) raw += chunk;
      const options = JSON.parse(raw);
      if (_request.url.endsWith('/ListRooms')) {
        // Simulate stale aggregate counts even while two people are connected.
        response.end(JSON.stringify({ rooms: [...pairs.values()].filter(room => options.names.includes(room.name))
          .map(room => ({ ...room, numParticipants: 0 })) }));
        return;
      }
      pairs.set(options.name, { ...options, numParticipants: 0 });
      response.end(raw);
      return;
    }
    if (_request.url?.endsWith('/ListParticipants')) {
      let raw = '';
      for await (const chunk of _request) raw += chunk;
      const room = pairs.get(JSON.parse(raw).room);
      if (room) {
        response.end(JSON.stringify({ participants: Array.from({ length: room.numParticipants }, (_, i) => ({ identity: String(i) })) }));
        return;
      }
    }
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
    await t.test('two-person room disappears at capacity and reopens after departure', async () => {
      const counts = async () => (await (await fetch(base + '/api/rooms')).json()).counts;
      const join = (roomId: string) => fetch(base + '/api/connection-details', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Guest', roomId }),
      });
      for (const id of ['room-7', 'room-8']) {
        assert.equal((await counts())[id], 0);
        const ticket = await (await join(id)).json();
        const room = pairs.get(id)!;
        assert.equal(room.maxParticipants, 2);
        const claims = JSON.parse(Buffer.from(ticket.token.split('.')[1], 'base64url').toString());
        assert.deepEqual(claims.roomConfig, { maxParticipants: 2 });
        assert.equal(claims.video.room, id);
        room.numParticipants = 1;
        assert.equal((await counts())[id], 1);
        assert.equal((await join(id)).status, 200);
        room.numParticipants = 2;
        assert.equal((await join(id)).status, 409);
        assert.equal((await counts())[id], undefined);
      }
      assert.deepEqual(Object.keys(await counts()), ['room-1','room-2','room-3','room-4','room-5','room-6']);
      for (const id of ['room-8', 'room-7']) {
        const room = pairs.get(id)!;
        room.numParticipants = 1;
        assert.equal((await counts())[id], 1);
        assert.equal((await join(id)).status, 200);
        room.maxParticipants = 9;
        assert.equal((await join(id)).status, 503);
      }
    });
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
