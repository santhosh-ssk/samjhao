// AudioWorklet global scope; TypeScript's DOM lib does not describe it.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

/** Render blocks are 128 frames; batching 8 of them posts about every 21 ms at 48 kHz. */
const BATCH_FRAMES = 1_024;

class PcmProcessor extends AudioWorkletProcessor {
  private buffers: Float32Array[] = [];
  private fill = 0;

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    if (this.buffers.length !== input.length) {
      this.buffers = input.map(() => new Float32Array(BATCH_FRAMES));
      this.fill = 0;
    }
    const frames = input[0]?.length ?? 0;
    let offset = 0;
    while (offset < frames) {
      const n = Math.min(frames - offset, BATCH_FRAMES - this.fill);
      input.forEach((ch, i) => (this.buffers[i] as Float32Array).set(ch.subarray(offset, offset + n), this.fill));
      this.fill += n;
      offset += n;
      if (this.fill === BATCH_FRAMES) {
        const out = this.buffers;
        this.port.postMessage(out, out.map((b) => b.buffer));
        this.buffers = input.map(() => new Float32Array(BATCH_FRAMES));
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm', PcmProcessor);
