import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFriendPush } from '../server/friendPush.js';

test('room invitations reach the Android handler in background and expire quickly', () => {
  const { message } = buildFriendPush('test-device', 'Андрей', 'room-5', 1000);
  assert.equal('notification' in message, false);
  assert.equal('notification' in message.android, false);
  assert.equal(message.token, 'test-device');
  assert.equal(message.android.priority, 'HIGH');
  assert.equal(message.android.ttl, '45s');
  assert.equal(message.apns.headers['apns-expiration'], '46');
  assert.equal(message.apns.payload.aps.category, 'VOICES_INVITE');
  assert.equal(message.apns.payload.aps.alert.title, message.data.voices_invite_room_name);
  assert.equal(message.apns.payload.aps.sound, 'default');
  assert.equal(message.data.voices_invite_room, 'room-5');
  assert.equal(message.data.voices_invite_from, 'Андрей');
  assert.equal(message.data.voices_invite_room_name, 'Комната отдыха в ярости');
  assert.equal(message.data.voices_invite_expires_at, '46000');
  assert.equal(message.data.voices_invite_sent_at, '1000');
  assert.match(message.data.voices_invite_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(message.data.voices_invite_id, buildFriendPush('test-device', 'Андрей', 'room-5', 1000).message.data.voices_invite_id);
  assert.equal(buildFriendPush('test-device', 'Андрей', 'room-7').message.data.voices_invite_room_name, 'Под дубом');
  assert.equal(buildFriendPush('test-device', 'Андрей', 'room-8').message.data.voices_invite_room_name, 'Логово Не-Баала');
  assert.throws(() => buildFriendPush('test-device', 'Андрей', 'room-9'));
  assert.throws(() => buildFriendPush('test-device', 'Андрей', 'toString'));
});
