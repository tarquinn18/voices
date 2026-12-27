import crypto from 'node:crypto';
import { allowedChatReactions } from './chatReactions.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createServer } from 'node:http';
import { installLocalSignaling } from './localSignaling.js';
import { installFriends } from './friends.js';
import { createAndroidReleaseReader } from './androidRelease.js';
import { ChatFileStore, FileStorageError, MAX_FILE_BYTES, safeAttachmentName, validStoredFileName } from './chatFiles.js';
import { AccessToken, type RoomConfiguration, RoomServiceClient } from 'livekit-server-sdk';

const app = express();
const httpServer = createServer(app);
// The app is reachable only through Caddy, so the one proxy hop supplies the client address.
app.set('trust proxy', 1);
const port = Number(process.env.PORT ?? 3000);
const pairRooms = new Set(['room-7', 'room-8']);
const roomIds = new Set(['room-1', 'room-2', 'room-3', 'room-4', 'room-5', 'room-6', ...pairRooms]);
const livekitUrl = process.env.LIVEKIT_URL ?? 'ws://localhost:7880';
const livekitLocalUrl = process.env.LIVEKIT_LOCAL_URL;
const livekitLocalHostname = livekitLocalUrl ? new URL(livekitLocalUrl).hostname : undefined;
const livekitInternalUrl = process.env.LIVEKIT_INTERNAL_URL ?? livekitUrl.replace(/^ws/, 'http');
if (livekitLocalHostname && process.env.LIVEKIT_LOCAL_MEDIA_IP && process.env.LIVEKIT_PUBLIC_MEDIA_IP) {
  installLocalSignaling(app, httpServer, {
    hostname: livekitLocalHostname, localIp: process.env.LIVEKIT_LOCAL_MEDIA_IP,
    publicIp: process.env.LIVEKIT_PUBLIC_MEDIA_IP, upstream: livekitInternalUrl,
  });
}
const apiKey = process.env.LIVEKIT_API_KEY ?? 'devkey';
const apiSecret = process.env.LIVEKIT_API_SECRET ?? 'development-livekit-secret-change-me-2026';
if (process.env.NODE_ENV === 'production') {
  if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET || apiSecret.length < 32 || apiKey === 'devkey') {
    throw new Error('Production requires explicit, non-development LiveKit credentials.');
  }
  if (!/^wss:\/\//.test(livekitUrl) || !/^https?:\/\//.test(livekitInternalUrl)) {
    throw new Error('Production LiveKit URLs are invalid.');
  }
}
const roomService = new RoomServiceClient(livekitInternalUrl, apiKey, apiSecret);
const screenShareLocks = new Map<string, { identity: string; expiresAt: number }>();
const musicModeLocks = new Map<string, { identity: string; ownerName: string; expiresAt: number }>();
const chatDataPath = process.env.CHAT_DATA_PATH ?? path.join(process.cwd(), 'data', 'chat.json');
const chatImagesDirectory = path.join(path.dirname(chatDataPath), 'images');
const positiveMegabytes = (value: string | undefined, fallback: number) => value && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) * 1024 * 1024 : fallback;
const chatFiles = new ChatFileStore(path.join(path.dirname(chatDataPath), 'files'),
  positiveMegabytes(process.env.CHAT_FILES_QUOTA_MB, 200 * 1024 * 1024),
  positiveMegabytes(process.env.CHAT_FILES_MIN_FREE_MB, 1024 * 1024 * 1024), undefined, () => totalChatImageBytes);
const androidApkPath = path.resolve(path.dirname(chatDataPath), 'downloads', 'Voices.apk');
const readAndroidRelease = createAndroidReleaseReader(androidApkPath);
const knownNamesPath = path.join(path.dirname(chatDataPath), 'known-names.json');
const chatRetentionMs = 24 * 60 * 60 * 1000;
const knownNameRetentionMs = 365 * 24 * 60 * 60 * 1000;
const profileCookieName = 'call_app_profile';
const profileCookieMaxAgeMs = 365 * 24 * 60 * 60 * 1000;
const adminPin = process.env.ADMIN_PIN ?? '';
const adminAttempts = new Map<string, { failures: number; blockedUntil: number }>();
const requestLimits = new Map<string, { count: number; resetAt: number }>();
const appSessionTtlMs = 12 * 60 * 60 * 1000;
const featureLockLeaseMs = 2 * 60 * 1000;
const maxMessagesPerRoom = 500;
const maxChatImageBytes = 500 * 1024 * 1024;
const maxRoomImageBytes = 100 * 1024 * 1024;
type StoredReaction = { identity: string; author: string; reactedAt: number };
type StoredReactionEntry = string | StoredReaction;
type StoredChatMessage = { id: string; roomId: string; author: string; text: string; sentAt: number; identity?: string; imageFileName?: string; imageBytes?: number; attachment?: { fileName: string; name: string; bytes: number }; reactions?: Record<string, StoredReactionEntry[]> };
type KnownName = { name: string; lastSeenAt: number };
type AppSession = { identity: string; roomId: string; expiresAt: number };
let chatMessages: StoredChatMessage[] = [];
let chatSaveQueue = Promise.resolve();
let knownNames: Record<string, KnownName> = {};
let knownNamesSaveQueue = Promise.resolve();
let totalChatImageBytes = 0;

app.disable('x-powered-by');
app.use((_request, response, next) => {
  response.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});
// Images arrive as base64 and need a larger parser limit. Every other endpoint
// accepts only small control messages.
app.use('/api/chat/image', (request, response, next) => {
  if (allowRequest(request, response, 'chat-image-body', 15, 60 * 60 * 1000)) next();
});
app.use('/api/chat/image', express.json({ limit: '7mb' }));
app.use(express.json({ limit: '64kb' }));

function createAppSessionToken(session: AppSession) {
  const payload = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', apiSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function readAppSession(request: express.Request, header = 'authorization'): AppSession | undefined {
  const authorization = request.get(header) ?? '';
  if (!authorization.startsWith('Bearer ')) return undefined;
  const [payload, signature, extra] = authorization.slice('Bearer '.length).split('.');
  if (!payload || !signature || extra) return undefined;
  const expectedSignature = crypto.createHmac('sha256', apiSecret).update(payload).digest();
  let submittedSignature: Buffer;
  try {
    submittedSignature = Buffer.from(signature, 'base64url');
  } catch {
    return undefined;
  }
  if (submittedSignature.length !== expectedSignature.length || !crypto.timingSafeEqual(submittedSignature, expectedSignature)) return undefined;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<AppSession>;
    if (typeof session.identity !== 'string' || !session.identity || session.identity.length > 100
      || typeof session.roomId !== 'string' || !roomIds.has(session.roomId)
      || typeof session.expiresAt !== 'number' || session.expiresAt <= Date.now()) return undefined;
    return session as AppSession;
  } catch {
    return undefined;
  }
}

function requireAppSession(request: express.Request, response: express.Response, requestedRoomId?: string) {
  const session = readAppSession(request);
  if (!session || (requestedRoomId !== undefined && requestedRoomId !== session.roomId)) {
    response.status(401).json({ error: 'Подключение устарело. Перезайдите в комнату.' });
    return undefined;
  }
  return session;
}

function allowRequest(request: express.Request, response: express.Response, bucket: string, limit: number, windowMs: number) {
  const now = Date.now();
  // Keep the network key in the bucket even for authenticated calls so an
  // attacker cannot bypass the limit by minting many anonymous sessions.
  const key = `${bucket}:${getNetworkKey(request)}`;
  const current = requestLimits.get(key);
  const next = !current || current.resetAt <= now ? { count: 1, resetAt: now + windowMs } : { ...current, count: current.count + 1 };
  requestLimits.set(key, next);
  if (next.count <= limit) return true;
  response.set('Retry-After', String(Math.max(1, Math.ceil((next.resetAt - now) / 1000))));
  response.status(429).json({ error: 'Слишком много запросов. Попробуйте немного позже.' });
  return false;
}

const telemetryEvents = new Set([
  'joined',
  'reconnecting',
  'reconnected',
  'disconnected',
  'browser-offline',
  'browser-online',
  'media-devices-error',
  'active-device-changed',
  'connection-quality',
  'browser-noise-settings',
  'music-mode-settings',
  'camera-buffer-repack',
]);

app.post('/api/telemetry', (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'telemetry', 180, 60 * 1000)) return;
  const requestBody = request.body as { event?: unknown; detail?: unknown } | undefined;
  const event = typeof requestBody?.event === 'string' ? requestBody.event : '';
  const detail = typeof requestBody?.detail === 'string' ? requestBody.detail.slice(0, 160) : '';
  if (!telemetryEvents.has(event)) {
    response.status(400).end();
    return;
  }
  const participantId = session.identity.split(':', 1)[0];
  console.info(JSON.stringify({ type: 'call-telemetry', at: new Date().toISOString(), event, detail, roomId, participantId, networkKey: getNetworkKey(request) }));
  response.status(204).end();
});

const directChats = installFriends(app, path.join(path.dirname(chatDataPath), 'friends.json'), allowRequest, chatFiles, () => chatReady, async request => {
  const session = readAppSession(request, 'x-voices-call-token');
  if (!session) return undefined;
  const name = await getParticipantDisplayName(session.roomId, session.identity);
  return name ? { roomId: session.roomId, name } : undefined;
});

app.get('/api/rooms', async (_request, response) => {
  try {
    const activeRooms = await roomService.listRooms([...roomIds]);
    const counts = Object.fromEntries([...roomIds].map((roomId) => [roomId, 0]));
    await Promise.all(activeRooms.map(async room => {
      if (!roomIds.has(room.name)) return;
      if (!pairRooms.has(room.name)) {
        counts[room.name] = room.numParticipants;
        return;
      }
      // ListRooms can lag behind joins and departures by several seconds.
      try {
        const participants = await roomService.listParticipants(room.name);
        if (participants.length >= 2) delete counts[room.name];
        else counts[room.name] = participants.length;
      } catch {
        delete counts[room.name];
      }
    }));
    response.set('Cache-Control', 'no-store');
    response.json({ counts });
  } catch (error) {
    console.warn('Unable to read room participant counts', error);
    response.status(503).json({ error: 'Не удалось получить список комнат.' });
  }
});

app.get('/api/health', async (_request, response) => {
  try {
    await Promise.all([chatReady, knownNamesReady]);
    response.json({ status: 'ok' });
  } catch {
    response.status(503).json({ status: 'unavailable' });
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
        && roomIds.has((message as StoredChatMessage).roomId)
        && typeof (message as StoredChatMessage).author === 'string'
        && (message as StoredChatMessage).author.length >= 2
        && (message as StoredChatMessage).author.length <= 32
        && typeof (message as StoredChatMessage).text === 'string'
        && (message as StoredChatMessage).text.length <= 500
        && typeof (message as StoredChatMessage).sentAt === 'number'
        && ((message as StoredChatMessage).identity === undefined || (typeof (message as StoredChatMessage).identity === 'string' && (message as StoredChatMessage).identity!.length <= 100))
        && ((message as StoredChatMessage).imageFileName === undefined || /^[0-9a-f-]{36}\.(?:jpg|png|webp|gif)$/.test((message as StoredChatMessage).imageFileName!))
        && ((message as StoredChatMessage).attachment === undefined || (validStoredFileName((message as StoredChatMessage).attachment?.fileName)
          && typeof (message as StoredChatMessage).attachment?.name === 'string'
          && (message as StoredChatMessage).attachment!.name.length <= 180
          && Number.isSafeInteger((message as StoredChatMessage).attachment?.bytes)
          && (message as StoredChatMessage).attachment!.bytes > 0 && (message as StoredChatMessage).attachment!.bytes <= MAX_FILE_BYTES))
        && ((message as StoredChatMessage).reactions === undefined || isValidReactions((message as StoredChatMessage).reactions)),
      ));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Unable to load chat history', error);
  }
  purgeExpiredChatMessages();
  await reconcileChatImages();
  const keep = await directChats.fileNames();
  for (const message of chatMessages) if (message.attachment) keep.add(message.attachment.fileName);
  await chatFiles.reconcile(keep);
}

async function reconcileChatImages() {
  totalChatImageBytes = 0;
  const messagesByImage = new Map(chatMessages.filter((message) => message.imageFileName).map((message) => [message.imageFileName!, message]));
  let fileNames: string[] = [];
  try {
    fileNames = await fs.readdir(chatImagesDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Unable to inspect chat images', error);
    return;
  }
  await Promise.all(fileNames.map(async (fileName) => {
    const message = messagesByImage.get(fileName);
    if (!message) {
      await fs.unlink(path.join(chatImagesDirectory, fileName)).catch(() => undefined);
      return;
    }
    try {
      const statistics = await fs.stat(path.join(chatImagesDirectory, fileName));
      message.imageBytes = statistics.size;
      totalChatImageBytes += statistics.size;
    } catch {
      message.imageFileName = undefined;
      message.imageBytes = undefined;
    }
  }));
}

function getNetworkKey(request: express.Request) {
  return crypto.createHash('sha256').update(request.ip ?? '').digest('hex');
}

function readCookie(request: express.Request, name: string) {
  const cookieHeader = request.get('cookie') ?? '';
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function profileKeys(profileId: string) {
  const publicId = crypto.createHash('sha256').update(profileId).digest('base64url').slice(0, 32);
  return { publicId, storageKey: `profile:${publicId}` };
}

function getOrCreateProfile(request: express.Request, response: express.Response) {
  let profileId = readCookie(request, profileCookieName);
  if (!profileId || !/^[A-Za-z0-9_-]{32,64}$/.test(profileId)) {
    profileId = crypto.randomBytes(24).toString('base64url');
    response.cookie(profileCookieName, profileId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: profileCookieMaxAgeMs,
    });
  }
  return profileKeys(profileId);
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

async function rememberName(request: express.Request, response: express.Response, name: string) {
  await knownNamesReady;
  if (purgeKnownNames()) await saveKnownNames();
  const profile = getOrCreateProfile(request, response);
  knownNames[profile.storageKey] = { name, lastSeenAt: Date.now() };
  await saveKnownNames();
  return profile;
}

function purgeExpiredChatMessages() {
  const cutoff = Date.now() - chatRetentionMs;
  const expiredMessages = chatMessages.filter((message) => message.sentAt < cutoff);
  chatMessages = chatMessages.filter((message) => message.sentAt >= cutoff);
  expiredMessages.forEach((message) => {
    if (message.attachment) void chatFiles.remove(message.attachment.fileName);
    if (message.imageFileName) {
      totalChatImageBytes = Math.max(0, totalChatImageBytes - (message.imageBytes ?? 0));
      void fs.unlink(path.join(chatImagesDirectory, message.imageFileName)).catch(() => undefined);
    }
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
  void directChats.purgeExpiredMessages();
  if (purgeExpiredChatMessages()) void saveChatMessages();
  void chatFiles.retryDeletes();
  if (purgeKnownNames()) void saveKnownNames();
  const now = Date.now();
  requestLimits.forEach((record, key) => { if (record.resetAt <= now) requestLimits.delete(key); });
  adminAttempts.forEach((record, key) => { if (record.blockedUntil > 0 && record.blockedUntil <= now) adminAttempts.delete(key); });
}, 60 * 60 * 1000).unref();

function isValidAdminPin(request: express.Request) {
  const networkKey = getNetworkKey(request);
  const attempt = adminAttempts.get(networkKey);
  if ((attempt?.blockedUntil ?? 0) > Date.now()) return false;
  const submittedPin = request.get('x-admin-pin') ?? '';
  const isValid = Boolean(adminPin) && submittedPin.length === adminPin.length
    && crypto.timingSafeEqual(Buffer.from(submittedPin), Buffer.from(adminPin));
  if (isValid) {
    adminAttempts.delete(networkKey);
    return true;
  }
  const failures = (attempt?.failures ?? 0) + 1;
  adminAttempts.set(networkKey, { failures, blockedUntil: failures >= 5 ? Date.now() + 15 * 60 * 1000 : 0 });
  return false;
}

async function participantIsPresent(roomId: string, identity: string) {
  try {
    const participants = await roomService.listParticipants(roomId);
    return participants.some((participant) => participant.identity === identity);
  } catch (error) {
    console.warn('Unable to verify LiveKit participant', error);
    return false;
  }
}

async function getParticipantDisplayName(roomId: string, identity: string) {
  try {
    const participants = await roomService.listParticipants(roomId);
    const participant = participants.find((item) => item.identity === identity);
    const name = participant?.name?.trim() ?? '';
    return name.length >= 2 && name.length <= 32 ? name : undefined;
  } catch (error) {
    console.warn('Unable to read LiveKit participant name', error);
    return undefined;
  }
}

app.post('/api/admin/verify', (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'admin', 10, 15 * 60 * 1000)) return;
  if (!isValidAdminPin(request)) {
    response.status(403).json({ error: 'Неверный PIN или слишком много попыток.' });
    return;
  }
  response.status(204).end();
});

app.get('/api/admin/participants', async (request, response) => {
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'admin', 30, 15 * 60 * 1000)) return;
  if (!isValidAdminPin(request)) {
    response.status(403).json({ error: 'Нет доступа к панели администратора.' });
    return;
  }
  try {
    const participants = await roomService.listParticipants(roomId);
    response.json({ participants: participants.map((participant) => ({ identity: participant.identity, name: participant.name })) });
  } catch {
    response.status(503).json({ error: 'Не удалось получить список участников.' });
  }
});

app.post('/api/admin/remove-participant', async (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const targetIdentity = typeof request.body?.targetIdentity === 'string' ? request.body.targetIdentity : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'admin', 30, 15 * 60 * 1000)) return;
  if (!targetIdentity || targetIdentity.length > 100 || !isValidAdminPin(request)) {
    response.status(403).json({ error: 'Нет доступа к панели администратора.' });
    return;
  }
  try {
    await roomService.removeParticipant(roomId, targetIdentity);
    response.status(204).end();
  } catch {
    response.status(503).json({ error: 'Не удалось отключить участника.' });
  }
});

app.get('/api/remembered-name', async (request, response) => {
  await knownNamesReady;
  if (purgeKnownNames()) await saveKnownNames();
  const profile = getOrCreateProfile(request, response);
  let remembered = knownNames[profile.storageKey];
  if (!remembered) {
    // One-time migration from the old IP-bound records. The legacy entry is
    // retained until its normal expiry so another browser on that IP can also
    // claim its own profile without losing the familiar pre-filled name.
    remembered = knownNames[getNetworkKey(request)];
    if (remembered) {
      knownNames[profile.storageKey] = { ...remembered, lastSeenAt: Date.now() };
      await saveKnownNames();
    }
  }
  response.json({ name: remembered?.name ?? '' });
});

app.post('/api/remembered-name', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'remembered-name', 20, 60 * 60 * 1000)) return;
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
  if (name.length < 2 || name.length > 32) {
    response.status(400).json({ error: 'Имя должно содержать от 2 до 32 символов.' });
    return;
  }
  await rememberName(request, response, name);
  response.status(204).end();
});

app.post('/api/screen-share/claim', async (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'screen-share', 30, 60 * 1000)) return;
  const identity = session.identity;

  if (!await participantIsPresent(roomId, identity)) {
    response.status(409).json({ error: 'Участник ещё не подключён к комнате.' });
    return;
  }

  const existingLock = screenShareLocks.get(roomId);
  if (existingLock && existingLock.expiresAt > Date.now() && existingLock.identity !== identity) {
    if (await participantIsPresent(roomId, existingLock.identity)) {
      response.status(409).json({ error: 'Другой участник уже демонстрирует экран.' });
      return;
    }
  }

  // The client releases this lock when sharing ends. The expiry also protects the room if a browser crashes.
  screenShareLocks.set(roomId, { identity, expiresAt: Date.now() + featureLockLeaseMs });
  response.json({ ok: true });
});

app.post('/api/screen-share/release', (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session) return;
  const identity = session.identity;
  const existingLock = screenShareLocks.get(roomId);
  if (existingLock?.identity === identity) screenShareLocks.delete(roomId);
  response.status(204).end();
});

app.post('/api/music-mode/claim', async (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'music-mode', 30, 60 * 1000)) return;
  const identity = session.identity;
  if (!await participantIsPresent(roomId, identity)) {
    response.status(409).json({ error: 'Участник ещё не подключён к комнате.' });
    return;
  }
  const existingLock = musicModeLocks.get(roomId);
  if (existingLock && existingLock.expiresAt > Date.now() && existingLock.identity !== identity) {
    if (await participantIsPresent(roomId, existingLock.identity)) {
      response.status(409).json({ error: 'Другой участник уже включил режим музыки.' });
      return;
    }
  }
  const ownerName = await getParticipantDisplayName(roomId, identity) ?? 'Другой участник';
  musicModeLocks.set(roomId, { identity, ownerName, expiresAt: Date.now() + featureLockLeaseMs });
  response.json({ ok: true });
});

app.get('/api/music-mode/status', async (request, response) => {
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'music-mode-status', 60, 60 * 1000)) return;
  const lock = musicModeLocks.get(roomId);
  if (!lock || lock.expiresAt <= Date.now() || !await participantIsPresent(roomId, lock.identity)) {
    if (lock) musicModeLocks.delete(roomId);
    response.json({ active: false, own: false });
    return;
  }
  response.json({ active: true, own: lock.identity === session.identity, ownerName: lock.ownerName });
});

app.post('/api/music-mode/release', (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session) return;
  const identity = session.identity;
  if (musicModeLocks.get(roomId)?.identity === identity) musicModeLocks.delete(roomId);
  response.status(204).end();
});

app.get('/api/android/apk', (_request, response) => {
  response.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Cache-Control': 'no-store' });
  response.download(androidApkPath, 'Voices.apk', error => {
    if (error && !response.headersSent) response.status(404).json({ error: 'Сборка приложения пока не опубликована.' });
  });
});

app.get('/api/android/version', async (request, response) => {
  if (!allowRequest(request, response, 'android-version', 60, 60 * 1000)) return;
  response.set('Cache-Control', 'no-store');
  try { response.json(await readAndroidRelease()); }
  catch { response.status(404).json({ error: 'Сборка приложения пока не опубликована.' }); }
});

app.get('/api/chat', async (request, response) => {
  const roomId = typeof request.query.roomId === 'string' ? request.query.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'chat-read', 120, 60 * 1000)) return;
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  response.json({ messages: chatMessages.filter((message) => message.roomId === roomId).slice(-maxMessagesPerRoom).map((message) => toChatResponse(message, session.identity)) });
});

app.post('/api/chat', async (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'chat-write', 60, 60 * 1000)) return;
  const identity = session.identity;
  const requestBody = request.body as { text?: unknown } | undefined;
  const text = typeof requestBody?.text === 'string' ? requestBody.text.trim() : '';
  if (!text || text.length > 500) {
    response.status(400).json({ error: 'Некорректное сообщение.' });
    return;
  }
  const author = await getParticipantDisplayName(roomId, identity);
  if (!author) {
    response.status(409).json({ error: 'Участник уже не подключён к комнате.' });
    return;
  }
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  if (chatMessages.filter((message) => message.roomId === roomId).length >= maxMessagesPerRoom) {
    response.status(429).json({ error: 'В комнате накопилось слишком много сообщений. Подождите автоматической очистки.' });
    return;
  }
  const message: StoredChatMessage = { id: crypto.randomUUID(), roomId, author, text, sentAt: Date.now(), identity };
  chatMessages.push(message);
  await saveChatMessages();
  response.status(201).json(toChatResponse(message, identity));
});

app.post('/api/chat/image', async (request, response) => {
  const roomId = typeof request.body?.roomId === 'string' ? request.body.roomId : '';
  const session = requireAppSession(request, response, roomId);
  if (!session || !allowRequest(request, response, 'chat-image', 12, 60 * 60 * 1000)) return;
  const identity = session.identity;
  const requestBody = request.body as { dataUrl?: unknown } | undefined;
  const dataUrl = typeof requestBody?.dataUrl === 'string' ? requestBody.dataUrl : '';
  const matchedImage = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!matchedImage) {
    response.status(400).json({ error: 'Некорректная картинка.' });
    return;
  }
  const author = await getParticipantDisplayName(roomId, identity);
  if (!author) {
    response.status(409).json({ error: 'Участник уже не подключён к комнате.' });
    return;
  }
  const image = Buffer.from(matchedImage[2], 'base64');
  const maximumImageSize = matchedImage[1] === 'image/gif' ? 1024 * 1024 : 5 * 1024 * 1024;
  if (!image.length || image.length > maximumImageSize || !hasExpectedImageSignature(matchedImage[1], image)) {
    response.status(400).json({ error: matchedImage[1] === 'image/gif' ? 'GIF должен быть не больше 1 МБ.' : 'Картинка должна быть не больше 5 МБ.' });
    return;
  }
  const extension = matchedImage[1] === 'image/jpeg' ? 'jpg' : matchedImage[1].slice('image/'.length);
  const imageFileName = `${crypto.randomUUID()}.${extension}`;
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  if (chatMessages.filter((message) => message.roomId === roomId).length >= maxMessagesPerRoom) {
    response.status(429).json({ error: 'В комнате накопилось слишком много сообщений. Подождите автоматической очистки.' });
    return;
  }
  const roomImageBytes = chatMessages.reduce((total, message) => total + (message.roomId === roomId ? message.imageBytes ?? 0 : 0), 0);
  if (totalChatImageBytes + image.length > maxChatImageBytes || roomImageBytes + image.length > maxRoomImageBytes
    || chatFiles.allocatedBytes + totalChatImageBytes + image.length > chatFiles.capacity) {
    response.status(507).json({ error: 'Для картинок в чате временно закончилось выделенное место.' });
    return;
  }
  await fs.mkdir(chatImagesDirectory, { recursive: true });
  const imageDisk = await fs.statfs(chatImagesDirectory);
  if (imageDisk.bavail * imageDisk.bsize - image.length < chatFiles.minimumFree) {
    response.status(507).json({ error: 'На сервере осталось мало свободного места.' }); return;
  }
  // Disk inspection yielded to other requests; recheck the combined quota now.
  if (chatFiles.allocatedBytes + totalChatImageBytes + image.length > chatFiles.capacity) {
    response.status(507).json({ error: 'Для вложений временно закончилось выделенное место.' }); return;
  }
  // Reserve before writing so simultaneous file/image uploads share the same quota.
  totalChatImageBytes += image.length;
  try {
  await fs.writeFile(path.join(chatImagesDirectory, imageFileName), image);
  } catch (error) { totalChatImageBytes -= image.length; throw error; }
  const message: StoredChatMessage = { id: crypto.randomUUID(), roomId, author, text: '', sentAt: Date.now(), identity, imageFileName, imageBytes: image.length };
  chatMessages.push(message);
  await saveChatMessages();
  response.status(201).json(toChatResponse(message, identity));
});

// Raw binary, not base64 or multipart: stream to disk without buffering a file in RAM.
app.post('/api/chat/file', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'chat-file', 20, 60 * 60 * 1000)) return;
  if (!request.is('application/octet-stream')) { response.status(415).json({ error: 'Ожидался файл.' }); return; }
  const length = Number(request.get('Content-Length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FILE_BYTES) { response.status(413).json({ error: 'Файл должен быть от 1 байта до 20 МБ.' }); return; }
  let name: string;
  try { name = safeAttachmentName(decodeURIComponent(request.get('X-File-Name') ?? 'file')); }
  catch { response.status(400).json({ error: 'Некорректное имя файла.' }); return; }
  await chatReady;
  if (purgeExpiredChatMessages()) await saveChatMessages();
  const author = await getParticipantDisplayName(session.roomId, session.identity);
  if (!author) { response.status(409).json({ error: 'Участник уже не подключён к комнате.' }); return; }
  if (chatMessages.filter((message) => message.roomId === session.roomId).length >= maxMessagesPerRoom) {
    response.status(429).json({ error: 'В комнате слишком много сообщений.' }); return;
  }
  try {
    const stored = await chatFiles.upload(request, length);
    const message: StoredChatMessage = { id: crypto.randomUUID(), roomId: session.roomId, identity: session.identity,
      author, text: '', sentAt: Date.now(), attachment: { ...stored, name } };
    chatMessages.push(message);
    await saveChatMessages();
    response.status(201).json(toChatResponse(message, session.identity));
  } catch (error) {
    if (!response.destroyed) response.status(error instanceof FileStorageError ? error.status : 500)
      .json({ error: error instanceof FileStorageError ? error.message : 'Не удалось сохранить файл.' });
  }
});

app.get('/api/chat/files/:messageId', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'chat-file-read', 60, 60 * 1000)) return;
  await chatReady;
  const message = chatMessages.find((item) => item.id === request.params.messageId && item.roomId === session.roomId && item.sentAt > Date.now() - chatRetentionMs);
  if (!message?.attachment) { response.status(404).json({ error: 'Файл удалён или истёк срок хранения.' }); return; }
  response.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(safeAttachmentName(message.attachment.name)).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`)}` });
  response.sendFile(path.join(chatFiles.directory, message.attachment.fileName), (error) => {
    if (error && !response.headersSent) response.status(404).end();
  });
});

app.post('/api/chat/:messageId/edit', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'chat-write', 60, 60 * 1000)) return;
  await chatReady;
  const message = chatMessages.find(item => item.id === request.params.messageId && item.roomId === session.roomId);
  if (!message || message.sentAt <= Date.now() - chatRetentionMs) {
    response.status(404).end();
    return;
  }
  if (!session.identity || message.identity !== session.identity) {
    response.status(403).json({ error: 'Можно изменить только своё сообщение из текущего подключения.' });
    return;
  }
  const text = typeof request.body?.text === 'string' ? request.body.text.trim() : '';
  if (!text || text.length > 500 || message.attachment || message.imageFileName) {
    response.status(400).json({ error: 'Некорректное текстовое сообщение.' });
    return;
  }
  message.text = text;
  await saveChatMessages();
  response.json(toChatResponse(message, session.identity));
});

app.delete('/api/chat/:messageId', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'chat-write', 60, 60 * 1000)) return;
  const identity = session.identity;
  await chatReady;
  const messageIndex = chatMessages.findIndex((message) => message.id === request.params.messageId);
  if (!identity || messageIndex < 0) {
    response.status(404).end();
    return;
  }
  const message = chatMessages[messageIndex];
  if (message.roomId !== session.roomId || message.identity !== identity) {
    response.status(403).json({ error: 'Можно удалить только собственное сообщение из текущего подключения.' });
    return;
  }
  chatMessages.splice(messageIndex, 1);
  if (message.attachment) await chatFiles.remove(message.attachment.fileName);
  if (message.imageFileName) {
    totalChatImageBytes = Math.max(0, totalChatImageBytes - (message.imageBytes ?? 0));
    await fs.unlink(path.join(chatImagesDirectory, message.imageFileName)).catch(() => undefined);
  }
  await saveChatMessages();
  response.status(204).end();
});

app.post('/api/chat/:messageId/reactions', async (request, response) => {
  const session = requireAppSession(request, response);
  if (!session || !allowRequest(request, response, 'chat-write', 60, 60 * 1000)) return;
  const identity = session.identity;
  const emoji = typeof request.body?.emoji === 'string' ? request.body.emoji : '';
  await chatReady;
  const message = chatMessages.find((item) => item.id === request.params.messageId);
  if (!message || message.roomId !== session.roomId || !allowedChatReactions.has(emoji)) {
    response.status(400).json({ error: 'Некорректная реакция.' });
    return;
  }
  const reactionAuthor = await getParticipantDisplayName(session.roomId, identity);
  if (!reactionAuthor) {
    response.status(409).json({ error: 'Участник уже не подключён к комнате.' });
    return;
  }
  message.reactions ??= {};
  const entries = (message.reactions[emoji] ?? []).map((entry) => normalizeStoredReaction(entry, message.sentAt));
  const position = entries.findIndex((entry) => entry.identity === identity);
  if (position >= 0) entries.splice(position, 1);
  else if (entries.length < 50) entries.push({ identity, author: reactionAuthor, reactedAt: Date.now() });
  else {
    response.status(429).json({ error: 'Для этой реакции достигнут лимит.' });
    return;
  }
  if (entries.length) message.reactions[emoji] = entries;
  else delete message.reactions[emoji];
  await saveChatMessages();
  response.json(toChatResponse(message, identity));
});

function isValidReactions(reactions: unknown): reactions is Record<string, StoredReactionEntry[]> {
  return Boolean(reactions && typeof reactions === 'object' && !Array.isArray(reactions)
    && Object.entries(reactions).every(([emoji, entries]) => allowedChatReactions.has(emoji)
      && Array.isArray(entries) && entries.length <= 50
      && entries.every((entry) => typeof entry === 'string'
        ? entry.length > 0 && entry.length <= 100
        : Boolean(entry && typeof entry === 'object'
          && typeof entry.identity === 'string' && entry.identity.length > 0 && entry.identity.length <= 100
          && typeof entry.author === 'string' && entry.author.length >= 2 && entry.author.length <= 32
          && typeof entry.reactedAt === 'number' && Number.isFinite(entry.reactedAt)))));
}

function normalizeStoredReaction(entry: StoredReactionEntry, fallbackAt: number): StoredReaction {
  if (typeof entry !== 'string') return entry;
  const legacyAuthor = entry.includes(':') ? entry.slice(entry.indexOf(':') + 1).trim() : '';
  return {
    identity: entry,
    author: legacyAuthor.length >= 2 && legacyAuthor.length <= 32 ? legacyAuthor : 'Участник',
    reactedAt: fallbackAt,
  };
}

function hasExpectedImageSignature(mimeType: string, image: Buffer) {
  if (mimeType === 'image/jpeg') return image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
  if (mimeType === 'image/png') return image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mimeType === 'image/webp') return image.length >= 12 && image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP';
  if (mimeType === 'image/gif') {
    const signature = image.toString('ascii', 0, 6);
    return signature === 'GIF87a' || signature === 'GIF89a';
  }
  return false;
}

function toChatResponse(message: StoredChatMessage, identity?: string) {
  const reactions = Object.entries(message.reactions ?? {}).map(([emoji, storedEntries]) => {
    const entries = storedEntries.map((entry) => normalizeStoredReaction(entry, message.sentAt)).sort((first, second) => first.reactedAt - second.reactedAt);
    return {
      emoji,
      count: entries.length,
      own: Boolean(identity && entries.some((entry) => entry.identity === identity)),
      recent: entries.slice(-10).map(({ author, reactedAt }) => ({ author, reactedAt })),
      truncated: entries.length > 10,
    };
  });
  return { id: message.id, author: message.author, text: message.text, sentAt: message.sentAt, imageUrl: message.imageFileName ? `/api/chat-images/${message.imageFileName}` : undefined,
    attachment: message.attachment ? { name: message.attachment.name, bytes: message.attachment.bytes, url: `/api/chat/files/${message.id}` } : undefined,
    own: Boolean(identity && message.identity === identity), reactions };
}

app.post('/api/connection-details', async (request, response) => {
  if (!allowRequest(request, response, 'connection-details', 20, 60 * 1000)) return;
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

  if (pairRooms.has(roomName)) {
    try {
      // LiveKit enforces the limit even when two users race for the last seat.
      const [existing] = await roomService.listRooms([roomName]);
      const room = existing ?? await roomService.createRoom({ name: roomName, maxParticipants: 2 });
      if (existing && (await roomService.listParticipants(roomName)).length >= 2) {
        response.status(409).json({ error: 'Комната занята. Выберите другую комнату.' });
        return;
      }
      if (room.maxParticipants !== 2) throw new Error('Unexpected room capacity');
    } catch (error) {
      console.warn('Cannot verify two-person room capacity', error);
      response.status(503).json({ error: 'Комната временно недоступна.' });
      return;
    }
  }
  const profile = await rememberName(request, response, name);

  const identity = `${crypto.randomUUID()}:${name}`;
  const token = new AccessToken(apiKey, apiSecret, {
    identity,
    name,
    ttl: '12h',
    attributes: { 'call.profile': profile.publicId },
  });

  // Keep the cap if the empty room expires before the client connects.
  if (pairRooms.has(roomName)) {
    // AccessToken serializes the whole SDK object, including empty tags unsupported
    // by older LiveKit servers. Only send the field needed for room creation.
    const config: Pick<RoomConfiguration, 'maxParticipants'> = { maxParticipants: 2 };
    token.roomConfig = config as RoomConfiguration;
  }
  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    canUpdateOwnMetadata: true,
  });

  const appToken = createAppSessionToken({ identity, roomId: roomName, expiresAt: Date.now() + appSessionTtlMs });
  // Explicit allowlisted local hostname; never construct a signaling URL from arbitrary Host input.
  const serverUrl = livekitLocalUrl && request.hostname === livekitLocalHostname
    ? livekitLocalUrl : livekitUrl;
  response.json({ token: await token.toJwt(), appToken, serverUrl, identity });
});

const staticDirectory = path.join(process.cwd(), 'dist');
app.use('/api/chat-images', express.static(chatImagesDirectory, { fallthrough: false, maxAge: '1d' }));
app.use(express.static(staticDirectory));
app.get('/*splat', (_request, response) => response.sendFile(path.join(staticDirectory, 'index.html')));
app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const status = error instanceof URIError || (typeof error === 'object' && error !== null && 'type' in error && (error as { type?: unknown }).type === 'entity.parse.failed') ? 400 : 500;
  if (status === 500) console.error('Unhandled API error', error);
  response.status(status).json({ error: status === 400 ? 'Некорректный запрос.' : 'Внутренняя ошибка сервера.' });
});

httpServer.listen(port, '0.0.0.0', () => {
  console.log(`Call app is listening on http://localhost:${port}`);
});
