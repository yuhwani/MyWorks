import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions, Util, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useNotebook, type At, type Point } from "./Notebook";
import { Icon } from "./Icon";

GlobalWorkerOptions.workerSrc = workerUrl;

type View = { z: number; x: number; y: number };
const MAX_ZOOM = 6;
const FLAT: View = { z: 1, x: 0, y: 0 };
// The page is re-rendered at the zoom level, up to this many canvas pixels.
const MAX_PIXELS = 16e6;
// A finger touching the screen this soon after the pen was near it is the writing hand's palm.
const PALM_MS = 600;
type TextRun = { l: number; t: number; r: number; b: number; str: string };
const clockText = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

interface Props {
  url: string;
  courseId: number;
  startNote?: string;
  onNote?: (id: string, index: number) => void;
  previous?: string;
  next?: string;
  busy: string | null;
  error: string | null;
  onBoundary: (direction: -1 | 1) => void;
  /** While recording: stamps new strokes with the audio position. */
  clock?: () => At | null;
  /** In review: a click on a stroke drawn during this session plays the recording from that moment. */
  seek?: { session: number; to: (ms: number) => void };
  page: number;
  onPage: (page: number, total: number) => void;
  label: (page: number) => string;
}

/**
 * One page at a time, fitted to the panel. ← → / PageUp PageDown and the bar turn pages, as do a
 * touch swipe and (in fullscreen) the wheel. With the pointer tool the page zooms: Ctrl+wheel or a
 * trackpad/two-finger pinch around the cursor, double-click, + / − / 0; drag or wheel to pan.
 * Works inside a popup window too (listens on the window that owns the element).
 */
export function PdfViewer({ url, courseId, startNote, onNote, page, onPage, label, previous, next, busy, error, onBoundary, clock, seek }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState<{ url: string; pdf: PDFDocumentProxy } | null>(null);
  const doc = loaded?.url === url ? loaded.pdf : null;
  const swipe = useRef<{ id: number; x: number } | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [view, setViewState] = useState<View>(FLAT);
  const viewRef = useRef(view);
  const [fit, setFit] = useState({ w: 0, h: 0 });
  const [sharpZoom, setSharpZoom] = useState(1);
  const drawn = useRef("");
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; x: number; y: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const lastWheel = useRef(0);
  const [err, setErr] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const total = doc?.numPages ?? 0;
  const documentId = doc?.fingerprints.filter(Boolean).join("-") ?? "";
  // The page's text runs in viewBox units, so a highlight can record the words under it.
  const pageText = useRef<{ key: string; runs: TextRun[] }>({ key: "", runs: [] });
  const quote = (points: Point[], width: number) => {
    if (pageText.current.key !== `${url}#${page}`) return "";
    const found: { run: TextRun; text: string }[] = [];
    for (const run of pageText.current.runs) {
      const pad = Math.min(width * .3, (run.b - run.t) * .3);
      const xs = points.filter(([x, y]) => y >= run.t - pad && y <= run.b + pad && x >= run.l - width / 2 && x <= run.r + width / 2).map(p => p[0]);
      if (!xs.length) continue;
      const span = run.r - run.l || 1, n = run.str.length;
      // The marker's round tip reaches half its width past the first and last point.
      const from = Math.max(0, Math.floor((Math.min(...xs) - width / 2 - run.l) / span * n));
      const to = Math.min(n, Math.ceil((Math.max(...xs) + width / 2 - run.l) / span * n));
      if (to > from) found.push({ run, text: run.str.slice(from, to) });
    }
    found.sort((a, b) => Math.abs(a.run.t - b.run.t) < (a.run.b - a.run.t) / 2 ? a.run.l - b.run.l : a.run.t - b.run.t);
    return found.map(f => f.text).join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
  };
  const ink = useNotebook(courseId, documentId, page, { clock, quote });
  const lastPen = useRef(0);
  const taps = useRef<{ start: number; max: number; moved: boolean; from: Map<number, { x: number; y: number }> } | null>(null);
  const [toast, setToast] = useState("");
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 1800);
    return () => clearTimeout(t);
  }, [toast]);
  const tablet = ink.device === "tablet";
  const notes = ink.notes.filter(n => n.after === page);
  const noteIndex = notes.findIndex(n => n.id === ink.note);
  const atNote = noteIndex >= 0;
  const lastSheet = useRef(false);
  const chooseNote = ink.setNote;
  useEffect(() => {
    if (!ink.ready || !total) return;
    if (lastSheet.current) {
      lastSheet.current = false;
      chooseNote(ink.notes.filter(n => n.after === total).at(-1)?.id ?? "");
    } else if (startNote !== undefined) {
      chooseNote(startNote);
    }
  }, [ink.ready, total, startNote, chooseNote]);
  useEffect(() => {
    if (ink.ready) onNote?.(atNote ? ink.note : "", noteIndex + 1);
  }, [ink.ready, atNote, ink.note, noteIndex, onNote]);

  // Slides only, filling the screen. Uses the browser's fullscreen where allowed; otherwise (or if
  // refused) the viewer still covers the whole window.
  const toggleFull = () => {
    const d = root.current?.ownerDocument;
    if (full) {
      if (d?.fullscreenElement) void d.exitFullscreen().catch(() => undefined);
      setFull(false);
    } else {
      root.current?.focus();
      setFull(true);
      root.current?.requestFullscreen?.().catch(() => undefined);
    }
  };
  useEffect(() => {
    const d = root.current?.ownerDocument;
    if (!d) return;
    const onChange = () => { if (!d.fullscreenElement) setFull(false); else root.current?.focus(); };
    d.addEventListener("fullscreenchange", onChange);
    return () => d.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    // Never revive a destroyed PDF.js proxy on a rapid A -> B -> A switch.
    setLoaded(null);
    setErr(null);
    let alive = true;
    const task = getDocument({ url });
    task.promise.then((d) => {
      if (!alive) return;
      lastSheet.current = page === 0;
      setLoaded({ url, pdf: d });
      // Page zero requests the last slide when stepping back across a file boundary.
      onPage(page === 0 ? d.numPages : Math.min(Math.max(1, page), d.numPages), d.numPages);
    }).catch((e) => alive && setErr(`강의자료를 열 수 없습니다: ${(e as Error).message}`));
    return () => {
      alive = false;
      void task.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  // re-render on panel resize (sidebar / transcript panel toggles, window resize)
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const win = el.ownerDocument.defaultView ?? window;
    const ro = new win.ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!doc || !canvas.current || page < 1 || size.w < 10 || size.h < 10) return;
    let cancelled = false;
    let task: { cancel(): void; promise: Promise<void> } | null = null;
    void doc.getPage(page).then((p) => {
      if (cancelled || !canvas.current) return;
      const textKey = `${url}#${page}`;
      if (pageText.current.key !== textKey) void p.getTextContent().then(content => {
        const vp = p.getViewport({ scale: 1 });
        const runs: TextRun[] = [];
        for (const item of content.items) {
          if (!("str" in item) || !item.str.trim()) continue;
          const m = Util.transform(vp.transform, item.transform);
          const x = m[4], y = m[5], h = Math.hypot(m[2], m[3]);
          runs.push({ l: x / vp.width * 1000, r: (x + item.width) / vp.width * 1000,
            t: (y - h) / vp.height * 1000, b: (y + h * .2) / vp.height * 1000, str: item.str });
        }
        pageText.current = { key: textKey, runs };
      }).catch(() => undefined);
      const base = p.getViewport({ scale: 1 });
      const scale = Math.min(size.w / base.width, (size.h - 4) / base.height);
      const dpr = canvas.current.ownerDocument.defaultView?.devicePixelRatio ?? 1;
      const fitted = base.width * scale * dpr * base.height * scale * dpr;
      // Zoomed in, draw more pixels into the same CSS box so the scaled-up page stays sharp.
      const sharp = Math.max(1, Math.min(sharpZoom, Math.sqrt(MAX_PIXELS / fitted)));
      const vp = p.getViewport({ scale: scale * dpr * sharp });
      const c = canvas.current;
      const cssW = `${base.width * scale}px`, cssH = `${base.height * scale}px`;
      const key = `${url}#${page}`;
      // pdf.js registers the PDF's embedded fonts in THIS window's document. A canvas inside the
      // pop-out window can't see them (Korean text turns into boxes), so render off-screen here
      // and copy the pixels over. Re-rendering the same page (zoom, resize) also goes off-screen,
      // so the page never blanks while the sharper copy is drawn.
      const off = c.ownerDocument === document && drawn.current !== key ? c : document.createElement("canvas");
      off.width = vp.width;
      off.height = vp.height;
      const applySize = () => {
        c.style.width = cssW;
        c.style.height = cssH;
        setFit({ w: base.width * scale, h: base.height * scale });
      };
      // PDF.js schedules display work on the opener's animation frames. Those can
      // stop when the fullscreen recording window covers the opener.
      task = p.render({ canvas: off, viewport: vp, intent: c.ownerDocument === document ? "display" : "print" });
      task.promise.then(() => {
        if (cancelled) return;
        if (off !== c) {
          c.width = vp.width;
          c.height = vp.height;
          c.getContext("2d")?.drawImage(off, 0, 0);
        }
        drawn.current = key;
        applySize();
      }).catch(() => undefined); // cancelled by a newer render
      if (off === c) applySize();
    });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, size, sharpZoom, url]);

  // Zoom and pan. The sheet keeps its fitted layout box and is moved with a transform from its
  // top-left corner, so the ink layer (sized to the sheet) zooms with it and pen input still maps.
  const clamp = (v: View): View => {
    const z = Math.min(MAX_ZOOM, Math.max(1, v.z));
    if (z < 1.01 || !fit.w) return FLAT;
    const axis = (pos: number, stage: number, box: number) => {
      const start = (stage - box) / 2;
      return box * z <= stage ? (stage - box * z) / 2 - start : Math.min(-start, Math.max(stage - box * z - start, pos));
    };
    return { z, x: axis(v.x, size.w, fit.w), y: axis(v.y, size.h, fit.h) };
  };
  const setView = (next: (v: View) => View) => {
    viewRef.current = clamp(next(viewRef.current));
    setViewState(viewRef.current);
  };
  // Scale by k, keeping the page point under (cx, cy) in place (window coordinates).
  const zoomAt = (k: number, cx?: number, cy?: number) => {
    const el = wrap.current;
    if (!el || !fit.w) return;
    const r = el.getBoundingClientRect();
    const left = r.left + (el.clientWidth - fit.w) / 2, top = r.top + (el.clientHeight - fit.h) / 2;
    const px = cx ?? r.left + el.clientWidth / 2, py = cy ?? r.top + el.clientHeight / 2;
    setView(v => {
      const z = Math.min(MAX_ZOOM, Math.max(1, v.z * k));
      return { z, x: px - left - (px - left - v.x) * z / v.z, y: py - top - (py - top - v.y) * z / v.z };
    });
  };
  const pan = (dx: number, dy: number) => setView(v => ({ ...v, x: v.x + dx, y: v.y + dy }));
  useEffect(() => { viewRef.current = FLAT; setViewState(FLAT); }, [url, page, ink.note]);
  useEffect(() => { setView(v => v); }, [size, fit]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setTimeout(() => setSharpZoom(Math.round(view.z * 4) / 4), 180);
    return () => clearTimeout(t);
  }, [view.z]);
  const zoomed = view.z > 1;

  const canPrev = !!total && (atNote || page > 1 || (!!previous && !busy));
  const canNext = !!total && (noteIndex + 1 < notes.length || page < total || (!!next && !busy));
  const go = (target: number, note = "") => {
    chooseNote(note);
    onPage(target, total);
  };
  const turn = (direction: -1 | 1) => {
    if (direction === 1 ? !canNext : !canPrev) return;
    if (direction === 1 && notes[noteIndex + 1]) return go(page, notes[noteIndex + 1].id);
    if (direction === -1 && atNote) return go(page, notes[noteIndex - 1]?.id);
    const target = page + direction;
    if (target < 1 || target > total) onBoundary(direction);
    else go(target, direction < 0 ? ink.notes.filter(n => n.after === target).at(-1)?.id : "");
  };

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const win = el.ownerDocument.defaultView ?? window;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.defaultPrevented) return;
      const typing = t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
      if (!typing && ink.shortcut(e)) { e.preventDefault(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") setFull(false);
      if (!total || typing) return;
      if (e.key === "+" || e.key === "=") { e.preventDefault(); return zoomAt(1.25); }
      if (e.key === "-") { e.preventDefault(); return zoomAt(0.8); }
      if (e.key === "0") { e.preventDefault(); return setView(() => FLAT); }
      if (["ArrowRight", "PageDown", "ArrowDown"].includes(e.key) || (full && e.key === " ")) {
        e.preventDefault();
        turn(1);
      } else if (["ArrowLeft", "PageUp", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        turn(-1);
      }
    };
    win.addEventListener("keydown", onKey, true);
    // React's wheel listener is passive; zoom has to cancel the page's own Ctrl+wheel zoom.
    const onWheel = (e: WheelEvent) => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        return zoomAt(Math.exp(-Math.max(-100, Math.min(100, e.deltaY * unit)) * 0.006), e.clientX, e.clientY);
      }
      if (viewRef.current.z > 1) {
        e.preventDefault();
        return pan(-(e.shiftKey ? e.deltaY : e.deltaX) * unit, -(e.shiftKey ? 0 : e.deltaY) * unit);
      }
      if (!full || ink.drawing || !e.deltaY) return;
      const now = Date.now();
      const elapsed = now - lastWheel.current;
      lastWheel.current = now;
      if (elapsed > 250) turn(e.deltaY > 0 ? 1 : -1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      win.removeEventListener("keydown", onKey, true);
      el.removeEventListener("wheel", onWheel);
    };
  });

  return (
    <div className={`pdf${full ? " full" : ""}`} ref={root} tabIndex={-1}>
      {ink.toolbar}
      <div className={`pdf-stage${tablet ? " tablet" : ""}${ink.drawing ? "" : zoomed ? " zoomed" : " pointing"}`} ref={wrap}
        onPointerDownCapture={e => {
          if (e.pointerType !== "pen") return;
          lastPen.current = Date.now();
          ink.sawPen();
        }}
        onPointerMoveCapture={e => { if (e.pointerType === "pen") lastPen.current = Date.now(); }}
        onPointerDown={e => {
          suppressClick.current = false;
          if (ink.drawing || (tablet && e.pointerType === "pen")) return;
          if (e.pointerType === "touch") {
            if (tablet && Date.now() - lastPen.current < PALM_MS) return;
            touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (touches.current.size === 1) taps.current = { start: Date.now(), max: 1, moved: false, from: new Map() };
            if (taps.current) {
              taps.current.max = Math.max(taps.current.max, touches.current.size);
              taps.current.from.set(e.pointerId, { x: e.clientX, y: e.clientY });
            }
          }
          if (touches.current.size === 2) {
            const [a, b] = [...touches.current.values()];
            pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
            swipe.current = null;
            drag.current = null;
            return;
          }
          // Only a lone finger swipes; lifting one of several is part of a pinch or a tap.
          swipe.current = !zoomed && e.pointerType === "touch" && touches.current.size === 1 ? { id: e.pointerId, x: e.clientX } : null;
          if (zoomed && (e.button === 0 || e.pointerType !== "mouse")) {
            drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture(e.pointerId);
          }
        }}
        onPointerMove={e => {
          if (touches.current.has(e.pointerId)) {
            touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
            const from = taps.current?.from.get(e.pointerId);
            if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 12) taps.current!.moved = true;
          }
          const p = pinch.current;
          if (p && touches.current.size === 2) {
            const [a, b] = [...touches.current.values()];
            const d = Math.hypot(a.x - b.x, a.y - b.y), x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
            pan(x - p.x, y - p.y);
            if (p.d > 0) zoomAt(d / p.d, x, y);
            pinch.current = { d, x, y };
            return;
          }
          const g = drag.current;
          if (g?.id !== e.pointerId) return;
          pan(e.clientX - g.x, e.clientY - g.y);
          if (Math.abs(e.clientX - g.x) + Math.abs(e.clientY - g.y) > 0) suppressClick.current = true;
          drag.current = { ...g, x: e.clientX, y: e.clientY };
        }}
        onPointerUp={e => {
          const wasTouch = touches.current.delete(e.pointerId);
          if (touches.current.size < 2) pinch.current = null;
          // Tablet: a quick two-finger tap undoes, three fingers redo.
          const tap = taps.current;
          if (wasTouch && !touches.current.size && tap) {
            taps.current = null;
            if (tablet && !tap.moved && tap.max >= 2 && Date.now() - tap.start < 350) {
              suppressClick.current = true;
              if (tap.max === 2) ink.undo(); else ink.redo();
              return;
            }
          }
          if (drag.current?.id === e.pointerId) drag.current = null;
          if (swipe.current?.id !== e.pointerId) return;
          const dx = e.clientX - swipe.current.x;
          swipe.current = null;
          if (Math.abs(dx) < 40) return;
          suppressClick.current = true;
          turn(dx < 0 ? 1 : -1);
        }}
        onPointerCancel={e => {
          touches.current.delete(e.pointerId);
          taps.current = null;
          pinch.current = null;
          drag.current = null;
          swipe.current = null;
        }}
        onDoubleClick={e => {
          if (ink.drawing || !doc) return;
          if (zoomed) setView(() => FLAT);
          else zoomAt(2.5, e.clientX, e.clientY);
        }}
        onClickCapture={e => {
          if (suppressClick.current && e.detail) e.stopPropagation();
          suppressClick.current = false;
        }}
        onClick={e => {
          if (!seek || ink.drawing || (tablet && (e.nativeEvent as PointerEvent).pointerType === "pen")) return;
          const at = ink.pick(e.clientX, e.clientY);
          if (at?.session !== seek.session) return;
          seek.to(at.ms);
          setToast(`${clockText(at.ms)} 녹음부터 재생`);
        }}>
        <div className="pdf-sheet" ref={sheet} hidden={!!err || !doc}
          style={zoomed ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` } : undefined}>
          <canvas ref={canvas} />
          {atNote && <div className="inserted-sheet" />}
          {ink.overlay}
        </div>
        {err && <div className="error-text">{err}</div>}
      </div>
      {toast && <div className="pdf-toast" role="status">{toast}</div>}
      {full && (busy || error) && <div className="pdf-status" role="status">{busy || error}</div>}
      <div className="pdf-bar">
        <button className="btn tiny" disabled={!canPrev} onClick={() => turn(-1)}><Icon name="chevronLeft" size={14} /> {!atNote && page === 1 && previous ? "이전 자료" : "이전"}</button>
        <span className="pdf-page">
          <input type="number" min={1} max={total || 1} value={total ? page : ""} disabled={!total} onKeyDown={e => { if (e.key === "Enter") root.current?.focus(); }}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isInteger(n) && n >= 1 && n <= total) go(n);
            }} />
          / {total || "…"}
        </span>
        <span className="slide-chip">{atNote ? `${page}쪽 뒤 · 노트 ${noteIndex + 1}` : page ? label(page) : "…"}</span>
        {ink.notes.length > 0 && <select className="ink-jump" value={atNote ? ink.note : ""} aria-label="추가 노트 이동"
          onChange={e => {
            const n = ink.notes.find(n => n.id === e.target.value);
            go(n?.after ?? page, n?.id);
          }}>
          <option value="">원본 보기</option>
          {ink.notes.map((n,i) => <option key={n.id} value={n.id}>{n.after}쪽 뒤 · 노트 {i + 1}</option>)}
        </select>}
        <button className="btn tiny" disabled={!canNext} onClick={() => turn(1)}>{page === total && noteIndex + 1 === notes.length && next ? "다음 자료" : "다음"} <Icon name="chevronRight" size={14} /></button>
        <span className="pdf-zoom">
          <button className="btn tiny" disabled={!doc || !zoomed} onClick={() => zoomAt(0.8)} title="축소 (−)" aria-label="축소"><Icon name="zoomOut" size={14} /></button>
          <button className="btn tiny pdf-zoom-level" disabled={!doc || !zoomed} onClick={() => setView(() => FLAT)} title="화면에 맞추기 (0, 더블클릭)">{Math.round(view.z * 100)}%</button>
          <button className="btn tiny" disabled={!doc || view.z >= MAX_ZOOM} onClick={() => zoomAt(1.25)} title="확대 (+, Ctrl+휠, 두 손가락)" aria-label="확대"><Icon name="zoomIn" size={14} /></button>
        </span>
        <button className="btn tiny pdf-full-btn" onClick={toggleFull} title={full ? "전체화면 끝내기 (Esc)" : "강의자료만 크게 보기"}>
          <Icon name={full ? "shrink" : "expand"} size={14} /> {full ? "전체화면 끝" : "전체화면"}
        </button>
      </div>
    </div>
  );
}
