import { createSign, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const tokenEndpoint = 'https://oauth2.googleapis.com/token';
let cached: { token: string; until: number; project: string } | undefined;

export function friendPushConfigured() { return Boolean(process.env.VOICES_FCM_CREDENTIALS); }

const roomNames: Record<string, string> = {
  'room-1': 'Магическое место', 'room-2': 'Гостиница «У Рина с Ралом»',
  'room-3': 'Подземелье урона кринжом', 'room-4': 'Палатка на Сигиле',
  'room-5': 'Комната отдыха в ярости', 'room-6': 'Зеленая дверь в белой стене',
  'room-7': 'Под дубом',
  'room-8': 'Логово Не-Баала',
};

export function buildFriendPush(device: string, from: string, roomId: string, now = Date.now()) {
  if (!Object.hasOwn(roomNames, roomId)) throw new Error('Invalid invitation room');
  return { message: {
    token: device,
    // Data-only is deliberate: a notification payload would bypass our Android
    // call UI when the app is in the background. Legacy clients still read room.
    data: {
      voices_invite_room: roomId, voices_invite_id: randomUUID(),
      voices_invite_from: from.trim().slice(0, 32), voices_invite_room_name: roomNames[roomId],
      voices_invite_sent_at: String(now),
      voices_invite_expires_at: String(now + 45_000), voices_invite_version: '2',
    },
    android: { ttl: '45s', priority: 'HIGH', collapse_key: 'voices-room-invite' },
    apns: {
      headers: {
        'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': String(Math.floor((now + 45_000) / 1000)),
        'apns-collapse-id': 'voices-room-invite',
      },
      payload: { aps: {
        alert: { title: roomNames[roomId], body: from.trim().slice(0, 32) + ' приглашает вас в звонок' },
        sound: 'default', category: 'VOICES_INVITE',
      } },
    },
  } };
}

async function accessToken() {
  if (cached && cached.until > Date.now()) return cached;
  const file = process.env.VOICES_FCM_CREDENTIALS;
  if (!file) throw new Error('Push is not configured');
  const account = JSON.parse(await readFile(file, 'utf8')) as { project_id?: string; client_email?: string; private_key?: string };
  if (!account.project_id || !account.client_email || !account.private_key) throw new Error('Invalid FCM credential');
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = encode({
    iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: tokenEndpoint, iat: now, exp: now + 3600,
  });
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + claims;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url');
  const response = await fetch(tokenEndpoint, {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature,
    }), signal: AbortSignal.timeout(4000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Unable to authorize FCM');
  const data = await response.json() as { access_token?: string; expires_in?: number };
  if (!data.access_token || !Number.isFinite(data.expires_in)) throw new Error('Invalid FCM response');
  return cached = { token: data.access_token, project: account.project_id, until: Date.now() + (data.expires_in! - 60) * 1000 };
}

export async function sendFriendPush(device: string, from: string, roomId: string) {
  const auth = await accessToken();
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(auth.project)}/messages:send`, {
    method: 'POST', signal: AbortSignal.timeout(4000), redirect: 'error',
    headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildFriendPush(device, from, roomId)),
  });
  if (!response.ok) throw new Error('FCM rejected the invitation');
}
