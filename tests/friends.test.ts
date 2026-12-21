import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { installFriends } from '../server/friends.js';
import { ChatFileStore } from '../server/chatFiles.js';

test('device codes, reciprocal confirmation and persistence', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'voices-friends-test-')), 'friends.json');
  const alice = 'a'.repeat(64);
  const bob = 'b'.repeat(64);
  const stranger = 'c'.repeat(64);
  const message = { id: '00000000-0000-0000-0000-000000000001', text: 'Привет!' };
  async function start() {
    const app = express();
    app.use(express.json());
    const files = new ChatFileStore(path.join(path.dirname(file), 'files'), 1024, 0);
    const chats = installFriends(app, file, () => true, files, async () => {});
    await files.reconcile(await chats.fileNames());
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return {
      purge: chats.purgeExpiredMessages,
      files,
      async upload(code: string, token: string) {
        return fetch(`http://127.0.0.1:${address.port}/api/friends/chat/${code}/file`, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
            'X-File-Name': encodeURIComponent('../Фото.jpg') }, body: 'test',
        });
      },
      async download(code: string, id: string, token: string) {
        return fetch(`http://127.0.0.1:${address.port}/api/friends/chat/${code}/files/${id}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      },
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
      async call(suffix: string, token: string, body?: object) {
        const response = await fetch(`http://127.0.0.1:${address.port}/api/friends${suffix}`, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: body && JSON.stringify(body),
        });
        return { status: response.status, data: await response.json() };
      },
    };
  }
  const first = await start();
  try {
    assert.equal((await first.call('', 'c'.repeat(64))).status, 401);
    const a = await first.call('/profile', alice, { name: 'Alice' });
    const b = await first.call('/profile', bob, { name: 'Bob' });
    assert.match(a.data.code, /^[A-F0-9]{12}$/);
    assert.notEqual(a.data.code, b.data.code);
    assert.equal((await first.call('/profile', alice, { name: 'Alice' })).data.code, a.data.code);
    assert.equal((await first.call('/request', alice, { code: a.data.code })).status, 400);
    assert.equal((await first.call('/request', alice, { code: b.data.code.match(/.{4}/g).join('-') })).status, 200);
    assert.equal((await first.call('/request', alice, { code: b.data.code })).status, 200);
    assert.equal((await first.call('', alice)).data.contacts.length, 1);
    assert.equal((await first.call('', alice)).data.contacts[0].status, 'outgoing');
    assert.equal((await first.call('', bob)).data.contacts[0].status, 'incoming');
    assert.equal((await first.call(`/chat/${b.data.code}`, alice)).status, 403);
    assert.equal((await first.call(`/chat/${b.data.code}`, alice, message)).status, 403);
    assert.equal((await first.call('/respond', alice, { code: b.data.code, decision: 'accept' })).status, 404);
    assert.equal((await first.call('/respond', bob, { code: a.data.code, decision: 'accept' })).status, 200);
    assert.equal((await first.call('/profile', stranger, { name: 'Stranger' })).status, 200);
    assert.equal((await first.call(`/chat/${b.data.code}`, stranger)).status, 403);
    assert.equal((await first.call(`/chat/${b.data.code}`, alice, { ...message, text: ' ' })).status, 400);
    const sent = await first.call(`/chat/${b.data.code}`, alice, message);
    assert.equal(sent.status, 200);
    assert.equal(sent.data.mine, true);
    assert.deepEqual((await first.call(`/chat/${b.data.code}`, alice, message)).data, sent.data);
    const received = await first.call(`/chat/${a.data.code}`, bob);
    assert.deepEqual(received.data.messages, [{ ...sent.data, mine: false }]);
    const alicePath = `/chat/${b.data.code}/${message.id}`;
    const bobPath = `/chat/${a.data.code}/${message.id}`;
    const react = { mine: false, emoji: '❤️' };
    assert.equal((await first.call(bobPath + '/reactions', stranger, react)).status, 403);
    assert.equal((await first.call(bobPath + '/reactions', bob, { emoji: '❤️' })).status, 400);
    assert.equal((await first.call(bobPath + '/reactions', bob, { ...react, emoji: '__proto__' })).status, 400);
    assert.equal((await first.call(bobPath + '/reactions', bob, { ...react, mine: true })).status, 404);
    const reacted = await first.call(bobPath + '/reactions', bob, react);
    assert.equal(reacted.data.reactions[0].own, true);
    assert.equal(reacted.data.reactions[0].recent[0].author, 'Bob');
    assert.ok(reacted.data.reactions[0].recent[0].reactedAt >= sent.data.at);
    assert.equal((await first.call(`/chat/${b.data.code}`, alice)).data.messages[0].reactions[0].own, false);
    const both = await first.call(alicePath + '/reactions', alice, { ...react, mine: true });
    assert.equal(both.data.reactions[0].count, 2);
    assert.deepEqual(both.data.reactions[0].recent.map((item: {author: string}) => item.author), ['Bob', 'Alice']);
    const removed = await first.call(bobPath + '/reactions', bob, react);
    assert.equal(removed.data.reactions[0].count, 1);
    assert.equal(removed.data.reactions[0].own, false);
    const edit = { text: 'Исправлено' };
    assert.equal((await first.call(bobPath + '/edit', bob, edit)).status, 404);
    assert.equal((await first.call(bobPath + '/delete', bob, {})).status, 404);
    assert.equal((await first.call(alicePath + '/edit', stranger, edit)).status, 403);
    assert.equal((await first.call(alicePath + '/edit', alice, { text: ' ' })).status, 400);
    assert.equal((await first.call(alicePath + '/edit', alice, edit)).data.at, sent.data.at);
    assert.equal((await first.call(`/chat/${a.data.code}`, bob)).data.messages[0].text, edit.text);
    assert.equal((await first.call(`/chat/${a.data.code}`, bob, message)).status, 200);
    const history = (await first.call(`/chat/${a.data.code}`, bob)).data.messages;
    assert.equal(history[0].reactions[0].recent[0].author, 'Alice');
    assert.deepEqual(history[1].reactions, []);
    assert.deepEqual((await first.call(alicePath + '/reactions', alice, { ...react, mine: true })).data.reactions, []);
    assert.equal((await first.call(bobPath + '/delete', bob, {})).status, 200);
    assert.deepEqual((await first.call(`/chat/${b.data.code}`, alice)).data.messages, [{ ...sent.data, ...edit }]);
    assert.equal((await first.upload(b.data.code, stranger)).status, 403);
    const uploaded = await (await first.upload(b.data.code, alice)).json();
    assert.deepEqual(uploaded.attachment, { name: 'Фото.jpg', bytes: 4 });
    assert.equal((await first.call(`/chat/${a.data.code}/${uploaded.id}/reactions`, bob, react)).status, 200);
    assert.equal((await first.download(a.data.code, uploaded.id, stranger)).status, 403);
    assert.equal(await (await first.download(a.data.code, uploaded.id, bob)).text(), 'test');
    assert.equal((await first.call(`/chat/${b.data.code}/${uploaded.id}/edit`, alice, edit)).status, 400);
  } finally { await first.close(); }
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.directMessages.unshift({ ...saved.directMessages[0], text: 'expired', at: Date.now() - 86_400_000 });
  await writeFile(file, JSON.stringify(saved));
  const restarted = await start();
  try {
    await restarted.purge();
    const cleaned = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(cleaned.directMessages, saved.directMessages.slice(1));
    assert.deepEqual(cleaned.profiles, saved.profiles);
    assert.deepEqual(cleaned.links, saved.links);
    assert.equal((await restarted.call('', alice)).data.contacts[0].status, 'friend');
    assert.equal((await restarted.call('', bob)).data.contacts[0].status, 'friend');
    assert.equal((await restarted.call('/push-token', bob, { token: 'test_registration_token_0123456789' })).status, 200);
    assert.equal((await restarted.call('', alice)).data.contacts[0].pushToken, undefined);
    const code = (await restarted.call('', bob)).data.profile.code;
    const aliceCode = (await restarted.call('', alice)).data.profile.code;
    assert.equal((await restarted.call(`/chat/${code}`, alice)).data.messages[0].text, 'Исправлено');
    const id = cleaned.directMessages[1].id;
    assert.equal((await restarted.call(`/chat/${code}`, alice)).data.messages[1].reactions[0].recent[0].author, 'Bob');
    assert.equal(await (await restarted.download(code, id, alice)).text(), 'test');
    assert.equal((await restarted.call(`/chat/${code}/clear`, alice, {})).status, 400);
    assert.equal((await restarted.call(`/chat/${code}/clear`, stranger, { confirm: true })).status, 403);
    assert.equal((await restarted.call(`/chat/${code}/clear`, alice, { confirm: true })).status, 200);
    assert.deepEqual((await restarted.call(`/chat/${aliceCode}`, bob)).data.messages, []);
    assert.equal((await restarted.call(`/chat/${aliceCode}/${id}/reactions`, bob, { mine: false, emoji: '👍' })).status, 404);
    assert.equal((await restarted.download(code, id, alice)).status, 404);
    assert.equal(restarted.files.allocatedBytes, 0);
    assert.equal((await restarted.upload(code, alice)).status, 200);
    assert.equal((await restarted.call('/remove', alice, { code })).status, 200);
    assert.equal(restarted.files.allocatedBytes, 0);
    assert.equal((await restarted.call('', alice)).data.contacts.length, 0);
    assert.equal((await restarted.call('', bob)).data.contacts.length, 0);
    assert.equal((await restarted.call('/invite', alice, { code })).status, 403);
    assert.equal((await restarted.call(`/chat/${aliceCode}`, bob)).status, 403);
    assert.equal((await restarted.call('/request', alice, { code })).status, 200);
    assert.equal((await restarted.call('/respond', bob, { code: aliceCode, decision: 'accept' })).status, 200);
    assert.deepEqual((await restarted.call(`/chat/${code}`, alice)).data.messages, []);
  } finally { await restarted.close(); }
});
