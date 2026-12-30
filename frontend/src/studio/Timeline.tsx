import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as PE, type ReactNode } from "react";
import { Icon } from "../components/Icon";
import { addAudio, addOverlay, indexAt, insertMain } from "./actions";
import { clipLength, duration, lanes, snapTargets } from "./timing";
import { clamp, fmt, PEAK_RATE, THEMES, TRANSITIONS, type Asset, type AudioItem, type MainClip, type Overlay, type Project, type Subtitle, type TextItem } from "./types";
import { useImporter } from "./Panels";
import { useEditor, type Kind } from "./ui";

export const ASSET_MIME = "application/x-editingroom-asset";
const ROW = { ruler: 26, text: 26, overlay: 34, main: 62, audio: 40, subtitle: 26 };
const GAP = 4;
type Mode = "move" | "left" | "right";

function Playhead({ pps, scroller }: { pps: number; scroller: React.RefObject<HTMLDivElement | null> }) {
  const { player } = useEditor();
  const t = useSyncExternalStore(player.subscribe, player.snapshot);
  useEffect(() => {        // keep the playhead in view while playing
    const el = scroller.current;
    if (!el || !player.playing) return;
    const x = t * pps;
    if (x > el.scrollLeft + el.clientWidth - 60 || x < el.scrollLeft) el.scrollLeft = Math.max(0, x - 80);
  }, [t, pps, player, scroller]);
  return <div className="playhead" style={{ transform: `translateX(${t * pps}px)` }} />;
}

const Wave = memo(function Wave({ asset, from, length, width }: { asset?: Asset; from: number; length: number; width: number }) {
  if (!asset?.peaks?.length || width < 4) return null;
  const bars = Math.max(2, Math.min(600, Math.floor(width / 3))), pts: string[] = [];
  for (let i = 0; i < bars; i++) {
    const t = from + length * i / bars, v = asset.peaks[Math.floor(t * PEAK_RATE)] ?? 0;
    pts.push(`M${i * 3 + 1} ${50 - v * 48}V${50 + v * 48}`);
  }
  return <svg className="wave" viewBox={`0 0 ${bars * 3} 100`} preserveAspectRatio="none"><path d={pts.join("")} /></svg>;
});

const Strip = memo(function Strip({ asset, from, to, width }: { asset?: Asset; from: number; to: number; width: number }) {
  if (!asset?.thumbs.length) return null;
  const n = Math.max(1, Math.min(40, Math.ceil(width / 70)));
  return <div className="strip">{Array.from({ length: n }, (_, i) => {
    const t = from + (to - from) * (i + 0.5) / n;
    const src = asset.kind === "video" ? asset.thumbs[clamp(Math.floor(t / asset.duration * asset.thumbs.length), 0, asset.thumbs.length - 1)] : asset.thumbs[0];
    return <img key={i} src={src} alt="" draggable={false} />;
  })}</div>;
});

interface Drag {
  kind: Kind; id: string; mode: Mode; x0: number; moved: boolean;
  orig: any; targets: number[]; project: Project;
}

export function Timeline({ pps, setPps, toolbar }: { pps: number; setPps(n: number): void; toolbar: ReactNode }) {
  const { project: p, slots, player, selection, select, commit } = useEditor();
  const importer = useImporter();
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [snapLine, setSnap] = useState<number | null>(null);
  const [reorder, setReorder] = useState<{ id: string; dx: number; index: number } | null>(null);
  const [magnet, setMagnet] = useState(true);
  const assets = useMemo(() => new Map(p.assets.map(a => [a.id, a])), [p.assets]);
  const total = duration(p, slots);
  const width = Math.max((total + 8) * pps, 600);

  const textL = useMemo(() => lanes(p.texts), [p.texts]);
  const overL = useMemo(() => lanes(p.overlays), [p.overlays]);
  const audioL = useMemo(() => lanes(p.audio), [p.audio]);
  const count = (l: { lane: number }[]) => Math.max(1, ...l.map(x => x.lane + 1));
  const rows = [
    { key: "text", label: "텍스트", h: count(textL) * (ROW.text + GAP) },
    { key: "overlay", label: "화면 속 화면", h: count(overL) * (ROW.overlay + GAP) },
    { key: "main", label: "메인", h: ROW.main + GAP * 2 },
    { key: "audio", label: "오디오", h: count(audioL) * (ROW.audio + GAP) },
    { key: "subtitle", label: "자막", h: ROW.subtitle + GAP * 2 },
  ] as const;
  const top: Record<string, number> = {};
  rows.reduce((y, r) => { top[r.key] = y; return y + r.h; }, ROW.ruler);
  const height = ROW.ruler + rows.reduce((n, r) => n + r.h, 0);

  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    return Math.max(0, (clientX - el.getBoundingClientRect().left + el.scrollLeft) / pps);
  };

  function start(e: PE, kind: Kind, id: string, mode: Mode, orig: object) {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { kind, id, mode, x0: e.clientX, moved: false, orig: structuredClone(orig), targets: snapTargets(p, slots, player.time, id), project: p };
    select({ kind, id });
  }
  function snap(t: number) {
    if (!magnet || !drag.current) return { t, hit: null as number | null };
    const thr = 8 / pps;
    let best: number | null = null;
    for (const x of drag.current.targets) if (Math.abs(x - t) < thr && (best === null || Math.abs(x - t) < Math.abs(best - t))) best = x;
    return { t: best ?? t, hit: best };
  }

  function move(e: PE) {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x0;
    if (!d.moved && Math.abs(dx) < 3) return;
    d.moved = true;
    const dt = dx / pps, o = d.orig, key = "drag:" + d.id;
    let hit: number | null = null;
    if (d.kind === "main") {
      const c = o as MainClip, asset = c.asset ? assets.get(c.asset) : undefined;
      if (d.mode === "move") {
        const t = timeAt(e.clientX), others = d.project.main.filter(x => x.id !== d.id);
        setReorder({ id: d.id, dx, index: indexAt({ ...d.project, main: others }, t) });
        return;
      }
      let patch: Partial<MainClip>;
      if (asset?.kind === "video") {
        patch = d.mode === "left" ? { in: clamp(c.in + dt * c.speed, 0, c.out - 0.1 * c.speed) }
          : { out: clamp(c.out + dt * c.speed, c.in + 0.1 * c.speed, asset.duration) };
      } else {
        patch = { in: 0, out: Math.max(0.3, (c.out - c.in) + (d.mode === "left" ? -dt : dt)) };
      }
      commit(q => ({ ...q, main: q.main.map(x => x.id === d.id ? { ...x, ...patch } : x) }), key);
    } else if (d.kind === "subtitle") {
      const s = o as Subtitle, len = s.end - s.start;
      let patch: Partial<Subtitle>;
      if (d.mode === "move") { const r = snap(Math.max(0, s.start + dt)); hit = r.hit; patch = { start: r.t, end: r.t + len }; }
      else if (d.mode === "left") { const r = snap(clamp(s.start + dt, 0, s.end - 0.2)); hit = r.hit; patch = { start: r.t }; }
      else { const r = snap(Math.max(s.start + 0.2, s.end + dt)); hit = r.hit; patch = { end: r.t }; }
      commit(q => ({ ...q, subtitles: q.subtitles.map(x => x.id === d.id ? { ...x, ...patch } : x) }), key);
    } else {
      const it = o as TextItem | Overlay | AudioItem, list = d.kind === "text" ? "texts" : d.kind === "overlay" ? "overlays" : "audio";
      const asset = "asset" in it ? assets.get(it.asset) : undefined, timed = asset && asset.kind !== "image";
      const inPoint = "in" in it ? it.in : 0;
      let patch: Record<string, number>;
      if (d.mode === "move") {
        let s = Math.max(0, it.start + dt);
        const a = snap(s), b = snap(s + it.duration);
        if (a.hit !== null) { s = a.t; hit = a.hit; } else if (b.hit !== null) { s = b.t - it.duration; hit = b.hit; }
        patch = { start: Math.max(0, s) };
      } else if (d.mode === "left") {
        const min = timed ? Math.max(0, it.start - inPoint) : 0;
        const r = snap(clamp(it.start + dt, min, it.start + it.duration - 0.2)); hit = r.hit;
        patch = { start: r.t, duration: it.start + it.duration - r.t, ...(("in" in it) ? { in: inPoint + (r.t - it.start) } : {}) };
      } else {
        const max = timed ? asset!.duration - inPoint : 3600;
        const r = snap(it.start + clamp(it.duration + dt, 0.2, max)); hit = r.hit;
        patch = { duration: clamp(r.t - it.start, 0.2, max) };
      }
      commit(q => ({ ...q, [list]: (q[list] as { id: string }[]).map(x => x.id === d.id ? { ...x, ...patch } : x) }), key);
    }
    setSnap(hit);
  }
  function end() {
    const d = drag.current;
    drag.current = null; setSnap(null);
    if (d?.kind === "main" && d.moved && reorder) {
      commit(q => {
        const clip = q.main.find(c => c.id === d.id)!, rest = q.main.filter(c => c.id !== d.id);
        rest.splice(reorder.index, 0, clip);
        return { ...q, main: rest };
      });
    }
    setReorder(null);
  }

  function scrub(e: PE) {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    player.pause(); player.seek(timeAt(e.clientX));
    const onMove = (ev: PointerEvent) => player.seek(timeAt(ev.clientX));
    const el = e.currentTarget as HTMLElement;
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", () => el.removeEventListener("pointermove", onMove), { once: true });
  }

  function drop(e: React.DragEvent, row: string) {
    const t = timeAt(e.clientX);
    if (!e.dataTransfer.types.includes(ASSET_MIME) && e.dataTransfer.files.length) {
      // Files from the computer: import them and put them on this row, one after another from here.
      e.preventDefault(); e.stopPropagation();
      let at = t, index: number | null = null;
      void importer([...e.dataTransfer.files].map(f => ({ blob: f, name: f.name })), (q, a) => {
        if (row === "overlay" && a.kind !== "audio") { const r = addOverlay(q, a, at); at += 4; return r.project; }
        if (row === "audio" && a.kind !== "image") { const r = addAudio(q, a, at, a.kind === "audio" ? "music" : "sfx"); at += a.duration; return r.project; }
        if (a.kind === "audio") return addAudio(q, a, at, "music").project;
        index ??= indexAt(q, t);
        return insertMain(q, a, index++);
      });
      return;
    }
    const id = e.dataTransfer.getData(ASSET_MIME), asset = assets.get(id);
    if (!asset) return;
    e.preventDefault();
    if (row === "main" && asset.kind !== "audio") commit(q => insertMain(q, asset, indexAt(q, t)));
    else if (row === "overlay" && asset.kind !== "audio") commit(q => { const r = addOverlay(q, asset, t); select({ kind: "overlay", id: r.id }); return r.project; });
    else if (row === "audio" && asset.kind !== "image") commit(q => { const r = addAudio(q, asset, t, asset.kind === "audio" ? "music" : "sfx"); select({ kind: "audio", id: r.id }); return r.project; });
  }

  const ticks = useMemo(() => {
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120].find(s => s * pps >= 64) ?? 300, out: number[] = [];
    for (let t = 0; t <= width / pps; t += step) out.push(t);
    return { step, out };
  }, [pps, width]);

  const item = (kind: Kind, id: string, x: number, w: number, y: number, h: number, cls: string, body: ReactNode, orig: object, style?: React.CSSProperties) =>
    <div key={id} className={"item " + cls + (selection?.id === id ? " selected" : "")} style={{ left: x, width: Math.max(6, w), top: y, height: h, ...style }}
      onPointerDown={e => start(e, kind, id, "move", orig)} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
      onDoubleClick={() => player.seek(x / pps)}>
      <span className="grip l" onPointerDown={e => start(e, kind, id, "left", orig)} />
      {body}
      <span className="grip r" onPointerDown={e => start(e, kind, id, "right", orig)} />
    </div>;

  function fit() {
    const w = scroller.current?.clientWidth ?? 800;
    setPps(clamp((w - 40) / Math.max(1, total), 4, 400));
  }

  return <div className="timeline">
    <div className="tl-bar">
      {toolbar}
      <span className="spacer" />
      <button type="button" className={"ghost" + (magnet ? " on" : "")} aria-pressed={magnet} onClick={() => setMagnet(!magnet)} title="스냅: 다른 클립 경계와 재생 헤드에 붙기">자석</button>
      <button type="button" className="ghost ibtn" onClick={() => setPps(clamp(pps / 1.4, 4, 400))} title="축소 (-)"><Icon name="zoomOut" /></button>
      <input aria-label="타임라인 확대" type="range" min={Math.log(4)} max={Math.log(400)} step={0.01} value={Math.log(pps)} onChange={e => setPps(Math.exp(+e.target.value))} />
      <button type="button" className="ghost ibtn" onClick={() => setPps(clamp(pps * 1.4, 4, 400))} title="확대 (+)"><Icon name="zoomIn" /></button>
      <button type="button" className="ghost" onClick={fit} title="전체 보기">맞춤</button>
    </div>
    <div className="tl-body">
      <div className="tl-labels" style={{ paddingTop: ROW.ruler }}>
        {rows.map(r => <div key={r.key} style={{ height: r.h }}>{r.label}</div>)}
      </div>
      <div className="tl-scroll" ref={scroller} onWheel={e => {
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); setPps(clamp(pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 4, 400)); }
      }}>
        <div className="tl-canvas" style={{ width, height }} onPointerDown={e => { if (e.target === e.currentTarget) { select(null); player.seek(timeAt(e.clientX)); } }}>
          <div className="ruler" style={{ height: ROW.ruler }} onPointerDown={scrub}>
            {ticks.out.map(t => <span key={t} style={{ left: t * pps }}>{fmt(t).replace(/\.0$/, "")}</span>)}
          </div>
          {rows.map(r => <div key={r.key} className={"lane " + r.key} style={{ top: top[r.key], height: r.h }}
            onDragOver={e => { if (e.dataTransfer.types.includes(ASSET_MIME) || (r.key !== "text" && r.key !== "subtitle" && e.dataTransfer.types.includes("Files"))) e.preventDefault(); }}
            onDrop={e => r.key === "text" || r.key === "subtitle" ? undefined : drop(e, r.key)}
            onPointerDown={e => { if (e.target === e.currentTarget) { select(null); player.seek(timeAt(e.clientX)); } }} />)}

          {textL.map(({ item: t, lane }) => item("text", t.id, t.start * pps, t.duration * pps, top.text + GAP / 2 + lane * (ROW.text + GAP), ROW.text, "text",
            <span className="label">T {t.text.replace(/\n/g, " ")}</span>, t))}

          {overL.map(({ item: o, lane }) => {
            const a = assets.get(o.asset);
            return item("overlay", o.id, o.start * pps, o.duration * pps, top.overlay + GAP / 2 + lane * (ROW.overlay + GAP), ROW.overlay, "overlay",
              <>{a?.thumbs[0] && <img src={a.thumbs[0]} alt="" draggable={false} />}<span className="label">{a?.name}</span></>, o);
          })}

          {slots.map((s, i) => {
            const c = s.clip, a = c.asset ? assets.get(c.asset) : undefined, w = (s.end - s.start) * pps;
            const dragging = reorder?.id === c.id;
            const theme = c.card ? THEMES[c.card.theme] : undefined;
            return item("main", c.id, s.start * pps, w, top.main + GAP, ROW.main, "main " + c.kind + (dragging ? " dragging" : ""),
              <>
                {c.kind === "card" ? <div className="card-bg" style={{ background: `linear-gradient(110deg,${theme![0]},${theme![1]} 65%,${theme![2]})` }} />
                  : <Strip asset={a} from={c.in} to={c.out} width={w} />}
                {a?.kind === "video" && !c.muted && <Wave asset={a} from={c.in} length={c.out - c.in} width={w} />}
                <span className="label">{c.kind === "card" ? "▣ " + c.card!.title : a?.name}<small>{clipLength(c).toFixed(1)}초{c.speed !== 1 ? ` · ${c.speed}×` : ""}{c.muted && a?.kind === "video" ? " · 음소거" : ""}</small></span>
                {i < slots.length - 1 && null}
              </>, c, dragging ? { transform: `translateX(${reorder!.dx}px)`, zIndex: 5 } : undefined);
          })}
          {slots.slice(0, -1).map((s, i) => {
            const x = (s.end - s.overlap / 2) * pps, type = s.clip.transition.type;
            return <button key={"tr" + s.clip.id} type="button" className={"tr" + (type === "none" ? " none" : "") + (selection?.id === s.clip.id && selection.focus === "transition" ? " selected" : "")}
              style={{ left: x, top: top.main + GAP + 11 }} title={"전환: " + TRANSITIONS[type]}
              onPointerDown={e => e.stopPropagation()}
              onClick={() => select({ kind: "main", id: slots[i].clip.id, focus: "transition" })}>{type === "none" ? "+" : "⇄"}</button>;
          })}
          {reorder && <div className="insert" style={{ left: (reorder.index < slots.filter(s => s.clip.id !== reorder.id).length
            ? slots.filter(s => s.clip.id !== reorder.id)[reorder.index].start : total) * pps, top: top.main, height: ROW.main + GAP * 2 }} />}

          {audioL.map(({ item: a, lane }) => {
            const asset = assets.get(a.asset), w = a.duration * pps;
            return item("audio", a.id, a.start * pps, w, top.audio + GAP / 2 + lane * (ROW.audio + GAP), ROW.audio, "audio " + a.role,
              <><Wave asset={asset} from={a.in} length={a.duration} width={w} /><span className="label">{a.role === "voice" ? "🎙 " : "♪ "}{asset?.name}</span></>, a);
          })}

          {p.subtitles.map(s => item("subtitle", s.id, s.start * pps, (s.end - s.start) * pps, top.subtitle + GAP, ROW.subtitle, "subtitle",
            <span className="label">{s.text}</span>, s))}

          {snapLine !== null && <div className="snapline" style={{ left: snapLine * pps }} />}
          <Playhead pps={pps} scroller={scroller} />
        </div>
      </div>
    </div>
  </div>;
}
