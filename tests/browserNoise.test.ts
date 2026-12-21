import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBrowserNoise } from '../src/browserNoise.js';
const supported = { noiseSuppression: true, echoCancellation: true, autoGainControl: true };

test('updates SDK constraints even when the underlying track already reports the desired flags', async () => {
  let applied = 0;
  const settings = { noiseSuppression: true, echoCancellation: true, autoGainControl: true };
  const result = await applyBrowserNoise({ mediaStreamTrack: { getSettings: () => settings },
    async applyConstraints(options) { applied++; assert.deepEqual(options.noiseSuppression, { exact: true }); },
    async restartTrack() { assert.fail('must not reopen a correctly configured microphone'); },
  }, true, supported, 'default');
  assert.equal(applied, 1);
  assert.equal(result.confirmed, true);
});

test('reopens only the input when a browser silently ignores live constraint changes', async () => {
  let settings = { noiseSuppression: false, echoCancellation: false, autoGainControl: false };
  let restarted = 0;
  const result = await applyBrowserNoise({ mediaStreamTrack: { getSettings: () => settings },
    async applyConstraints() {},
    async restartTrack(options) { restarted++; assert.deepEqual(options.deviceId, { exact: 'preferred-mic' }); settings = { noiseSuppression: true, echoCancellation: true, autoGainControl: true }; },
  }, true, supported, 'preferred-mic');
  assert.equal(result.confirmed, true);
  assert.equal(restarted, 1);
});

test('turns off all supported browser processing and does not claim unsupported inputs work', async () => {
  const result = await applyBrowserNoise({ mediaStreamTrack: { getSettings: () => ({}) },
    async applyConstraints(options) { assert.deepEqual(options, {}); },
    async restartTrack() { assert.fail('unknown flags are not grounds for reopening the device'); },
  }, true, {}, 'default');
  assert.equal(result.confirmed, false);
  let settings = { noiseSuppression: true, echoCancellation: true, autoGainControl: true };
  await applyBrowserNoise({ mediaStreamTrack: { getSettings: () => settings },
    async applyConstraints(options) {
      for (const key of ['noiseSuppression', 'echoCancellation', 'autoGainControl'] as const) assert.deepEqual(options[key], { exact: false });
      settings = { noiseSuppression: false, echoCancellation: false, autoGainControl: false };
    }, async restartTrack() { assert.fail(); },
  }, false, supported, 'default');
});
