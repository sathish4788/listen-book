import type { AmbientSoundPreset } from '../types/app';

export interface AmbientPresetOption {
  id: AmbientSoundPreset;
  label: string;
  description: string;
}

export const AMBIENT_PRESETS: AmbientPresetOption[] = [
  { id: 'off', label: 'Off', description: 'Voice only' },
  { id: 'rain', label: 'Soft Rain', description: 'Gentle rainfall' },
  { id: 'warmth', label: 'Warm Study', description: 'Calm soft chords' },
  { id: 'brown', label: 'Deep Focus', description: 'Warm ocean hush' },
  { id: 'breeze', label: 'Evening Breeze', description: 'Light airy calm' },
];

export const AMBIENT_VOLUME_LEVELS = [
  { id: 'subtle', label: 'Mild', value: 0.1 },
  { id: 'gentle', label: 'Gentle', value: 0.16 },
  { id: 'rich', label: 'Cozy', value: 0.24 },
] as const;

/**
 * Generates a gentle, loopable noise buffer in Web Audio (pink or brown noise)
 * with smooth crossfaded ends so loops are completely click-free.
 */
function createSeamlessNoiseBuffer(
  ctx: AudioContext,
  kind: 'pink' | 'brown',
  durationSec = 8
): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let lastBrown = 0;

  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    if (kind === 'pink') {
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;
    } else {
      lastBrown = (lastBrown + 0.02 * white) / 1.02;
      data[i] = lastBrown * 1.9;
    }
  }

  // Crossfade last 0.4s into first 0.4s for a 100% seamless loop
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.4), Math.floor(length / 4));
  for (let i = 0; i < fadeSamples; i++) {
    const t = i / fadeSamples;
    data[i] = data[i] * t + data[length - fadeSamples + i] * (1 - t);
  }

  return buffer;
}

class AmbientSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private activeNodes: AudioNode[] = [];
  private activeSources: Array<AudioScheduledSourceNode> = [];
  private currentPreset: AmbientSoundPreset = 'off';
  private isAudible = false;
  private volume = 0.14;
  private stopTimer: number | null = null;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioCtx();
    }
    return this.ctx;
  }

  private tearDownGraph(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // Already stopped
      }
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    for (const node of this.activeNodes) {
      try {
        node.disconnect();
      } catch {
        // Ignore
      }
    }
    this.activeSources = [];
    this.activeNodes = [];
    this.masterGain = null;
  }

  private buildGraph(ctx: AudioContext, preset: AmbientSoundPreset): void {
    this.tearDownGraph();
    if (preset === 'off') return;

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, ctx.currentTime);
    master.connect(ctx.destination);
    this.masterGain = master;
    this.activeNodes.push(master);

    if (preset === 'rain') {
      // Soft Rain: gentle pink noise shaped with warm lowpass + slow soft modulation
      const src = ctx.createBufferSource();
      src.buffer = createSeamlessNoiseBuffer(ctx, 'pink', 10);
      src.loop = true;

      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 180;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1350;
      lp.Q.value = 0.5;

      const swellGain = ctx.createGain();
      swellGain.gain.value = 0.88;

      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 0.08;
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.value = 0.1;

      lfo.connect(lfoDepth);
      lfoDepth.connect(swellGain.gain);

      src.connect(hp);
      hp.connect(lp);
      lp.connect(swellGain);
      swellGain.connect(master);

      src.start();
      lfo.start();
      this.activeSources.push(src, lfo);
      this.activeNodes.push(hp, lp, swellGain, lfoDepth);
    } else if (preset === 'brown') {
      // Deep Focus: ultra-smooth warm low-frequency ocean hush
      const src = ctx.createBufferSource();
      src.buffer = createSeamlessNoiseBuffer(ctx, 'brown', 10);
      src.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 380;
      lp.Q.value = 0.4;

      const trim = ctx.createGain();
      trim.gain.value = 0.72;

      src.connect(lp);
      lp.connect(trim);
      trim.connect(master);

      src.start();
      this.activeSources.push(src);
      this.activeNodes.push(lp, trim);
    } else if (preset === 'warmth') {
      // Warm Study Pad: soothing soft Cmaj9 harmonic warmth with slow breathing
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 540;
      lp.Q.value = 0.5;
      lp.connect(master);
      this.activeNodes.push(lp);

      const notes = [
        { freq: 130.81, gain: 0.24 }, // C3
        { freq: 196.0, gain: 0.18 }, // G3
        { freq: 246.94, gain: 0.11 }, // B3
        { freq: 293.66, gain: 0.09 }, // D4
      ];

      notes.forEach((n, idx) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = n.freq;

        const voiceGain = ctx.createGain();
        voiceGain.gain.value = n.gain * 0.42;

        const lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = 0.045 + idx * 0.017;
        const lfoGain = ctx.createGain();
        lfoGain.gain.value = n.gain * 0.12;

        lfo.connect(lfoGain);
        lfoGain.connect(voiceGain.gain);
        osc.connect(voiceGain);
        voiceGain.connect(lp);

        osc.start();
        lfo.start();
        this.activeSources.push(osc, lfo);
        this.activeNodes.push(voiceGain, lfoGain);
      });
    } else if (preset === 'breeze') {
      // Evening Breeze: airy filtered pink noise with gentle sweeping filter + soft 174 Hz warmth
      const src = ctx.createBufferSource();
      src.buffer = createSeamlessNoiseBuffer(ctx, 'pink', 10);
      src.loop = true;

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 460;
      bp.Q.value = 0.7;

      const sweepLfo = ctx.createOscillator();
      sweepLfo.type = 'sine';
      sweepLfo.frequency.value = 0.07;
      const sweepGain = ctx.createGain();
      sweepGain.gain.value = 140;
      sweepLfo.connect(sweepGain);
      sweepGain.connect(bp.frequency);

      const airGain = ctx.createGain();
      airGain.gain.value = 0.75;

      src.connect(bp);
      bp.connect(airGain);
      airGain.connect(master);

      const hum = ctx.createOscillator();
      hum.type = 'sine';
      hum.frequency.value = 174;
      const humGain = ctx.createGain();
      humGain.gain.value = 0.055;
      hum.connect(humGain);
      humGain.connect(master);

      src.start();
      sweepLfo.start();
      hum.start();
      this.activeSources.push(src, sweepLfo, hum);
      this.activeNodes.push(bp, sweepGain, airGain, humGain);
    }
  }

  sync(preset: AmbientSoundPreset, volume: number, shouldPlay: boolean): void {
    const safeVol = Math.max(0.03, Math.min(0.35, Number.isFinite(volume) ? volume : 0.14));
    this.volume = safeVol;

    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    if (!shouldPlay || preset === 'off') {
      this.isAudible = false;
      if (this.ctx && this.masterGain) {
        const now = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(
          Math.max(0.0001, this.masterGain.gain.value),
          now
        );
        this.masterGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
        this.stopTimer = window.setTimeout(() => {
          this.tearDownGraph();
          this.currentPreset = 'off';
        }, 520);
      } else {
        this.tearDownGraph();
        this.currentPreset = 'off';
      }
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx) return;

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    if (this.currentPreset !== preset || !this.masterGain) {
      this.currentPreset = preset;
      this.buildGraph(ctx, preset);
    }

    if (this.masterGain) {
      const now = ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      const startVal = this.isAudible
        ? Math.max(0.0001, this.masterGain.gain.value)
        : 0.0001;
      this.masterGain.gain.setValueAtTime(startVal, now);
      this.masterGain.gain.linearRampToValueAtTime(
        safeVol,
        now + (this.isAudible ? 0.25 : 0.75)
      );
      this.isAudible = true;
    }
  }

  stopImmediate(): void {
    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    this.isAudible = false;
    this.currentPreset = 'off';
    this.tearDownGraph();
  }
}

export const ambientSoundEngine = new AmbientSoundEngine();

/**
 * Mixes a mild procedural ambient background layer directly into a Float32 mono
 * PCM voice buffer for chapter MP3 exports generated on the device.
 */
export function mixAmbientIntoPcm(
  voicePcm: Float32Array,
  sampleRate: number,
  preset: AmbientSoundPreset,
  volume = 0.14
): Float32Array {
  if (preset === 'off' || voicePcm.length === 0) return voicePcm;

  const out = new Float32Array(voicePcm.length);
  const safeVol = Math.max(0.03, Math.min(0.32, volume));
  const twoPi = Math.PI * 2;
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.6), Math.floor(voicePcm.length / 4));

  // Deterministic PRNG for smooth noise
  let seed = 0x51a7f319;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let lastBrown = 0;
  let lpState = 0;
  let hpState = 0;
  let prevSample = 0;

  const lpAlpha =
    preset === 'brown'
      ? Math.min(0.99, (twoPi * 360) / (sampleRate + twoPi * 360))
      : preset === 'breeze'
      ? Math.min(0.99, (twoPi * 720) / (sampleRate + twoPi * 720))
      : Math.min(0.99, (twoPi * 1250) / (sampleRate + twoPi * 1250));
  const hpAlpha = sampleRate / (sampleRate + twoPi * 150);

  for (let i = 0; i < voicePcm.length; i++) {
    const t = i / sampleRate;
    let amb = 0;

    if (preset === 'warmth') {
      const breath = 0.8 + 0.2 * Math.sin(twoPi * 0.06 * t);
      amb =
        (Math.sin(twoPi * 130.81 * t) * 0.32 +
          Math.sin(twoPi * 196.0 * t) * 0.24 +
          Math.sin(twoPi * 246.94 * t) * 0.14 +
          Math.sin(twoPi * 293.66 * t) * 0.1) *
        0.24 *
        breath;
    } else if (preset === 'brown') {
      const white = nextRand();
      lastBrown = (lastBrown + 0.02 * white) / 1.02;
      lpState += lpAlpha * (lastBrown * 1.4 - lpState);
      amb = lpState * 0.45;
    } else {
      const white = nextRand();
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;

      hpState = hpAlpha * (hpState + pink - prevSample);
      prevSample = pink;
      lpState += lpAlpha * (hpState - lpState);

      const sway = 0.86 + 0.14 * Math.sin(twoPi * 0.08 * t);
      amb = lpState * sway * 0.9;
      if (preset === 'breeze') {
        amb = amb * 0.85 + Math.sin(twoPi * 174 * t) * 0.025;
      }
    }

    let env = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) env = i / fadeSamples;
      else if (i > voicePcm.length - fadeSamples) {
        env = (voicePcm.length - i) / fadeSamples;
      }
    }

    const mixed = voicePcm[i] * 0.95 + amb * safeVol * env;
    out[i] = Math.max(-0.98, Math.min(0.98, mixed));
  }

  return out;
}
