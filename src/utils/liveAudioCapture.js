// Lightweight browser 16kHz 16-bit LE PCM microphone streamer + Chinese TTS helper
// Works inside single-file Vite builds (no external AudioWorklet URL required).

const TARGET_SAMPLE_RATE = 16000;

function downsampleFloat32(buffer, inputRate, outputRate = TARGET_SAMPLE_RATE) {
  if (inputRate === outputRate) return buffer;
  const ratio = inputRate / outputRate;
  const outLen = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(outLen);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outLen) {
    const nextOffsetBuffer = Math.min(buffer.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

function float32ToPcm16Base64(float32) {
  const bytes = new Uint8Array(float32.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class LiveMicStreamer {
  constructor({ onAudioBase64, onLevel, onError }) {
    this.onAudioBase64 = onAudioBase64;
    this.onLevel = onLevel;
    this.onError = onError;
    this.stream = null;
    this.audioCtx = null;
    this.source = null;
    this.processor = null;
    this.running = false;
  }

  async start() {
    if (this.running) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前浏览器环境不支持麦克风采集（需 localhost 或 HTTPS）');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    this.stream = stream;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    this.audioCtx = audioCtx;

    const source = audioCtx.createMediaStreamSource(stream);
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    this.source = source;
    this.processor = processor;
    this.running = true;

    processor.onaudioprocess = (ev) => {
      if (!this.running) return;
      const input = ev.inputBuffer.getChannelData(0);
      if (this.onLevel) {
        let sum = 0;
        for (let i = 0; i < input.length; i += 8) sum += input[i] * input[i];
        const rms = Math.sqrt(sum / Math.max(1, input.length / 8));
        this.onLevel(Math.min(1, rms * 4));
      }
      const downsampled = downsampleFloat32(input, audioCtx.sampleRate, TARGET_SAMPLE_RATE);
      const b64 = float32ToPcm16Base64(downsampled);
      if (this.onAudioBase64) this.onAudioBase64(b64);
    };

    source.connect(processor);
    processor.connect(audioCtx.destination);
  }

  stop() {
    this.running = false;
    if (this.processor) {
      try { this.processor.disconnect(); } catch {}
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch {}
      this.audioCtx = null;
    }
    if (this.stream) {
      try { this.stream.getTracks().forEach((t) => t.stop()); } catch {}
      this.stream = null;
    }
  }
}

export function cancelBrowserTts() {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
}

export function speakBrowserTts(text) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[*`#]/g, '')
    .trim();
  if (!cleaned) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(cleaned);
    utter.lang = 'zh-CN';
    utter.rate = 1.15;
    window.speechSynthesis.speak(utter);
  } catch {
    // ignore TTS errors
  }
}
