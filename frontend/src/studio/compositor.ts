import { FONTS, THEMES, type Asset, type Look, type MainClip, type Overlay, type Project, type TextItem } from "./types";
import { activeAt, clipLength, layout, mainAt, type Slot } from "./timing";

export type Source = CanvasImageSource & ({ videoWidth: number; videoHeight: number } | { width: number; height: number });
/** Looks up the picture for a clip: `key` is the clip or overlay id (videos need one element per use). */
export interface Sources { get(key: string, asset: Asset): Source | undefined }
export type Box = { x: number; y: number; w: number; h: number };

const dims = (s: Source): [number, number] =>
  "videoWidth" in s ? [s.videoWidth, s.videoHeight] : [(s as any).width, (s as any).height];
const easeOut = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);
const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

const PRESET: Record<Look["filter"], string> = {
  none: "", vivid: "saturate(1.35) contrast(1.08)", warm: "sepia(.22) saturate(1.18) hue-rotate(-8deg)",
  cool: "saturate(.95) hue-rotate(14deg) brightness(1.03)", film: "contrast(1.1) saturate(.82) sepia(.14)",
  mono: "grayscale(1) contrast(1.1)", vintage: "sepia(.5) contrast(.94) brightness(1.06) saturate(.78)",
  dream: "brightness(1.07) saturate(1.12) contrast(.9)", noir: "grayscale(1) contrast(1.45) brightness(.88)",
};
export function cssFilter(l: Look) {
  const adjust = [l.brightness !== 1 && `brightness(${l.brightness})`, l.contrast !== 1 && `contrast(${l.contrast})`,
    l.saturation !== 1 && `saturate(${l.saturation})`].filter(Boolean).join(" ");
  return (PRESET[l.filter] + " " + adjust).trim() || "none";
}

function layerOf(cache: Map<string, HTMLCanvasElement>, name: string, w: number, h: number) {
  let c = cache.get(name);
  if (!c) { c = document.createElement("canvas"); cache.set(name, c); }
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  return c;
}

export class Compositor {
  private layers = new Map<string, HTMLCanvasElement>();
  boxes = new Map<string, Box>();
  constructor(private sources: Sources) {}

  draw(ctx: CanvasRenderingContext2D, p: Project, t: number, slots: Slot[] = layout(p.main)) {
    const { width: W, height: H } = ctx.canvas;
    this.boxes.clear();
    ctx.save();
    ctx.fillStyle = p.background; ctx.fillRect(0, 0, W, H);
    const assets = new Map(p.assets.map(a => [a.id, a]));
    const { a, b, p: progress } = mainAt(slots, t);
    if (a && b) {
      const A = layerOf(this.layers, "a", W, H), B = layerOf(this.layers, "b", W, H);
      this.clip(A.getContext("2d")!, a, t, assets, p.background, p.bpm);
      this.clip(B.getContext("2d")!, b, t, assets, p.background, p.bpm);
      transition(ctx, a.clip.transition.type, A, B, easeInOut(progress), W, H);
    } else if (a) {
      const A = layerOf(this.layers, "a", W, H);
      this.clip(A.getContext("2d")!, a, t, assets, p.background, p.bpm);
      ctx.drawImage(A, 0, 0);
    }
    for (const o of activeAt(p.overlays, t)) this.overlay(ctx, o, t, assets.get(o.asset));
    for (const item of activeAt(p.texts, t)) this.boxes.set(item.id, drawText(ctx, item, t - item.start));
    if (p.subtitleStyle.enabled) {
      const st = p.subtitleStyle;
      for (const s of p.subtitles) if (t >= s.start && t < s.end && s.text.trim()) {
        this.boxes.set(s.id, drawText(ctx, {
          id: s.id, start: s.start, duration: s.end - s.start, text: s.text, style: st.style, font: "heavy",
          size: st.size, color: st.color, accent: st.accent, align: "center", x: 0.5, y: st.y, animIn: "none", animOut: "none",
        }, t - s.start));
      }
    }
    ctx.restore();
  }

  private clip(ctx: CanvasRenderingContext2D, s: Slot, t: number, assets: Map<string, Asset>, background: string, bpm = 110) {
    const { width: W, height: H } = ctx.canvas, c = s.clip;
    const p = Math.min(1, Math.max(0, (t - s.start) / clipLength(c)));
    ctx.save();
    ctx.fillStyle = background; ctx.fillRect(0, 0, W, H);
    if (c.kind === "card" && c.card) drawCard(ctx, c, p, W, H);
    else {
      const asset = c.asset ? assets.get(c.asset) : undefined;
      const src = asset && this.sources.get(c.id, asset);
      if (src) drawMedia(ctx, c, src, p, W, H, t * bpm / 60);
    }
    if (c.look.vignette) vignette(ctx, W, H);
    ctx.restore();
  }

  private overlay(ctx: CanvasRenderingContext2D, o: Overlay, t: number, asset?: Asset) {
    const src = asset && this.sources.get(o.id, asset);
    if (!src) return;
    const { width: W, height: H } = ctx.canvas, [sw, sh] = dims(src);
    if (!sw || !sh) return;
    const w = W * o.scale, h = w * sh / sw, x = o.x * W - w / 2, y = o.y * H - h / 2;
    const local = t - o.start, fade = Math.min(1, local / 0.25, (o.duration - local) / 0.25);
    ctx.save();
    ctx.globalAlpha = o.opacity * Math.max(0, fade);
    ctx.shadowColor = "rgba(0,0,0,.45)"; ctx.shadowBlur = W * 0.012;
    const r = Math.min(w, h) / 2 * o.radius;
    ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fillStyle = "#000"; ctx.fill();
    ctx.shadowColor = "transparent"; ctx.clip();
    ctx.drawImage(src, x, y, w, h);
    ctx.restore();
    this.boxes.set(o.id, { x, y, w, h });
  }
}

/** beats: timeline position in beats of the music, so beat motions land on the beat. */
export function drawMedia(ctx: CanvasRenderingContext2D, c: MainClip, src: Source, p: number, W: number, H: number, beats = 0) {
  const [sw, sh] = dims(src);
  if (!sw || !sh) return;
  let motion = 1, shift = 0, tilt = 0, lift = 0;
  const phase = beats % 1, kick = Math.exp(-phase * 6);    // a quick hit on each beat that eases off
  if (c.motion === "beat") { motion = 1.06 + 0.05 * kick; lift = -0.012 * H * kick; }
  else if (c.motion === "sway") { motion = 1.1; const s = Math.sin(beats * Math.PI); tilt = 0.035 * s; shift = 0.025 * W * s; lift = -0.01 * H * Math.abs(s); }
  if (c.motion === "in") motion = 1 + 0.14 * p;
  else if (c.motion === "out") motion = 1.14 - 0.14 * p;
  else if (c.motion === "left" || c.motion === "right") { motion = 1.12; shift = (c.motion === "left" ? 0.5 - p : p - 0.5) * 0.09 * W; }
  const filter = cssFilter(c.look), rot = c.rotate ?? 0, turned = rot === 90 || rot === 270;
  const bw = turned ? sh : sw, bh = turned ? sw : sh;      // the picture's box after rotation
  function place(scale: number, blur = "") {
    const w = bw * scale, h = bh * scale;
    const cx = W / 2 + shift + c.panX * Math.abs(w - W) / 2, cy = H / 2 + lift + c.panY * Math.abs(h - H) / 2;
    ctx.filter = (blur + " " + (filter === "none" ? "" : filter)).trim() || "none";
    if (!rot && !c.flipH && !tilt) { ctx.drawImage(src, cx - w / 2, cy - h / 2, w, h); return; }
    ctx.save();
    ctx.translate(cx, cy); ctx.rotate(rot * Math.PI / 180 + tilt); if (c.flipH) ctx.scale(-1, 1);
    ctx.drawImage(src, -sw * scale / 2, -sh * scale / 2, sw * scale, sh * scale);
    ctx.restore();
  }
  const cover = Math.max(W / bw, H / bh), contain = Math.min(W / bw, H / bh);
  if (c.fit === "blur") {
    place(cover * 1.08, `blur(${Math.round(Math.min(W, H) * 0.035)}px) brightness(.62)`);
    place(contain * c.zoom * motion);
  } else place((c.fit === "cover" ? cover : contain) * c.zoom * motion);
  if (c.look.filter === "dream") {      // soft glow
    ctx.globalAlpha = 0.28; ctx.globalCompositeOperation = "screen";
    place(cover * c.zoom * motion, `blur(${Math.round(W * 0.012)}px)`);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
  }
  if (c.look.filter === "warm" || c.look.filter === "cool") {
    ctx.filter = "none"; ctx.globalCompositeOperation = "soft-light";
    ctx.fillStyle = c.look.filter === "warm" ? "rgba(255,150,60,.28)" : "rgba(60,140,255,.26)";
    ctx.fillRect(0, 0, W, H); ctx.globalCompositeOperation = "source-over";
  }
  ctx.filter = "none";
}

function vignette(ctx: CanvasRenderingContext2D, W: number, H: number) {
  const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.hypot(W, H) / 2);
  g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,.62)");
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
}

function drawCard(ctx: CanvasRenderingContext2D, c: MainClip, p: number, w: number, h: number) {
  const card = c.card!, [dark, mid, light] = THEMES[card.theme] ?? THEMES.violet, unit = Math.min(w, h);
  const bg = ctx.createLinearGradient(0, h, w, 0);
  bg.addColorStop(0, dark); bg.addColorStop(0.65, mid); bg.addColorStop(1, light);
  ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w * 0.79, h * (0.31 + 0.07 * Math.sin(p * 3)));
  ctx.rotate(p * 0.4 + card.title.length * 0.3);
  ctx.strokeStyle = light + "59"; ctx.lineWidth = Math.max(1.5, unit / 400);
  for (let n = 0; n < 28; n++) {
    ctx.beginPath(); ctx.ellipse(0, 0, unit * (0.26 + n * 0.012), unit * 0.29, n * 0.08 + p, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
  const shade = ctx.createLinearGradient(0, h, w * 0.8, 0);
  shade.addColorStop(0, dark); shade.addColorStop(1, dark + "20");
  ctx.fillStyle = shade; ctx.fillRect(0, 0, w, h);
  const len = clipLength(c), enter = easeOut(p * len / 0.8);
  ctx.save();
  ctx.globalAlpha = enter;
  ctx.translate(w * 0.085, h * 0.56 + unit * 0.04 * (1 - enter));
  ctx.fillStyle = light; ctx.fillRect(0, -unit * 0.19, unit * (0.05 + 0.12 * enter), Math.max(4, unit / 150));
  ctx.textBaseline = "alphabetic";
  const titleSize = Math.floor(unit * (w > h ? 0.093 : 0.073));
  ctx.font = `800 ${titleSize}px ${FONTS.heavy}`; ctx.fillStyle = "#fff";
  let y = -unit * 0.045;
  for (const line of wrap(ctx, card.title, w * 0.83)) { ctx.fillText(line, 0, y); y += titleSize * 1.22; }
  ctx.font = `500 ${Math.floor(unit * 0.036)}px ${FONTS.sans}`; ctx.fillStyle = "#f2f5ff";
  y += unit * 0.03;
  for (const line of wrap(ctx, card.caption, w * 0.83)) { ctx.fillText(line, 0, y); y += unit * 0.036 * 1.35; }
  ctx.restore();
}

export function wrap(ctx: CanvasRenderingContext2D, text: string, max: number) {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let row = "";
    for (const word of para.split(/(\s+)/)) {
      if (ctx.measureText(row + word).width <= max) { row += word; continue; }
      if (row.trim()) { out.push(row.trimEnd()); row = ""; }
      if (/^\s*$/.test(word)) continue;
      if (ctx.measureText(word).width <= max) { row = word; continue; }
      for (const ch of word) {               // a word longer than the line: break by character
        if (ctx.measureText(row + ch).width > max && row) { out.push(row); row = ""; }
        row += ch;
      }
    }
    out.push(row.trimEnd());
  }
  return out;
}

export function drawText(ctx: CanvasRenderingContext2D, item: TextItem, local: number): Box {
  const { width: W, height: H } = ctx.canvas, unit = Math.min(W, H);
  const size = Math.max(8, item.size / 100 * unit), lineH = size * 1.28;
  const weight = item.font === "heavy" || item.style === "title" ? 800 : item.font === "serif" ? 600 : 600;
  ctx.save();
  ctx.font = `${weight} ${size}px ${FONTS[item.font]}`;
  if ("letterSpacing" in ctx) (ctx as any).letterSpacing = item.style === "title" ? `${size * 0.02}px` : "0px";
  ctx.textBaseline = "middle"; ctx.lineJoin = "round";
  const a = Math.min(0.5, item.duration / 3);
  const pin = item.animIn === "none" ? 1 : easeOut(local / a), pout = item.animOut === "none" ? 1 : easeOut((item.duration - local) / a);
  let text = item.text;
  if (item.animIn === "type") {
    const chars = [...text], per = Math.min(0.06, item.duration * 0.6 / Math.max(1, chars.length));
    text = chars.slice(0, Math.max(0, Math.floor(local / per))).join("");
  }
  const lines = wrap(ctx, text, W * (item.style === "lower" ? 0.8 : 0.9));
  const full = wrap(ctx, item.text, W * (item.style === "lower" ? 0.8 : 0.9));    // stable box while typing
  const blockW = Math.max(1, ...full.map(l => ctx.measureText(l).width)), blockH = full.length * lineH;
  const ax = item.x * W, ay = item.y * H;
  const left = item.align === "left" ? ax : item.align === "right" ? ax - blockW : ax - blockW / 2;
  const top = ay - blockH / 2;
  let alpha = 1, dx = 0, dy = 0, scale = 1, blur = 0;
  if (item.animIn === "fade" || item.animIn === "up" || item.animIn === "left" || item.animIn === "blur") alpha *= pin;
  if (item.animIn === "up") dy += (1 - pin) * size * 0.9;
  if (item.animIn === "left") dx -= (1 - pin) * W * 0.06;
  if (item.animIn === "pop") { const x = Math.min(1, local / a); scale *= x >= 1 ? 1 : 0.55 + 0.45 * (1 + 2.7 * Math.pow(x - 1, 3) + 1.7 * Math.pow(x - 1, 2)); alpha *= Math.min(1, x * 3); }
  if (item.animIn === "blur") blur = (1 - pin) * size * 0.4;
  if (item.animOut === "fade" || item.animOut === "down") alpha *= pout;
  if (item.animOut === "down") dy += (1 - pout) * size * 0.9;
  if (item.animOut === "pop") { scale *= 0.6 + 0.4 * pout; alpha *= pout; }
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  const cx = left + blockW / 2, cy = top + blockH / 2;
  ctx.translate(cx + dx, cy + dy); ctx.scale(scale, scale); ctx.translate(-cx, -cy);
  if (blur > 0.3) ctx.filter = `blur(${blur}px)`;
  const pad = size * 0.38;
  if (item.style === "box") {
    ctx.fillStyle = item.accent; ctx.beginPath();
    ctx.roundRect(left - pad, top - pad * 0.6, blockW + pad * 2, blockH + pad * 1.2, size * 0.28); ctx.fill();
  }
  if (item.style === "lower") {
    ctx.fillStyle = "rgba(10,12,22,.72)";
    ctx.fillRect(left - pad * 1.6, top - pad * 0.6, (blockW + pad * 2.6) * Math.min(1, pin * 1.2), blockH + pad * 1.2);
    ctx.fillStyle = item.accent; ctx.fillRect(left - pad * 1.6, top - pad * 0.6, size * 0.16, blockH + pad * 1.2);
  }
  lines.forEach((line, i) => {
    const lw = ctx.measureText(line).width, fw = ctx.measureText(full[i] ?? line).width;
    const x = item.align === "left" ? left : item.align === "right" ? left + blockW - fw : left + (blockW - fw) / 2;
    const y = top + lineH * (i + 0.5);
    if (item.style === "highlight") {
      ctx.fillStyle = item.accent;
      ctx.fillRect(x - size * 0.12, y - size * 0.18, (lw + size * 0.24) * Math.min(1, pin * 1.15), size * 0.62);
    }
    if (item.style === "outline") {
      ctx.strokeStyle = item.accent; ctx.lineWidth = size * 0.17; ctx.strokeText(line, x, y);
    }
    if (item.style === "neon") {
      ctx.shadowColor = item.accent; ctx.shadowBlur = size * 0.55;
      ctx.fillStyle = item.accent; ctx.fillText(line, x, y);
    } else if (item.style === "plain" || item.style === "title" || item.style === "lower") {
      ctx.shadowColor = "rgba(0,0,0,.5)"; ctx.shadowBlur = size * 0.16; ctx.shadowOffsetY = size * 0.04;
    }
    ctx.fillStyle = item.color; ctx.fillText(line, x, y);
    ctx.shadowColor = "transparent";
  });
  if (item.style === "title") {
    ctx.fillStyle = item.accent;
    const bw = Math.min(blockW, size * 2.6) * pin;
    ctx.fillRect(item.align === "left" ? left : item.align === "right" ? left + blockW - bw : left + (blockW - bw) / 2,
      top + blockH + size * 0.12, bw, Math.max(3, size * 0.09));
  }
  ctx.restore();
  return { x: left - pad, y: top - pad * 0.6, w: blockW + pad * 2, h: blockH + pad * 1.2 };
}

function transition(ctx: CanvasRenderingContext2D, type: MainClip["transition"]["type"], A: HTMLCanvasElement, B: HTMLCanvasElement, e: number, W: number, H: number) {
  ctx.save();
  switch (type) {
    case "black": case "white": {
      ctx.drawImage(e < 0.5 ? A : B, 0, 0);
      ctx.fillStyle = type === "black" ? "#000" : "#fff";
      ctx.globalAlpha = e < 0.5 ? e * 2 : (1 - e) * 2; ctx.fillRect(0, 0, W, H); break;
    }
    case "slide": ctx.drawImage(A, 0, 0); ctx.drawImage(B, W * (1 - e), 0); break;
    case "push": ctx.drawImage(A, -W * e, 0); ctx.drawImage(B, W * (1 - e), 0); break;
    case "wipe": {
      ctx.drawImage(A, 0, 0);
      ctx.beginPath(); ctx.rect(0, 0, W * e, H); ctx.clip(); ctx.drawImage(B, 0, 0); break;
    }
    case "circle": {
      ctx.drawImage(A, 0, 0);
      ctx.beginPath(); ctx.arc(W / 2, H / 2, Math.hypot(W, H) / 2 * e, 0, Math.PI * 2); ctx.clip(); ctx.drawImage(B, 0, 0); break;
    }
    case "zoom": {
      ctx.globalAlpha = 1 - e;
      const s = 1 + e * 0.35; ctx.drawImage(A, W * (1 - s) / 2, H * (1 - s) / 2, W * s, H * s);
      ctx.globalAlpha = e; const t = 0.75 + 0.25 * e; ctx.drawImage(B, W * (1 - t) / 2, H * (1 - t) / 2, W * t, H * t); break;
    }
    case "blur": {
      const r = Math.min(W, H) * 0.04;
      ctx.filter = `blur(${r * Math.sin(e * Math.PI)}px)`;
      ctx.drawImage(A, 0, 0); ctx.globalAlpha = e; ctx.drawImage(B, 0, 0); break;
    }
    default: ctx.drawImage(A, 0, 0); ctx.globalAlpha = e; ctx.drawImage(B, 0, 0);
  }
  ctx.restore();
}
