import { bufferOf } from "./media";
import { clipGain, duckAt, duration, itemGain, layout, speechRanges } from "./timing";
import { clamp, type MainClip, type Project } from "./types";

const STEP = 0.05;   // gain automation resolution

function automate(param: AudioParam, from: number, to: number, gain: (t: number) => number) {
  param.setValueAtTime(gain(from), from);
  for (let t = from + STEP; t < to; t += STEP) param.linearRampToValueAtTime(gain(t), t);
  param.linearRampToValueAtTime(gain(Math.max(from, to - 1e-3)), to);
}

/**
 * Renders the whole soundtrack offline: clip audio (with speed, fades and transition crossfades),
 * overlay audio, narration and music with ducking under speech.
 * speechOnly leaves the music out (for subtitles).
 */
export async function mixdown(p: Project, sampleRate = 48000, channels = 2, speechOnly = false, signal?: AbortSignal) {
  const slots = layout(p.main), total = duration(p, slots);
  const ctx = new OfflineAudioContext(channels, Math.max(1, Math.ceil(total * sampleRate)), sampleRate);
  const ranges = speechRanges(p, slots);
  const assets = new Map(p.assets.map(a => [a.id, a]));
  async function play(asset: string | undefined, when: number, offset: number, length: number, rate: number, gain: (t: number) => number,
    prepared?: (b: AudioBuffer) => AudioBuffer) {
    if (!asset || assets.get(asset)?.audio === false) return;
    let buffer = await bufferOf(asset);
    if (buffer && prepared) { buffer = prepared(buffer); offset = 0; rate = 1; }
    signal?.throwIfAborted();
    if (!buffer || when >= total) return;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buffer; src.playbackRate.value = rate;
    const end = Math.min(total, when + length);
    automate(g.gain, when, end, gain);
    src.connect(g).connect(ctx.destination);
    src.start(when, Math.max(0, offset), Math.max(0.01, (end - when) * rate));
  }
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i], c = s.clip;
    if (c.kind !== "media" || c.muted || c.volume <= 0) continue;
    // Speed changes keep the voice's pitch (like the preview), instead of a chipmunk voice.
    await play(c.asset, s.start, c.in, s.end - s.start, c.speed, t => clipGain(s, slots[i - 1], t),
      c.speed !== 1 ? b => stretch(b, c.in, c.out, c.speed) : undefined);
  }
  for (const o of p.overlays) if (!o.muted && o.volume > 0)
    await play(o.asset, o.start, o.in, o.duration, 1, t => itemGain(o, t));
  for (const a of p.audio) {
    if (speechOnly && a.role === "music") continue;
    const duck = a.duck && a.role === "music";
    await play(a.asset, a.start, a.in, a.duration, 1, t => itemGain(a, t) * (duck ? duckAt(ranges, p.ducking, t) : 1));
  }
  signal?.throwIfAborted();
  return ctx.startRendering();
}

/**
 * Time-stretch without changing pitch (WSOLA): overlapping windows are taken from the source at the
 * new speed, each shifted a little to line up with the previous one so the waveform stays continuous.
 */
const stretched = new Map<string, AudioBuffer>();
export function stretch(src: AudioBuffer, from: number, to: number, speed: number) {
  const key = [from, to, speed, src.length].join(":");
  const hit = stretched.get(key);
  if (hit) return hit;
  const sr = src.sampleRate, N = 2 * Math.round(0.022 * sr), hop = N / 2, tol = Math.round(0.012 * sr);
  const start = Math.floor(from * sr), end = Math.min(src.length, Math.floor(to * sr));
  const outLen = Math.max(1, Math.floor((end - start) / speed));
  const out = new AudioBuffer({ length: outLen + N, numberOfChannels: src.numberOfChannels, sampleRate: sr });
  const win = Float32Array.from({ length: N }, (_, k) => 0.5 - 0.5 * Math.cos(2 * Math.PI * k / N));
  const ref = src.getChannelData(0), chans = Array.from({ length: src.numberOfChannels }, (_, i) => [src.getChannelData(i), out.getChannelData(i)]);
  let prev = start;
  for (let o = 0; o < outLen; o += hop) {
    const ideal = start + Math.round(o * speed);
    let best = ideal;
    if (o > 0) {
      const natural = prev + hop;
      let score = -Infinity;
      for (let d = -tol; d <= tol; d += 4) {
        const cand = ideal + d;
        if (cand < start || cand + N > end || natural + hop > end) continue;
        let sum = 0;
        for (let k = 0; k < hop; k += 4) sum += ref[natural + k] * ref[cand + k];
        if (sum > score) { score = sum; best = cand; }
      }
    }
    best = Math.min(Math.max(start, best), Math.max(start, end - N));
    for (const [data, dst] of chans) for (let k = 0; k < N && best + k < end; k++) dst[o + k] += data[best + k] * win[k];
    prev = best;
  }
  if (stretched.size > 12) stretched.clear();
  stretched.set(key, out);
  return out;
}

/** Typical level (RMS of the louder half) of a part of an asset; null when silent. */
export async function loudness(asset: string, from: number, to: number) {
  const b = await bufferOf(asset);
  if (!b) return null;
  const win = Math.floor(b.sampleRate * 0.05), a = Math.floor(from * b.sampleRate), z = Math.min(b.length, Math.floor(to * b.sampleRate));
  const chans = Array.from({ length: b.numberOfChannels }, (_, i) => b.getChannelData(i)), levels: number[] = [];
  for (let i = a; i + win <= z; i += win) {
    let sum = 0;
    for (const ch of chans) for (let j = i; j < i + win; j += 2) sum += ch[j] * ch[j];
    levels.push(sum / (chans.length * win / 2));
  }
  if (!levels.length) return null;
  levels.sort((x, y) => y - x);
  const top = levels.slice(0, Math.max(1, Math.floor(levels.length / 2)));
  const rms = Math.sqrt(top.reduce((n, v) => n + v, 0) / top.length);
  return rms > 0.002 ? rms : null;
}

/** One asset's sound as 16 kHz mono WAV, for transcription (at most 10 minutes). */
export async function speechWav(asset: string) {
  const b = await bufferOf(asset);
  if (!b) return null;
  const len = Math.min(b.duration, 600), ctx = new OfflineAudioContext(1, Math.ceil(len * 16000), 16000);
  const src = ctx.createBufferSource();
  src.buffer = b; src.connect(ctx.destination); src.start(0, 0, len);
  return wav(await ctx.startRendering());
}

export function wav(buffer: AudioBuffer) {
  const ch = buffer.numberOfChannels, n = buffer.length, out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o: number, s: string) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); out.setUint32(4, 36 + n * ch * 2, true); str(8, "WAVEfmt ");
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, buffer.sampleRate, true); out.setUint32(28, buffer.sampleRate * ch * 2, true);
  out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, n * ch * 2, true);
  const data = Array.from({ length: ch }, (_, i) => buffer.getChannelData(i));
  for (let i = 0, o = 44; i < n; i++) for (let c = 0; c < ch; c++, o += 2) out.setInt16(o, clamp(data[c][i], -1, 1) * 0x7fff, true);
  return new Blob([out], { type: "audio/wav" });
}

/**
 * Smart cut: the parts of a clip worth keeping, in source seconds. Silence is judged against the
 * clip's own noise floor and speech level, so it works for quiet and loud recordings alike.
 */
export async function speechParts(c: MainClip, minSilence = 0.6, pad = 0.15) {
  const buffer = c.asset ? await bufferOf(c.asset) : null;
  if (!buffer) throw Error("이 클립에는 소리가 없습니다.");
  const win = Math.floor(buffer.sampleRate * 0.02), data = buffer.getChannelData(0);
  const from = Math.floor(c.in * buffer.sampleRate), to = Math.min(data.length, Math.floor(c.out * buffer.sampleRate));
  const rms: number[] = [];
  for (let i = from; i < to; i += win) {
    let s = 0;
    for (let j = i; j < Math.min(i + win, to); j++) s += data[j] * data[j];
    rms.push(Math.sqrt(s / win));
  }
  const sorted = [...rms].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)] ?? 0, loud = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  if (loud < 0.003 || loud < floor * 2) throw Error("말소리와 무음 구간을 구분할 수 없습니다.");
  const threshold = floor + (loud - floor) * 0.12, frame = win / buffer.sampleRate;
  const runs: [number, number][] = [];       // loud windows, joined across pauses shorter than minSilence
  rms.forEach((v, i) => {
    if (v <= threshold) return;
    const last = runs.at(-1);
    if (last && (i - last[1]) * frame < minSilence) last[1] = i + 1; else runs.push([i, i + 1]);
  });
  const out: [number, number][] = [];
  for (const [a, b] of runs) {
    const r: [number, number] = [Math.max(c.in, c.in + a * frame - pad), Math.min(c.out, c.in + b * frame + pad)];
    const last = out.at(-1);
    if (last && r[0] <= last[1]) last[1] = r[1]; else out.push(r);
  }
  return out.filter(([a, b]) => b - a > 0.2);
}

// ---------------------------------------------------------------- generated background music

export const MOODS = { calm: "잔잔한", bright: "경쾌한", warm: "따뜻한 감성", epic: "웅장한" } as const;
export type Mood = keyof typeof MOODS;
export const bpmOf = (mood: Mood) => PROGRESSIONS[mood].bpm;
const PROGRESSIONS: Record<Mood, { bpm: number; root: number; chords: number[][] }> = {
  calm: { bpm: 72, root: 57, chords: [[0, 4, 7, 11], [-3, 0, 4, 7], [5, 9, 12, 16], [7, 11, 14, 17]] },
  bright: { bpm: 112, root: 60, chords: [[0, 4, 7], [7, 11, 14], [9, 12, 16], [5, 9, 12]] },
  warm: { bpm: 84, root: 55, chords: [[0, 4, 7, 14], [9, 12, 16, 19], [5, 9, 12, 16], [7, 11, 14, 17]] },
  epic: { bpm: 90, root: 50, chords: [[0, 3, 7], [-4, 0, 3], [-9, -5, -2], [-2, 2, 5]] },
};
const hz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/** Royalty-free music made on this device: chord pads, bass, arpeggio and (for upbeat moods) drums. */
export async function compose(mood: Mood, seconds: number) {
  const sr = 44100, len = Math.min(600, Math.max(4, seconds)), ctx = new OfflineAudioContext(2, Math.ceil(len * sr), sr);
  const { bpm, root, chords } = PROGRESSIONS[mood], beat = 60 / bpm, bar = beat * 4;
  const master = ctx.createGain(); master.gain.value = 0.5;
  const verb = ctx.createConvolver(), ir = ctx.createBuffer(2, sr * 2.5, sr);
  for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 3); }
  verb.buffer = ir;
  const wet = ctx.createGain(); wet.gain.value = mood === "bright" ? 0.18 : 0.35;
  master.connect(ctx.destination); master.connect(verb).connect(wet).connect(ctx.destination);
  const tone = (type: OscillatorType, f: number, at: number, dur: number, peak: number, attack: number, cutoff = 4000, detune = 0) => {
    const o = ctx.createOscillator(), g = ctx.createGain(), lp = ctx.createBiquadFilter();
    o.type = type; o.frequency.value = f; o.detune.value = detune; lp.frequency.value = cutoff;
    g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(peak, at + attack);
    g.gain.setTargetAtTime(0, at + Math.max(attack, dur - attack), Math.max(0.05, attack / 2));
    o.connect(lp).connect(g).connect(master); o.start(at); o.stop(at + dur + attack * 3 + 0.5);
  };
  const noise = ctx.createBuffer(1, sr * 0.2, sr), nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
  for (let b = 0, at = 0; at < len; b++, at += bar) {
    const chord = chords[b % chords.length];
    for (const n of chord) for (const d of [-7, 7]) tone("sawtooth", hz(root + n), at, bar, 0.035, mood === "bright" ? 0.08 : 0.7, mood === "epic" ? 1800 : 1200, d);
    tone("sine", hz(root - 12 + chord[0]), at, bar * 0.95, 0.22, 0.05, 600);
    const steps = mood === "calm" ? 4 : 8;
    for (let s = 0; s < steps; s++) {
      const n = chord[(s * (mood === "warm" ? 3 : 1)) % chord.length] + 12;
      tone("triangle", hz(root + n), at + s * bar / steps, bar / steps * 1.6, mood === "calm" ? 0.05 : 0.07, 0.01, 3500);
    }
    if (mood === "bright" || mood === "epic") for (let q = 0; q < 4; q++) {
      const t = at + q * beat, k = ctx.createOscillator(), kg = ctx.createGain();
      if (q % 2 === 0 || mood === "bright") {
        k.frequency.setValueAtTime(120, t); k.frequency.exponentialRampToValueAtTime(42, t + 0.15);
        kg.gain.setValueAtTime(mood === "epic" ? 0.5 : 0.35, t); kg.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
        k.connect(kg).connect(master); k.start(t); k.stop(t + 0.35);
      }
      for (const off of mood === "bright" ? [0.5] : []) {
        const h = ctx.createBufferSource(), hp = ctx.createBiquadFilter(), hg = ctx.createGain();
        h.buffer = noise; hp.type = "highpass"; hp.frequency.value = 7000; hg.gain.setValueAtTime(0.06, t + off * beat);
        hg.gain.exponentialRampToValueAtTime(0.001, t + off * beat + 0.06);
        h.connect(hp).connect(hg).connect(master); h.start(t + off * beat); h.stop(t + off * beat + 0.08);
      }
    }
  }
  master.gain.setValueAtTime(0.5, Math.max(0, len - 3)); master.gain.linearRampToValueAtTime(0, len);
  return wav(await ctx.startRendering());
}
