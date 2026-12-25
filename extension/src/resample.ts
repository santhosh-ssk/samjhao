/** Output rate the relay expects. */
export const OUT_RATE = 16_000;
/** 100 ms of 16 kHz mono 16-bit audio. */
export const FRAME_SAMPLES = 1_600;
export const FRAME_BYTES = FRAME_SAMPLES * 2;

/**
 * Downmixes to mono and resamples Float32 audio to 16 kHz Int16, keeping state between calls so a stream split into
 * blocks gives the same samples as one long buffer. A short moving average (about one output period long) runs
 * before the linear interpolation as a cheap anti-alias filter.
 */
export class Resampler {
  private readonly taps: number;
  private readonly history: number[];
  private last = 0;
  /**
   * Position of the next output sample relative to the start of the next block, in units of 1/OUT_RATE input
   * samples. Integer arithmetic keeps block boundaries exact for any input rate.
   */
  private pos = 0;

  constructor(readonly inRate: number) {
    if (!Number.isInteger(inRate) || inRate < OUT_RATE) {
      throw new RangeError(`input rate must be an integer of at least ${OUT_RATE}`);
    }
    this.taps = Math.max(1, Math.round(inRate / OUT_RATE));
    this.history = new Array<number>(this.taps - 1).fill(0);
  }

  push(channels: readonly Float32Array[]): Int16Array {
    const n = channels.reduce((min, c) => Math.min(min, c.length), channels.length ? Infinity : 0);
    if (n === 0) return new Int16Array(0);
    const filtered = this.filter(downmix(channels, n));
    const out: number[] = [];
    let p = this.pos;
    const end = (n - 1) * OUT_RATE;
    while (p < end) {
      const i = Math.floor(p / OUT_RATE);
      const frac = (p - i * OUT_RATE) / OUT_RATE;
      const a = i < 0 ? this.last : (filtered[i] as number);
      const b = filtered[i + 1] as number;
      out.push(a + (b - a) * frac);
      p += this.inRate;
    }
    this.pos = p - n * OUT_RATE;
    this.last = filtered[n - 1] as number;
    return toInt16(out);
  }

  private filter(mono: Float32Array): Float32Array {
    if (this.taps === 1) return mono;
    const h = this.history;
    const out = new Float32Array(mono.length);
    let sum = h.reduce((a, b) => a + b, 0);
    for (let i = 0; i < mono.length; i++) {
      const x = mono[i] as number;
      sum += x;
      out[i] = sum / this.taps;
      h.push(x);
      sum -= h.shift() as number;
    }
    return out;
  }
}

function downmix(channels: readonly Float32Array[], n: number): Float32Array {
  if (channels.length === 1) return (channels[0] as Float32Array).subarray(0, n);
  const mono = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) mono[i] = (mono[i] as number) + (c[i] as number);
  for (let i = 0; i < n; i++) mono[i] = (mono[i] as number) / channels.length;
  return mono;
}

function toInt16(samples: readonly number[]): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] as number));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

/**
 * Cuts samples into 3,200-byte little-endian frames and holds unsent ones. At most `maxFrames` whole frames are kept
 * (the oldest is dropped beyond that); with the frame still filling, the total stays within `maxFrames + 1` frames.
 */
export class FrameQueue {
  private readonly frames: ArrayBuffer[] = [];
  private readonly current = new Int16Array(FRAME_SAMPLES);
  private fill = 0;
  dropped = 0;

  constructor(private readonly maxFrames = 19) {}

  get length(): number {
    return this.frames.length;
  }

  push(samples: Int16Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.current[this.fill++] = samples[i] as number;
      if (this.fill === FRAME_SAMPLES) {
        this.frames.push(encodeLE(this.current));
        this.fill = 0;
        if (this.frames.length > this.maxFrames) {
          this.frames.shift();
          this.dropped++;
        }
      }
    }
  }

  shift(): ArrayBuffer | undefined {
    return this.frames.shift();
  }

  clear(): void {
    this.frames.length = 0;
    this.fill = 0;
  }
}

function encodeLE(samples: Int16Array): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i] as number, true);
  return buf;
}
