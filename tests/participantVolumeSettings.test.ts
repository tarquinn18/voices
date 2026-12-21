import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_PARTICIPANT_VOLUME_KEY_LENGTH,
  normalizeParticipantVolumes,
  updateParticipantVolume,
} from '../src/participantVolumeSettings.js';

test('persists a profile-scoped participant volume across a reload', () => {
  const profileKey = `profile:${'a'.repeat(32)}`;
  const saved = updateParticipantVolume({}, profileKey, 0.33);
  const reloaded = normalizeParticipantVolumes(JSON.parse(JSON.stringify(saved)));

  assert.equal(profileKey.length, 40);
  assert.equal(reloaded[profileKey], 0.33);
});

test('persists muted and full-volume values', () => {
  let saved = updateParticipantVolume({}, 'Ке', 0);
  saved = updateParticipantVolume(saved, 'Елена', 1);
  saved = updateParticipantVolume(saved, 'Музыка', 2);

  assert.deepEqual(saved, { 'Ке': 0, 'Елена': 1, 'Музыка': 2 });
});

test('rejects malformed settings without losing valid entries', () => {
  const tooLongKey = 'x'.repeat(MAX_PARTICIPANT_VOLUME_KEY_LENGTH + 1);
  const normalized = normalizeParticipantVolumes({
    valid: 0.5,
    negative: -0.1,
    excessive: 2.1,
    notANumber: '0.5',
    [tooLongKey]: 0.25,
  });

  assert.deepEqual(normalized, { valid: 0.5 });
});
