import { memo, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type RefObject } from "react";
import { api, currentAccountId } from "../api/client";
import { Icon, type IconName } from "./Icon";

export type Point = [number, number];
/** When a stroke was drawn: the recording session and its audio position. */
export type At = { session: number; ms: number };
/** A pen line, or with `text` a typed box anchored at points[0] whose `width` is the font size. */
export type Stroke = { color: string; width: number; highlight: boolean; points: Point[]; at?: At; quote?: string; text?: string };
export type Sheet = { id: string; after: number };
export type NotebookState = { revision: number; notes: Sheet[]; lines: Record<string, Stroke[]> };
type Tool = "pointer" | "pencil" | "marker" | "eraser" | "lasso" | "text";
/** Laptop: mouse and keyboard, a pointer tool to pan. Tablet: the pen writes, fingers pan and zoom. */
export type Device = "laptop" | "tablet";
type EraseMode = "stroke" | "partial";
const colors = ["#262538", "#285be1", "#db374c", "#139474", "#ffce24", "#a173f2"];
const tools: Record<Tool, { icon: IconName; label: string; key: string }> = {
  pointer: { icon: "cursor", label: "포인터 · 끌어서 이동, Ctrl+휠·더블클릭으로 확대", key: "v" },
  pencil: { icon: "pencil", label: "연필", key: "p" },
  marker: { icon: "highlighter", label: "형광펜", key: "h" },
  eraser: { icon: "eraser", label: "지우개 · 펜의 사이드 버튼을 누른 채 써도 지워짐", key: "e" },
  lasso: { icon: "lasso", label: "올가미 · 둘러싸서 고른 필기를 옮기거나 지우기", key: "l" },
  text: { icon: "text", label: "텍스트 상자 · 누른 곳에 입력", key: "t" },
};
const deviceTools: Record<Device, Tool[]> = {
  laptop: ["pointer", "pencil", "marker", "eraser", "lasso", "text"],
  tablet: ["pencil", "marker", "eraser", "lasso"],
};
const STRAIGHT_KEY = "ink.straighten";
const DEVICE_KEY = "ink.device";
const ERASE_KEY = "ink.erase";

function initialDevice(): Device {
  const saved = localStorage.getItem(DEVICE_KEY);
  if (saved === "laptop" || saved === "tablet") return saved;
  return matchMedia("(pointer: coarse)").matches ? "tablet" : "laptop";
}

// Keep one ordered save queue per open document, including while the user changes files.
const pending = new Map<string, Promise<void>>();
const blank: Stroke[] = [];

export interface NotebookOptions {
  /** While recording: the audio position to stamp on new strokes. */
  clock?: () => At | null;
  /** The slide text under a highlighter stroke on the current page. */
  quote?: (points: Point[], width: number) => string;
}

export function useNotebook(course: number, doc: string, page: number, opts: NotebookOptions = {}) {
  const key = currentAccountId() + ":" + course + ":" + doc;
  const [book, setBook] = useState<NotebookState | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [device, setDeviceState] = useState<Device>(initialDevice);
  const [tool, setToolState] = useState<Tool>(() => initialDevice() === "tablet" ? "pencil" : "pointer");
  const [straight, setStraight] = useState(() => localStorage.getItem(STRAIGHT_KEY) !== "0");
  const [eraseMode, setEraseMode] = useState<EraseMode>(() => localStorage.getItem(ERASE_KEY) === "partial" ? "partial" : "stroke");
  const [note, setNote] = useState("");
  const [pen, setPen] = useState({ color: colors[0], width: 3 });
  const [marker, setMarker] = useState({ color: colors[4], width: 24 });
  const [eraser, setEraser] = useState({ color: "#ffffff", width: 24 });
  const [typing, setTyping] = useState({ color: colors[0], width: 28 });
  const style = tool === "marker" ? marker : tool === "eraser" ? eraser : tool === "text" ? typing : pen;
  const configure = tool === "marker" ? setMarker : tool === "eraser" ? setEraser : tool === "text" ? setTyping : setPen;
  const sheet = note || String(page);
  // Each step remembers its sheet: a gesture that lands just after a page turn must not
  // write one page's strokes onto another.
  const [undo, setUndo] = useState<{ sheet: string; lines: Stroke[] }[]>([]);
  const [redo, setRedo] = useState<{ sheet: string; lines: Stroke[] }[]>([]);
  const [selected, select] = useState<number[]>([]);
  const layer = useRef<SVGSVGElement>(null);
  const current = useRef<{ key: string; data: NotebookState; saved: NotebookState; saving: boolean } | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setBook(null);
    setNote("");
    setError("");
    setStatus("");
    current.current = null;
    if (!doc) return;
    void (async () => {
      await pending.get(key);
      const data = await api.notebook(course, doc);
      if (!active) return;
      current.current = { key, data, saved: data, saving: false };
      setBook(data);
    })().catch(e => { if (active) setError((e as Error).message); });
    return () => { active = false; };
  }, [course, doc, key, attempt]);

  useEffect(() => { setUndo([]); setRedo([]); select([]); }, [key, sheet]);

  function setTool(t: Tool) {
    setToolState(t);
    if (t !== "lasso") select([]);
  }
  function setDevice(d: Device, remember = true) {
    if (remember) localStorage.setItem(DEVICE_KEY, d);
    setDeviceState(d);
    if (!deviceTools[d].includes(tool)) setTool(d === "tablet" ? "pencil" : "pointer");
  }
  /** The first pen touch on a device never set by hand switches it to tablet behaviour. */
  function sawPen() {
    if (device === "laptop" && !localStorage.getItem(DEVICE_KEY)) setDevice("tablet", false);
  }

  function save(data: NotebookState) {
    const item = current.current;
    if (!item || item.key !== key) return;
    item.data = { ...data, revision: item.data.revision };
    setBook(data);
    if (item.saving) return;
    item.saving = true;
    setStatus("저장 중…");
    setError("");
    const flush = async () => {
      try {
        while (true) {
          const snapshot = item.data;
          // Pages are immutable while a request is in flight. Send only changed sheets.
          const changed = Object.fromEntries(Object.entries(snapshot.lines).filter(([id, strokes]) =>
            strokes !== item.saved.lines[id]));
          const { revision } = await api.saveNotebook(course, doc, { ...snapshot, lines: changed });
          item.saved = snapshot;
          item.data = { ...item.data, revision };
          if (snapshot.lines === item.data.lines && snapshot.notes === item.data.notes) break;
        }
        if (current.current === item) setStatus("저장됨");
      } catch (e) {
        if (current.current === item) {
          setError((e as Error).message);
          setStatus("저장 실패");
        }
      } finally {
        item.saving = false;
        pending.delete(key);
      }
    };
    pending.set(key, flush());
  }

  useEffect(() => {
    if (status !== "저장 중…" && status !== "저장 실패") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [status]);

  const lines = book?.lines[sheet] ?? blank;
  function change(next: Stroke[], how: "draw" | "undo" | "redo" = "draw") {
    if (!book || next === lines) return;
    setUndo(how === "undo" ? undo.slice(0, -1) : [...undo.slice(-29), { sheet, lines }]);
    setRedo(how === "undo" ? [...redo, { sheet, lines }] : how === "redo" ? redo.slice(0, -1) : []);
    if (how !== "draw") select([]);
    save({ ...book, lines: { ...book.lines, [sheet]: next } });
  }
  const canUndo = undo.at(-1)?.sheet === sheet, canRedo = redo.at(-1)?.sheet === sheet;
  const stepBack = () => { if (canUndo) change(undo[undo.length - 1].lines, "undo"); };
  const stepForward = () => { if (canRedo) change(redo[redo.length - 1].lines, "redo"); };
  function removeSelected() {
    if (!selected.length) return;
    const gone = new Set(selected);
    select([]);
    change(lines.filter((_, i) => !gone.has(i)));
  }

  function insert() {
    if (!book || page < 1) return;
    const id = "n" + Array.from(crypto.getRandomValues(new Uint32Array(3))).join("-");
    const notes = [...book.notes];
    const at = note ? notes.findIndex(n => n.id === note) + 1 : notes.filter(n => n.after < page).length;
    notes.splice(at, 0, { id, after: page });
    save({ ...book, notes });
    setNote(id);
    if (tool === "pointer") setTool("pencil");
  }

  /** Keyboard shortcuts, from the viewer's key handler. True when the key was used. */
  function shortcut(e: KeyboardEvent): boolean {
    if (!book) return false;
    const k = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (e.altKey) return false;
      if (k === "z" && !e.shiftKey) { stepBack(); return true; }
      if ((k === "z" && e.shiftKey) || k === "y") { stepForward(); return true; }
      return false;
    }
    if (e.altKey) return false;
    if ((k === "delete" || k === "backspace") && selected.length) { removeSelected(); return true; }
    if (k === "escape" && selected.length) { select([]); return true; }
    const t = device === "laptop" && !e.shiftKey ? deviceTools.laptop.find(t => tools[t].key === k) : undefined;
    if (t) { setTool(t); return true; }
    return false;
  }

  /** The time stamp of the stroke under a click (window coordinates), if any. */
  function pick(clientX: number, clientY: number): At | null {
    const box = layer.current?.getBoundingClientRect();
    if (!box?.width) return null;
    const at: Point = [(clientX - box.left) / box.width * 1000, (clientY - box.top) / box.height * 1000];
    for (let i = lines.length - 1; i >= 0; i--)
      if (lines[i].at && hit(lines[i], at, 6, box)) return lines[i].at!;
    return null;
  }

  const shown = deviceTools[device];
  const active = book ? tool : device === "tablet" ? "pencil" : "pointer";
  const drawingTool = active !== "pointer";
  const short = (t: Tool) => device === "laptop" ? ` (${tools[t].key.toUpperCase()})` : "";
  const toolbar = <div className={`ink-bar${device === "tablet" ? " tablet" : ""}`} role="toolbar" aria-label="필기 도구">
    {shown.map(t => <button key={t} type="button" className="ink-tool"
      aria-pressed={tool === t} disabled={!book && t !== "pointer"} onClick={() => setTool(t)}
      title={tools[t].label + short(t)} aria-label={tools[t].label}><Icon name={tools[t].icon} size={device === "tablet" ? 22 : 18} /></button>)}
    {book && (tool === "pencil" || tool === "marker" || tool === "text") && <>
      {colors.map(color => <button key={color} className="ink-swatch" aria-label={color} title={color}
        aria-pressed={style.color === color} style={{ backgroundColor: color }} onClick={() => configure({ ...style, color })} />)}
      <input type="color" aria-label="사용자 색상" value={style.color} onChange={e => configure({ ...style, color: e.target.value })} />
    </>}
    {book && (tool === "pencil" || tool === "marker" || tool === "eraser" || tool === "text") &&
      <label>{tool === "text" ? "크기" : "굵기"} <input type="range" aria-label={tool === "text" ? "글자 크기" : "굵기"}
        min={tool === "text" ? 12 : 1} max={tool === "pencil" ? 16 : tool === "text" ? 80 : 60}
        value={style.width} onChange={e => configure({ ...style, width: Number(e.target.value) })} />{style.width}</label>}
    {book && tool === "marker" && <button type="button" className="ink-tool" aria-pressed={straight}
      title="직선 보정: 곧게 그은 형광펜을 반듯한 직선으로, 거의 수평이면 수평으로 맞춤"
      aria-label="직선 보정" onClick={() => {
        localStorage.setItem(STRAIGHT_KEY, straight ? "0" : "1");
        setStraight(!straight);
      }}><Icon name="ruler" size={18} /></button>}
    {book && tool === "eraser" && <span className="ink-seg" role="group" aria-label="지우개 방식">
      {(["stroke", "partial"] as EraseMode[]).map(m => <button key={m} type="button" className="ink-tool" aria-pressed={eraseMode === m}
        title={m === "stroke" ? "닿은 획을 통째로 지움" : "닿은 부분만 지움"} onClick={() => {
          localStorage.setItem(ERASE_KEY, m);
          setEraseMode(m);
        }}>{m === "stroke" ? "획" : "부분"}</button>)}
    </span>}
    {book && tool === "lasso" && <button type="button" className="ink-tool" disabled={!selected.length}
      title={"고른 필기 지우기" + (device === "laptop" ? " (Delete)" : "")} aria-label="고른 필기 지우기" onClick={removeSelected}>
      <Icon name="trash" size={18} />{selected.length > 0 && <small>{selected.length}</small>}</button>}
    <span className="ink-sep" />
    <button className="ink-tool" disabled={!canUndo} title={"실행 취소" + (device === "laptop" ? " (Ctrl+Z)" : " · 두 손가락 탭")} aria-label="실행 취소" onClick={stepBack}><Icon name="undo" size={18} /></button>
    <button className="ink-tool" disabled={!canRedo} title={"다시 실행" + (device === "laptop" ? " (Ctrl+Y)" : " · 세 손가락 탭")} aria-label="다시 실행" onClick={stepForward}><Icon name="redo" size={18} /></button>
    <button className="ink-tool" disabled={!book || page < 1} title="이 쪽 뒤에 빈 노트 추가" aria-label="노트 추가" onClick={insert}><Icon name="notePlus" size={18} /></button>
    <button className="ink-tool" disabled={!lines.length} title="이 쪽 필기 모두 지우기" aria-label="이 쪽 필기 모두 지우기"
      onClick={e => {
        // Ask in the window that holds the button: the recording window may cover the opener.
        const win = e.currentTarget.ownerDocument.defaultView ?? window;
        if (win.confirm("이 쪽의 필기를 모두 지울까요? 실행 취소로 되돌릴 수 있습니다.")) change([]);
      }}><Icon name="trash" size={18} /></button>
    <button className="ink-tool" title={device === "tablet"
        ? "태블릿 모드: 펜으로 쓰고 손가락으로 넘기기·확대. 누르면 노트북 모드로"
        : "노트북 모드: 마우스·키보드. 누르면 태블릿 모드(펜 전용 필기)로"}
      aria-label={device === "tablet" ? "태블릿 모드" : "노트북 모드"}
      onClick={() => setDevice(device === "tablet" ? "laptop" : "tablet")}><Icon name={device} size={18} /></button>
    {error ? <button className="ink-tool error-text" title={error} onClick={() => book ? save(book) : retry(n => n + 1)}>
      {error} · 재시도</button> : <small className="muted" role="status">{status}</small>}
  </div>;
  return { toolbar, note, setNote, notes: book?.notes ?? [], ready: !!book, device, sawPen, shortcut, pick,
    undo: stepBack, redo: stepForward,
    // On a tablet the pen always writes, so only fingers navigate; on a laptop, any tool but the pointer draws.
    drawing: device === "laptop" && drawingTool && !!book,
    overlay: <StrokeLayer key={key + sheet} layer={layer} lines={lines} tool={active} device={device}
      ready={!!book} style={style} eraser={eraser} eraseMode={eraseMode} straight={straight}
      clock={opts.clock} quote={note ? undefined : opts.quote} selected={selected} onSelect={select} onChange={change} />, status };
}

// ---------------------------------------------------------------------------------- geometry
// Points live in a 0–1000 square stretched over the sheet; `size` is the sheet's size on screen.
type Size = { width: number; height: number };
type Box = [number, number, number, number];
const unit = (n: number) => Math.round(Math.max(0, Math.min(1000, n)) * 10) / 10;

/** Approximate box of a text note: Hangul and other wide glyphs take a full em, Latin about half. */
function textBox(line: Stroke, size: Size): Box {
  const [x, y] = line.points[0];
  const rows = (line.text ?? "").split("\n");
  const ems = Math.max(1, ...rows.map(r => [...r].reduce((n, c) => n + (c.charCodeAt(0) > 0x1100 ? 1 : .58), 0)));
  const font = line.width / 1000 * size.height;
  return [x, y, x + ems * font / (size.width || 1) * 1000, y + rows.length * line.width * 1.3];
}

function hit(line: Stroke, [x, y]: Point, radius: number, size: Size) {
  if (line.text !== undefined) {
    const [a, b, c, d] = textBox(line, size);
    return x >= a - radius && x <= c + radius && y >= b - radius && y <= d + radius;
  }
  const limit = (radius + line.width / 2) ** 2;
  return line.points.some(([a, b], i) => {
    const [c, d] = line.points[i + 1] ?? [a, b];
    const dx = c - a, dy = d - b;
    const t = Math.max(0, Math.min(1, ((x - a) * dx + (y - b) * dy) / (dx * dx + dy * dy || 1)));
    return (x - a - t * dx) ** 2 + (y - b - t * dy) ** 2 <= limit;
  });
}

/** Add points so no gap is wider than `step`, so a straightened two-point line can be cut too. */
function densify(points: Point[], step: number): Point[] {
  const out: Point[] = [];
  points.forEach((p, i) => {
    const q = points[i - 1];
    if (q) {
      const n = Math.floor(Math.hypot(p[0] - q[0], p[1] - q[1]) / step);
      for (let k = 1; k < n; k++) out.push([unit(q[0] + (p[0] - q[0]) * k / n), unit(q[1] + (p[1] - q[1]) * k / n)]);
    }
    out.push(p);
  });
  return out;
}

/** Partial eraser: the pieces of a line left outside the eraser circle. Text notes go whole. */
function cut(line: Stroke, at: Point, radius: number): Stroke[] {
  if (line.text !== undefined) return [];
  const reach = radius + line.width / 4;
  const pieces: Point[][] = [[]];
  for (const p of densify(line.points, Math.max(.5, reach / 2))) {
    if (Math.hypot(p[0] - at[0], p[1] - at[1]) <= reach) { if (pieces[pieces.length - 1].length) pieces.push([]); }
    else pieces[pieces.length - 1].push(p);
  }
  return pieces.filter(p => p.length > 1).map(points => ({ ...line, points, quote: undefined }));
}

function inside([x, y]: Point, poly: Point[]) {
  let yes = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) yes = !yes;
  }
  return yes;
}

/** A lasso takes a text note by its middle, and a line when most of it is inside. */
function caught(line: Stroke, poly: Point[], size: Size) {
  if (line.text !== undefined) {
    const [a, b, c, d] = textBox(line, size);
    return inside([(a + c) / 2, (b + d) / 2], poly);
  }
  return line.points.filter(p => inside(p, poly)).length >= line.points.length * .6;
}

function bounds(list: Stroke[], size: Size): Box | null {
  if (!list.length) return null;
  const box: Box = [1000, 1000, 0, 0];
  for (const line of list) {
    const parts: Box[] = line.text !== undefined ? [textBox(line, size)]
      : line.points.map(([x, y]) => [x - line.width / 2, y - line.width / 2, x + line.width / 2, y + line.width / 2]);
    for (const [a, b, c, d] of parts) {
      box[0] = Math.min(box[0], a); box[1] = Math.min(box[1], b);
      box[2] = Math.max(box[2], c); box[3] = Math.max(box[3], d);
    }
  }
  return box;
}

function shift(lines: Stroke[], picked: number[], [dx, dy]: Point): Stroke[] {
  const set = new Set(picked);
  return lines.map((line, i) => set.has(i)
    ? { ...line, points: line.points.map(([x, y]) => [unit(x + dx), unit(y + dy)] as Point) } : line);
}

/**
 * A highlighter swipe along a line of text is meant to be straight. If the stroke stays close to
 * its chord, replace it with that chord; if the chord is within a few degrees of horizontal (or
 * vertical), level it. Curved strokes (circling, underlining a word twice) are left as drawn.
 * Points are in the 0–1000 viewBox; w and h are the sheet's on-screen size, so angles are real ones.
 */
export function straighten(points: Point[], w: number, h: number): Point[] {
  if (points.length < 3 || !w || !h) return points;
  const px = points.map(([x, y]) => [x * w / 1000, y * h / 1000]);
  const [ax, ay] = px[0], [bx, by] = px[px.length - 1];
  const dx = bx - ax, dy = by - ay, chord = Math.hypot(dx, dy);
  if (chord < 16) return points;
  let travel = 0, wobble = 0;
  px.forEach(([x, y], i) => {
    if (i) travel += Math.hypot(x - px[i - 1][0], y - px[i - 1][1]);
    wobble = Math.max(wobble, Math.abs((x - ax) * dy - (y - ay) * dx) / chord);
  });
  if (travel > chord * 1.35 || wobble > Math.max(10, chord * .12)) return points;
  const angle = Math.abs(Math.atan2(dy, dx) * 180 / Math.PI);
  const tilt = Math.min(angle, 180 - angle);
  const mean = (k: 0 | 1) => points.reduce((sum, p) => sum + p[k], 0) / points.length;
  const first = points[0], last = points[points.length - 1];
  if (tilt <= 15) { const y = unit(mean(1)); return [[first[0], y], [last[0], y]]; }
  if (tilt >= 80) { const x = unit(mean(0)); return [[x, first[1]], [x, last[1]]]; }
  return [first, last];
}

// ------------------------------------------------------------------------------------ layer

// One gesture can switch between writing and erasing as the pen's side button is pressed and
// released; `base` / `remaining` carry the page so far, and the whole gesture is one undo step.
type Draft =
  | { kind: "ink"; pointer: number; base: Stroke[]; line: Stroke }
  | { kind: "erase"; pointer: number; remaining: Stroke[]; partial: boolean; radius: number; resume?: "pencil" | "marker" }
  | { kind: "lasso"; pointer: number; points: Point[] }
  | { kind: "move"; pointer: number; from: Point; by: Point };
type Editing = { index: number | null; at: Point; value: string };
type Pen = { color: string; width: number };
/** S Pen / Wacom side (barrel) button, or the eraser end of a pen. */
const penButton = (e: { pointerType: string; button: number; buttons: number }) =>
  e.pointerType === "pen" && (e.button === 2 || e.button === 5 || (e.buttons & 34) > 0);

function StrokeLayer({ layer, lines, tool, device, ready, style, eraser, eraseMode, straight, clock, quote, selected, onSelect, onChange }: {
  layer: RefObject<SVGSVGElement | null>; lines: Stroke[]; tool: Tool; device: Device; ready: boolean;
  style: Pen; eraser: Pen; eraseMode: EraseMode; straight: boolean;
  clock?: () => At | null; quote?: (points: Point[], width: number) => string;
  selected: number[]; onSelect: (list: number[]) => void; onChange: (list: Stroke[]) => void;
}) {
  const draft = useRef<Draft | null>(null);
  const [preview, show] = useState<Stroke[] | null>(null);
  const [loop, setLoop] = useState<Point[] | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [editing, edit] = useState<Editing | null>(null);
  const [ring, setRing] = useState<{ at: Point; r: number } | null>(null);
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const win = el.ownerDocument.defaultView ?? window;
    const ro = new win.ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [layer]);

  const stamp = () => { const at = clock?.(); return at ? { at } : {}; };
  // Highlights that were cut or moved read the slide text under their new place.
  const requote = (list: Stroke[]) => !quote ? list : list.map(l =>
    l.highlight && !lines.includes(l) ? { ...l, quote: quote(l.points, l.width) || undefined } : l);
  function point(e: { clientX: number; clientY: number }, box: DOMRect): Point {
    return [unit((e.clientX - box.left) / box.width * 1000), unit((e.clientY - box.top) / box.height * 1000)];
  }

  function commit(v = editing) {
    if (!v) return;
    edit(null);
    const value = v.value.replace(/\s+$/, "");
    if (v.index === null) {
      if (value) onChange([...lines, { color: style.color, width: style.width, highlight: false, points: [v.at], text: value, ...stamp() }]);
    } else if (!value) onChange(lines.filter((_, i) => i !== v.index));
    else if (value !== lines[v.index]?.text) onChange(lines.map((l, i) => i === v.index ? { ...l, text: value } : l));
  }

  const newLine = (mode: Tool): Stroke =>
    ({ color: style.color, width: style.width, highlight: mode === "marker", points: [], ...stamp() });
  const finished = (line: Stroke, box: DOMRect) => line.highlight && straight
    ? { ...line, points: straighten(line.points, box.width, box.height) } : line;
  const inked = (d: Extract<Draft, { kind: "ink" }>, box: DOMRect) =>
    d.line.points.length ? [...d.base, finished(d.line, box)] : d.base;

  function extend(e: PointerEvent<SVGSVGElement>) {
    let d = draft.current;
    if (!d || d.pointer !== e.pointerId) return;
    const box = e.currentTarget.getBoundingClientRect();
    const at = point(e, box);
    // Like GoodNotes: hold the side button to erase, let go to keep writing, without lifting the pen.
    if (e.pointerType === "pen") {
      const held = (e.buttons & 34) > 0;
      if (held && d.kind === "ink") {
        d = draft.current = { kind: "erase", pointer: e.pointerId, remaining: inked(d, box), partial: eraseMode === "partial",
          radius: eraser.width / 2, resume: d.line.highlight ? "marker" : "pencil" };
      } else if (!held && d.kind === "erase" && d.resume) {
        setRing(null);
        d = draft.current = { kind: "ink", pointer: e.pointerId, base: d.remaining, line: newLine(d.resume) };
      }
    }
    if (d.kind === "erase") {
      setRing({ at, r: d.radius });
      const next = d.partial ? d.remaining.flatMap(l => hit(l, at, d.radius, box) ? cut(l, at, d.radius) : [l])
        : d.remaining.filter(l => !hit(l, at, d.radius, box));
      if (next.length !== d.remaining.length || next.some((l, i) => l !== d.remaining[i])) {
        d.remaining = next;
        show(next);
      }
    } else if (d.kind === "ink") {
      // A pen reports many more positions than frames; take them all for a smooth line.
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
      for (const ev of events.length ? events : [e]) {
        const p = point(ev, box);
        const last = d.line.points.at(-1);
        if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) >= .35) d.line.points.push(p);
      }
      show([...d.base, d.line]);
    } else if (d.kind === "lasso") {
      const last = d.points[d.points.length - 1];
      if (Math.hypot(last[0] - at[0], last[1] - at[1]) < 2) return;
      d.points.push(at);
      setLoop([...d.points]);
    } else {
      d.by = [at[0] - d.from[0], at[1] - d.from[1]];
      show(shift(lines, selected, d.by));
    }
  }

  function finish(e: PointerEvent<SVGSVGElement>) {
    const d = draft.current;
    if (!d || d.pointer !== e.pointerId) return;
    draft.current = null;
    show(null);
    setRing(null);
    const box = e.currentTarget.getBoundingClientRect();
    if (d.kind === "ink" || d.kind === "erase") {
      // New and cut highlights read the slide text under them.
      const next = d.kind === "ink" ? inked(d, box) : d.remaining;
      if (next.length !== lines.length || next.some((l, i) => l !== lines[i])) onChange(requote(next));
    } else if (d.kind === "lasso") {
      setLoop(null);
      if (d.points.length > 2) onSelect(lines.flatMap((l, i) => caught(l, d.points, box) ? [i] : []));
    } else if (d.by[0] || d.by[1]) onChange(requote(shift(lines, selected, d.by)));
  }

  const all = preview ?? lines;
  const picked = new Set(selected);
  const selBox = loop ? null : bounds(selected.map(i => all[i]).filter(Boolean), size);
  const editable = ready && (device === "tablet" || tool !== "pointer");
  const fontPx = (width: number) => width / 1000 * size.height;
  return <>
    <svg ref={layer} className={`ink-layer${editable ? " editing" : ""}${tool === "text" ? " typing" : ""}`} viewBox="0 0 1000 1000"
      preserveAspectRatio="none" aria-label="필기 영역"
      onContextMenu={e => { if (editable) e.preventDefault(); }}
      onPointerDown={e => {
        if (!ready || draft.current) return;
        // On a tablet a finger never writes: it falls through to the viewer to pan, zoom and turn.
        if (device === "tablet" && e.pointerType === "touch") return;
        const erase = penButton(e) || (e.pointerType === "mouse" && e.button === 2);
        if ((tool === "pointer" && !erase) || (!erase && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();
        const box = e.currentTarget.getBoundingClientRect();
        const at = point(e, box);
        const mode: Tool = erase ? "eraser" : tool;
        if (mode === "text") {
          commit();
          let index = lines.length - 1;
          while (index >= 0 && !(lines[index].text !== undefined && hit(lines[index], at, 0, box))) index--;
          edit(index >= 0 ? { index, at: lines[index].points[0], value: lines[index].text! } : { index: null, at, value: "" });
          return;
        }
        e.currentTarget.setPointerCapture(e.pointerId);
        if (mode === "eraser") {
          draft.current = { kind: "erase", pointer: e.pointerId, remaining: lines, partial: eraseMode === "partial", radius: eraser.width / 2,
            // Started with the pen's button: letting it go returns to the pen or highlighter in hand.
            resume: penButton(e) && (tool === "pencil" || tool === "marker") ? tool : undefined };
        } else if (mode === "lasso") {
          const b = bounds(selected.map(i => lines[i]).filter(Boolean), box);
          if (b && at[0] >= b[0] && at[0] <= b[2] && at[1] >= b[1] && at[1] <= b[3]) {
            draft.current = { kind: "move", pointer: e.pointerId, from: at, by: [0, 0] };
          } else {
            onSelect([]);
            draft.current = { kind: "lasso", pointer: e.pointerId, points: [at] };
            setLoop([at]);
          }
          return;
        } else {
          draft.current = { kind: "ink", pointer: e.pointerId, base: lines, line: newLine(mode) };
        }
        extend(e);
      }}
      onPointerMove={extend} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      {all.map((line, index) => line.text === undefined
        ? <InkLine key={index} line={line} count={line.points.length} /> : null)}
      {loop && <polyline className="ink-loop" points={loop.join(" ")} />}
      {ring && <ellipse className="ink-ring" cx={ring.at[0]} cy={ring.at[1]} rx={ring.r} ry={ring.r} />}
      {selBox && <rect className="ink-selection" x={selBox[0]} y={selBox[1]} width={selBox[2] - selBox[0]} height={selBox[3] - selBox[1]} />}
    </svg>
    <div className="ink-text-layer">
      {all.map((line, i) => line.text !== undefined && editing?.index !== i
        ? <div key={i} className={`ink-text${picked.has(i) ? " selected" : ""}`} style={{
          left: `${line.points[0][0] / 10}%`, top: `${line.points[0][1] / 10}%`, color: line.color, fontSize: fontPx(line.width) }}>{line.text}</div>
        : null)}
      {editing && <textarea className="ink-text-edit" autoFocus value={editing.value} aria-label="텍스트 상자"
        rows={Math.max(1, editing.value.split("\n").length)}
        style={{ left: `${editing.at[0] / 10}%`, top: `${editing.at[1] / 10}%`,
          color: editing.index !== null ? lines[editing.index]?.color : style.color,
          fontSize: fontPx(editing.index !== null ? lines[editing.index]?.width ?? style.width : style.width) }}
        onChange={e => edit({ ...editing, value: e.target.value })}
        onBlur={() => commit()}
        onKeyDown={(e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
          if (e.key === "Escape") { e.preventDefault(); edit(null); }
          else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); commit(); }
        }} />}
    </div>
  </>;
}


// While a new stroke grows, do not re-serialize every prior pen path.
const InkLine = memo(function InkLine({ line }: { line: Stroke; count: number }) {
  return <polyline stroke={line.color} strokeWidth={line.width} opacity={line.highlight ? .36 : 1}
    fill="none" strokeLinecap="round" strokeLinejoin="round"
    points={(line.points.length === 1 ? [line.points[0], line.points[0]] : line.points).join(" ")} />;
});
