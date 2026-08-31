import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const app = express();
// The app is reachable only through Caddy, so the one proxy hop supplies the client address.
app.set('trust proxy', 1);
const port = Number(process.env.PORT ?? 3000);
const roomIds = new Set(['room-1', 'room-2', 'room-3', 'room-4', 'room-5', 'room-6']);
const livekitUrl = process.env.LIVEKIT_URL ?? 'ws://localhost:7880';
const livekitInternalUrl = process.env.LIVEKIT_INTERNAL_URL ?? livekitUrl.replace(/^ws/, 'http');
const apiKey = process.env.LIVEKIT_API_KEY ?? 'devkey';
const apiSecret = process.env.LIVEKIT_API_SECRET ?? 'development-livekit-secret-change-me-2026';
const roomService = new RoomServiceClient(livekitInternalUrl, apiKey, apiSecret);
const screenShareLocks = new Map<string, { identity: string; expiresAt: number }>();
const chatDataPath = process.env.CHAT_DATA_PATH ?? path.join(process.cwd(), 'data', 'chat.json');
const chatImagesDirectory = path.join(path.dirname(chatDataPath), 'images');
const knownNamesPath = path.join(path.dirname(chatDataPath), 'known-names.json');
const chatRetentionMs = 24 * 60 * 60 * 1000;
const knownNameRetentionMs = 30 * 24 * 60 * 60 * 1000;
type StoredChatMessage = { id: string; roomId: string; author: string; text: string; sentAt: number; identity?: string; imageFileName?: string };
type KnownName = { name: string; lastSeenAt: number };
let chatMessages: StoredChatMessage[] = [];
let chatSaveQueue = Promise.resolve();
let knownNames: Record<string, KnownName> = {};
let knownNamesSaveQueue = Promise.resolve();

app.use(express.json({ limit: '7mb' }));

const telemetryEvents = new Set([
  'joined',
  'reconnecting',
  'reconnected',
  'disconnected',
  'browser-offline',
  'browser-online',
  'media-devices-error',
  'connection-quality',
]);

app.post('/api/telemetry', (request, response) => {
  const { roomId, identity } = readRoomAndIdentity(request.body);
  const requestBody = request.body as { event?: unknown; detail?: unknown } | undefined;
  const event = typeof requestBody?.event === 'string' ? requestBody.event : '';
  const detail = typeof requestBody?.detail === 'string' ? requestBody.detail.slice(0, 160) : '';
  if (!roomIds.has(roomId) || !identity || !telemetryEvents.has(event)) {
    response.status(400).end();
    return;
  }
  const participantId = identity.split(':', 1)[0];
  console.info(JSON.stringify({ type: 'call-telemetry', at: new Date().toISOString(), event, detail, roomId, participantId, networkKey: getNetworkKey(request) }));
  response.status(204).end();
});

app.get('/api/rooms', async (_request, response) => {
  try {
    const activeRooms = await roomService.listRooms([...roomIds]);
    const counts = Object.fromEntries([...roomIds].map((roomId) => [roomId, 0]));
    activeRooms.forEach((room) => { counts[room.name] = room.numParticipants; });
    response.json({ counts });
  } catch (error) {
    console.warn('Unable to read room participant counts', error);
    response.status(503).json({ error: 'Не удалось получить список комнат.' });
  }
});

async function loadChatMessages() {
  try {
    const serialized = await fs.readFile(chatDataPath, 'utf8');
    const parsed = JSON.parse(serialized) as unknown;
    if (Array.isArray(parsed)) {
      chatMessages = parsed.filter((message): message is StoredChatMessage => Boolean(
        message && typeof message === 'object'
        && typeof (message as StoredChatMessage).id === 'string'
        && typeof (message as StoredChatMessage).roomId === 'string'
        && typeof (message as StoredChatMessage).author === 'string'
        && typeof (message as StoredChatMessage).text === 'string'
        && typeof (message as StoredChatMessage).sentAt === 'number',
      ));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Unable to load chat history', error);
  }
  purgeExpiredChatMessages();
}

function getNetworkKey(request: express.Request) {
  return crypto.createHash('sha256').update(request.ip ?? '').digest('hex');
}

function purgeKnownNames() {
  const cutoff = Date.now() - knownNameRetentionMs;
  const nextNames = Object.fromEntries(Object.entries(knownNames).filter(([, record]) => record.lastSeenAt >= cutoff));
  const changed = Object.keys(nextNames).length !== Object.keys(knownNames).length;
  knownNames = nextNames;
  return changed;
}

async function loadKnownNames() {
  try {
    const serialized = await fs.readFile(knownNamesPath, 'utf8');
    const parsed = JSON.parse(serialized) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const validRecords: Array<[string, KnownName]> = [];
      Object.entries(parsed).forEach(([networkKey, record]) => {
        if (record && typeof record === 'object'
          && typeof (record as KnownName).name === 'string'
          && (record as KnownName).name.trim().length >= 2
          && (record as KnownName).name.length <= 32
          && typeof (record as KnownName).lastSeenAt === 'number') {
          validRecords.push([networkKey, record as KnownName]);
        }
      });
      knownNames = Object.fromEntries(validRecords);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Unable to load remembered names', error);
  }
  purgeKnownNames();
}

function saveKnownNames() {
  knownNamesSaveQueue = knownNamesSaveQueue.then(async () => {
    await fs.mkdir(path.dirname(knownNamesPath), { recursive: true });
    const temporaryPath = `${knownNamesPath}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(knownNames), 'utf8');
    await fs.rename(temporaryPath, knownNamesPath);
  }).catch((error) => console.error('Unable to save remembered names', error));
  return knownNamesSaveQueue;
}

async function rememberName(request: express.Request, name: string) {
  await knownNamesReady;
  if (purgeKnownNames()) await saveKnownNames();
  knownNames[getNetworkKey(request)] = { name, lastSeenAt: Date.now() };
  await saveKnownNames();
}

function purgeExpiredChatMessages() {
  const cutoff = Date.now() - chatRetentionMs;
  const expiredMessages = chatMessages.filter((message) => message.sentAt < cutoff);
  chatMessages = chatMessages.filter((message) => message.sentAt >= cutoff);
  expiredMessages.forEach((message) => {
    if (message.imageFileName) void fs.unlink(path.join(chatImagesDirectory, message.imageFileName)).catch(() => undefined);
  });
  return expiredMessages.length > 0;
}

function saveChatMessages() {
  chatSaveQueue = chatSaveQueue.then(async () => {
    await fs.mkdir(path.dirname(chatDataPath), { recursive: true });
    const temporaryPath = `${chatDataPath}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(chatMessages), 'utf8');
    await fs.rename(temporaryPath, chatDataPath);
  }).catch((error) => console.error('Unable to save chat history', error));
  return chatSaveQueue;
}

const chatReady = loadChatMessages();
const knownNamesReady = loadKnownNames();
setInterval(() => {
  if (purgeExpiredChatMessages()) void saveChatMessages();
  if (purgeKnownNames()) void saveKnownNames();
}, 60 * 60 * 1000).unref();

function readRoomAndIdentity(body: unknown) {
  const requestBody = body as { roomId?: unknown; identity?: unknown } | undefined;
  const roomId = typeof requestBody?.roomId === 'string' ? requestBody.roomId : '';
  const identity = typeof requestBody?.identity === 'string' ? requestBody.identity : '';
  return { roomId, identity };
}

app.get('/api/remembered-name', async (request, response) => {
  await knownNamesReady;
  if (purgeKnownNames()) await saveKnownNames();
  response.json({ name: knownNames[getNetworkKey(request)]?.name ?? '' });
});

app.post('/api/remembered-name', async (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
  if (name.length < 2 || name.length > 32) {
    response.status(400).json({ error: 'Имя должно содержать от 2 до 32 символов.' });
    return;
  }
  await rememberName(request, name);
  response.status(204).end();
});

app.post('/api/screen-share/claim', (request, response) => {
  const { roomId, identity } = readRoomAndIdentity(request.body);
  if (!roomIds.has(roomId) || !identity || identity.length > 100) {
    response.status(400).json({ error: 'Некорректная комната или участник.' });
    return;
  }

  const existingLock = screenShareLocks.get(roomId);
  if (existingLock && existingLock.expiresAt > Date.now() && existingLock.identity !== identity) {
    response.status(409).json({ error: 'Другой участник уже демонстрирует экран.' });
    return;
  }

  // The client releases this lock when sharing ends. The expiry also protects the room if a browser crashes.
  screenShareLocks.set(roomId, { identity, expiresAt: Date.now() + 2 * 60 * 60 * 1000 });
  response.json({ ok: true });
});

app.post('/api/screen-share/release', (request, response) => {
  const { roomId, identity } = readRoomAndIdentity(request.body);
  const existingLock = screenShareLocks.get(roomId);
  if (existingLock?.identity === identity) screenShareLocks.delete(roomId);
  response.status(204).end();
});

app.get('/api/chat', async (request, response) => {
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  if (!roomIds.has(roomId)) {
    response.status(400).json({ error: 'Выберите одну из доступных комнат.' });
    return;
  }
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  response.json({ messages: chatMessages.filter((message) => message.roomId === roomId).map(toChatResponse) });
});

app.post('/api/chat', async (request, response) => {
  const { roomId, identity } = readRoomAndIdentity(request.body);
  const requestBody = request.body as { name?: unknown; text?: unknown } | undefined;
  const author = typeof requestBody?.name === 'string' ? requestBody.name.trim() : '';
  const text = typeof requestBody?.text === 'string' ? requestBody.text.trim() : '';
  if (!roomIds.has(roomId) || !identity || !author || author.length > 32 || !text || text.length > 500) {
    response.status(400).json({ error: 'Некорректное сообщение.' });
    return;
  }
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  const message: StoredChatMessage = { id: crypto.randomUUID(), roomId, author, text, sentAt: Date.now(), identity };
  chatMessages.push(message);
  await saveChatMessages();
  response.status(201).json(toChatResponse(message));
});

app.post('/api/chat/image', async (request, response) => {
  const { roomId, identity } = readRoomAndIdentity(request.body);
  const requestBody = request.body as { name?: unknown; dataUrl?: unknown } | undefined;
  const author = typeof requestBody?.name === 'string' ? requestBody.name.trim() : '';
  const dataUrl = typeof requestBody?.dataUrl === 'string' ? requestBody.dataUrl : '';
  const matchedImage = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!roomIds.has(roomId) || !identity || !author || author.length > 32 || !matchedImage) {
    response.status(400).json({ error: 'Некорректная картинка.' });
    return;
  }
  const image = Buffer.from(matchedImage[2], 'base64');
  if (!image.length || image.length > 5 * 1024 * 1024) {
    response.status(400).json({ error: 'Картинка должна быть не больше 5 МБ.' });
    return;
  }
  const extension = matchedImage[1] === 'image/jpeg' ? 'jpg' : matchedImage[1].slice('image/'.length);
  const imageFileName = `${crypto.randomUUID()}.${extension}`;
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  await fs.mkdir(chatImagesDirectory, { recursive: true });
  await fs.writeFile(path.join(chatImagesDirectory, imageFileName), image);
  const message: StoredChatMessage = { id: crypto.randomUUID(), roomId, author, text: '', sentAt: Date.now(), identity, imageFileName };
  chatMessages.push(message);
  await saveChatMessages();
  response.status(201).json(toChatResponse(message));
});

app.delete('/api/chat/:messageId', async (request, response) => {
  const { identity } = readRoomAndIdentity(request.body);
  const messageIndex = chatMessages.findIndex((message) => message.id === request.params.messageId);
  if (!identity || messageIndex < 0) {
    response.status(404).end();
    return;
  }
  const message = chatMessages[messageIndex];
  if (message.identity !== identity) {
    response.status(403).json({ error: 'Можно удалить только собственное сообщение из текущего подключения.' });
    return;
  }
  chatMessages.splice(messageIndex, 1);
  if (message.imageFileName) await fs.unlink(path.join(chatImagesDirectory, message.imageFileName)).catch(() => undefined);
  await saveChatMessages();
  response.status(204).end();
});

function toChatResponse(message: StoredChatMessage) {
  return { id: message.id, author: message.author, text: message.text, sentAt: message.sentAt, imageUrl: message.imageFileName ? `/api/chat-images/${message.imageFileName}` : undefined };
}

app.post('/api/connection-details', async (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
  const roomName = typeof request.body?.roomId === 'string' ? request.body.roomId : '';

  if (name.length < 2 || name.length > 32) {
    response.status(400).json({ error: 'Введите имя длиной от 2 до 32 символов.' });
    return;
  }
  if (!roomIds.has(roomName)) {
    response.status(400).json({ error: 'Выберите одну из доступных комнат.' });
    return;
  }

  await rememberName(request, name);

  const identity = `${crypto.randomUUID()}:${name}`;
  const token = new AccessToken(apiKey, apiSecret, {
    identity,
    name,
    ttl: '2h',
  });

  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    canUpdateOwnMetadata: true,
  });

  response.json({ token: await token.toJwt(), serverUrl: livekitUrl, identity });
});

const staticDirectory = path.join(process.cwd(), 'dist');
app.use('/api/chat-images', express.static(chatImagesDirectory, { fallthrough: false, maxAge: '1d' }));
app.use(express.static(staticDirectory));
app.get('/*splat', (_request, response) => response.sendFile(path.join(staticDirectory, 'index.html')));

app.listen(port, '0.0.0.0', () => {
  console.log(`Call app is listening on http://localhost:${port}`);
});
