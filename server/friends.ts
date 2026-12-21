import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { allowedChatReactions } from './chatReactions.js';
import { ChatFileStore, FileStorageError, safeAttachmentName, validStoredFileName } from './chatFiles.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { friendPushConfigured, sendFriendPush } from './friendPush.js';

type Profile = { code: string; name: string; pushToken?: string };
type Link = { from: string; to: string; accepted: boolean };
type DirectMessage = { from: string; to: string; id: string; text: string; at: number;
  reactions?: Record<string, { sender: boolean; author: string; reactedAt: number }[]>;
  attachment?: { name: string; bytes: number; fileName: string } };
type Store = { profiles: Record<string, Profile>; links: Link[]; directMessages?: DirectMessage[] };
const directChatLimit = 100;
const directHistoryLimit = 1000;
const directLifetimeMs = 24 * 60 * 60 * 1000;
type Limit = (req: Request, res: Response, bucket: string, limit: number, windowMs: number) => boolean;
class FriendError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const publicProfile = ({ code, name }: Profile) => ({ code, name });
const between = (link: { from: string; to: string }, a: string, b: string) =>
  (link.from === a && link.to === b) || (link.from === b && link.to === a);

const viewMessage = (message: DirectMessage, key: string) => ({
  id: message.id, text: message.text, at: message.at, mine: message.from === key,
  reactions: Object.entries(message.reactions ?? {}).map(([emoji, entries]) => ({
    emoji, count: entries.length, own: entries.some(entry => entry.sender === (message.from === key)),
    recent: entries.map(({ author, reactedAt }) => ({ author, reactedAt })), truncated: false,
  })),
  attachment: message.attachment && { name: message.attachment.name, bytes: message.attachment.bytes },
});

function appendMessage(db: Store, message: DirectMessage) {
  const history = db.directMessages ?? [];
  const recent = history.filter(item => between(item, message.from, message.to));
  const oldest = recent.length >= directChatLimit ? recent[0] : undefined;
  db.directMessages = [...history.filter(item => item !== oldest), message].slice(-directHistoryLimit);
  return viewMessage(message, message.from);
}

function attachmentNames(db: Store) {
  return new Set(db.directMessages?.flatMap(item => item.attachment ? [item.attachment.fileName] : []));
}

export function installFriends(app: Express, file: string, limit: Limit,
  files: ChatFileStore, ready: () => Promise<void>,
  activeInvite?: (req: Request) => Promise<{ roomId: string; name: string } | undefined>) {
  let loaded: Store | undefined;
  let queue = Promise.resolve();
  function useStore<T>(write: boolean, action: (store: Store) => T): Promise<T> {
    const work = queue.then(async () => {
      if (!loaded) {
        try {
          const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Store;
          if (!parsed.profiles || !Array.isArray(parsed.links)) throw new Error('Invalid friends store');
          loaded = parsed;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          loaded = { profiles: {}, links: [] };
        }
      }
      const cutoff = Date.now() - directLifetimeMs;
      const expired = loaded.directMessages?.some(message => message.at <= cutoff);
      const snapshot = write || expired ? structuredClone(loaded) : loaded;
      if (expired) snapshot.directMessages = snapshot.directMessages?.filter(message => message.at > cutoff);
      const result = action(snapshot);
      if (write || expired) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file + '.tmp', JSON.stringify(snapshot), { mode: 0o600 });
        await fs.rename(file + '.tmp', file);
        const previous = loaded;
        loaded = snapshot;
        const retained = attachmentNames(snapshot);
        for (const name of attachmentNames(previous)) {
          if (!retained.has(name)) await files.remove(name);
        }
      }
      return result;
    });
    queue = work.then(() => undefined, () => undefined);
    return work;
  }

  function purgeExpiredMessages() {
    return useStore(false, () => undefined).catch(() => {
      console.error('Could not purge expired direct messages');
    });
  }

  function route<T>(write: boolean, bucket: string, max: number, fn: (db: Store, key: string, req: Request) => T,
    complete?: (value: T, req: Request, res: Response) => Promise<unknown>) {
    return async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      if (!limit(req, res, bucket, max, 60_000)) return;
      const token = /^Bearer ([0-9a-f]{64})$/.exec(req.get('Authorization') ?? '')?.[1];
      if (!token) { res.status(401).json({ error: 'Не удалось подтвердить устройство.' }); return; }
      const key = createHash('sha256').update(token).digest('hex');
      try {
        const value = await useStore(write, db => {
          if (bucket !== 'friends-register' && !db.profiles[key]) throw new FriendError(401, 'Сначала зарегистрируй устройство.');
          return fn(db, key, req);
        });
        const result = complete ? await complete(value, req, res) : value;
        if (result !== undefined) res.json(result);
      } catch (e) {
        if (res.destroyed || res.headersSent) return;
        if (e instanceof FriendError || e instanceof FileStorageError) res.status(e.status).json({ error: e.message });
        else {
          console.error('Friends storage unavailable');
          res.status(503).json({ error: 'Список друзей временно недоступен.' });
        }
      }
    };
  }

  app.post('/api/friends/profile', route(true, 'friends-register', 10, (db, key, req) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 2 || name.length > 32) throw new FriendError(400, 'Имя должно содержать от 2 до 32 символов.');
    if (db.profiles[key]) return publicProfile(db.profiles[key]);
    if (Object.keys(db.profiles).length >= 10_000) throw new FriendError(503, 'Достигнут лимит устройств.');
    const codes = new Set(Object.values(db.profiles).map(p => p.code));
    let code: string;
    do { code = randomBytes(6).toString('hex').toUpperCase(); } while (codes.has(code));
    return db.profiles[key] = { code, name };
  }));

  app.get('/api/friends', route(false, 'friends-list', 60, (db, key) => {
    const contacts = new Map<string, ReturnType<typeof publicProfile> & { status: string }>();
    for (const link of db.links) {
      if (link.from !== key && link.to !== key) continue;
      const other = db.profiles[link.from === key ? link.to : link.from];
      if (!other) continue;
      const status = link.accepted ? 'friend' : link.from === key ? 'outgoing' : 'incoming';
      const previous = contacts.get(other.code)?.status;
      if (previous === 'friend' || (previous === 'incoming' && status === 'outgoing')) continue;
      contacts.set(other.code, { ...publicProfile(other), status });
    }
    return { profile: publicProfile(db.profiles[key]), contacts: [...contacts.values()] };
  }));

  function findKey(db: Store, value: unknown) {
    const code = typeof value === 'string' ? value.trim().replace(/[\s-]+/g, '').toUpperCase() : '';
    if (!/^[0-9A-F]{12}$/.test(code)) throw new FriendError(400, 'Проверь код друга.');
    const key = Object.keys(db.profiles).find(k => db.profiles[k].code === code);
    if (!key) throw new FriendError(404, 'Устройство с таким кодом не найдено.');
    return key;
  }

  app.post('/api/friends/request', route(true, 'friends-request', 15, (db, key, req) => {
    const other = findKey(db, req.body?.code);
    if (other === key) throw new FriendError(400, 'Это твой собственный код.');
    const existing = db.links.find(l => between(l, key, other));
    if (existing?.from === other && !existing.accepted) throw new FriendError(409, 'Этот друг уже прислал запрос. Подтверди его в списке.');
    if (existing) return { ok: true };
    const linksFor = (id: string) => db.links.filter(l => l.from === id || l.to === id).length;
    if (linksFor(key) >= 100 || linksFor(other) >= 100) throw new FriendError(409, 'Достигнут лимит контактов или запросов.');
    db.links.push({ from: key, to: other, accepted: false });
    return { ok: true };
  }));

  app.post('/api/friends/respond', route(true, 'friends-respond', 30, (db, key, req) => {
    const other = findKey(db, req.body?.code);
    const decision = req.body?.decision;
    if (decision !== 'accept' && decision !== 'decline') throw new FriendError(400, 'Неизвестное действие.');
    const index = db.links.findIndex(l => l.from === other && l.to === key && !l.accepted);
    if (index < 0) throw new FriendError(404, 'Входящий запрос не найден.');
    if (decision === 'accept') db.links[index].accepted = true;
    else db.links.splice(index, 1);
    return { ok: true };
  }));

  app.post('/api/friends/remove', route(true, 'friends-remove', 30, (db, key, req) => {
    const other = findKey(db, req.body?.code);
    db.links = db.links.filter(l => !between(l, key, other));
    db.directMessages = db.directMessages?.filter(message => !between(message, key, other));
    return { ok: true };
  }));

  function directPeer(db: Store, key: string, code: unknown) {
    const other = findKey(db, code);
    if (other === key || !db.links.some(link => link.accepted && between(link, key, other))) {
      throw new FriendError(403, 'Переписка доступна только между друзьями.');
    }
    return other;
  }

  app.get('/api/friends/chat/:code', route(false, 'friends-chat-read', 240, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    const messages = (db.directMessages ?? []).filter(message => between(message, key, other));
    return { messages: messages.map(message => viewMessage(message, key)) };
  }));

  app.post('/api/friends/chat/:code', route(true, 'friends-chat-send', 45, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    const { id } = req.body ?? {};
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !text || text.length > 2000) {
      throw new FriendError(400, 'Сообщение должно содержать от 1 до 2000 символов.');
    }
    const existing = db.directMessages?.find(message => message.from === key && message.to === other && message.id === id);
    if (existing) {
      if (existing.text !== text) throw new FriendError(409, 'Сообщение с таким идентификатором уже отправлено.');
      return viewMessage(existing, key);
    }
    return appendMessage(db, { id, text, from: key, to: other, at: Date.now() });
  }));

  app.post('/api/friends/chat/:code/clear', route(true, 'friends-chat-clear', 10, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    if (req.body?.confirm !== true) throw new FriendError(400, 'Подтверди очистку истории.');
    db.directMessages = db.directMessages?.filter(item => !between(item, key, other));
    return { ok: true };
  }));

  app.post('/api/friends/chat/:code/file', route(false, 'friends-file', 20, (db, key, req) => {
    return { key, other: directPeer(db, key, req.params.code) };
  }, async ({ key, other }, req) => {
    if (!req.is('application/octet-stream')) throw new FriendError(415, 'Ожидался файл.');
    let name: string;
    try { name = safeAttachmentName(decodeURIComponent(req.get('X-File-Name') ?? 'file')); }
    catch { throw new FriendError(400, 'Некорректное имя файла.'); }
    await ready();
    const stored = await files.upload(req, Number(req.get('Content-Length')));
    try {
      return await useStore(true, db => {
        directPeer(db, key, req.params.code);
        return appendMessage(db, { id: randomUUID(), from: key, to: other, text: '', at: Date.now(),
          attachment: { ...stored, name } });
      });
    } catch (error) {
      await files.remove(stored.fileName);
      throw error;
    }
  }));

  app.get('/api/friends/chat/:code/files/:id', route(false, 'friends-file-read', 120, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    const attachment = db.directMessages?.find(item =>
      item.attachment && item.id === req.params.id && between(item, key, other))?.attachment;
    if (!attachment || !validStoredFileName(attachment.fileName)) throw new FriendError(404, 'Файл недоступен.');
    return attachment;
  }, async (attachment, req, res) => {
    await ready();
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.sendFile(path.join(files.directory, attachment.fileName), error => {
      if (error && !res.headersSent) res.status(404).end();
    });
  }));

  app.post('/api/friends/chat/:code/:id/reactions', route(true, 'friends-chat-react', 60, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    // Both authors can independently generate the same message ID.
    const { emoji, mine } = req.body ?? {};
    if (typeof mine !== 'boolean' || !allowedChatReactions.has(emoji)) throw new FriendError(400, 'Некорректная реакция.');
    const message = db.directMessages?.find(item => item.id === req.params.id &&
      item.from === (mine ? key : other) && item.to === (mine ? other : key));
    if (!message) throw new FriendError(404, 'Сообщение не найдено.');
    const reactions = message.reactions ??= {};
    const entries = reactions[emoji] ?? [];
    const index = entries.findIndex(entry => entry.sender === mine);
    if (index >= 0) entries.splice(index, 1);
    else entries.push({ sender: mine, author: db.profiles[key].name, reactedAt: Date.now() });
    if (entries.length) reactions[emoji] = entries;
    else delete reactions[emoji];
    return viewMessage(message, key);
  }));

  app.post('/api/friends/chat/:code/:id/:action', route(true, 'friends-chat-change', 45, (db, key, req) => {
    const other = directPeer(db, key, req.params.code);
    const history = db.directMessages ?? [];
    const message = history.find(item => item.from === key && item.to === other && item.id === req.params.id);
    if (!message) throw new FriendError(404, 'Своё сообщение не найдено.');
    if (req.params.action === 'delete') {
      db.directMessages = history.filter(item => item !== message);
      return { ok: true };
    }
    if (req.params.action !== 'edit' || message.attachment) throw new FriendError(400, 'Можно изменить только текст.');
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 2000) throw new FriendError(400, 'Введите от 1 до 2000 символов.');
    message.text = text;
    return viewMessage(message, key);
  }));

  app.post('/api/friends/push-token', route(true, 'friends-push-token', 10, (db, key, req) => {
    const token = req.body?.token;
    if (typeof token !== 'string' || !/^[\w:\-]{20,4096}$/.test(token)) throw new FriendError(400, 'Некорректная регистрация уведомлений.');
    for (const [owner, profile] of Object.entries(db.profiles)) {
      if (owner !== key && profile.pushToken === token) delete profile.pushToken;
    }
    db.profiles[key].pushToken = token;
    return { ok: true };
  }));

  app.post('/api/friends/invite', route(false, 'friends-invite', 5, (db, key, req) => {
    const other = findKey(db, req.body?.code);
    if (!db.links.some(l => l.accepted && between(l, key, other))) throw new FriendError(403, 'Пригласить можно только друга.');
    if (!activeInvite || !friendPushConfigured()) throw new FriendError(503, 'Пуш-приглашения пока не настроены на сервере.');
    const device = db.profiles[other].pushToken;
    if (!device) throw new FriendError(409, 'У друга ещё не подключены уведомления.');
    return device;
  }, async (device: string, req) => {
    const session = await activeInvite?.(req);
    if (!session) throw new FriendError(403, 'Чтобы пригласить друга, сначала войди в комнату.');
    try { await sendFriendPush(device, session.name, session.roomId); }
    catch { throw new FriendError(502, 'Не удалось отправить уведомление.'); }
    return { ok: true };
  }));
  return { purgeExpiredMessages, fileNames: () => useStore(false, attachmentNames) };
}
