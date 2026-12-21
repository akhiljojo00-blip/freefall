/**
 * Renderer-side audio pipeline:
 *  - Capture: getUserMedia + AudioWorklet (pcm-processor.js) -> 24 kHz mono PCM16 LE
 *  - Playback: queued 24 kHz mono PCM16 LE buffers played smoothly via AudioContext
 */

export class AudioCaptureController {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private active = false;

  private level = 0;

  isActive(): boolean {
    return this.active;
  }

  async start(
    onChunk: (pcm16: ArrayBuffer) => void,
    onLevel?: (level: number) => void
  ): Promise<void> {
    if (this.active) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone capture is unavailable in this environment.');
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('Microphone permission denied. Allow microphone access in Windows Settings.');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('No microphone found. Connect a microphone and try again.');
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not open microphone: ${msg}`);
    }

    try {
      const context = new AudioContext();
      await context.audioWorklet.addModule('./pcm-processor.js');
      const source = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, 'pcm-24k-processor');
      worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (event.data && event.data.byteLength > 0) {
          if (onLevel) {
            const view = new DataView(event.data);
            const count = Math.floor(event.data.byteLength / 2);
            let sumSq = 0;
            for (let i = 0; i < count; i++) {
              const s = view.getInt16(i * 2, true) / 0x8000;
              sumSq += s * s;
            }
            const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
            // Boost speech range and smooth slightly for crisp visual feedback.
            const normalized = Math.min(1, rms * 5.2);
            this.level = this.level * 0.55 + normalized * 0.45;
            onLevel(this.level);
          }
          onChunk(event.data);
        }
      };
      source.connect(worklet);
      // Do not connect worklet to destination (prevents mic feedback loop).

      this.stream = stream;
      this.context = context;
      this.sourceNode = source;
      this.workletNode = worklet;
      this.active = true;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not initialize audio processor: ${msg}`);
    }
  }

  stop(): void {
    this.active = false;
    try {
      this.workletNode?.port.close();
      this.workletNode?.disconnect();
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    this.workletNode = null;
    this.sourceNode = null;

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}

export class VoicePlaybackQueue {
  private context: AudioContext | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private readonly sampleRate = 24000;

  private ensureContext(): AudioContext {
    if (!this.context || this.context.state === 'closed') {
      this.context = new AudioContext({ sampleRate: this.sampleRate });
      this.nextStartTime = 0;
    }
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
    return this.context;
  }

  enqueue(pcm16Buffer: ArrayBuffer): void {
    const byteLength = pcm16Buffer.byteLength;
    if (byteLength < 2) return;
    const sampleCount = Math.floor(byteLength / 2);
    const view = new DataView(pcm16Buffer);
    const ctx = this.ensureContext();
    const audioBuffer = ctx.createBuffer(1, sampleCount, this.sampleRate);
    const channelData = audioBuffer.getChannelData(0);

    for (let i = 0; i < sampleCount; i++) {
      // Little-endian signed 16-bit PCM -> Float32 [-1, 1]
      channelData[i] = view.getInt16(i * 2, true) / 0x8000;
    }

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStartTime);
    this.nextStartTime = startAt + audioBuffer.duration;
    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
    };
    source.start(startAt);
  }

  clear(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
  }

  dispose(): void {
    this.clear();
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}
