import { Rnnoise } from '@shiguredo/rnnoise-wasm';

type DenoiseState = ReturnType<Awaited<ReturnType<typeof Rnnoise.load>>['createDenoiseState']>;
type WorkerCommand = { type?: unknown; port?: MessagePort };

let state: DenoiseState | undefined;
let processingPort: MessagePort | undefined;

function processFrame(event: MessageEvent<unknown>) {
  if (!(event.data instanceof Float32Array) || event.data.length !== 480 || !state || !processingPort) return;
  const frame = event.data;
  for (let index = 0; index < frame.length; index += 1) frame[index] *= 32768;
  state.processFrame(frame);
  for (let index = 0; index < frame.length; index += 1) frame[index] = Math.max(-1, Math.min(1, frame[index] / 32768));
  processingPort.postMessage(frame, [frame.buffer]);
}

self.addEventListener('message', (event: MessageEvent<WorkerCommand>) => {
  if (event.data?.type === 'connect' && event.data.port) {
    processingPort = event.data.port;
    processingPort.addEventListener('message', processFrame);
    processingPort.start();
  } else if (event.data?.type === 'destroy') {
    processingPort?.close();
    processingPort = undefined;
    state?.destroy();
    state = undefined;
    self.close();
  }
});

void Rnnoise.load()
  .then((rnnoise) => {
    if (rnnoise.frameSize !== 480) throw new Error(`Неожиданный размер кадра RNNoise: ${rnnoise.frameSize}.`);
    state = rnnoise.createDenoiseState();
    self.postMessage({ type: 'ready' });
  })
  .catch((error) => self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
