import assert from 'node:assert/strict';
import test from 'node:test';
import { ParticipantPlayback } from '../src/participantPlayback.js';

function fixture() {
  const nodes: Array<{ disconnected: boolean }> = [];
  let graph: AudioNode[] = [];
  let volume = 1;
  let rewires = 0;
  const parameter = () => ({ value: 0, setTargetAtTime(value: number) { this.value = value; } });
  const node = () => {
    const result = { disconnected: false, disconnect() { this.disconnected = true; } };
    nodes.push(result);
    return result;
  };
  const context = {
    currentTime: 0,
    createGain: () => ({ ...node(), gain: parameter() }),
    createDynamicsCompressor: () => ({ ...node(), threshold: parameter(), knee: parameter(), ratio: parameter(), attack: parameter(), release: parameter() }),
    createWaveShaper: () => ({ ...node(), curve: null }),
  } as unknown as AudioContext;
  const playback = new ParticipantPlayback(context, {
    setVolume(value) { volume = value; },
    setWebAudioPlugins(value) { graph = value; rewires++; },
  });
  return { playback, nodes, get graph() { return graph; }, get volume() { return volume; }, get rewires() { return rewires; } };
}

test('0–100% bypasses the limiter entirely, including exactly 100%', () => {
  const f = fixture();
  for (const level of [0, 0.33, 1]) {
    f.playback.update(level, true);
    assert.equal(f.volume, level);
    assert.equal(f.nodes.length, 0);
    assert.equal(f.graph.length, 0);
  }
});

test('above 100% boosts before limiting and removes every plugin on returning to 100%', () => {
  const f = fixture();
  f.playback.update(1.05, true);
  assert.equal(f.graph.length, 3);
  assert.equal((f.graph[1] as DynamicsCompressorNode).threshold.value, 0, 'no automatic makeup gain');
  assert.equal((f.graph[0] as GainNode).gain.value, 1.05);
  assert.equal(f.volume, 1);
  const oldGraph = [...f.graph];
  f.playback.update(2, true);
  assert.equal((f.graph[0] as GainNode).gain.value, 2);
  assert.equal(f.rewires, 1, 'slider movement must not rebuild the audio stream');
  const curve = (f.graph[2] as WaveShaperNode).curve!;
  assert.ok(Math.max(...curve) < 1 && Math.min(...curve) > -1);
  f.playback.update(1, true);
  assert.equal(f.graph.length, 0);
  for (const node of oldGraph) assert.equal((node as unknown as { disconnected: boolean }).disconnected, true);
});

test('global sound mute wins at every volume and restores the selected level', () => {
  const f = fixture();
  for (const level of [0, 0.33, 1, 2]) {
    f.playback.update(level, false);
    assert.equal(f.volume, 0);
    f.playback.update(level, true);
    assert.equal(f.volume, level > 1 ? 1 : level);
  }
  f.playback.dispose();
  assert.equal(f.graph.length, 0);
});
