import type { AudioCaptureOptions } from 'livekit-client';

const processingKeys = ['noiseSuppression', 'echoCancellation', 'autoGainControl'] as const;
type AudioInput = {
  mediaStreamTrack: { getSettings(): MediaTrackSettings };
  applyConstraints(options: AudioCaptureOptions): Promise<void>;
  restartTrack(options: AudioCaptureOptions): Promise<unknown>;
};

export async function applyBrowserNoise(track: AudioInput, enabled: boolean, supported: MediaTrackSupportedConstraints, deviceId: string) {
  const options: AudioCaptureOptions = {};
  for (const key of processingKeys) if (supported[key]) options[key] = { exact: enabled };
  const matches = () => processingKeys.every(key => !supported[key] || track.mediaStreamTrack.getSettings()[key] === enabled);
  if (Object.keys(options).length) {
    let reopen = false;
    try {
      // Use the SDK method: raw MediaStreamTrack.applyConstraints does not update
      // LiveKit's cached constraints, so unmute/device changes can revert it.
      await track.applyConstraints(options);
      reopen = !matches() && processingKeys.some(key => supported[key] && typeof track.mediaStreamTrack.getSettings()[key] === 'boolean');
    } catch {
      // Some browser inputs support the flags only when opening the source.
      reopen = true;
    }
    if (reopen) await track.restartTrack({ ...options, deviceId: deviceId === 'default' ? 'default' : { exact: deviceId } });
  }
  const settings = track.mediaStreamTrack.getSettings();
  const confirmed = supported.noiseSuppression && settings.noiseSuppression === enabled;
  return { confirmed: Boolean(confirmed), settings };
}
