// AudioWorkletProcessor that downsamples incoming mono Float32 audio to
// 24 kHz mono Int16 (little-endian) PCM chunks and posts them to the main thread.
class Pcm24kProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 24000;
    this.ratio = sampleRate / this.targetRate;
    this.remainder = 0;
    this.outChunkSize = 1200; // 50 ms at 24 kHz
    this.outBuffer = new Int16Array(this.outChunkSize);
    this.outOffset = 0;

    this.port.onmessage = (event) => {
      if (event.data === 'flush') {
        this.flush();
      }
    };
  }

  flush() {
    if (this.outOffset > 0) {
      const trailing = this.outBuffer.slice(0, this.outOffset);
      this.port.postMessage(trailing.buffer, [trailing.buffer]);
      this.outOffset = 0;
    }
    this.port.postMessage({ type: 'flushed' });
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel || channel.length === 0) return true;

    let idx = this.remainder;
    while (idx < channel.length) {
      const s0 = Math.floor(idx);
      const frac = idx - s0;
      const a = channel[s0];
      const b = s0 + 1 < channel.length ? channel[s0 + 1] : a;
      const sample = a + (b - a) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.outBuffer[this.outOffset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.outOffset >= this.outChunkSize) {
        const chunk = this.outBuffer.slice(0);
        this.port.postMessage(chunk.buffer, [chunk.buffer]);
        this.outOffset = 0;
      }
      idx += this.ratio;
    }
    this.remainder = idx - channel.length;
    return true;
  }
}

registerProcessor('pcm-24k-processor', Pcm24kProcessor);
