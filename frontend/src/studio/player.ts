import { Compositor, type Source } from "./compositor";
import { audioContext, cachedImage, imageOf, urlOf } from "./media";
import { activeAt, clipGain, duckAt, duration, itemGain, layout, mainAt, sourceTime, speechRanges, type Slot } from "./timing";
import type { Asset, Project } from "./types";

interface Media { el: HTMLMediaElement; gain: GainNode; used: number }

/**
 * The preview: a timeline clock drives the canvas; video and audio elements follow it and are
 * re-synced when they drift. Sound goes through WebAudio so gains above 1 and ducking work.
 */
export class Player {
  time = 0;
  playing = false;
  private project!: Project;
  private slots: Slot[] = [];
  private total = 0;
  private ranges: [number, number][] = [];
  private media = new Map<string, Media>();
  private pending = new Set<string>();
  private listeners = new Set<() => void>();
  private frame = 0;
  private clock = { at: 0, from: 0 };
  readonly compositor: Compositor;
  onEnd?: () => void;
  onDraw?: () => void;

  constructor(private canvas: HTMLCanvasElement) {
    this.compositor = new Compositor({ get: (key, asset) => this.source(key, asset) });
  }

  setProject(p: Project) {
    this.project = p;
    this.slots = layout(p.main);
    this.total = duration(p, this.slots);
    this.ranges = speechRanges(p, this.slots);
    if (this.time > this.total) this.time = this.total;
    this.draw();
  }
  get length() { return this.total; }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.time;
  private emit() { this.listeners.forEach(f => f()); }

  seek(t: number) {
    this.time = Math.min(Math.max(0, t), this.total);
    if (this.playing) this.clock = { at: performance.now(), from: this.time };
    this.draw(); this.emit();
  }
  play() {
    if (this.playing) return;
    if (this.time >= this.total - 0.02) this.time = 0;
    void audioContext().resume();
    this.playing = true;
    this.clock = { at: performance.now(), from: this.time };
    const tick = () => {
      if (!this.playing) return;
      this.time = this.clock.from + (performance.now() - this.clock.at) / 1000;
      if (this.time >= this.total) { this.time = this.total; this.pause(); this.onEnd?.(); return; }
      this.draw(); this.emit();
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
    this.emit();
  }
  pause() {
    this.playing = false;
    cancelAnimationFrame(this.frame);
    for (const m of this.media.values()) m.el.pause();
    this.draw(); this.emit();
  }
  toggle() { if (this.playing) this.pause(); else this.play(); }

  private source(key: string, asset: Asset): Source | undefined {
    if (asset.kind === "image") {
      const img = cachedImage(asset.id);
      if (!img && !this.pending.has(asset.id)) {
        this.pending.add(asset.id);
        imageOf(asset.id).then(() => this.draw()).catch(() => undefined).finally(() => this.pending.delete(asset.id));
      }
      return img;
    }
    const m = this.media.get(key);
    return m && m.el.readyState >= 2 ? (m.el as HTMLVideoElement) : undefined;
  }

  private open(key: string, asset: Asset) {
    const m = this.media.get(key);
    if (m) { m.used = performance.now(); return m; }
    if (this.pending.has(key)) return;
    this.pending.add(key);
    urlOf(asset.id).then(url => {
      const el = document.createElement(asset.kind === "video" ? "video" : "audio");
      el.preload = "auto"; el.crossOrigin = "anonymous"; (el as HTMLVideoElement).playsInline = true;
      el.src = url;
      const ctx = audioContext(), gain = ctx.createGain();
      ctx.createMediaElementSource(el).connect(gain).connect(ctx.destination);
      gain.gain.value = 0;
      el.addEventListener("seeked", () => { if (!this.playing) this.draw(); });
      el.addEventListener("loadeddata", () => this.draw());
      this.media.set(key, { el, gain, used: performance.now() });
      this.evict();
      this.draw();
    }).catch(() => undefined).finally(() => this.pending.delete(key));
  }

  private evict() {
    if (this.media.size <= 10) return;
    const old = [...this.media.entries()].filter(([, m]) => m.el.paused).sort((a, b) => a[1].used - b[1].used);
    for (const [key, m] of old.slice(0, this.media.size - 10)) {
      m.el.removeAttribute("src"); m.el.load(); m.gain.disconnect(); this.media.delete(key);
    }
  }

  /** Puts one element at `at` seconds of its file, playing or paused like the timeline. */
  private follow(key: string, asset: Asset, at: number, rate: number, gain: number) {
    const m = this.open(key, asset);
    if (!m) return;
    const el = m.el, target = Math.min(Math.max(0, at), Math.max(0, asset.duration - 0.03));
    m.gain.gain.setTargetAtTime(this.playing ? gain : 0, audioContext().currentTime, 0.015);
    if (this.playing) {
      el.playbackRate = rate;
      if (el.paused) { if (Math.abs(el.currentTime - target) > 0.05) el.currentTime = target; void el.play().catch(() => undefined); }
      else if (Math.abs(el.currentTime - target) > 0.25 * Math.max(1, rate)) el.currentTime = target;
    } else {
      el.pause();
      if (Math.abs(el.currentTime - target) > 0.02 && !el.seeking) el.currentTime = target;
    }
  }

  draw() {
    const p = this.project;
    if (!p) return;
    const t = this.time, assets = new Map(p.assets.map(a => [a.id, a]));
    const live = new Set<string>();
    const { a, b } = mainAt(this.slots, t);
    for (const s of [a, b]) {
      const asset = s?.clip.asset ? assets.get(s.clip.asset) : undefined;
      if (!s || asset?.kind !== "video") continue;
      live.add(s.clip.id);
      const prev = this.slots[this.slots.indexOf(s) - 1];
      this.follow(s.clip.id, asset, sourceTime(s.clip, s.start, t), s.clip.speed, clipGain(s, prev, t));
    }
    // Warm up the next clip so cuts don't stall.
    const next = this.slots.find(s => s.start > t && s.start - t < 1.5);
    if (next?.clip.asset && assets.get(next.clip.asset)?.kind === "video") this.open(next.clip.id, assets.get(next.clip.asset)!);
    for (const o of activeAt(p.overlays, t)) {
      const asset = assets.get(o.asset);
      if (asset?.kind !== "video") continue;
      live.add(o.id);
      this.follow(o.id, asset, o.in + t - o.start, 1, itemGain(o, t));
    }
    for (const item of activeAt(p.audio, t)) {
      const asset = assets.get(item.asset);
      if (!asset) continue;
      live.add(item.id);
      const duck = item.duck && item.role === "music" ? duckAt(this.ranges, p.ducking, t) : 1;
      this.follow(item.id, asset, item.in + t - item.start, 1, itemGain(item, t) * duck);
    }
    for (const [key, m] of this.media) if (!live.has(key)) { m.el.pause(); m.gain.gain.value = 0; }
    const ctx = this.canvas.getContext("2d", { alpha: false })!;
    this.compositor.draw(ctx, p, t, this.slots);
    this.onDraw?.();
  }

  dispose() {
    this.pause();
    for (const m of this.media.values()) { m.el.removeAttribute("src"); m.el.load(); m.gain.disconnect(); }
    this.media.clear();
  }
}
