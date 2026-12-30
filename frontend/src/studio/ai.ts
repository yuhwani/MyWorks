import { bpmOf, compose, MOODS, type Mood } from "./audio";
import { importBlob } from "./media";
import { addAudio, addOverlay } from "./actions";
import { clipLength, duration, layout } from "./timing";
import {
  ANIMS_IN, ANIMS_OUT, cardClip, clamp, FILTERS, FONTS, labelOf, mediaClip, MOTIONS, nextLabel, RATIOS, ROLES, TEXT_STYLES, textItem, THEMES, TRANSITIONS, uid,
  type Asset, type AudioItem, type MainClip, type Project, type TextItem,
} from "./types";

let account = "";
export const setAccount = (id: string) => { account = id; };

/** A live progress line from the server while Claude works (see studio.streamed). */
export interface AIProgress { stage: "sending" | "thinking" | "writing" | "checking"; thought?: string; partial?: any; images?: number; media?: number }

export async function api<T>(path: string, body: unknown, signal?: AbortSignal, onProgress?: (e: AIProgress) => void): Promise<T> {
  const form = body instanceof FormData;
  const res = await fetch("/api/studio" + path, {
    method: "POST", signal, body: form ? body : JSON.stringify(body),
    headers: { ...(form ? {} : { "Content-Type": "application/json" }), "x-classrecording-account": account,
      ...(onProgress ? { Accept: "application/x-ndjson" } : {}) },
  });
  if (res.ok && onProgress && res.body && res.headers.get("content-type")?.includes("ndjson")) return readProgress<T>(res.body, onProgress);
  if (res.status === 401) { location.assign("/"); throw Error("다시 로그인하세요."); }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw Error(typeof data?.detail === "string" ? data.detail : res.status === 413 ? "파일이 너무 큽니다." : "요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요.");
  }
  return res.headers.get("content-type")?.includes("json") ? res.json() : (res.blob() as Promise<T>);
}

/** GET from the studio API (job status and the like). */
export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/studio" + path, { signal, headers: { "x-classrecording-account": account } });
  if (res.status === 401) { location.assign("/"); throw Error("다시 로그인하세요."); }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw Error(typeof data?.detail === "string" ? data.detail : "요청을 처리하지 못했습니다.");
  }
  return res.json();
}
/** A generated file from the server, as a blob. */
export async function apiFile(url: string, signal?: AbortSignal) {
  const res = await fetch(url, { signal, headers: { "x-classrecording-account": account } });
  if (res.status === 404) throw Error("생성된 파일이 서버에 없습니다(30일이 지나 정리됐을 수 있어요). 다시 만들어 주세요.");
  if (!res.ok) throw Error("생성된 파일을 받지 못했습니다.");
  return res.blob();
}

/** Reads progress lines until the result (or the error) line. */
async function readProgress<T>(body: ReadableStream<Uint8Array>, onProgress: (e: AIProgress) => void): Promise<T> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw Error("AI 연결이 끊겼습니다. 다시 시도하세요.");
    rest += decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;                      // keep-alive
      const msg = JSON.parse(line);
      if (msg.type === "progress") onProgress(msg);
      else if (msg.type === "result") { void reader.cancel(); return msg.data as T; }
      else if (msg.type === "error") { void reader.cancel(); throw Error(msg.detail || "AI 처리에 실패했습니다."); }
    }
  }
}

/** Thumbnails of the media for Claude: the only pictures that leave the device, and only on request. */
const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
export const transcriptText = (a: Asset, max = 3000) =>
  (a.transcript ?? []).map(l => `[${stamp(l.start)}-${stamp(l.end)}] ${l.text}`).join("\n").slice(0, max);

/**
 * The materials for Claude: label, role and the user's note for each, what is said in recordings,
 * and (only when allowed) small thumbnails. Skipped items are left out.
 */
export function mediaPayload(assets: Asset[], withImages: boolean) {
  return assets.filter(a => a.role !== "skip" && a.origin !== "generated").slice(0, 40).map(a => ({
    id: a.id, label: labelOf(assets, a), kind: a.kind, name: a.name.slice(0, 80), seconds: Math.round(a.duration * 10) / 10,
    role: a.role ?? "auto", note: (a.note ?? "").slice(0, 300), transcript: transcriptText(a),
    thumbs: withImages && a.kind !== "audio"
      ? (a.kind === "video" ? [a.thumbs[1], a.thumbs[4], a.thumbs[6]] : [a.thumbs[0]]).filter(Boolean).map(t => t.split(",")[1]) : [],
  }));
}

export interface StoryScene {
  kind: "media" | "card"; asset?: string | null; start: number; seconds: number;
  title: string; caption: string; theme: keyof typeof THEMES; text_style?: keyof typeof TEXT_STYLES | null;
  transition: keyof typeof TRANSITIONS; motion: keyof typeof MOTIONS; filter: keyof typeof FILTERS; mute?: boolean;
}
export interface AudioCue { asset: string; scene: number; in: number; seconds?: number | null; volume: number; role: AudioItem["role"] }
export interface Storyboard { title: string; note?: string; scenes: StoryScene[]; music: Mood | "none"; audio?: AudioCue[] }

/** Turns the AI storyboard into an editable timeline (the user's media stay where they are). */
export async function applyStoryboard(p: Project, plan: Storyboard): Promise<Project> {
  const assets = new Map(p.assets.map(a => [a.id, a]));
  const main: MainClip[] = [], texts: TextItem[] = [];
  let t = 0;
  for (const s of plan.scenes) {
    const asset = s.asset ? assets.get(s.asset) : undefined;
    let clip: MainClip;
    if (s.kind === "media" && asset && asset.kind !== "audio") {
      const start = asset.kind === "video" ? clamp(s.start, 0, Math.max(0, asset.duration - 0.5)) : 0;
      const len = asset.kind === "video" ? Math.min(s.seconds, asset.duration - start) : s.seconds;
      clip = mediaClip(asset, { in: start, out: start + Math.max(0.5, len), motion: s.motion, muted: !!s.mute, look: { filter: s.filter, brightness: 1, contrast: 1, saturation: 1, vignette: false } });
      if (asset.width && asset.height && (asset.width > asset.height) !== (p.ratio === "16:9")) clip.fit = p.ratio === "1:1" ? "cover" : "blur";
    } else clip = cardClip({ title: s.title || " ", caption: s.caption, theme: s.theme }, s.seconds);
    clip.transition = { type: s.transition, duration: s.transition === "none" ? 0 : 0.6 };
    main.push(clip);
    const len = clipLength(clip);
    if (clip.kind === "media" && s.title.trim()) {
      const style = s.text_style ?? "plain";
      texts.push(textItem({ start: t + 0.2, duration: Math.max(1, len - 0.6), text: s.title, style, size: style === "title" ? 9 : 7,
        y: style === "lower" ? 0.82 : 0.78, x: style === "lower" ? 0.07 : 0.5, align: style === "lower" ? "left" : "center", animIn: "up" }));
      if (s.caption.trim()) texts.push(textItem({ start: t + 0.5, duration: Math.max(1, len - 0.9), text: s.caption, style: "plain", font: "sans", size: 4.2, y: 0.88, animIn: "fade" }));
    }
    t += len - (clip.transition.type === "none" ? 0 : Math.min(0.6, len / 2));
  }
  let next: Project = { ...p, name: plan.title || p.name, main, texts, overlays: [], audio: [], subtitles: p.subtitles };
  // The user's recordings and music, starting with the scene the AI picked.
  const slots = layout(main);
  for (const cue of plan.audio ?? []) {
    const asset = assets.get(cue.asset);
    if (!asset || asset.kind === "image") continue;
    const start = slots[clamp(Math.round(cue.scene), 0, Math.max(0, slots.length - 1))]?.start ?? 0;
    const from = clamp(cue.in, 0, Math.max(0, asset.duration - 0.2));
    const r = addAudio(next, asset, start, cue.role);
    const len = Math.min(cue.seconds ?? Infinity, asset.duration - from, cue.role === "music" ? duration(next) - start : Infinity);
    next = { ...r.project, audio: r.project.audio.map(a => a.id === r.id ? { ...a, in: from, duration: Math.max(0.5, len), volume: clamp(cue.volume, 0, 2) } : a) };
  }
  if (plan.music !== "none" && plan.music in MOODS && !next.audio.some(a => a.role === "music")) {
    const total = duration(next);
    const asset = await importBlob(await compose(plan.music, total), `배경음악 · ${MOODS[plan.music]}.wav`, "generated");
    asset.audio = true; asset.label = nextLabel(next.assets);
    next.assets = [...next.assets, asset];
    next.audio = [...next.audio, { id: uid(), asset: asset.id, start: 0, in: 0, duration: total, volume: 0.6, fadeIn: 1, fadeOut: 2, role: "music", duck: true }];
    next.bpm = bpmOf(plan.music);
  }
  return next;
}

/** What Claude sees of the project when asked to edit it: ids, times and settings, no media. */
export function summary(p: Project) {
  const assets = new Map(p.assets.map(a => [a.id, a])), r = (n: number) => Math.round(n * 100) / 100;
  return JSON.stringify({
    ratio: p.ratio, background: p.background, ducking: p.ducking, duration: r(duration(p)), name: p.name,
    main: layout(p.main).map(({ clip: c, start, end }) => ({
      id: c.id, kind: c.kind, media: c.asset ? `${assets.get(c.asset)?.kind}:${assets.get(c.asset)?.name}` : undefined,
      start: r(start), end: r(end), in: r(c.in), out: r(c.out), speed: c.speed, volume: c.volume, muted: c.muted,
      fit: c.fit, motion: c.motion, filter: c.look.filter, brightness: c.look.brightness, contrast: c.look.contrast,
      saturation: c.look.saturation, vignette: c.look.vignette, transition: c.transition.type, transitionDuration: c.transition.duration,
      card: c.card,
    })),
    texts: p.texts.map(t => ({ id: t.id, text: t.text, start: r(t.start), duration: r(t.duration), style: t.style, font: t.font, size: t.size,
      color: t.color, accent: t.accent, x: t.x, y: t.y, align: t.align, animIn: t.animIn, animOut: t.animOut })),
    overlays: p.overlays.map(o => ({ id: o.id, media: assets.get(o.asset)?.name, start: r(o.start), duration: r(o.duration), x: o.x, y: o.y, scale: o.scale })),
    audio: p.audio.map(a => ({ id: a.id, name: assets.get(a.asset)?.name, role: a.role, start: r(a.start), duration: r(a.duration), volume: a.volume, duck: a.duck })),
    subtitles: p.subtitles.slice(0, 400).map(s => ({ id: s.id, start: r(s.start), end: r(s.end), text: s.text })),
    subtitleStyle: p.subtitleStyle,
    media: p.assets.filter(a => a.origin !== "generated" || p.audio.some(x => x.asset === a.id)).slice(0, 60).map(a => ({
      id: a.id, label: "#" + labelOf(p.assets, a), kind: a.kind, name: a.name, seconds: r(a.duration),
      role: ROLES[a.role ?? "auto"], note: a.note || undefined, transcript: transcriptText(a, 1200) || undefined,
      used: p.main.some(c => c.asset === a.id) || p.overlays.some(o => o.asset === a.id) || p.audio.some(x => x.asset === a.id),
    })),
  });
}

export interface Op { op: string; id?: string | null; ids?: string[] | null; index?: number | null; at?: number | null; patch?: Record<string, unknown> | null }

type Check = (v: unknown) => unknown;
const num = (lo: number, hi: number): Check => v => (typeof v === "number" && isFinite(v) ? clamp(v, lo, hi) : undefined);
const oneOf = (o: object): Check => v => (typeof v === "string" && v in o ? v : undefined);
const bool: Check = v => (typeof v === "boolean" ? v : undefined);
const str = (max: number): Check => v => (typeof v === "string" ? v.slice(0, max) : undefined);
const color: Check = v => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : undefined);
const CLIP: Record<string, Check> = {
  in: num(0, 1e5), out: num(0.1, 1e5), speed: num(0.25, 4), volume: num(0, 2), muted: bool, fadeIn: num(0, 10), fadeOut: num(0, 10),
  fit: oneOf({ cover: 1, contain: 1, blur: 1 }), zoom: num(1, 3), panX: num(-1, 1), panY: num(-1, 1), motion: oneOf(MOTIONS),
  rotate: v => ([0, 90, 180, 270].includes(v as number) ? v : undefined), flipH: bool,
};
const LOOK: Record<string, Check> = { filter: oneOf(FILTERS), brightness: num(0.5, 1.6), contrast: num(0.5, 1.8), saturation: num(0, 2), vignette: bool };
const TEXT: Record<string, Check> = {
  text: str(300), style: oneOf(TEXT_STYLES), font: oneOf(FONTS), size: num(2, 20), color, accent: color,
  align: oneOf({ left: 1, center: 1, right: 1 }), x: num(0, 1), y: num(0, 1), animIn: oneOf(ANIMS_IN), animOut: oneOf(ANIMS_OUT),
  start: num(0, 1e5), duration: num(0.2, 1e5),
};
const OVERLAY: Record<string, Check> = { x: num(0, 1), y: num(0, 1), scale: num(0.05, 1), opacity: num(0, 1), radius: num(0, 1), volume: num(0, 2), muted: bool, start: num(0, 1e5), duration: num(0.2, 1e5) };
const AUDIO: Record<string, Check> = { volume: num(0, 2), fadeIn: num(0, 10), fadeOut: num(0, 10), duck: bool, start: num(0, 1e5), duration: num(0.2, 1e5) };
const SUB: Record<string, Check> = { text: str(200), start: num(0, 1e5), end: num(0, 1e5) };

function pick<T extends object>(target: T, patch: Record<string, unknown>, spec: Record<string, Check>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) if (k in spec) { const ok = spec[k](v); if (ok !== undefined) out[k] = ok; }
  return Object.keys(out).length ? { ...target, ...out } : undefined;
}

function updateClip(c: MainClip, patch: Record<string, unknown>, assets: Map<string, Asset>) {
  let next: MainClip = pick(c, patch, CLIP) ?? { ...c };
  const look = pick(c.look, patch, LOOK);
  if (look) next.look = look;
  const tType = oneOf(TRANSITIONS)(patch.transition), tDur = num(0, 3)(patch.transitionDuration);
  if (tType || tDur !== undefined) next.transition = { type: (tType as MainClip["transition"]["type"]) ?? c.transition.type, duration: (tDur as number) ?? (c.transition.duration || 0.5) };
  const d = num(0.3, 600)(patch.duration);
  if (d !== undefined && (c.kind !== "media" || assets.get(c.asset!)?.kind === "image")) next.out = next.in + (d as number);
  if (d !== undefined && c.kind === "media" && assets.get(c.asset!)?.kind === "video") next.out = next.in + (d as number) * next.speed;
  if (c.card) {
    const card = pick(c.card, { ...patch, ...(patch.card as object ?? {}) }, { title: str(60), caption: str(120), theme: oneOf(THEMES) });
    if (card) next.card = card;
  }
  const asset = c.asset ? assets.get(c.asset) : undefined;
  if (asset?.kind === "video") { next.in = clamp(next.in, 0, asset.duration - 0.1); next.out = clamp(next.out, next.in + 0.1, asset.duration); }
  if (next.out <= next.in) next.out = next.in + 0.5;
  return next;
}

/** Applies Claude's edit operations; anything unknown or out of range is skipped. */
export function applyOps(p: Project, ops: Op[]) {
  let next: Project = { ...p, main: [...p.main], texts: [...p.texts], overlays: [...p.overlays], audio: [...p.audio], subtitles: [...p.subtitles] };
  const assets = new Map(p.assets.map(a => [a.id, a]));
  let applied = 0;
  for (const o of ops) {
    const patch = (o.patch && typeof o.patch === "object" ? o.patch : {}) as Record<string, unknown>;
    const lists = ["main", "texts", "overlays", "audio", "subtitles"] as const;
    let ok = false;
    if (o.op === "update" && o.id) {
      const i = next.main.findIndex(c => c.id === o.id);
      if (i >= 0) { next.main[i] = updateClip(next.main[i], patch, assets); ok = true; }
      for (const [list, spec] of [["texts", TEXT], ["overlays", OVERLAY], ["audio", AUDIO], ["subtitles", SUB]] as const) {
        const j = (next[list] as { id: string }[]).findIndex(x => x.id === o.id);
        if (j >= 0) { const v = pick((next[list] as object[])[j], patch, spec); if (v) { (next[list] as object[])[j] = v; ok = true; } }
      }
    } else if (o.op === "delete" && o.id) {
      for (const list of lists) {
        const kept = (next[list] as { id: string }[]).filter(x => x.id !== o.id);
        if (kept.length !== next[list].length) { (next as any)[list] = kept; ok = true; }
      }
    } else if (o.op === "reorder" && o.ids?.length) {
      const byId = new Map(next.main.map(c => [c.id, c]));
      const order = o.ids.filter(id => byId.has(id));
      if (order.length) { next.main = [...order.map(id => byId.get(id)!), ...next.main.filter(c => !order.includes(c.id))]; ok = true; }
    } else if (o.op === "add_text") {
      const t = pick(textItem({ start: 0, duration: 3 }), patch, TEXT);
      if (t) { next.texts.push({ ...t, id: uid() }); ok = true; }
    } else if (o.op === "add_card") {
      const c = cardClip({}, 3), updated = updateClip(c, patch, assets);
      next.main.splice(clamp(o.index ?? next.main.length, 0, next.main.length), 0, updated); ok = true;
    } else if (o.op === "add_media" && typeof patch.asset === "string" && assets.get(patch.asset)?.kind !== "audio" && assets.has(patch.asset)) {
      const asset = assets.get(patch.asset)!, from = asset.kind === "video" ? clamp(num(0, 1e5)(patch.in) as number ?? 0, 0, Math.max(0, asset.duration - 0.3)) : 0;
      const len = num(0.3, 600)(patch.duration) as number | undefined;
      const clip = updateClip(mediaClip(asset, { in: from, out: asset.kind === "video" ? Math.min(asset.duration, from + (len ?? asset.duration)) : len ?? 4 }),
        Object.fromEntries(Object.entries(patch).filter(([k]) => !["asset", "in", "duration"].includes(k))), assets);
      next.main.splice(clamp(o.index ?? next.main.length, 0, next.main.length), 0, clip); ok = true;
    } else if (o.op === "add_overlay" && typeof patch.asset === "string" && assets.has(patch.asset) && assets.get(patch.asset)!.kind !== "audio") {
      const r = addOverlay(next, assets.get(patch.asset)!, num(0, 1e5)(patch.start) as number ?? 0);
      next = { ...r.project, overlays: r.project.overlays.map(x => x.id === r.id ? pick(x, patch, OVERLAY) ?? x : x) }; ok = true;
    } else if (o.op === "add_audio" && typeof patch.asset === "string" && assets.has(patch.asset) && assets.get(patch.asset)!.kind !== "image") {
      const role = (oneOf({ music: 1, voice: 1, sfx: 1 })(patch.role) as AudioItem["role"]) ?? (assets.get(patch.asset)!.kind === "audio" ? "voice" : "sfx");
      const r = addAudio(next, assets.get(patch.asset)!, num(0, 1e5)(patch.start) as number ?? 0, role);
      const extra = num(0, 1e5)(patch.in);
      next = { ...r.project, audio: r.project.audio.map(x => x.id === r.id ? { ...(pick(x, patch, AUDIO) ?? x), ...(extra !== undefined ? { in: extra as number } : {}) } : x) }; ok = true;
    } else if (o.op === "split" && o.id && typeof o.at === "number") {
      const parts = splitClip(next, o.id, o.at);
      if (parts) { next = parts; ok = true; }
    } else if (o.op === "project") {
      const ratio = oneOf(Object.fromEntries(RATIOS.map(r => [r, 1])))(patch.ratio), bg = color(patch.background), duck = num(0, 1)(patch.ducking), name = str(60)(patch.name);
      next = { ...next, ...(ratio ? { ratio: ratio as Project["ratio"] } : {}), ...(bg ? { background: bg as string } : {}),
        ...(duck !== undefined ? { ducking: duck as number } : {}), ...(name ? { name: name as string } : {}) };
      ok = !!(ratio || bg || duck !== undefined || name);
      const subtitle = patch.subtitleStyle as Record<string, unknown> | undefined;
      if (subtitle) {
        const s = pick(next.subtitleStyle, subtitle, { enabled: bool, style: oneOf(TEXT_STYLES), size: num(2, 12), y: num(0.05, 0.95), color, accent: color });
        if (s) { next.subtitleStyle = s; ok = true; }
      }
    }
    if (ok) applied++;
  }
  return { project: next, applied };
}

/** Splits the main-track clip, text, overlay or audio item `id` at timeline time `at`. */
export function splitClip(p: Project, id: string, at: number): Project | undefined {
  const slots = layout(p.main), i = slots.findIndex(s => s.clip.id === id);
  if (i >= 0) {
    const { clip: c, start, end } = slots[i];
    if (at <= start + 0.1 || at >= end - 0.1) return;
    const cut = c.in + (at - start) * (c.kind === "media" ? c.speed : 1);
    const left: MainClip = { ...c, out: cut, fadeOut: 0, transition: { type: "none", duration: 0 } };
    const right: MainClip = { ...c, id: uid(), in: cut, fadeIn: 0 };
    if (c.kind === "card" || (c.asset && p.assets.find(a => a.id === c.asset)?.kind === "image")) { left.in = 0; left.out = cut; right.in = 0; right.out = c.out - cut; }
    const main = [...p.main]; main.splice(i, 1, left, right);
    return { ...p, main };
  }
  for (const list of ["texts", "overlays", "audio"] as const) {
    const items = p[list] as (TextItem | { id: string; start: number; duration: number; in?: number })[];
    const j = items.findIndex(x => x.id === id);
    if (j < 0) continue;
    const item = items[j], local = at - item.start;
    if (local <= 0.1 || local >= item.duration - 0.1) return;
    const a = { ...item, duration: local }, b: any = { ...item, id: uid(), start: at, duration: item.duration - local };
    if ("in" in item && typeof item.in === "number") b.in = item.in + local;
    const copy = [...items]; copy.splice(j, 1, a, b);
    return { ...p, [list]: copy };
  }
}
