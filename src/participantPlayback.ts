// LiveKit places its Web Audio plugins before its own final volume node.
// Amplify before limiting, then use the SDK node for output mute/normal volume.
export class ParticipantPlayback {
  private boost?: GainNode;
  private compressor?: DynamicsCompressorNode;
  private ceiling?: WaveShaperNode;

  constructor(
    private context: AudioContext,
    private track: { setVolume(volume: number): void; setWebAudioPlugins(nodes: AudioNode[]): void },
  ) {}

  update(volume: number, soundEnabled: boolean) {
    const level = Number.isFinite(volume) ? Math.min(2, Math.max(0, volume)) : 1;
    if (level > 1) {
      if (!this.boost) {
        this.boost = this.context.createGain();
        this.compressor = this.context.createDynamicsCompressor();
        // 0 dB avoids the browser compressor's automatic makeup gain below
        // threshold: quiet audio must get precisely the requested amplification.
        this.compressor.threshold.value = 0;
        this.compressor.knee.value = 0;
        this.compressor.ratio.value = 20;
        this.compressor.attack.value = 0.003;
        this.compressor.release.value = 0.1;
        // A sample ceiling catches the initial peaks before the compressor reacts.
        this.ceiling = this.context.createWaveShaper();
        this.ceiling.curve = Float32Array.from({ length: 4097 }, (_, index) => (
          Math.max(-0.98, Math.min(0.98, index / 2048 - 1))
        ));
        this.boost.gain.value = level;
        this.track.setWebAudioPlugins([this.boost, this.compressor, this.ceiling]);
      } else {
        this.boost.gain.setTargetAtTime(level, this.context.currentTime, 0.02);
      }
      this.track.setVolume(soundEnabled ? 1 : 0);
    } else {
      this.removeLimiter();
      this.track.setVolume(soundEnabled ? level : 0);
    }
  }

  private removeLimiter() {
    if (!this.boost) return;
    this.track.setWebAudioPlugins([]);
    // The SDK disconnects only its own nodes, not plugin-to-plugin edges.
    this.boost.disconnect();
    this.compressor?.disconnect();
    this.ceiling?.disconnect();
    this.boost = undefined;
    this.compressor = undefined;
    this.ceiling = undefined;
  }

  dispose() {
    this.removeLimiter();
  }
}
