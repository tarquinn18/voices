import { Track } from 'livekit-client';
import type { AudioProcessorOptions, TrackProcessor } from 'livekit-client';

type WorkerStatus = { type?: unknown; message?: unknown };

let preparedWorker: Promise<Worker> | undefined;
const registeredContexts = new WeakMap<AudioContext, Promise<void>>();

const workletSource = String.raw`
class CallAppRnnoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.workerPort = null;
    this.inputFrame = new Float32Array(480);
    this.spareFrames = [new Float32Array(480), new Float32Array(480), new Float32Array(480), new Float32Array(480)];
    this.inputLength = 0;
    this.frames = [];
    this.outputFrame = null;
    this.outputOffset = 0;
    this.availableSamples = 0;
    this.started = false;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'connect') {
        this.workerPort = event.data.port;
        this.workerPort.onmessage = (workerEvent) => {
          if (!(workerEvent.data instanceof Float32Array)) return;
          this.frames.push(workerEvent.data);
          this.availableSamples += workerEvent.data.length;
        };
        this.workerPort.start();
      }
    };
  }

  process(inputs, outputs) {
    const source = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    output.fill(0);

    if (source && this.workerPort) {
      let sourceOffset = 0;
      while (sourceOffset < source.length) {
        const count = Math.min(source.length - sourceOffset, this.inputFrame.length - this.inputLength);
        this.inputFrame.set(source.subarray(sourceOffset, sourceOffset + count), this.inputLength);
        this.inputLength += count;
        sourceOffset += count;
        if (this.inputLength === 480) {
          const frame = this.inputFrame;
          this.workerPort.postMessage(frame, [frame.buffer]);
          this.inputFrame = this.spareFrames.pop() || new Float32Array(480);
          this.inputLength = 0;
        }
      }
    }

    // Two processed frames provide 20 ms of jitter tolerance between the
    // realtime audio thread and the WASM worker. Until then we emit silence.
    if (!this.started && this.availableSamples >= 960) this.started = true;
    if (!this.started) return true;

    let outputOffset = 0;
    while (outputOffset < output.length) {
      if (!this.outputFrame) {
        this.outputFrame = this.frames.shift() || null;
        this.outputOffset = 0;
        if (!this.outputFrame) {
          this.started = false;
          break;
        }
      }
      const count = Math.min(output.length - outputOffset, this.outputFrame.length - this.outputOffset);
      output.set(this.outputFrame.subarray(this.outputOffset, this.outputOffset + count), outputOffset);
      outputOffset += count;
      this.outputOffset += count;
      this.availableSamples -= count;
      if (this.outputOffset === this.outputFrame.length) {
        this.spareFrames.push(this.outputFrame);
        this.outputFrame = null;
      }
    }
    return true;
  }
}

registerProcessor('call-app-rnnoise', CallAppRnnoiseProcessor);
`;

function createRnnoiseWorker() {
  const worker = new Worker(new URL('./rnnoiseWorker.ts', import.meta.url), { type: 'module' });
  return new Promise<Worker>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      worker.terminate();
      reject(new Error('Превышено время загрузки RNNoise.'));
    }, 20_000);
    const onError = (event: ErrorEvent) => {
      window.clearTimeout(timeout);
      worker.terminate();
      reject(new Error(event.message || 'Не удалось запустить RNNoise Worker.'));
    };
    worker.addEventListener('error', onError, { once: true });
    worker.addEventListener('message', (event: MessageEvent<WorkerStatus>) => {
      if (event.data?.type !== 'ready' && event.data?.type !== 'error') return;
      window.clearTimeout(timeout);
      worker.removeEventListener('error', onError);
      if (event.data.type === 'ready') resolve(worker);
      else {
        worker.terminate();
        reject(new Error(typeof event.data.message === 'string' ? event.data.message : 'Не удалось загрузить RNNoise.'));
      }
    }, { once: true });
  });
}

function getPreparedWorker() {
  preparedWorker ??= createRnnoiseWorker().catch((error) => {
    preparedWorker = undefined;
    throw error;
  });
  return preparedWorker;
}

/** Loads the 5 MB WASM model in a worker before it is needed. */
export function prepareRnnoise() {
  return getPreparedWorker().then(() => undefined);
}

async function registerWorklet(audioContext: AudioContext) {
  let registration = registeredContexts.get(audioContext);
  if (!registration) {
    const sourceUrl = URL.createObjectURL(new Blob([workletSource], { type: 'text/javascript' }));
    registration = audioContext.audioWorklet.addModule(sourceUrl).finally(() => URL.revokeObjectURL(sourceUrl));
    registeredContexts.set(audioContext, registration);
  }
  await registration;
}

/**
 * LiveKit audio processor whose realtime callback only moves 480-sample
 * frames. RNNoise/WASM itself runs in a dedicated Worker, never on the UI or
 * Web Audio realtime thread.
 */
export class RnnoiseAudioProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  name = 'rnnoise';
  processedTrack?: MediaStreamTrack;

  private source?: MediaStreamAudioSourceNode;
  private processor?: AudioWorkletNode;
  private destination?: MediaStreamAudioDestinationNode;
  private worker?: Worker;
  private workerPort?: MessagePort;
  private audioContext?: AudioContext;

  async init(options: AudioProcessorOptions) {
    const audioContext = options.audioContext ?? this.audioContext;
    if (!audioContext) throw new Error('LiveKit не передал AudioContext для RNNoise.');
    if (audioContext.sampleRate !== 48_000) {
      throw new Error(`RNNoise требует 48 кГц, доступно ${audioContext.sampleRate} Гц.`);
    }
    this.audioContext = audioContext;
    const worker = await getPreparedWorker();
    preparedWorker = undefined;
    this.worker = worker;
    try {
      await registerWorklet(audioContext);
    } catch (error) {
      worker.terminate();
      this.worker = undefined;
      throw error;
    }

    const channel = new MessageChannel();
    this.workerPort = channel.port1;
    this.source = audioContext.createMediaStreamSource(new MediaStream([options.track]));
    this.processor = new AudioWorkletNode(audioContext, 'call-app-rnnoise', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.destination = audioContext.createMediaStreamDestination();

    worker.postMessage({ type: 'connect', port: channel.port1 }, [channel.port1]);
    this.processor.port.postMessage({ type: 'connect', port: channel.port2 }, [channel.port2]);
    this.source.connect(this.processor);
    this.processor.connect(this.destination);
    this.processedTrack = this.destination.stream.getAudioTracks()[0];
  }

  async restart(options: AudioProcessorOptions) {
    const audioContext = options.audioContext ?? this.audioContext;
    if (audioContext && this.processor && this.destination && this.worker) {
      this.source?.disconnect();
      this.source = audioContext.createMediaStreamSource(new MediaStream([options.track]));
      this.source.connect(this.processor);
      this.processedTrack = this.destination.stream.getAudioTracks()[0];
      return;
    }
    await this.destroy();
    await this.init({ ...options, audioContext });
  }

  async destroy() {
    this.processor?.disconnect();
    this.processor?.port.close();
    this.source?.disconnect();
    this.destination?.disconnect();
    this.workerPort?.close();
    this.worker?.postMessage({ type: 'destroy' });
    this.worker?.terminate();
    this.processor = undefined;
    this.source = undefined;
    this.destination = undefined;
    this.workerPort = undefined;
    this.worker = undefined;
    this.audioContext = undefined;
    this.processedTrack = undefined;
  }
}
