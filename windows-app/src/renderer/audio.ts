/**
 * Renderer-side audio pipeline:
 *  - Capture: getUserMedia + AudioWorklet (pcm-processor.js) with ScriptProcessorNode fallback -> 24 kHz mono PCM16 LE
 *  - Playback: queued 24 kHz mono PCM16 LE buffers played smoothly via AudioContext
 */

export interface AudioStopResult {
  chunkCount: number;
  durationMs: number;
}

const TARGET_SAMPLE_RATE = 24000;
const OUT_CHUNK_SAMPLES = 1200; // 50 ms at 24 kHz
const FLUSH_TIMEOUT_MS = 150;

export class AudioCaptureController {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silenceGain: GainNode | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private active = false;
  private startGen = 0;
  private stoppingPromise: Promise<AudioStopResult> | null = null;

  private level = 0;
  private chunkCount = 0;
  private startedAt = 0;
  private flushResolver: (() => void) | null = null;

  // ScriptProcessorNode fallback resampling state
  private fallbackRemainder = 0;
  private fallbackBuffer = new Int16Array(OUT_CHUNK_SAMPLES);
  private fallbackOffset = 0;
  private onChunkRef: ((pcm16: ArrayBuffer) => void) | null = null;
  private onLevelRef: ((level: number) => void) | null = null;

  isActive(): boolean {
    return this.active;
  }

  private emitPcm16(
    pcm16: ArrayBuffer,
    onChunk: (pcm16: ArrayBuffer) => void,
    onLevel?: (level: number) => void
  ): void {
    if (pcm16.byteLength < 2) return;
    if (onLevel) {
      const view = new DataView(pcm16);
      const count = Math.floor(pcm16.byteLength / 2);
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
    this.chunkCount += 1;
    onChunk(pcm16);
  }

  private processFallbackChannel(
    channel: Float32Array,
    inputSampleRate: number,
    onChunk: (pcm16: ArrayBuffer) => void,
    onLevel?: (level: number) => void
  ): void {
    if (channel.length === 0) return;
    const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
    let idx = this.fallbackRemainder;
    while (idx < channel.length) {
      const s0 = Math.floor(idx);
      const frac = idx - s0;
      const a = channel[s0];
      const b = s0 + 1 < channel.length ? channel[s0 + 1] : a;
      const sample = a + (b - a) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.fallbackBuffer[this.fallbackOffset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.fallbackOffset >= OUT_CHUNK_SAMPLES) {
        const chunk = this.fallbackBuffer.slice(0);
        this.emitPcm16(chunk.buffer, onChunk, onLevel);
        this.fallbackOffset = 0;
      }
      idx += ratio;
    }
    this.fallbackRemainder = idx - channel.length;
  }

  private flushFallback(): void {
    if (this.fallbackOffset > 0 && this.onChunkRef) {
      const trailing = this.fallbackBuffer.slice(0, this.fallbackOffset);
      this.emitPcm16(trailing.buffer, this.onChunkRef, this.onLevelRef ?? undefined);
      this.fallbackOffset = 0;
    }
    this.fallbackRemainder = 0;
  }

  private resolveFlush(): void {
    if (this.flushResolver) {
      const resolve = this.flushResolver;
      this.flushResolver = null;
      resolve();
    }
  }

  async start(
    onChunk: (pcm16: ArrayBuffer) => void,
    onLevel?: (level: number) => void
  ): Promise<void> {
    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (this.active) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone capture is unavailable in this environment.');
    }

    const gen = ++this.startGen;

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

    if (gen !== this.startGen) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    let context: AudioContext | null = null;
    try {
      context = new AudioContext();
      if (context.state === 'suspended') {
        await context.resume();
      }
      if (gen !== this.startGen) {
        stream.getTracks().forEach((t) => t.stop());
        void context.close().catch(() => {});
        return;
      }

      const source = context.createMediaStreamSource(stream);
      this.chunkCount = 0;
      this.level = 0;
      this.startedAt = Date.now();
      this.fallbackRemainder = 0;
      this.fallbackOffset = 0;
      this.onChunkRef = onChunk;
      this.onLevelRef = onLevel ?? null;

      let usedWorklet = false;
      if (context.audioWorklet) {
        try {
          await context.audioWorklet.addModule('./pcm-processor.js');
          if (gen !== this.startGen) {
            stream.getTracks().forEach((t) => t.stop());
            void context.close().catch(() => {});
            return;
          }
          const worklet = new AudioWorkletNode(context, 'pcm-24k-processor');
          worklet.port.onmessage = (event: MessageEvent<ArrayBuffer | { type?: string }>) => {
            const data = event.data;
            if (data instanceof ArrayBuffer) {
              if (data.byteLength > 0) {
                this.emitPcm16(data, onChunk, onLevel);
              }
              return;
            }
            if (data && typeof data === 'object' && data.type === 'flushed') {
              this.resolveFlush();
            }
          };
          source.connect(worklet);
          // Do not connect worklet to destination (prevents mic feedback loop).
          this.workletNode = worklet;
          usedWorklet = true;
        } catch {
          this.workletNode = null;
        }
      }

      if (!usedWorklet) {
        // Fallback ONLY if AudioWorklet fails.
        const scriptNode = context.createScriptProcessor(4096, 1, 1);
        const silenceGain = context.createGain();
        silenceGain.gain.value = 0;
        const inputRate = context.sampleRate;
        scriptNode.onaudioprocess = (event: AudioProcessingEvent) => {
          if (!this.active) return;
          const input = event.inputBuffer.getChannelData(0);
          this.processFallbackChannel(input, inputRate, onChunk, onLevel);
        };
        source.connect(scriptNode);
        scriptNode.connect(silenceGain);
        silenceGain.connect(context.destination);
        this.scriptNode = scriptNode;
        this.silenceGain = silenceGain;
      }

      if (context.state === 'suspended') {
        await context.resume();
      }

      this.stream = stream;
      this.context = context;
      this.sourceNode = source;
      this.active = true;
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      if (context) {
        void context.close().catch(() => {});
      }
      this.workletNode = null;
      this.scriptNode = null;
      this.silenceGain = null;
      this.sourceNode = null;
      this.onChunkRef = null;
      this.onLevelRef = null;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not initialize audio processor: ${msg}`);
    }
  }

  async stop(): Promise<AudioStopResult> {
    this.startGen += 1;
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }

    const runStop = async (): Promise<AudioStopResult> => {
      const wasStartedAt = this.startedAt;
      this.active = false;
      this.level = 0;

      try {
        this.sourceNode?.disconnect();
      } catch {
        // ignore
      }

      if (this.workletNode) {
        const worklet = this.workletNode;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            this.flushResolver = null;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, FLUSH_TIMEOUT_MS);
          this.flushResolver = finish;
          try {
            worklet.port.postMessage('flush');
          } catch {
            finish();
          }
        });
        try {
          worklet.port.close();
          worklet.disconnect();
        } catch {
          // ignore
        }
        this.workletNode = null;
      }

      if (this.scriptNode) {
        this.flushFallback();
        try {
          this.scriptNode.onaudioprocess = null;
          this.scriptNode.disconnect();
          this.silenceGain?.disconnect();
        } catch {
          // ignore
        }
        this.scriptNode = null;
        this.silenceGain = null;
      }

      this.sourceNode = null;
      this.onChunkRef = null;
      this.onLevelRef = null;

      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
      }
      if (this.context) {
        await this.context.close().catch(() => {});
        this.context = null;
      }

      const result: AudioStopResult = {
        chunkCount: this.chunkCount,
        durationMs: wasStartedAt > 0 ? Math.max(0, Date.now() - wasStartedAt) : 0
      };
      this.startedAt = 0;
      return result;
    };

    this.stoppingPromise = runStop().finally(() => {
      this.stoppingPromise = null;
    });
    return this.stoppingPromise;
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
