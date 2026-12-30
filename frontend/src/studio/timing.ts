import { PEAK_RATE, type Asset, type AudioItem, type MainClip, type Overlay, type Project, type Timed } from "./types";

export const clipLength = (c: MainClip) => Math.max(0.1, (c.out - c.in) / (c.kind === "media" ? c.speed : 1));

export interface Slot { clip: MainClip; start: number; end: number; overlap: number }   // overlap: into the next clip

// Transitions overlap the two clips, as in CapCut and Premiere: the next clip starts `overlap` early.
export function layout(main: MainClip[]): Slot[] {
  const slots: Slot[] = [];
  let t = 0;
  main.forEach((clip, i) => {
    const len = clipLength(clip), next = main[i + 1];
    const overlap = next && clip.transition.type !== "none"
      ? Math.min(clip.transition.duration, len / 2, clipLength(next) / 2) : 0;
    slots.push({ clip, start: t, end: t + len, overlap });
    t += len - overlap;
  });
  return slots;
}

export function duration(p: Project, slots = layout(p.main)) {
  const ends = [slots.at(-1)?.end ?? 0, ...[...p.texts, ...p.overlays].map(i => i.start + i.duration),
    ...(p.main.length ? [] : p.subtitles.map(s => s.end))];
  return Math.max(0.5, ...ends);
}

export const activeAt = <T extends Timed>(items: T[], t: number) => items.filter(i => t >= i.start && t < i.start + i.duration);

/** Main-track clips visible at t: one, or two during a transition (progress 0..1 of the incoming one). */
export function mainAt(slots: Slot[], t: number): { a?: Slot; b?: Slot; p: number } {
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i], next = slots[i + 1];
    if (t < s.start || t >= s.end) continue;
    if (next && s.overlap > 0 && t >= next.start) return { a: s, b: next, p: (t - next.start) / s.overlap };
    return { a: s, p: 0 };
  }
  return { p: 0 };
}

/** Source time (seconds in the file) shown at timeline time t. */
export const sourceTime = (c: MainClip, start: number, t: number) =>
  c.in + (t - start) * (c.kind === "media" ? c.speed : 1);

const ramp = (x: number, len: number) => (len > 0 ? Math.min(1, Math.max(0, x / len)) : 1);

export function clipGain(s: Slot, prev: Slot | undefined, t: number) {
  const c = s.clip;
  if (c.muted || c.kind !== "media") return 0;
  let g = c.volume * ramp(t - s.start, c.fadeIn) * ramp(s.end - t, c.fadeOut);
  if (prev && prev.overlap > 0) g *= ramp(t - s.start, prev.overlap);   // crossfade in
  if (s.overlap > 0) g *= ramp(s.end - t, s.overlap);                   // crossfade out
  return g;
}
export function itemGain(i: AudioItem | Overlay, t: number) {
  const local = t - i.start;
  if ("muted" in i && i.muted) return 0;
  if ("fadeIn" in i) return i.volume * ramp(local, i.fadeIn) * ramp(i.duration - local, i.fadeOut);
  return i.volume;
}

/**
 * Ranges where someone speaks (main clips, overlays, voice/narration), from the assets' loudness.
 * Music marked duck=true is turned down to project.ducking there, like CapCut's auto ducking.
 */
export function speechRanges(p: Project, slots = layout(p.main)): [number, number][] {
  const assets = new Map(p.assets.map(a => [a.id, a]));
  const total = duration(p, slots), step = 1 / PEAK_RATE;
  const loud = new Uint8Array(Math.ceil(total * PEAK_RATE) + 1);
  function mark(asset: Asset | undefined, start: number, end: number, sourceAt: (t: number) => number) {
    if (!asset?.peaks?.length) return;
    for (let t = Math.max(0, start); t < Math.min(end, total); t += step) {
      const v = asset.peaks[Math.floor(sourceAt(t) * PEAK_RATE)] ?? 0;
      if (v > 0.12) loud[Math.floor(t * PEAK_RATE)] = 1;
    }
  }
  slots.forEach(s => { if (!s.clip.muted && s.clip.volume > 0 && s.clip.asset)
    mark(assets.get(s.clip.asset), s.start, s.end, t => sourceTime(s.clip, s.start, t)); });
  p.overlays.forEach(o => { if (!o.muted && o.volume > 0) mark(assets.get(o.asset), o.start, o.start + o.duration, t => o.in + t - o.start); });
  p.audio.forEach(a => { if (a.role === "voice") mark(assets.get(a.asset), a.start, a.start + a.duration, t => a.in + t - a.start); });
  const ranges: [number, number][] = [];
  for (let i = 0; i < loud.length; i++) {
    if (!loud[i]) continue;
    const t = i * step, last = ranges.at(-1);
    if (last && t - last[1] < 0.6) last[1] = t + step; else ranges.push([t, t + step]);
  }
  return ranges.filter(([a, b]) => b - a > 0.25);
}

/** Music multiplier for ducking at time t, with 0.3 s ramps around speech. */
export function duckAt(ranges: [number, number][], level: number, t: number) {
  if (level >= 1) return 1;
  let d = 1;
  for (const [a, b] of ranges) {
    if (t < a - 0.3) break;
    const inside = t < a ? 1 - (a - t) / 0.3 : t > b ? 1 - (t - b) / 0.3 : 1;
    d = Math.min(d, 1 - (1 - level) * Math.max(0, inside));
  }
  return d;
}

export const snapTargets = (p: Project, slots: Slot[], playhead: number, skip?: string) => [0, playhead,
  ...slots.flatMap(s => s.clip.id === skip ? [] : [s.start, s.end]),
  ...[...p.texts, ...p.overlays, ...p.audio].flatMap(i => i.id === skip ? [] : [i.start, i.start + i.duration]),
  ...p.subtitles.flatMap(s => s.id === skip ? [] : [s.start, s.end])];

/** Spread overlapping items over lanes so each row of the timeline stays readable. */
export function lanes<T extends { start: number; duration: number }>(items: T[]): { item: T; lane: number }[] {
  const ends: number[] = [];
  return [...items].sort((a, b) => a.start - b.start).map(item => {
    let lane = ends.findIndex(e => e <= item.start + 1e-6);
    if (lane < 0) lane = ends.push(0) - 1;
    ends[lane] = item.start + item.duration;
    return { item, lane };
  });
}
