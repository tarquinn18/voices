const baseUrl = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:3000';

async function status(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, options);
  return response.status;
}

const unauthorized = await status('/api/chat?roomId=room-1');
const connectionResponse = await fetch(`${baseUrl}/api/connection-details`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'Проверка сервера', roomId: 'room-1' }),
});
const connection = await connectionResponse.json();
const authorizedHeaders = { Authorization: `Bearer ${connection.appToken}` };
const result = {
  page: await status('/'),
  health: await status('/api/health'),
  rooms: await status('/api/rooms'),
  unauthorized,
  tokenPresent: Boolean(connection.appToken),
  authorized: await status('/api/chat?roomId=room-1', { headers: authorizedHeaders }),
  wrongRoom: await status('/api/chat?roomId=room-2', { headers: authorizedHeaders }),
  forged: await status('/api/chat?roomId=room-1', { headers: { Authorization: 'Bearer forged.value' } }),
  detachedWrite: await status('/api/chat', {
    method: 'POST',
    headers: { ...authorizedHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: 'room-1', text: 'Это сообщение не должно сохраниться' }),
  }),
};

console.log(JSON.stringify(result));
if (result.page !== 200 || result.health !== 200 || result.rooms !== 200 || result.unauthorized !== 401 || !result.tokenPresent
  || result.authorized !== 200 || result.wrongRoom !== 401 || result.forged !== 401 || result.detachedWrite !== 409) process.exitCode = 1;
