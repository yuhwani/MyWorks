import { useFileDrop } from "../fileDrop";
import { kindOf } from "./media";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon, type IconName } from "../components/Icon";
import { copySelected, duplicateSelected, paste, removeSelected, splitAt } from "./actions";
import { CreatePanel, CreateStudio, GenWatcher } from "./Create";
import { ExportDialog } from "./ExportDialog";
import { still } from "./export";
import { Inspector } from "./Inspector";
import { AIPanel, AudioPanel, MediaPanel, SubtitlePanel, TextPanel, useImporter, type Tab } from "./Panels";
import { Player } from "./player";
import { saveProject } from "./store";
import { Timeline } from "./Timeline";
import { layout, mainAt } from "./timing";
import { fmt, frameSize, type Project } from "./types";
import { EditorContext, useEditor, type Change, type Editor as Ctx, type Selection } from "./ui";

const TABS: { id: Tab; label: string; icon: IconName | "T" }[] = [
  { id: "media", label: "미디어", icon: "folder" }, { id: "text", label: "텍스트", icon: "T" },
  { id: "audio", label: "오디오", icon: "speaker" }, { id: "subtitle", label: "자막", icon: "message" },
  { id: "ai", label: "AI 편집", icon: "sparkles" }, { id: "create", label: "AI 제작", icon: "kid" },
];

function Clock() {
  const { player } = useEditor();
  const t = useSyncExternalStore(player.subscribe, player.snapshot);
  return <output className="clock">{fmt(t)} <span>/ {fmt(player.length)}</span></output>;
}
function PlayButton() {
  const { player } = useEditor();
  useSyncExternalStore(player.subscribe, () => player.playing);
  return <button type="button" className="play" onClick={() => player.toggle()} title="재생 / 일시정지 (Space)" aria-label={player.playing ? "일시정지" : "재생"}>
    <Icon name={player.playing ? "pause" : "play"} size={20} /></button>;
}

function Preview({ canvas }: { canvas: HTMLCanvasElement }) {
  const { project: p, player, selection, select, commit } = useEditor();
  const host = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null);
  const gv = useRef<HTMLDivElement>(null), gh = useRef<HTMLDivElement>(null);
  /** Shows the centre lines while an item is snapped to them. */
  function guides(x: boolean, y: boolean) {
    const place = (el: HTMLDivElement | null, on: boolean, vertical: boolean) => {
      if (!el) return;
      el.style.display = on ? "block" : "none";
      if (!on) return;
      Object.assign(el.style, vertical
        ? { left: canvas.offsetLeft + canvas.clientWidth / 2 + "px", top: canvas.offsetTop + "px", height: canvas.clientHeight + "px" }
        : { top: canvas.offsetTop + canvas.clientHeight / 2 + "px", left: canvas.offsetLeft + "px", width: canvas.clientWidth + "px" });
    };
    place(gv.current, x, true); place(gh.current, y, false);
  }
  useEffect(() => { host.current?.prepend(canvas); }, [canvas]);
  // The selection frame follows the item while it animates, without re-rendering React.
  useEffect(() => {
    player.onDraw = () => {
      const el = box.current, b = selection && player.compositor.boxes.get(selection.id);
      if (!el) return;
      if (!b) { el.style.display = "none"; return; }
      const sx = canvas.clientWidth / canvas.width, sy = canvas.clientHeight / canvas.height;
      Object.assign(el.style, { display: "block", left: canvas.offsetLeft + b.x * sx + "px", top: canvas.offsetTop + b.y * sy + "px", width: b.w * sx + "px", height: b.h * sy + "px" });
    };
    player.draw();
    return () => { player.onDraw = undefined; };
  }, [player, selection, canvas]);

  function down(e: React.PointerEvent) {
    const r = canvas.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * canvas.width, y = (e.clientY - r.top) / r.height * canvas.height;
    const boxes = player.compositor.boxes;
    const order: [Selection["kind"], { id: string }[]][] = [["subtitle", p.subtitles], ["text", [...p.texts].reverse()], ["overlay", [...p.overlays].reverse()]];
    for (const [kind, list] of order) for (const item of list) {
      const b = boxes.get(item.id);
      if (!b || x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) continue;
      select({ kind, id: item.id });
      const target = e.currentTarget as HTMLElement;
      target.setPointerCapture(e.pointerId);
      const x0 = e.clientX, y0 = e.clientY;
      const orig = kind === "subtitle" ? { x: 0.5, y: p.subtitleStyle.y } : (item as unknown as { x: number; y: number });
      const onMove = (ev: PointerEvent) => {
        let nx = Math.min(1, Math.max(0, orig.x + (ev.clientX - x0) / r.width)), ny = Math.min(1, Math.max(0, orig.y + (ev.clientY - y0) / r.height));
        const sx = kind !== "subtitle" && Math.abs(nx - 0.5) < 0.015, sy = Math.abs(ny - 0.5) < 0.015;
        if (sx) nx = 0.5;
        if (sy) ny = 0.5;
        guides(sx, sy);
        if (kind === "subtitle") commit(q => ({ ...q, subtitleStyle: { ...q.subtitleStyle, y: ny } }), "pos:sub");
        else commit(q => {
          const l = kind === "text" ? "texts" : "overlays";
          return { ...q, [l]: (q[l] as { id: string }[]).map(i => i.id === item.id ? { ...i, x: nx, y: ny } : i) };
        }, "pos:" + item.id);
      };
      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", () => { target.removeEventListener("pointermove", onMove); guides(false, false); }, { once: true });
      return;
    }
    const { a } = mainAt(layout(p.main), player.time);
    select(a ? { kind: "main", id: a.clip.id } : null);
  }
  return <div className="stage" ref={host} onPointerDown={down} onDoubleClick={() => document.getElementById("text-editor")?.focus()}>
    <div className="sel-box" ref={box} />
    <div className="guide v" ref={gv} /><div className="guide h" ref={gh} />
  </div>;
}

function DropZone({ children }: { children: React.ReactNode }) {
  const importer = useImporter();
  const { notify } = useEditor();
  // Over a box that takes the files itself (it highlights), or over a timeline row (files go where they're dropped).
  const [where, setWhere] = useState<"" | "box" | "lane">("");
  const drop = useFileDrop((files, skipped) => {
    if (skipped) notify(`영상·사진·오디오가 아닌 파일 ${skipped}개는 뺐습니다.`);
    if (files.length) void importer(files.map(f => ({ blob: f, name: f.name })));
  }, f => !!kindOf(f.type, f.name));
  return <div className="drop" {...drop.props}
    onDragOver={e => {
      drop.props.onDragOver(e);
      const el = e.target as Element;
      setWhere(el.closest?.(".dz, .ask") ? "box" : el.closest?.(".lane.main, .lane.overlay, .lane.audio") ? "lane" : "");
    }}
    onDropCapture={() => { setWhere(""); drop.reset(); }}>
    {children}{drop.over && where !== "box" && <div className={"drop-hint" + (where === "lane" ? " lane" : "")}>
      {where === "lane" ? "놓은 위치에 바로 넣습니다" : "놓으면 미디어로 가져옵니다"}</div>}</div>;
}

export function Editor({ initial, account, username, back, startTab = "media" }: {
  initial: Project; account: string; username: string; back(): void; startTab?: Tab;
}) {
  const [project, setProject] = useState(initial);
  const [selection, select] = useState<Selection | null>(null);
  const [tab, setTab] = useState<Tab>(startTab);
  const [busy, setBusy] = useState("");
  const [toasts, setToasts] = useState<{ id: number; text: string; tone: "error" | "ok" }[]>([]);
  const [saved, setSaved] = useState("저장됨");
  const [exporting, setExporting] = useState(false);
  const [creating, setCreating] = useState(startTab === "create");
  const [pps, setPps] = useState(40);
  const [, force] = useState(0);
  const hist = useRef({ past: [] as Project[], future: [] as Project[], key: "", at: 0 });
  const cancel = useRef<AbortController | null>(null);
  const canvas = useMemo(() => document.createElement("canvas"), []);
  const player = useMemo(() => new Player(canvas), [canvas]);
  const slots = useMemo(() => layout(project.main), [project.main]);

  const commit = useCallback((change: Change, key?: string) => {
    setProject(cur => {
      const next = typeof change === "function" ? change(cur) : change;
      if (next === cur) return cur;
      const h = hist.current, now = Date.now();
      if (key !== "analyse") {
        if (!(key && h.key === key && now - h.at < 1500)) { h.past.push(cur); if (h.past.length > 150) h.past.shift(); }
        h.future = []; h.key = key ?? ""; h.at = now;
      }
      return { ...next, updated: now };
    });
  }, []);
  const undo = useCallback(() => setProject(cur => {
    const h = hist.current, prev = h.past.pop();
    if (!prev) return cur;
    h.future.push(cur); h.key = ""; return prev;
  }), []);
  const redo = useCallback(() => setProject(cur => {
    const h = hist.current, next = h.future.pop();
    if (!next) return cur;
    h.past.push(cur); h.key = ""; return next;
  }), []);

  const notify = useCallback((text: string, tone: "error" | "ok" = "error") => {
    const id = Math.random();
    setToasts(t => [...t.slice(-3), { id, text, tone }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), tone === "ok" ? 5000 : 9000);
  }, []);
  const task = useCallback<Ctx["task"]>(async (label, run) => {
    if (cancel.current) { notify("다른 작업이 진행 중입니다."); return; }
    const c = new AbortController(); cancel.current = c; setBusy(label);
    try { await run(c.signal, setBusy); }
    catch (e) { if (!c.signal.aborted) notify(e instanceof Error ? e.message : "작업에 실패했습니다."); }
    finally { cancel.current = null; setBusy(""); }
  }, [notify]);

  // Preview size follows the frame ratio (720p preview, exports pick their own size).
  useEffect(() => {
    const [w, h] = frameSize(project.ratio, 720);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    player.setProject(project);
    force(n => n + 1);
  }, [project, player, canvas]);
  useEffect(() => () => player.dispose(), [player]);

  // Autosave, with a fresh thumbnail now and then.
  const lastThumb = useRef(0);
  useEffect(() => {
    if (project === initial) return;
    setSaved("저장 중…");
    const timer = setTimeout(() => {
      let thumb = project.thumb;
      if (Date.now() - lastThumb.current > 8000 && (project.main.length || project.texts.length)) { thumb = still(canvas, 360); lastThumb.current = Date.now(); }
      saveProject({ ...project, thumb }).then(() => setSaved("이 기기에 저장됨")).catch(e => { setSaved("저장 실패"); notify(e.message); });
    }, 700);
    return () => clearTimeout(timer);
  }, [project, initial, canvas, notify]);

  const actions = useMemo(() => ({
    split() {
      const next = splitAt(project, selection, player.time);
      if (next) commit(next); else notify("재생 헤드를 자를 클립 위에 두세요.");
    },
    remove() { if (selection) { commit(p => removeSelected(p, selection)); select(null); } },
    duplicate() {
      if (!selection) return;
      const r = duplicateSelected(project, selection);
      if (r) { commit(r.project); select({ kind: selection.kind, id: r.id }); }
    },
    copy() { if (selection && copySelected(project, selection)) notify("복사했습니다. Ctrl+V로 재생 헤드에 붙여넣습니다.", "ok"); },
    paste() { const r = paste(project, player.time); if (r) { commit(r.project); select(r.selection); } },
  }), [project, selection, player, commit, notify]);

  const ctx: Ctx = { project, slots, player, commit, selection, select, task, busy, notify, account, username };

  useEffect(() => {
    function key(e: KeyboardEvent) {
      const el = e.target as HTMLElement;
      if (el.closest("input,textarea,select,[contenteditable],dialog")) return;
      const mod = e.ctrlKey || e.metaKey, step = 1 / 30;
      if (e.code === "Space") { e.preventDefault(); player.toggle(); }
      else if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
      else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); actions.duplicate(); }
      else if (mod && e.key.toLowerCase() === "c") actions.copy();
      else if (mod && e.key.toLowerCase() === "v") { e.preventDefault(); actions.paste(); }
      else if (e.key.toLowerCase() === "s" && !mod || (mod && e.key.toLowerCase() === "b")) { e.preventDefault(); actions.split(); }
      else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); actions.remove(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); player.pause(); player.seek(player.time - (e.shiftKey ? 1 : step)); }
      else if (e.key === "ArrowRight") { e.preventDefault(); player.pause(); player.seek(player.time + (e.shiftKey ? 1 : step)); }
      else if (e.key === "Home") player.seek(0);
      else if (e.key === "End") player.seek(player.length);
      else if (e.key === "+" || e.key === "=") setPps(n => Math.min(400, n * 1.4));
      else if (e.key === "-") setPps(n => Math.max(4, n / 1.4));
      else if (e.key === "Escape") select(null);
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [player, undo, redo, actions]);

  const h = hist.current;
  return <EditorContext.Provider value={ctx}>
    <DropZone>
      <div className="editor">
        <header className="top">
          <button type="button" className="ghost back" onClick={() => { player.pause(); back(); }}>‹ 프로젝트</button>
          <input className="name" aria-label="프로젝트 이름" maxLength={60} value={project.name} onChange={e => commit(p => ({ ...p, name: e.target.value }), "name")} />
          <small className="saved">{saved}</small>
          <span className="spacer" />
          <button type="button" className="ghost ibtn" disabled={!h.past.length} onClick={undo} title="실행 취소 (Ctrl+Z)"><Icon name="undo" /></button>
          <button type="button" className="ghost ibtn" disabled={!h.future.length} onClick={redo} title="다시 실행 (Ctrl+Y)"><Icon name="redo" /></button>
          <button type="button" className="primary" onClick={() => { player.pause(); setExporting(true); }}><Icon name="download" /> 내보내기</button>
        </header>
        <nav className="rail" aria-label="도구">
          {TABS.map(t => <button key={t.id} type="button" aria-pressed={tab === t.id} className={t.id === "ai" || t.id === "create" ? "ai" : ""} onClick={() => setTab(t.id)}>
            {t.icon === "T" ? <b className="t-icon">T</b> : <Icon name={t.icon} size={20} />}<span>{t.label}</span></button>)}
        </nav>
        <aside className="panel">
          <h2>{TABS.find(t => t.id === tab)!.label}</h2>
          {tab === "media" && <MediaPanel />}
          {tab === "text" && <TextPanel />}
          {tab === "audio" && <AudioPanel />}
          {tab === "subtitle" && <SubtitlePanel />}
          {tab === "ai" && <AIPanel />}
          {tab === "create" && <CreatePanel open={() => { player.pause(); setCreating(true); }} />}
        </aside>
        <main className="viewer">
          <Preview canvas={canvas} />
          <div className="transport">
            <button type="button" className="ghost ibtn" onClick={() => player.seek(0)} title="처음으로 (Home)"><Icon name="chevronLeft" /></button>
            <button type="button" className="ghost ibtn" onClick={() => { player.pause(); player.seek(player.time - 1 / 30); }} title="이전 프레임 (←)">‹</button>
            <PlayButton />
            <button type="button" className="ghost ibtn" onClick={() => { player.pause(); player.seek(player.time + 1 / 30); }} title="다음 프레임 (→)">›</button>
            <Clock />
            <span className="spacer" />
            <small>{project.ratio}</small>
            <button type="button" className="ghost ibtn" title="전체 화면" onClick={() => canvas.requestFullscreen?.()}><Icon name="expand" /></button>
          </div>
        </main>
        <aside className="inspector"><Inspector actions={actions} /></aside>
        <section className="bottom">
          <Timeline pps={pps} setPps={setPps} toolbar={<>
            <button type="button" className="ghost" onClick={actions.split} title="재생 헤드에서 자르기 (S)">✂ 자르기</button>
            <button type="button" className="ghost" disabled={!selection} onClick={actions.duplicate} title="복제 (Ctrl+D)">복제</button>
            <button type="button" className="ghost" disabled={!selection} onClick={actions.remove} title="삭제 (Delete)">삭제</button>
          </>} />
        </section>
        {busy && <div className="busy" role="status"><span className="spin" />{busy}<button type="button" className="ghost" onClick={() => cancel.current?.abort()}>취소</button></div>}
        <div className="toasts">{toasts.map(t => <p key={t.id} role={t.tone === "error" ? "alert" : "status"} className={t.tone}>{t.text}
          <button type="button" className="ghost" aria-label="닫기" onClick={() => setToasts(x => x.filter(y => y.id !== t.id))}>✕</button></p>)}</div>
        {exporting && <ExportDialog close={() => setExporting(false)} />}
        {creating && <CreateStudio close={() => setCreating(false)} />}
        <GenWatcher />
      </div>
    </DropZone>
  </EditorContext.Provider>;
}
