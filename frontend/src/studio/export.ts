import { mixdown } from "./audio";
import { Compositor, type Source } from "./compositor";
import { imageOf, cachedImage, seek, urlOf } from "./media";
import { activeAt, duration, layout, mainAt, sourceTime } from "./timing";
import { frameSize, type Asset, type Project } from "./types";
import { mux, opusHead, type Chunk } from "./webm";

export interface ExportOptions { height: 720 | 1080; fps: 24 | 30; quality: "standard" | "high" }
export type Progress = (share: number, label: string) => void;

const VP9 = "vp09.00.10.08";

export async function supported() {
  if (!("VideoEncoder" in window)) return false;
  return (await VideoEncoder.isConfigSupported({ codec: "vp8", width: 1280, height: 720 })).supported === true;
}

async function encodeAudio(buffer: AudioBuffer, signal: AbortSignal) {
  const config = { codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 160000 };
  if (!("AudioEncoder" in window) || !(await AudioEncoder.isConfigSupported(config)).supported) return undefined;
  const chunks: Chunk[] = [];
  let head: Uint8Array | undefined, failure: unknown;
  const enc = new AudioEncoder({
    output: (c, meta) => {
      const desc = meta?.decoderConfig?.description;
      if (desc && !head) head = new Uint8Array(desc instanceof ArrayBuffer ? desc : (desc as ArrayBufferView).buffer.slice(0));
      const data = new Uint8Array(c.byteLength); c.copyTo(data);
      chunks.push({ track: 2, time: Math.round(c.timestamp / 1000), key: true, data });
    },
    error: e => { failure = e; },
  });
  try {
    enc.configure(config);
    const step = 4800, chans = [0, 1].map(i => buffer.getChannelData(Math.min(i, buffer.numberOfChannels - 1)));
    for (let i = 0; i < buffer.length; i += step) {
      signal.throwIfAborted();
      if (failure) throw failure;
      const n = Math.min(step, buffer.length - i), planes = new Float32Array(n * 2);
      planes.set(chans[0].subarray(i, i + n), 0); planes.set(chans[1].subarray(i, i + n), n);
      const data = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: n, numberOfChannels: 2,
        timestamp: Math.round(i / 48000 * 1e6), data: planes });
      enc.encode(data); data.close();
    }
    await enc.flush();
  } finally { if (enc.state !== "closed") enc.close(); }
  if (failure) throw failure;
  const valid = head && head.length >= 19 && String.fromCharCode(...head.subarray(0, 8)) === "OpusHead";
  return { chunks, head: valid ? head! : opusHead(2, 48000) };
}

/** Renders the project frame by frame, so the file matches the preview exactly. */
export async function render(p: Project, opt: ExportOptions, signal: AbortSignal, progress: Progress) {
  const [width, height] = frameSize(p.ratio, opt.height);
  const slots = layout(p.main), total = duration(p, slots), count = Math.max(1, Math.round(total * opt.fps));
  if (total > 20 * 60) throw Error("20분 이하 영상만 내보낼 수 있습니다.");
  const pixels = width * height;
  const bitrate = Math.round(pixels / (1920 * 1080) * (opt.quality === "high" ? 12e6 : 7e6));
  let codec = "vp8";
  if (opt.quality === "high" && (await VideoEncoder.isConfigSupported({ codec: VP9, width, height, bitrate })).supported) codec = VP9;
  const config: VideoEncoderConfig = { codec, width, height, bitrate, framerate: opt.fps, latencyMode: "quality" };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) throw Error("이 브라우저에서 영상 인코딩을 지원하지 않습니다. 최신 Chrome 또는 Edge를 사용하세요.");

  const used = new Map(p.assets.map(a => [a.id, a]));
  for (const a of used.values()) if (a.kind === "image" && [...p.main.map(c => c.asset), ...p.overlays.map(o => o.asset)].includes(a.id)) await imageOf(a.id);

  progress(0, "소리 합성 중");
  const chunks: Chunk[] = [];
  let audio: { chunks: Chunk[]; head: Uint8Array } | undefined;
  const hasSound = p.audio.length || p.main.some(c => c.kind === "media" && !c.muted && used.get(c.asset!)?.kind === "video" && used.get(c.asset!)?.audio !== false)
    || p.overlays.some(o => !o.muted && used.get(o.asset)?.kind === "video");
  if (hasSound) {
    const buffer = await mixdown(p, 48000, 2, false, signal);
    audio = await encodeAudio(buffer, signal);
    if (audio) chunks.push(...audio.chunks);
  }

  // One video element per clip, opened when first needed and released when its clip is over.
  const videos = new Map<string, HTMLVideoElement>();
  async function element(key: string, asset: Asset) {
    let v = videos.get(key);
    if (!v) {
      v = document.createElement("video");
      v.muted = true; v.preload = "auto"; v.playsInline = true;
      v.src = await urlOf(asset.id);
      videos.set(key, v);
      await new Promise<void>((ok, no) => {
        if (v!.readyState >= 1) return ok();
        v!.addEventListener("loadedmetadata", () => ok(), { once: true });
        v!.addEventListener("error", () => no(Error(asset.name + ": 영상을 읽을 수 없습니다.")), { once: true });
      });
    }
    return v;
  }
  const sources = { get: (key: string, asset: Asset): Source | undefined => asset.kind === "image" ? cachedImage(asset.id) : videos.get(key) };
  const compositor = new Compositor(sources);
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false })!;

  let failure: unknown;
  const encoder = new VideoEncoder({
    output: c => {
      const data = new Uint8Array(c.byteLength); c.copyTo(data);
      chunks.push({ track: 1, time: Math.round(c.timestamp / 1000), key: c.type === "key", data });
    },
    error: e => { failure = e; },
  });
  const began = performance.now();
  try {
    encoder.configure(config);
    for (let n = 0; n < count; n++) {
      signal.throwIfAborted();
      if (failure) throw failure;
      const t = n / opt.fps;
      const { a, b } = mainAt(slots, t);
      const need: Promise<void>[] = [];
      for (const s of [a, b]) {
        const asset = s?.clip.asset ? used.get(s.clip.asset) : undefined;
        if (s && asset?.kind === "video") need.push(element(s.clip.id, asset).then(v =>
          seek(v, Math.min(asset.duration - 0.03, Math.max(0, sourceTime(s.clip, s.start, t))))));
      }
      for (const o of activeAt(p.overlays, t)) {
        const asset = used.get(o.asset);
        if (asset?.kind === "video") need.push(element(o.id, asset).then(v => seek(v, Math.min(asset.duration - 0.03, o.in + t - o.start))));
      }
      await Promise.all(need);
      compositor.draw(ctx, p, t, slots);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(n * 1e6 / opt.fps), duration: Math.round(1e6 / opt.fps) });
      try { encoder.encode(frame, { keyFrame: n % opt.fps === 0 }); } finally { frame.close(); }
      while (encoder.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 4));
      // Free decoders of clips that have ended (browsers allow only a few at once).
      for (const [key, v] of videos) {
        const s = slots.find(x => x.clip.id === key), o = p.overlays.find(x => x.id === key);
        const end = s ? s.end : o ? o.start + o.duration : 0;
        if (t > end + 0.1) { v.removeAttribute("src"); v.load(); videos.delete(key); }
      }
      if (n % 6 === 5) {
        const done = (n + 1) / count, spent = (performance.now() - began) / 1000;
        const left = Math.max(0, Math.round(spent / done - spent));
        progress(done, `렌더링 ${Math.round(done * 100)}% · 약 ${left >= 60 ? Math.floor(left / 60) + "분 " : ""}${left % 60}초 남음`);
      }
    }
    await encoder.flush();
    if (failure) throw failure;
  } finally {
    if (encoder.state !== "closed") encoder.close();
    for (const v of videos.values()) { v.removeAttribute("src"); v.load(); }
  }
  progress(1, "파일 만드는 중");
  return mux({ width, height, fps: opt.fps, codec: codec === "vp8" ? "V_VP8" : "V_VP9", seconds: total,
    audio: audio && { channels: 2, sampleRate: 48000, head: audio.head }, chunks });
}

/** A frame of the project as a JPEG (project list thumbnails, AI previews). */
export function still(canvas: HTMLCanvasElement, max = 320, quality = 0.72) {
  const s = Math.min(1, max / Math.max(canvas.width, canvas.height)), c = document.createElement("canvas");
  c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
  c.getContext("2d")!.drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}
