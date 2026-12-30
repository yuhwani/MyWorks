import { useEffect, useRef, useState, type ReactNode } from "react";
import { useFileDrop } from "../fileDrop";
import { addAudio, addOverlay, insertMain } from "./actions";
import { api, applyOps, applyStoryboard, mediaPayload, summary, type AIProgress, type Op, type Storyboard } from "./ai";
import { compose, mixdown, MOODS, speechParts, speechWav, wav, type Mood } from "./audio";
import { analyse, forget, importBlob, kindOf } from "./media";
import { LoudnessButton } from "./Inspector";
import { ASSET_MIME } from "./Timeline";
import { duration } from "./timing";
import { fmt, labelOf, MOTIONS, nextLabel, RATIOS, ROLES, TEXT_PRESETS, textItem, uid, type Asset, type AssetRole, type MainClip, type Project, type Subtitle, type TextStyle, TEXT_STYLES } from "./types";
import { Chips, Choice, Color, download, Section, Slider, Toggle, useEditor } from "./ui";

export type Tab = "media" | "text" | "audio" | "subtitle" | "ai" | "create";

const MEDIA = "video/*,image/*,audio/*";
/** Same test the importer uses (it also goes by file extension, since Windows often leaves the type empty). */
const isMedia = (f: File) => !!kindOf(f.type, f.name), isAudio = (f: File) => kindOf(f.type, f.name) === "audio";
/** A visible box that takes dropped files (and is also a click target for the file picker). */
function DropBox({ accept, onFiles, pick, label, children, className = "" }: {
  accept: string | ((f: File) => boolean); onFiles(files: File[]): void; pick?(): void; label: string; children?: ReactNode; className?: string;
}) {
  const { notify } = useEditor();
  const drop = useFileDrop((files, skipped) => {
    if (skipped) notify(`이 자리에 넣을 수 없는 파일 ${skipped}개는 뺐습니다.`);
    if (files.length) onFiles(files);
  }, accept);
  return <div className={"dz " + className + (drop.over ? " over" : "")} {...drop.props}>
    {children}
    <button type="button" className="dz-hint" onClick={pick} tabIndex={pick ? 0 : -1}>
      {drop.over ? "여기에 놓으세요" : label}
    </button>
  </div>;
}
const asIncoming = (files: File[]) => files.map(f => ({ blob: f, name: f.name }));

type Incoming = { blob: Blob; name: string; origin?: Asset["origin"] };
type Place = (p: Project, a: Asset) => Project;

/** Imports files, then measures their loudness in the background (waveforms, ducking, smart cut). */
export function useImportNow() {
  const { commit, notify, project } = useEditor();
  const latest = useRef(project);
  latest.current = project;
  return async (files: Incoming[], place?: Place, signal?: AbortSignal, status?: (s: string) => void) => {
    const added: Asset[] = [], errors: string[] = [];
    for (const [i, f] of files.entries()) {
      signal?.throwIfAborted();
      status?.(`가져오는 중 ${i + 1}/${files.length} · ${f.name}`);
      try { added.push(await importBlob(f.blob, f.name, f.origin)); } catch (e) { errors.push(e instanceof Error ? e.message : f.name); }
    }
    // Numbers (#n) are fixed at import, so "#3" means the same thing to the user and to the AI.
    let n = nextLabel(latest.current.assets);
    for (const a of added) a.label = n++;
    if (added.length) commit(p => added.reduce((q, a) => place ? place(q, a) : q, { ...p, assets: [...p.assets, ...added] }));
    if (errors.length) notify(errors.join("\n"));
    for (const a of added) {
      if (a.kind === "image") continue;
      analyse(a).then(info => commit(p => ({ ...p, assets: p.assets.map(x => x.id === a.id ? { ...x, ...info } : x) }), "analyse"))
        .catch(() => undefined);
    }
    return added;
  };
}
/** The same, as its own task with a status line (for buttons and file drops). */
export function useImporter() {
  const { task } = useEditor();
  const now = useImportNow();
  return (files: Incoming[], place?: Place) => task("가져오는 중", async (signal, status) => { await now(files, place, signal, status); });
}

function AlbumPicker({ close }: { close(): void }) {
  const importer = useImporter();
  const [days, setDays] = useState<{ day: string; count: number }[]>();
  const [day, setDay] = useState("");
  const [items, setItems] = useState<{ id: string; filename: string; media_type: string }[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    fetch("/api/album/dates").then(r => r.ok ? r.json() : Promise.reject()).then(d => { setDays(d); if (d[0]) setDay(d[0].day); })
      .catch(() => setError("가족 앨범을 불러오지 못했습니다."));
  }, []);
  useEffect(() => {
    if (!day) return;
    fetch("/api/album?day=" + day).then(r => r.ok ? r.json() : Promise.reject()).then(setItems).catch(() => setError("사진을 불러오지 못했습니다."));
  }, [day]);
  async function take() {
    const chosen = items.filter(i => picked.has(i.id));
    close();
    const files = [];
    for (const i of chosen) {
      const res = await fetch(`/api/album/media/${i.id}`);
      if (res.ok) files.push({ blob: await res.blob(), name: i.filename, origin: "album" as const });
    }
    await importer(files);
  }
  return <dialog ref={dialog} className="modal album" onCancel={close} aria-label="가족 앨범에서 가져오기">
    <header><h2>가족 앨범에서 가져오기</h2><button type="button" className="ghost" onClick={close}>닫기</button></header>
    {error && <p role="alert">{error}</p>}
    {!days ? <p>불러오는 중…</p> : !days.length ? <p>앨범에 올린 사진이 없습니다.</p> : <>
      <select aria-label="날짜" value={day} onChange={e => { setDay(e.target.value); setPicked(new Set()); }}>
        {days.map(d => <option key={d.day} value={d.day}>{d.day} · {d.count}개</option>)}
      </select>
      <div className="album-grid">{items.map(i => {
        const on = picked.has(i.id), isVideo = i.media_type.startsWith("video/");
        return <button type="button" key={i.id} aria-pressed={on} onClick={() => { const n = new Set(picked); if (on) n.delete(i.id); else n.add(i.id); setPicked(n); }}>
          {isVideo ? <span className="vid">▶ {i.filename}</span> : <img loading="lazy" src={`/api/album/media/${i.id}`} alt={i.filename} />}
        </button>;
      })}</div>
    </>}
    <footer><span>{picked.size}개 선택</span><button type="button" className="primary" disabled={!picked.size} onClick={take}>가져오기</button></footer>
  </dialog>;
}

export function MediaPanel() {
  const { project: p, commit, player, select } = useEditor();
  const importer = useImporter();
  const [album, setAlbum] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const used = (id: string) => p.main.some(c => c.asset === id) || p.overlays.some(o => o.asset === id) || p.audio.some(a => a.asset === id);
  function removeAsset(a: Asset) {
    if (used(a.id) && !confirm(`‘${a.name}’을(를) 쓰는 클립도 함께 지울까요?`)) return;
    commit(q => ({ ...q, assets: q.assets.filter(x => x.id !== a.id), main: q.main.filter(c => c.asset !== a.id),
      overlays: q.overlays.filter(o => o.asset !== a.id), audio: q.audio.filter(x => x.asset !== a.id) }));
    forget(a.id);
  }
  return <>
    <div className="panel-actions">
      <button type="button" className="primary" onClick={() => input.current?.click()}>＋ 파일 가져오기</button>
      <button type="button" onClick={() => setAlbum(true)}>가족 앨범에서</button>
      <input ref={input} hidden type="file" multiple accept="video/*,image/*,audio/*" onChange={e => {
        const files = [...e.target.files ?? []]; e.target.value = "";
        if (files.length) void importer(files.map(f => ({ blob: f, name: f.name })));
      }} />
    </div>
    <DropBox accept={isMedia} onFiles={f => void importer(asIncoming(f))} pick={() => input.current?.click()}
      label="⇣ 영상·사진·음악을 여기로 끌어다 놓기" />
    <p className="hint">타임라인 줄에 바로 놓으면 그 위치에 들어갑니다. 미디어는 이 기기 안에서만 처리됩니다.</p>
    {!p.assets.length && <div className="empty">아직 가져온 미디어가 없습니다.<br />영상·사진·음악을 가져와 타임라인에 끌어 놓으세요.</div>}
    <div className="assets">{p.assets.map(a =>
      <figure key={a.id} draggable onDragStart={e => { e.dataTransfer.setData(ASSET_MIME, a.id); e.dataTransfer.effectAllowed = "copy"; }}
        className={used(a.id) ? "used" : ""}>
        <div className="thumb">{a.thumbs[0] ? <img src={a.thumbs[Math.min(2, a.thumbs.length - 1)]} alt="" /> : <span className="aud">♪</span>}
          {a.kind !== "image" && <em>{fmt(a.duration)}</em>}<i className="num">#{labelOf(p.assets, a)}</i></div>
        <figcaption title={a.name}>{a.name}</figcaption>
        <div className="asset-actions">
          {a.kind !== "audio" && <button type="button" title="메인 트랙 끝에 추가" onClick={() => commit(q => insertMain(q, a))}>메인</button>}
          {a.kind !== "audio" && <button type="button" title="재생 헤드 위치에 화면 속 화면으로" onClick={() => commit(q => { const r = addOverlay(q, a, player.time); select({ kind: "overlay", id: r.id }); return r.project; })}>PIP</button>}
          {a.kind !== "image" && <button type="button" title="오디오 트랙에 추가" onClick={() => commit(q => { const r = addAudio(q, a, a.kind === "audio" ? 0 : player.time, a.kind === "audio" ? "music" : "sfx"); select({ kind: "audio", id: r.id }); return r.project; })}>오디오</button>}
          <button type="button" className="danger" title="삭제" onClick={() => removeAsset(a)}>✕</button>
        </div>
      </figure>)}</div>
    {album && <AlbumPicker close={() => setAlbum(false)} />}
  </>;
}

export function TextPanel() {
  const { commit, player, select } = useEditor();
  return <>
    <p className="hint">재생 헤드 위치에 3초 동안 들어갑니다. 내용·모양은 오른쪽에서 바꿉니다.</p>
    <div className="presets">{TEXT_PRESETS.map(t =>
      <button key={t.label} type="button" className={"preset ts-" + t.patch.style + (t.patch.font === "serif" ? " serif" : "")}
        style={{ "--c": t.patch.color ?? "#fff", "--a": t.patch.accent ?? "#7c5cff" } as React.CSSProperties}
        onClick={() => { const item = textItem({ ...t.patch, start: player.time }); commit(q => ({ ...q, texts: [...q.texts, item] })); select({ kind: "text", id: item.id }); }}>
        <span>{t.patch.text}</span><small>{t.label}</small>
      </button>)}</div>
  </>;
}

export function AudioPanel() {
  const { project: p, commit, task, player, select, notify } = useEditor();
  const importer = useImporter(), importNow = useImportNow();
  const input = useRef<HTMLInputElement>(null);
  const [mood, setMood] = useState<Mood>("calm");
  const [rec, setRec] = useState<{ stop(): void } | null>(null);
  const total = duration(p);

  async function record() {
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { notify("마이크를 사용할 수 없습니다. 브라우저의 마이크 권한을 확인하세요."); return; }
    const at = player.time, chunks: Blob[] = [];
    const mr = new MediaRecorder(stream);
    mr.ondataavailable = e => chunks.push(e.data);
    mr.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      player.pause(); setRec(null);
      const blob = new Blob(chunks, { type: mr.mimeType });
      if (blob.size < 2000) return;
      void importer([{ blob, name: `내레이션 ${new Date().toLocaleTimeString("ko-KR")}.webm`, origin: "recorded" }], (q, a) => {
        const r = addAudio(q, a, at, "voice"); select({ kind: "audio", id: r.id }); return r.project;
      });
    };
    mr.start(250);
    player.play();
    setRec({ stop: () => mr.state !== "inactive" && mr.stop() });
  }

  return <>
    <Section title="배경음악 만들기">
      <p className="hint">저작권 걱정 없는 음악을 이 기기에서 바로 만듭니다. 길이는 영상에 맞춥니다({Math.ceil(total)}초).</p>
      <Chips<Mood> label="분위기" value={mood} options={MOODS} onChange={setMood} />
      <button type="button" className="primary" onClick={() => task("음악 만드는 중", async () => {
        const blob = await compose(mood, Math.ceil(total) + 1);
        await importNow([{ blob, name: `배경음악 · ${MOODS[mood]}.wav`, origin: "generated" }], (q, a) => {
          const r = addAudio(q, a, 0, "music"); select({ kind: "audio", id: r.id }); return r.project;
        });
      })}>♪ 배경음악 추가</button>
    </Section>
    <Section title="내 음악 · 효과음">
      <button type="button" onClick={() => input.current?.click()}>＋ 오디오 파일 가져오기</button>
      <DropBox accept={isAudio} onFiles={f => void importer(asIncoming(f), (q, a) => addAudio(q, a, player.time, "music").project)}
        pick={() => input.current?.click()} label="⇣ 음악·효과음을 끌어다 놓으면 재생 헤드에 들어갑니다" />
      <input ref={input} hidden type="file" multiple accept="audio/*" onChange={e => {
        const files = [...e.target.files ?? []]; e.target.value = "";
        if (files.length) void importer(files.map(f => ({ blob: f, name: f.name })), (q, a) => addAudio(q, a, player.time, "music").project);
      }} />
    </Section>
    <Section title="내레이션 녹음">
      <p className="hint">재생 헤드부터 영상이 재생되며 목소리를 녹음합니다. 이어폰을 쓰면 더 깨끗합니다.</p>
      {rec ? <button type="button" className="danger rec" onClick={rec.stop}>■ 녹음 끝내기</button>
        : <button type="button" onClick={record}>● 녹음 시작</button>}
    </Section>
    <Section title="소리 크기">
      <LoudnessButton />
    </Section>
    <Section title="오토 더킹">
      <Slider label="말할 때 음악 크기" value={p.ducking} min={0} max={1} reset={0.3} format={v => Math.round(v * 100) + "%"}
        onChange={v => commit(q => ({ ...q, ducking: v }), "ducking")} />
    </Section>
  </>;
}

function parseSrt(text: string): Subtitle[] {
  const time = (s: string) => { const [h, m, rest] = s.trim().replace(",", ".").split(":"); return +h * 3600 + +m * 60 + +rest; };
  return text.replace(/\r/g, "").split(/\n\n+/).flatMap(block => {
    const lines = block.split("\n"), i = lines.findIndex(l => l.includes("-->"));
    if (i < 0) return [];
    const [a, b] = lines[i].split("-->");
    const start = time(a), end = time(b);
    return isFinite(start) && isFinite(end) && end > start ? [{ id: uid(), start, end, text: lines.slice(i + 1).join(" ").trim() }] : [];
  });
}
const srtTime = (s: number) => {
  const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
};

export function useSubtitles() {
  const { project: p, commit, task, notify } = useEditor();
  return (language: string) => task("자막 만드는 중 · 소리 추출", async (signal, status) => {
    if (p.subtitles.length && !confirm("지금 자막을 새로 만든 자막으로 바꿀까요?")) return;
    const buffer = await mixdown(p, 16000, 1, true, signal);
    status("자막 만드는 중 · 음성 인식 (영상 길이에 따라 수십 초)");
    const form = new FormData();
    form.append("file", wav(buffer), "voice.wav"); form.append("language", language);
    const res = await api<{ items: { start: number; end: number; text: string }[] }>("/transcribe", form, signal);
    if (!res.items.length) { notify("말소리를 찾지 못했습니다."); return; }
    commit(q => ({ ...q, subtitles: res.items.map(i => ({ id: uid(), ...i })), subtitleStyle: { ...q.subtitleStyle, enabled: true } }));
    notify(`자막 ${res.items.length}줄을 만들었습니다. 타임라인 맨 아래에서 확인하세요.`, "ok");
  });
}

export function SubtitlePanel() {
  const { project: p, commit, task, player, select, selection, notify } = useEditor();
  const make = useSubtitles();
  const [lang, setLang] = useState("auto");
  const file = useRef<HTMLInputElement>(null);
  const st = p.subtitleStyle;
  const style = (patch: Partial<typeof st>) => commit(q => ({ ...q, subtitleStyle: { ...q.subtitleStyle, ...patch } }), "substyle:" + Object.keys(patch));
  async function openSrt(f: File) {
    const list = parseSrt(await f.text());
    if (!list.length) { notify("SRT 자막을 읽지 못했습니다."); return; }
    if (p.subtitles.length && !confirm("지금 자막을 이 SRT 파일로 바꿀까요?")) return;
    commit(q => ({ ...q, subtitles: list }));
  }
  return <>
    <Section title="자동 자막">
      <p className="hint">영상 속 말소리를 이 서버의 음성 인식(Whisper)으로 받아씁니다. 소리는 외부로 나가지 않습니다.</p>
      <div className="row">
        <Choice label="언어" value={lang} options={{ auto: "자동 감지", ko: "한국어", en: "영어", ja: "일본어", zh: "중국어" }} onChange={setLang} />
        <button type="button" className="primary" onClick={() => make(lang)}>자막 만들기</button>
      </div>
      <button type="button" disabled={!p.subtitles.length} onClick={() => task("AI가 자막 다듬는 중", async signal => {
        const res = await api<{ items: { id: string; text: string }[] }>("/subtitles/polish",
          { items: p.subtitles.slice(0, 400).map(s => ({ id: s.id, text: s.text })), instruction: "" }, signal);
        const map = new Map(res.items.map(i => [i.id, i.text]));
        commit(q => ({ ...q, subtitles: q.subtitles.map(s => map.has(s.id) ? { ...s, text: map.get(s.id)! } : s) }));
        notify("맞춤법과 띄어쓰기를 다듬었습니다. 실행 취소로 되돌릴 수 있습니다.", "ok");
      })}>✨ AI로 맞춤법 다듬기</button>
    </Section>
    <Section title="모양">
      <Toggle label="자막 보이기" checked={st.enabled} onChange={v => style({ enabled: v })} />
      <Choice label="스타일" value={st.style} options={TEXT_STYLES as Record<TextStyle, string>} onChange={v => style({ style: v })} />
      <Slider label="크기" value={st.size} min={2.5} max={10} step={0.1} reset={5} format={v => v.toFixed(1)} onChange={v => style({ size: v })} />
      <Slider label="세로 위치" value={st.y} min={0.08} max={0.95} reset={0.88} format={v => Math.round(v * 100) + "%"} onChange={v => style({ y: v })} />
      <div className="row"><Color label="글자색" value={st.color} onChange={v => style({ color: v })} /><Color label="테두리·배경" value={st.accent} onChange={v => style({ accent: v })} /></div>
    </Section>
    <Section title={`자막 목록 · ${p.subtitles.length}줄`} actions={<span className="row">
      <button type="button" className="ghost" title="재생 헤드에 한 줄 추가" onClick={() => {
        const s = { id: uid(), start: player.time, end: player.time + 2, text: "자막" };
        commit(q => ({ ...q, subtitles: [...q.subtitles, s].sort((a, b) => a.start - b.start) })); select({ kind: "subtitle", id: s.id });
      }}>＋</button>
      <button type="button" className="ghost" onClick={() => file.current?.click()}>SRT 열기</button>
      <button type="button" className="ghost" disabled={!p.subtitles.length} onClick={() => download(new Blob([p.subtitles.map((s, i) =>
        `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join("\n")], { type: "text/plain" }), (p.name || "자막") + ".srt")}>SRT 저장</button>
      <input ref={file} hidden type="file" accept=".srt,text/plain" onChange={e => {
        const f = e.target.files?.[0]; e.target.value = "";
        if (f) void openSrt(f);
      }} />
    </span>}>
      <DropBox accept=".srt" onFiles={f => void openSrt(f[0])} pick={() => file.current?.click()} label="⇣ SRT 자막 파일을 끌어다 놓기" />
      <ol className="sub-list">{p.subtitles.map(s =>
        <li key={s.id} className={selection?.id === s.id ? "on" : ""}>
          <button type="button" className="ghost time" onClick={() => { player.seek(s.start + 0.01); select({ kind: "subtitle", id: s.id }); }}>{fmt(s.start)}</button>
          <input aria-label="자막" value={s.text} onFocus={() => { player.seek(s.start + 0.01); select({ kind: "subtitle", id: s.id }); }}
            onChange={e => commit(q => ({ ...q, subtitles: q.subtitles.map(x => x.id === s.id ? { ...x, text: e.target.value } : x) }), s.id + ":text")} />
        </li>)}</ol>
    </Section>
  </>;
}

const SUGGEST = ["전체를 따뜻한 영화 느낌으로 바꿔줘", "오프닝 타이틀 화면을 넣어줘", "전환을 부드러운 크로스페이드로 통일해줘",
  "자막을 더 크고 눈에 띄게", "영상 길이를 30초 정도로 줄여줘", "마지막에 '감사합니다' 엔딩 화면 추가"];

/** Records the microphone on its own (no playback), for narration the AI can place. */
function useVoiceRecorder(done: (blob: Blob) => void) {
  const { notify } = useEditor();
  const [rec, setRec] = useState<{ stop(): void; since: number } | null>(null);
  async function start() {
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { notify("마이크를 사용할 수 없습니다. 브라우저의 마이크 권한을 확인하세요."); return; }
    const chunks: Blob[] = [], mr = new MediaRecorder(stream);
    mr.ondataavailable = e => chunks.push(e.data);
    mr.onstop = () => { stream.getTracks().forEach(t => t.stop()); setRec(null); const b = new Blob(chunks, { type: mr.mimeType }); if (b.size > 2000) done(b); };
    mr.start(250);
    setRec({ stop: () => mr.state !== "inactive" && mr.stop(), since: Date.now() });
  }
  return { rec, start };
}

/** Whisper transcript of one recording or video, so the AI knows what is said and when. */
export function useTranscribe() {
  const { commit } = useEditor();
  return async (a: Asset, signal?: AbortSignal) => {
    const file = await speechWav(a.id);
    if (!file) { commit(p => ({ ...p, assets: p.assets.map(x => x.id === a.id ? { ...x, audio: false, transcript: [] } : x) }), "analyse"); return []; }
    const form = new FormData();
    form.append("file", file, "speech.wav"); form.append("language", "auto");
    const r = await api<{ items: { start: number; end: number; text: string }[] }>("/transcribe", form, signal);
    commit(p => ({ ...p, assets: p.assets.map(x => x.id === a.id ? { ...x, transcript: r.items } : x) }), "analyse");
    return r.items;
  };
}

function Materials() {
  const { project: p, commit, task } = useEditor();
  const importer = useImporter(), transcribe = useTranscribe();
  const pick = useRef<HTMLInputElement>(null), sound = useRef<HTMLInputElement>(null);
  const voice = useVoiceRecorder(blob => void importer([{ blob, name: `녹음 ${new Date().toLocaleTimeString("ko-KR")}.webm`, origin: "recorded" }]));
  const [, tick] = useState(0);
  useEffect(() => { if (!voice.rec) return; const t = setInterval(() => tick(n => n + 1), 500); return () => clearInterval(t); }, [voice.rec]);
  const set = (a: Asset, patch: Partial<Asset>, key: string) => commit(q => ({ ...q, assets: q.assets.map(x => x.id === a.id ? { ...x, ...patch } : x) }), a.id + ":" + key);
  const items = p.assets, own = items.filter(a => a.origin !== "generated").length;
  return <Section title={`AI가 쓸 자료 · ${own}개`}>
    <p className="hint">사진·영상·녹음을 올리고 역할과 메모를 적으면 AI가 그대로 반영합니다. 채팅에서는 #번호로 가리킬 수 있어요.</p>
    <div className="panel-actions">
      <button type="button" onClick={() => pick.current?.click()}>＋ 사진·영상</button>
      <button type="button" onClick={() => sound.current?.click()}>＋ 녹음·음악</button>
      {voice.rec ? <button type="button" className="danger rec" onClick={voice.rec.stop}>■ {Math.floor((Date.now() - voice.rec.since) / 1000)}초</button>
        : <button type="button" onClick={voice.start} title="마이크로 바로 녹음">● 녹음</button>}
    </div>
    <input ref={pick} hidden type="file" multiple accept="video/*,image/*" onChange={e => { const f = [...e.target.files ?? []]; e.target.value = ""; if (f.length) void importer(f.map(x => ({ blob: x, name: x.name }))); }} />
    <input ref={sound} hidden type="file" multiple accept="audio/*" onChange={e => { const f = [...e.target.files ?? []]; e.target.value = ""; if (f.length) void importer(f.map(x => ({ blob: x, name: x.name }))); }} />
    <DropBox accept={isMedia} onFiles={f => void importer(asIncoming(f))} pick={() => pick.current?.click()}
      label={own ? "⇣ 자료를 더 끌어다 놓기" : "⇣ 사진·영상·녹음을 여기로 끌어다 놓기"} className={own ? "" : "big"}>
      {!own && <div className="empty">자료가 없으면 AI가 타이틀 화면으로만 영상을 만듭니다.</div>}
    </DropBox>
    <ul className="materials">{items.map(a => <li key={a.id} className={"role-" + (a.role ?? "auto")}>
      <div className="mat-head">
        {a.thumbs[0] ? <img src={a.thumbs[Math.min(1, a.thumbs.length - 1)]} alt="" /> : <span className="aud">{a.origin === "recorded" ? "🎙" : "♪"}</span>}
        <div><b>#{labelOf(p.assets, a)}</b> <span title={a.name}>{a.name}</span><small>{a.kind === "image" ? "사진" : a.kind === "video" ? "영상 " + fmt(a.duration) : "오디오 " + fmt(a.duration)}</small></div>
      </div>
      {a.origin === "generated" ? <small className="hint">AI가 만든 배경음악 · 채팅에서 #{labelOf(p.assets, a)}로 바꾸거나 뺄 수 있어요</small> : <>
      <select aria-label="역할" value={a.role ?? "auto"} onChange={e => set(a, { role: e.target.value as AssetRole }, "role")}>
        {(Object.entries(ROLES) as [AssetRole, string][]).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <input aria-label="AI에게 메모" maxLength={300} value={a.note ?? ""} onChange={e => set(a, { note: e.target.value }, "note")}
        placeholder={a.kind === "audio" ? "예) 내레이션. 처음부터 끝까지 깔아 줘" : a.role === "lead" ? "예) 우리 딸 지우. 웃는 장면 위주로" : "예) 오프닝에 써 줘 / 할머니 사진"} />
      {a.kind !== "image" && a.audio !== false && <div className="said">
        {a.transcript ? (a.transcript.length ? <span title={a.transcript.map(l => l.text).join(" ")}>🗣 “{a.transcript.map(l => l.text).join(" ").slice(0, 70)}…”</span> : <span>말소리 없음</span>)
          : <button type="button" className="link" onClick={() => task("말소리 받아쓰는 중", async signal => { await transcribe(a, signal); })}>🗣 말한 내용 받아쓰기</button>}
      </div>}</>}
    </li>)}</ul>
  </Section>;
}

/** What the AI is doing right now, shown live in the AI tab. */
type Step = "listen" | "send" | "think" | "write" | "build";
interface Live { kind: "plan" | "command" | "questions"; started: number; step: Step; detail?: string; thought?: string; partial?: any }
const STEPS: [Step, string][] = [["listen", "자료 준비"], ["send", "Claude에게 보내기"], ["think", "생각하는 중"], ["write", "편집안 쓰는 중"], ["build", "타임라인 만들기"]];
const fromServer = (l: Live, e: AIProgress): Live =>
  e.stage === "sending" ? { ...l, step: "send", detail: e.images ? `자료 ${e.media}개 · 미리보기 사진 ${e.images}장` : `자료 ${e.media ?? 0}개` }
  : e.stage === "thinking" ? { ...l, step: "think", detail: undefined, thought: e.thought ?? l.thought }
  : e.stage === "writing" ? { ...l, step: "write", detail: undefined, partial: e.partial }
  : { ...l, step: "build", detail: "답을 확인하는 중" };

function LiveCard({ live }: { live: Live }) {
  const { project: p } = useEditor();
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, []);
  const secs = Math.floor((Date.now() - live.started) / 1000), at = STEPS.findIndex(([k]) => k === live.step);
  const label = (id?: string) => { const a = p.assets.find(x => x.id === id); return a ? `#${labelOf(p.assets, a)}` : ""; };
  const scenes: any[] = Array.isArray(live.partial?.scenes) ? live.partial.scenes.filter((x: any) => x && x.kind) : [];
  const ops: any[] = Array.isArray(live.partial?.ops) ? live.partial.ops.filter((x: any) => x && x.op) : [];
  return <div className="live" role="status" aria-live="polite">
    <header><span className="spin" /><b>AI 작업 진행 중</b><span>{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}</span></header>
    <ol className="steps">{STEPS.filter(([k]) => live.kind === "plan" || k !== "build" || live.step === "build").map(([k, name], i) =>
      <li key={k} className={i < at ? "done" : i === at ? "now" : ""}>{i < at ? "✓" : i === at ? "●" : "○"} {name}
        {i === at && live.detail && <small> · {live.detail}</small>}</li>)}</ol>
    {live.step === "think" && <p className="thought">{live.thought ? "“" + live.thought.trim().slice(-280) + "”"
      : "요청과 자료를 살펴보고 있어요. 생각이 끝나면 요약이 여기에 나와요."}</p>}
    {live.partial?.title && <p className="live-title">‘{live.partial.title}’{live.partial.note ? <small> · {live.partial.note}</small> : null}</p>}
    {!!scenes.length && <ol className="live-scenes">{scenes.map((sc, i) =>
      <li key={i}><span>{i + 1}</span>{sc.kind === "card" ? "🎬 타이틀" : `🖼 ${label(sc.asset)}`}
        <em>{sc.title || sc.caption || ""}</em>{sc.seconds ? <small>{Number(sc.seconds).toFixed(1)}초{sc.motion && sc.motion !== "none" ? ` · ${MOTIONS[sc.motion as keyof typeof MOTIONS] ?? sc.motion}` : ""}</small> : null}</li>)}</ol>}
    {live.partial?.reply && <p className="thought">{live.partial.reply}</p>}
    {!!ops.length && <p className="hint">바꿀 작업 {ops.length}개 작성 중</p>}
  </div>;
}

export function AIPanel() {
  const { project: p, commit, task, notify } = useEditor();
  const [useMedia, setUseMedia] = useState(true);
  const [listen, setListen] = useState(true);
  const [text, setText] = useState("");
  const [live, setLive] = useState<Live | null>(null);
  const progress = (e: AIProgress) => setLive(l => l && fromServer(l, e));
  /** Runs an AI job with the live card; the card goes away when it ends (or fails / is cancelled). */
  const job = (label: string, kind: Live["kind"], run: (signal: AbortSignal, status: (s: string) => void) => Promise<void>) =>
    task(label, async (signal, status) => {
      setLive({ kind, started: Date.now(), step: "listen" });
      try { await run(signal, status); } finally { setLive(null); }
    });
  const set = (patch: Partial<Project>, key: string) => commit(q => ({ ...q, ...patch }), "ai:" + key);
  const usable = p.assets.filter(a => a.role !== "skip" && a.origin !== "generated");
  const subs = useSubtitles();
  const transcribe = useTranscribe(), importNow = useImportNow();
  const clip = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLOListElement>(null);
  // Scroll inside the chat list only, so opening the tab doesn't push the materials out of view.
  useEffect(() => { const el = log.current; if (el) el.scrollTop = el.scrollHeight; }, [p.chat.length]);

  /** Uploads files from the chat box and writes their #numbers into the message. */
  function attach(files: File[]) {
    if (files.length) void task("가져오는 중", async (signal, status) => {
      const added = await importNow(asIncoming(files), undefined, signal, status);
      if (added.length) setText(t => (t.trim() ? t.trimEnd() + " " : "") + added.map(a => "#" + a.label).join(" ") + " ");
    });
  }
  const chatDrop = useFileDrop((files, skipped) => {
    if (skipped) notify(`사진·영상·오디오가 아닌 파일 ${skipped}개는 뺐습니다.`);
    attach(files);
  }, isMedia);

  /** Transcribes recordings (and videos with speech) the AI hasn't heard yet. */
  async function heard(signal: AbortSignal, status: (s: string) => void) {
    const assets = [...p.assets];
    if (!listen) return assets;
    const todo = usable.filter(a => !a.transcript && a.audio !== false && (a.kind === "audio" || (a.kind === "video" && a.audio === true)) && a.duration <= 600);
    for (const [i, a] of todo.entries()) {
      status(`녹음·영상 속 말소리 받아쓰는 중 ${i + 1}/${todo.length}`);
      setLive(l => l && { ...l, detail: `말소리 받아쓰기 ${i + 1}/${todo.length} · ${a.name}` });
      const transcript = await transcribe(a, signal).catch(() => undefined);
      if (transcript) assets[assets.indexOf(a)] = { ...a, transcript };
    }
    return assets;
  }
  const brief = (assets: Asset[], replies = p.replies) => ({ prompt: p.prompt, seconds: p.seconds, ratio: p.ratio, replies,
    media: mediaPayload(assets, useMedia) });

  function questions() {
    void job("AI가 질문을 준비하는 중", "questions", async (signal, status) => {
      const assets = await heard(signal, status);
      status("AI가 질문을 준비하는 중");
      setLive(l => l && { ...l, step: "send" });
      const r = await api<{ questions: string[] }>("/questions", brief(assets, []), signal, progress);
      set({ replies: r.questions.map(question => ({ question, answer: "" })) }, "replies");
    });
  }
  function make() {
    if ((p.main.length || p.texts.length) && !confirm("지금 타임라인을 AI 편집안으로 바꿀까요? (실행 취소로 되돌릴 수 있습니다)")) return;
    void job("AI가 편집하는 중", "plan", async (signal, status) => {
      const assets = await heard(signal, status);
      status(useMedia && usable.length ? "AI가 자료를 보고 편집하는 중" : "AI가 영상을 구성하는 중");
      setLive(l => l && { ...l, step: "send" });
      const plan = await api<Storyboard>("/plan", brief(assets), signal, progress);
      status("타임라인 만드는 중");
      setLive(l => l && { ...l, step: "build", detail: plan.music !== "none" ? "장면 배치와 배경음악 만드는 중" : "장면 배치하는 중" });
      const next = await applyStoryboard({ ...p, assets }, plan);
      commit(q => ({ ...next, assets: [...q.assets, ...next.assets.filter(a => !q.assets.some(x => x.id === a.id))],
        prompt: q.prompt, replies: q.replies, chat: [...q.chat, { role: "ai", text: `‘${plan.title}’ 편집안을 만들었습니다. ${plan.scenes.length}개 장면${plan.audio?.length ? `, 내 오디오 ${plan.audio.length}개` : ""}${plan.music !== "none" ? ", 배경음악 포함" : ""}.`
          + (plan.note?.trim() ? `\n⚠ ${plan.note.trim()}` : "") + "\n아래에서 수정 요청을 하거나 직접 다듬어 보세요." }] }));
    });
  }
  function ask(instruction: string) {
    if (!instruction.trim()) return;
    setText("");
    commit(q => ({ ...q, chat: [...q.chat, { role: "user", text: instruction }] }));
    void job("AI가 편집하는 중", "command", async (signal, status) => {
      // Recordings named in the message are transcribed first, so "#4 내용에 맞게" works.
      const named = usable.filter(a => !a.transcript && a.kind === "audio" && instruction.includes("#" + labelOf(p.assets, a)));
      const assets = [...p.assets];
      for (const a of named) {
        status("녹음 내용 받아쓰는 중");
        setLive(l => l && { ...l, detail: `녹음 받아쓰기 · ${a.name}` });
        const transcript = await transcribe(a, signal).catch(() => undefined);
        if (transcript) assets[assets.indexOf(a)] = { ...a, transcript };
      }
      status("AI가 편집하는 중");
      setLive(l => l && { ...l, step: "send" });
      const r = await api<{ reply: string; ops: Op[] }>("/command", { instruction, project: summary({ ...p, assets }), history: p.chat.slice(-6) }, signal, progress);
      commit(q => {
        const { project, applied } = applyOps(q, r.ops);
        return { ...project, chat: [...q.chat, { role: "ai", text: r.reply + (r.ops.length ? ` (변경 ${applied}건)` : "") }] };
      });
    });
  }

  return <>
    {live && <LiveCard live={live} />}
    <Materials />
    <Section title="AI로 영상 만들기">
      <label className="field">어떤 영상을 만들까요?
        <textarea rows={4} maxLength={4000} value={p.prompt} placeholder="예) 부모님 결혼 30주년 축하 영상. 제주 여행 사진으로 따뜻하게, 마지막엔 감사 인사."
          onChange={e => set({ prompt: e.target.value }, "prompt")} /></label>
      <div className="row">
        <label className="field">길이<select value={p.seconds} onChange={e => set({ seconds: +e.target.value }, "seconds")}>
          {[15, 30, 45, 60, 90, 120, 180, 300].map(s => <option key={s} value={s}>{s < 60 ? s + "초" : s / 60 + "분"}</option>)}</select></label>
        <label className="field">비율<select value={p.ratio} onChange={e => set({ ratio: e.target.value as Project["ratio"] }, "ratio")}>
          {RATIOS.map(r => <option key={r}>{r}</option>)}</select></label>
      </div>
      <Toggle label="사진·영상 미리보기를 AI에게 보여주기 (작은 사진이 Claude로 전송됩니다)" checked={useMedia} onChange={setUseMedia} />
      <Toggle label="녹음·영상 속 말소리 분석 (이 서버에서 받아쓰기)" checked={listen} onChange={setListen} />
      <div className="row">
        <button type="button" disabled={!p.prompt.trim()} onClick={questions}>{p.replies.length ? "질문 다시 받기" : "맞춤 질문 받기"}</button>
        <button type="button" className="primary" disabled={!p.prompt.trim()} onClick={make}>✨ 바로 만들기</button>
      </div>
      {p.replies.map((r, i) => <label key={i} className="field q">{r.question}
        <textarea rows={2} maxLength={500} value={r.answer} onChange={e => set({ replies: p.replies.map((x, j) => j === i ? { ...x, answer: e.target.value } : x) }, "answer" + i)} /></label>)}
      {!!p.replies.length && <button type="button" className="primary" disabled={!p.prompt.trim()} onClick={make}>답변 반영해서 만들기</button>}
    </Section>
    <Section title="AI 편집 도우미">
      <ol className="chat" ref={log}>{p.chat.length ? p.chat.map((c, i) => <li key={i} className={c.role}>{c.text}</li>)
        : <li className="ai">원하는 편집을 말로 요청하세요. 바뀐 내용은 실행 취소(Ctrl+Z)로 되돌릴 수 있습니다.</li>}</ol>
      <div className="suggest">{SUGGEST.map(s => <button key={s} type="button" onClick={() => ask(s)}>{s}</button>)}</div>
      <form className={"ask" + (chatDrop.over ? " over" : "")} {...chatDrop.props} onSubmit={e => { e.preventDefault(); ask(text); }}>
        {chatDrop.over && <span className="ask-drop">놓으면 자료로 올리고 #번호를 넣습니다</span>}
        <button type="button" className="ghost clip" title="자료 올리고 #번호로 넣기" onClick={() => clip.current?.click()}>📎</button>
        <input ref={clip} hidden type="file" multiple accept={MEDIA} onChange={e => {
          const files = [...e.target.files ?? []]; e.target.value = "";
          attach(files);
        }} />
        <textarea rows={2} maxLength={2000} value={text} placeholder="예) #2를 오프닝에 넣고, #5 녹음을 내레이션으로 깔아줘"
          onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); ask(text); } }} onChange={e => setText(e.target.value)} />
        <button type="submit" className="primary" disabled={!text.trim()}>보내기</button>
      </form>
      {!!p.chat.length && <button type="button" className="link" onClick={() => set({ chat: [] }, "chat")}>대화 지우기</button>}
    </Section>
    <Section title="AI 도구">
      <button type="button" onClick={() => subs("auto")}>자동 자막 만들기</button>
      <button type="button" disabled={!p.main.some(c => c.kind === "media" && !c.muted)} onClick={() => task("모든 영상의 무음 구간 찾는 중", async signal => {
        const assets = new Map(p.assets.map(a => [a.id, a]));
        const cuts = new Map<string, [number, number][]>();
        let removed = 0;
        for (const c of p.main) {
          signal.throwIfAborted();
          if (c.kind !== "media" || c.muted || assets.get(c.asset!)?.kind !== "video" || assets.get(c.asset!)?.audio === false) continue;
          const parts = await speechParts(c).catch(() => []);
          const cut = (c.out - c.in) - parts.reduce((n, [x, y]) => n + y - x, 0);
          if (parts.length && cut >= 0.3) { cuts.set(c.id, parts); removed += cut; }
        }
        if (!cuts.size) { notify("잘라낼 무음 구간이 없습니다.", "ok"); return; }
        commit(q => ({ ...q, main: q.main.flatMap(c => {
          const parts = cuts.get(c.id);
          return parts ? parts.map(([x, y], k): MainClip => ({ ...c, id: k ? uid() : c.id, in: x, out: y, fadeIn: 0, fadeOut: 0,
            transition: k === parts.length - 1 ? c.transition : { type: "none", duration: 0 } })) : [c];
        }) }));
        notify(`클립 ${cuts.size}개에서 무음 ${removed.toFixed(1)}초를 잘라냈습니다.`, "ok");
      })}>✂ 스마트 컷 · 모든 영상의 무음 제거</button>
      <p className="hint">AI 요청에는 현재 계정의 Claude API 키를 쓰며 비용이 발생할 수 있습니다. 편집 요청에는 타임라인 정보(텍스트)만, ‘내 미디어로 편집’에는 작은 미리보기 사진도 함께 전송됩니다.</p>
    </Section>
  </>;
}
