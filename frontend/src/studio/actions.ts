import { splitClip } from "./ai";
import { loudness } from "./audio";
import { clipLength, duration, layout } from "./timing";
import { mediaClip, uid, type Asset, type AudioItem, type Overlay, type Project } from "./types";
import type { Selection } from "./ui";

const LIST = { text: "texts", overlay: "overlays", audio: "audio", subtitle: "subtitles", main: "main" } as const;

export function removeSelected(p: Project, s: Selection): Project {
  const list = LIST[s.kind];
  return { ...p, [list]: (p[list] as { id: string }[]).filter(x => x.id !== s.id) };
}

export function duplicateSelected(p: Project, s: Selection): { project: Project; id: string } | undefined {
  const list = LIST[s.kind], items = p[list] as any[], i = items.findIndex(x => x.id === s.id);
  if (i < 0) return;
  const copy = structuredClone(items[i]), id = uid();
  copy.id = id;
  if (s.kind === "subtitle") { const len = copy.end - copy.start; copy.start = copy.end; copy.end = copy.start + len; }
  else if (s.kind !== "main") copy.start = copy.start + copy.duration;
  const next = [...items]; next.splice(i + 1, 0, copy);
  return { project: { ...p, [list]: next }, id };
}

/** The selected item, or the main clip under the playhead, cut at the playhead. */
export function splitAt(p: Project, s: Selection | null, t: number): Project | undefined {
  if (s?.kind === "subtitle") {
    const i = p.subtitles.findIndex(x => x.id === s.id), sub = p.subtitles[i];
    if (!sub || t <= sub.start + 0.1 || t >= sub.end - 0.1) return;
    const words = sub.text.split(" "), half = Math.max(1, Math.round(words.length * (t - sub.start) / (sub.end - sub.start)));
    const list = [...p.subtitles];
    list.splice(i, 1, { ...sub, end: t, text: words.slice(0, half).join(" ") }, { id: uid(), start: t, end: sub.end, text: words.slice(half).join(" ") });
    return { ...p, subtitles: list };
  }
  if (s && s.kind !== "main") return splitClip(p, s.id, t);
  const slots = layout(p.main);
  const hit = (s && slots.find(x => x.clip.id === s.id && t > x.start && t < x.end)) || slots.find(x => t > x.start + 0.05 && t < x.end - 0.05);
  return hit ? splitClip(p, hit.clip.id, t) : undefined;
}

export function insertMain(p: Project, asset: Asset, index = p.main.length): Project {
  const clip = mediaClip(asset);
  if (asset.width && asset.height) {
    const landscape = asset.width >= asset.height, frameLandscape = p.ratio === "16:9";
    if (landscape !== frameLandscape && p.ratio !== "1:1" && p.ratio !== "4:5") clip.fit = "blur";
  }
  const main = [...p.main]; main.splice(index, 0, clip);
  return { ...p, main };
}

export function addOverlay(p: Project, asset: Asset, start: number): { project: Project; id: string } {
  const o: Overlay = {
    id: uid(), asset: asset.id, start, in: 0, duration: asset.kind === "video" ? asset.duration : 3,
    x: 0.75, y: 0.28, scale: 0.36, opacity: 1, radius: 0.12, volume: 1, muted: asset.kind !== "video",
  };
  return { project: { ...p, overlays: [...p.overlays, o] }, id: o.id };
}

export function addAudio(p: Project, asset: Asset, start: number, role: AudioItem["role"] = "music"): { project: Project; id: string } {
  const len = role === "music" ? Math.min(asset.duration, Math.max(1, duration(p) - start)) : asset.duration;
  const a: AudioItem = {
    id: uid(), asset: asset.id, start, in: 0, duration: Math.max(0.5, len), volume: role === "music" ? 0.7 : 1,
    fadeIn: role === "music" ? 1 : 0, fadeOut: role === "music" ? 2 : 0, role, duck: role === "music",
  };
  return { project: { ...p, audio: [...p.audio, a] }, id: a.id };
}

/** Index in the main track where something dropped at time t goes. */
export function indexAt(p: Project, t: number) {
  const slots = layout(p.main);
  return slots.filter(s => s.start + clipLength(s.clip) / 2 < t).length;
}

/**
 * Evens out volume: speech from different phones and cameras ends up at about the same level,
 * music sits underneath. Returns the project and how many items changed.
 */
export async function matchLoudness(p: Project, signal?: AbortSignal) {
  const SPEECH = 0.1, MUSIC = 0.055, assets = new Map(p.assets.map(a => [a.id, a]));
  const gain = async (asset: string, from: number, to: number, target: number) => {
    signal?.throwIfAborted();
    if (assets.get(asset)?.audio === false) return undefined;
    const level = await loudness(asset, from, to);
    return level ? Math.round(Math.min(2, Math.max(0.2, target / level)) * 100) / 100 : undefined;
  };
  const volumes = new Map<string, number>();
  for (const c of p.main) if (c.kind === "media" && c.asset && !c.muted && assets.get(c.asset)?.kind === "video") {
    const v = await gain(c.asset, c.in, c.out, SPEECH); if (v) volumes.set(c.id, v);
  }
  for (const o of p.overlays) if (!o.muted && assets.get(o.asset)?.kind === "video") {
    const v = await gain(o.asset, o.in, o.in + o.duration, SPEECH); if (v) volumes.set(o.id, v);
  }
  for (const a of p.audio) {
    const v = await gain(a.asset, a.in, a.in + a.duration, a.role === "music" ? MUSIC : SPEECH); if (v) volumes.set(a.id, v);
  }
  const set = <T extends { id: string; volume: number }>(x: T) => (volumes.has(x.id) ? { ...x, volume: volumes.get(x.id)! } : x);
  return { project: { ...p, main: p.main.map(set), overlays: p.overlays.map(set), audio: p.audio.map(set) }, changed: volumes.size };
}

/** Clipboard for Ctrl+C / Ctrl+V inside the editor. */
let clipboard: { kind: Selection["kind"]; item: any } | null = null;
export function copySelected(p: Project, s: Selection) {
  const list = LIST[s.kind], item = (p[list] as { id: string }[]).find(x => x.id === s.id);
  if (item) clipboard = { kind: s.kind, item: structuredClone(item) };
  return !!item;
}
export function paste(p: Project, t: number): { project: Project; selection: Selection } | undefined {
  if (!clipboard) return;
  const { kind } = clipboard, item = { ...structuredClone(clipboard.item), id: uid() };
  if (kind === "main") {
    const main = [...p.main]; main.splice(indexAt(p, t), 0, item);
    return { project: { ...p, main }, selection: { kind, id: item.id } };
  }
  if (kind === "subtitle") { const len = item.end - item.start; item.start = t; item.end = t + len; }
  else item.start = t;
  const list = LIST[kind];
  return { project: { ...p, [list]: [...(p[list] as object[]), item] }, selection: { kind, id: item.id } };
}
