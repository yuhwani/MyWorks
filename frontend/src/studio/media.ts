import { getMedia, putMedia } from "./store";
import { PEAK_RATE, uid, type Asset, type AssetKind } from "./types";

const urls = new Map<string, string>();
const images = new Map<string, HTMLImageElement>();
const buffers = new Map<string, Promise<AudioBuffer | null>>();
const MAX = 1024 ** 3;

export async function urlOf(id: string) {
  let url = urls.get(id);
  if (!url) {
    const blob = await getMedia(id);
    if (!blob) throw Error("미디어 파일이 이 기기에 없습니다. 다시 가져오세요.");
    url = URL.createObjectURL(blob);
    urls.set(id, url);
  }
  return url;
}

export async function imageOf(id: string) {
  let img = images.get(id);
  if (!img) {
    img = new Image();
    img.src = await urlOf(id);
    await img.decode();
    images.set(id, img);
  }
  return img;
}
export const cachedImage = (id: string) => images.get(id);

let shared: AudioContext | undefined;
export function audioContext() {
  shared ??= new AudioContext({ latencyHint: "interactive" });
  return shared;
}

/** Decoded audio of an asset (null when it has no sound track). */
export function bufferOf(id: string) {
  let b = buffers.get(id);
  if (!b) {
    b = getMedia(id).then(async blob => {
      if (!blob) return null;
      try {
        const data = await blob.arrayBuffer();
        return await new OfflineAudioContext(1, 1, 48000).decodeAudioData(data);
      } catch { return null; }
    });
    buffers.set(id, b);
  }
  return b;
}

export function peaksOf(buffer: AudioBuffer) {
  const step = Math.floor(buffer.sampleRate / PEAK_RATE), out: number[] = [];
  const chans = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  for (let i = 0; i < buffer.length; i += step) {
    let sum = 0;
    for (const ch of chans) for (let j = i; j < Math.min(i + step, buffer.length); j += 4) sum += ch[j] * ch[j];
    out.push(Math.sqrt(sum / (chans.length * step / 4)));
  }
  const top = Math.max(0.02, ...out);
  return out.map(v => Math.round(Math.min(1, v / top) * 100) / 100);
}

export function kindOf(type: string, filename: string): AssetKind | undefined {
  const name = filename.toLowerCase();
  if (type.startsWith("video/") || /\.(mp4|webm|mov|m4v|mkv)$/.test(name)) return "video";
  if (type.startsWith("image/") || /\.(jpe?g|png|webp|gif|avif)$/.test(name)) return "image";
  if (type.startsWith("audio/") || /\.(mp3|m4a|aac|wav|ogg|opus|flac)$/.test(name)) return "audio";
}

function once(el: HTMLMediaElement, event: string, ms = 15000) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("timeout")), ms);
    el.addEventListener(event, () => { clearTimeout(timer); resolve(); }, { once: true });
    el.addEventListener("error", () => { clearTimeout(timer); reject(Error("decode")); }, { once: true });
  });
}
export async function seek(v: HTMLVideoElement, t: number) {
  if (Math.abs(v.currentTime - t) < 0.001 && v.readyState >= 2) return;
  const done = once(v, "seeked", 8000);
  v.currentTime = t;
  await done;
}

function snapshot(src: CanvasImageSource, w: number, h: number, max = 200, quality = 0.7) {
  const s = Math.min(1, max / Math.max(w, h)), c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}

/** Photos above 4K are scaled down so the editor and the export stay fast. */
async function shrink(file: Blob) {
  const bmp = await createImageBitmap(file);
  try {
    const big = Math.max(bmp.width, bmp.height);
    if (big <= 3840 && file.size < 12e6) return { blob: file, w: bmp.width, h: bmp.height, thumb: snapshot(bmp, bmp.width, bmp.height) };
    const s = 3840 / big, c = document.createElement("canvas");
    c.width = Math.round(bmp.width * Math.min(1, s)); c.height = Math.round(bmp.height * Math.min(1, s));
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob>((ok, no) => c.toBlob(b => b ? ok(b) : no(Error()), "image/jpeg", 0.9));
    return { blob, w: c.width, h: c.height, thumb: snapshot(c, c.width, c.height) };
  } finally { bmp.close(); }
}

export async function importBlob(file: Blob, name: string, origin: Asset["origin"] = "local"): Promise<Asset> {
  const kind = kindOf(file.type, name);
  if (!kind) throw Error(`${name}: 지원하지 않는 형식입니다. 동영상(MP4·WebM), 사진(JPG·PNG·WebP), 오디오(MP3·M4A·WAV)를 선택하세요.`);
  if (file.size > MAX) throw Error(`${name}: 1GB 이하 파일만 가져올 수 있습니다.`);
  const id = uid();
  const asset: Asset = { id, kind, name, mime: file.type, duration: 0, width: 0, height: 0, audio: null, thumbs: [], origin };
  if (kind === "image") {
    let shrunk;
    try { shrunk = await shrink(file); } catch { throw Error(`${name}: 사진을 열 수 없습니다. HEIC는 JPG로 바꿔 올려 주세요.`); }
    Object.assign(asset, { width: shrunk.w, height: shrunk.h, thumbs: [shrunk.thumb], audio: false, mime: shrunk.blob.type });
    await putMedia(id, shrunk.blob);
    return asset;
  }
  const url = URL.createObjectURL(file);
  try {
    const el = document.createElement(kind === "video" ? "video" : "audio") as HTMLVideoElement;
    el.preload = "auto"; el.muted = true; el.src = url;
    try { await once(el, "loadedmetadata"); } catch { throw Error(`${name}: 이 브라우저에서 재생할 수 없는 파일입니다. (아이폰 HEVC 영상은 MP4 H.264로 바꿔 주세요.)`); }
    let d = el.duration;
    if (!isFinite(d)) {       // MediaRecorder WebM has no duration until the end is read
      el.currentTime = 1e9; await once(el, "seeked").catch(() => undefined);
      d = el.duration; el.currentTime = 0;
    }
    asset.duration = isFinite(d) && d > 0 ? d : 1;
    if (kind === "video") {
      asset.width = el.videoWidth; asset.height = el.videoHeight;
      if (!asset.width) throw Error(`${name}: 영상 트랙이 없습니다.`);
      for (let i = 0; i < 8; i++) {
        await seek(el, Math.min(asset.duration - 0.05, (i + 0.5) * asset.duration / 8));
        asset.thumbs.push(snapshot(el, el.videoWidth, el.videoHeight, 160, 0.6));
      }
    }
  } finally { URL.revokeObjectURL(url); }
  await putMedia(id, file);
  return asset;
}

/** Loudness profile and whether there is sound at all (runs after import, it can take a while). */
export async function analyse(asset: Asset): Promise<Partial<Asset>> {
  if (asset.kind === "image") return { audio: false };
  const buffer = await bufferOf(asset.id);
  if (!buffer) return { audio: false, peaks: [] };
  const peaks = peaksOf(buffer);
  return { audio: peaks.some(v => v > 0.05), peaks };
}

export function forget(id: string) {
  const url = urls.get(id);
  if (url) URL.revokeObjectURL(url);
  urls.delete(id); images.delete(id); buffers.delete(id);
}
