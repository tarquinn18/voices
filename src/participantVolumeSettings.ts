export const MAX_PARTICIPANT_VOLUME_KEY_LENGTH = 128;

function isValidParticipantVolumeKey(key: string) {
  return key.length > 0 && key.length <= MAX_PARTICIPANT_VOLUME_KEY_LENGTH;
}

function isValidParticipantVolume(volume: unknown): volume is number {
  return typeof volume === 'number' && Number.isFinite(volume) && volume >= 0 && volume <= 1;
}

export function normalizeParticipantVolumes(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => (
    isValidParticipantVolumeKey(entry[0]) && isValidParticipantVolume(entry[1])
  )));
}

export function updateParticipantVolume(
  current: Record<string, number>,
  key: string,
  volume: number,
): Record<string, number> {
  const normalized = normalizeParticipantVolumes(current);
  if (!isValidParticipantVolumeKey(key) || !isValidParticipantVolume(volume)) return normalized;
  return { ...normalized, [key]: volume };
}
