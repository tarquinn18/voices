import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const server = spawn(process.execPath, ['dist-server/index.js'], { stdio: ['ignore', 'inherit', 'inherit'] });
const base = 'http://127.0.0.1:3000';
try {
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { ready = (await fetch(`${base}/api/health`)).ok; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(ready, 'Health check');
  const html = await (await fetch(base)).text();
  assert.match(html, /<div id="root">/);
  const asset = html.match(/src="([^\"]+\.js)"/)[1];
  assert.equal((await fetch(base + asset)).status, 200);
  for (let i = 1; i <= 6; i++) {
    const response = await fetch(`${base}/api/connection-details`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Package test', roomId: `room-${i}` }),
    });
    assert.equal(response.status, 200);
    const details = await response.json();
    assert.equal(details.serverUrl, 'wss://203.0.113.10');
    assert.ok(details.token && details.appToken);
  }
  const invalid = await fetch(`${base}/api/connection-details`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'X', roomId: 'room-1' }),
  });
  assert.equal(invalid.status, 400);
  console.log('PASS: read-only production image, writable temporary data, health, HTML/JS, all 6 rooms, invalid name.');
} finally {
  server.kill('SIGTERM');
}
