/**
 * AI 제작실: make a video from characters and a story, together with the AI.
 * Claude writes the characters' look, the story and each scene (with English prompts); fal.ai draws each
 * scene's first frame with the characters' reference pictures, then animates it (cheap draft first, the
 * final model only for scenes the user likes). The clips then go onto the timeline for normal editing.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, apiFile, apiGet, type AIProgress } from "./ai";
import { compose, MOODS, type Mood } from "./audio";
import { imageOf, kindOf, urlOf } from "./media";
import { useFileDrop } from "../fileDrop";
import { useImportNow } from "./Panels";
import { layout } from "./timing";
import {
  GEN_STYLES, mediaClip, newGen, uid, type Asset, type GenCharacter, type GenJob, type GenScene, type GenState, type GenStyle, type Project,
} from "./types";
import { Chips, Toggle, useEditor } from "./ui";

// ---------- server ----------

interface Status { key_set: boolean; prices: { image: number; draft_per_second: number; final_per_second: number }; spent: number; models: Record<string, string> }
interface JobInfo { id: string; kind: "image" | "video"; status: GenJob["status"]; queue_position?: number | null; waited: number; running: number; logs: string[]; error?: string | null; cost: number; files: string[] }
interface StoryAnswer { reply: string; title: string; style: string; cast: { name: string; description: string; role: string }[]; scenes: Omit<GenScene, "frames" | "jobs">[] }
interface Sheet { reply: string; description: string; prompt: string }

const money = (n: number) => "$" + (n < 1 ? n.toFixed(2) : n.toFixed(2));
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** A picture asset as base64 JPEG (no data: prefix), at most `max` pixels on its long side. Cached: the same
 * character pictures go with every scene. */
const encoded = new Map<string, Promise<string>>();
function jpeg(asset: string, max: number) {
  const key = asset + "@" + max;
  let p = encoded.get(key);
  if (!p) {
    p = encode(asset, max);
    p.catch(() => encoded.delete(key));
    if (encoded.size > 60) encoded.delete(encoded.keys().next().value!);
    encoded.set(key, p);
  }
  return p;
}
async function encode(asset: string, max: number) {
  const img = await imageOf(asset);
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.9).split(",")[1];
}

// Live status of running jobs, shared by the watcher and the cards.
const live = new Map<string, JobInfo>();
const listeners = new Set<() => void>();
let version = 0;
const publish = () => { version++; listeners.forEach(f => f()); };
const subscribe = (f: () => void) => { listeners.add(f); return () => listeners.delete(f); };
function useJob(id?: string) {
  useSyncExternalStore(subscribe, () => version);
  return id ? live.get(id) : undefined;
}

const setGenIn = (q: Project, f: (g: GenState) => GenState): Project => ({ ...q, gen: f(q.gen ?? newGen(q.prompt)) });
const mapScene = (g: GenState, key: string, f: (s: GenScene) => GenScene) => ({ ...g, scenes: g.scenes.map(s => s.key === key ? f(s) : s) });
const mapChar = (g: GenState, id: string, f: (c: GenCharacter) => GenCharacter) => ({ ...g, characters: g.characters.map(c => c.id === id ? f(c) : c) });

/** Every job the project still waits for, and where its result goes. */
function pendingJobs(g?: GenState) {
  const out: { job: GenJob; place(q: Project, assets: Asset[] | null, error?: string): Project }[] = [];
  if (!g) return out;
  const active = (j?: GenJob) => j && (j.status === "queued" || j.status === "running");
  for (const c of g.characters) if (active(c.job)) out.push({ job: c.job!, place: (q, assets, error) => setGenIn(q, g2 => mapChar(g2, c.id, x => ({
    ...x, job: { ...x.job!, status: assets ? "done" : "error", error },
    candidates: assets ? [...x.candidates, ...assets.map(a => a.id)] : x.candidates, latest: assets ? assets.map(a => a.id) : x.latest,
  }))) });
  for (const s of g.scenes) for (const kind of ["image", "draft", "final"] as const) {
    const job = s.jobs[kind];
    if (!active(job)) continue;
    out.push({ job: job!, place: (q, assets, error) => setGenIn(q, g2 => mapScene(g2, s.key, x => {
      const jobs = { ...x.jobs, [kind]: { ...x.jobs[kind]!, status: assets ? "done" : "error", error } };
      if (!assets) return { ...x, jobs };
      if (kind === "image") return { ...x, jobs, frames: [...x.frames, ...assets.map(a => a.id)], frame: assets[0].id, drawnWith: x.image_prompt, drawnRefs: job!.refs };
      return { ...x, jobs, [kind]: assets[0].id, videoFrom: job!.from, use: undefined };
    })) });
  }
  return out;
}

/** Polls the server for running jobs and brings finished results into the project. Mounted once in the editor. */
export function GenWatcher() {
  const editor = useEditor(), importNow = useImportNow();
  const latest = useRef(editor.project), fns = useRef({ importNow, commit: editor.commit, notify: editor.notify });
  latest.current = editor.project;
  fns.current = { importNow, commit: editor.commit, notify: editor.notify };
  const busy = useRef(new Set<string>());
  useEffect(() => {
    let stop = false;
    async function tick() {
      for (const { job, place } of pendingJobs(latest.current.gen)) {
        if (busy.current.has(job.id)) continue;
        busy.current.add(job.id);
        const { importNow, commit, notify } = fns.current;
        try {
          const info = await apiGet<JobInfo>(`/gen/jobs/${job.id}`);
          live.set(job.id, info); publish();
          if (info.status === "done") {
            const blobs = await Promise.all(info.files.map(f => apiFile(f)));
            const name = (n: number) => `AI ${job.kind === "video" ? "영상" : "그림"} ${new Date().toLocaleTimeString("ko-KR")}${blobs.length > 1 ? "-" + (n + 1) : ""}.${job.kind === "video" ? "mp4" : "jpg"}`;
            const assets = await importNow(blobs.map((blob, n) => ({ blob, name: name(n), origin: "generated" as const })));
            commit(q => place(q, assets), "gen");
          } else if (info.status === "error") {
            commit(q => place(q, null, info.error ?? "생성 실패"), "gen");
            if (info.error !== "취소했습니다.") notify(info.error ?? "생성에 실패했습니다.");
          }
        } catch (e) {
          if (e instanceof Error && /찾을 수 없습니다|서버에 없습니다/.test(e.message)) commit(q => place(q, null, e.message), "gen");
        } finally { busy.current.delete(job.id); }
      }
      if (!stop) timer = setTimeout(tick, 2000);
    }
    let timer = setTimeout(tick, 500);
    return () => { stop = true; clearTimeout(timer); };
  }, []);
  return null;
}

// ---------- prompts ----------

const castOf = (g: GenState, s: GenScene) => s.characters.map(n => g.characters.find(c => c.name === n)).filter((c): c is GenCharacter => !!c?.ref);
const sameRefs = (a: string[] = [], b: string[] = []) => a.join() === b.join();

function framePrompt(g: GenState, s: GenScene) {
  const cast = castOf(g, s);
  let prompt = `${g.styleEn ? g.styleEn + ". " : ""}${s.image_prompt}`;
  if (cast.length) prompt += ` Characters: ${cast.map((c, i) => `${c.name} is the character in reference image ${i + 1}`).join("; ")}.`
    + " Keep every character's face, hair, body shape, outfit and colors exactly as in the reference images.";
  return { prompt: prompt + " Single frame of a video, no text, no captions, no watermark.", refs: cast.map(c => c.ref!) };
}
const motionPrompt = (g: GenState, s: GenScene) =>
  `${s.motion_prompt} ${g.styleEn ? "Style: " + g.styleEn + "." : ""} Keep the characters consistent with the first frame; smooth, natural motion.`;

// ---------- UI ----------

function Thumb({ asset, className }: { asset?: string; className?: string }) {
  const { project: p } = useEditor();
  const a = p.assets.find(x => x.id === asset);
  return a?.thumbs[0] ? <img className={className} src={a.thumbs[Math.min(1, a.thumbs.length - 1)]} alt="" /> : <div className={"ph " + (className ?? "")} />;
}
function Clip({ asset }: { asset: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => { void urlOf(asset).then(setUrl).catch(() => undefined); }, [asset]);
  return url ? <video src={url} controls loop playsInline preload="metadata" /> : <div className="ph" />;
}

/** One job's live state: queue position, elapsed time, last log line, cancel. */
function JobLine({ job, typical }: { job?: GenJob; typical: string }) {
  const info = useJob(job?.id);
  const [, tick] = useState(0);
  const active = job && (job.status === "queued" || job.status === "running");
  useEffect(() => { if (!active) return; const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, [active]);
  if (!job) return null;
  if (job.status === "error") return <p className="job err">⚠ {job.error}</p>;
  if (!active) return null;
  const running = info?.status === "running";
  return <p className="job"><span className="spin" />
    {running ? `만드는 중 ${clock(info!.running)} · 보통 ${typical}` : info?.queue_position != null ? `대기열 ${info.queue_position + 1}번째` : "보내는 중"}
    {info?.logs?.length ? <small> · {info.logs[info.logs.length - 1].slice(0, 60)}</small> : null}
    <button type="button" className="ghost" onClick={() => void api(`/gen/jobs/${job.id}/cancel`, {})}>취소</button></p>;
}

function KeySetup({ done }: { done(s: Status): void }) {
  const [key, setKey] = useState(""), [err, setErr] = useState("");
  return <div className="gen-key">
    <h3>fal.ai 키 연결</h3>
    <ol>
      <li><a href="https://fal.ai/dashboard" target="_blank" rel="noreferrer">fal.ai</a>에 가입하고 결제 수단(또는 크레딧)을 등록합니다.</li>
      <li>대시보드의 <b>API Keys</b>에서 키를 만들고 전체를 복사합니다.</li>
      <li>아래에 붙여넣습니다. 키는 이 서버의 내 계정에만 저장되고 브라우저로 다시 보내지 않습니다.</li>
    </ol>
    <p className="hint">캐릭터 그림과 장면 그림은 생성을 위해 fal.ai로 전송됩니다. 사용한 만큼 fal.ai에서 요금이 청구됩니다.</p>
    <form className="row" onSubmit={async e => {
      e.preventDefault(); setErr("");
      try { done(await api<Status>("/gen/key", { key })); } catch (x) { setErr(x instanceof Error ? x.message : "저장하지 못했습니다."); }
    }}>
      <input type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder="fal.ai API 키" aria-label="fal.ai API 키" />
      <button type="submit" className="primary" disabled={!key.trim()}>저장</button>
    </form>
    {err && <p role="alert">{err}</p>}
  </div>;
}

// ---------- the wizard ----------

const STEPS = ["기획", "캐릭터", "장면 그림", "영상", "완성"] as const;
type Ask = (body: Record<string, unknown>, signal: AbortSignal) => Promise<JobInfo>;
const orderImage: Ask = (body, signal) => api<JobInfo>("/gen/image", body, signal);
const orderVideo: Ask = (body, signal) => api<JobInfo>("/gen/video", body, signal);
const active = (j?: GenJob) => !!j && (j.status === "queued" || j.status === "running");
const remember = (job: JobInfo, extra: Partial<GenJob> = {}): GenJob => { live.set(job.id, job); publish(); return { id: job.id, kind: job.kind, status: job.status, ...extra }; };

/** Characters the story uses (all of them when no scene names any). */
function needed(g: GenState) {
  const names = new Set(g.scenes.filter(s => !s.own).flatMap(s => s.characters));
  return names.size ? g.characters.filter(c => names.has(c.name)) : g.characters;
}
function stepDone(g: GenState, i: number) {
  if (i === 0) return g.scenes.length > 0;
  if (i === 1) return g.scenes.length > 0 && needed(g).every(c => c.ref);
  if (i === 2) return g.scenes.length > 0 && g.scenes.every(s => s.own || s.frame);
  if (i === 3) return g.scenes.length > 0 && g.scenes.every(s => s.own || s.draft || s.final);
  return false;
}
const take = (s: GenScene) => s.own ?? (s.use && s[s.use] ? s[s.use]! : s.final ?? s.draft ?? s.frame);
const takeKind = (s: GenScene) => s.own ? undefined : s.use && s[s.use] ? s.use : s.final ? "final" : s.draft ? "draft" : s.frame ? "frame" : undefined;
const ownScene = (a: Asset): GenScene => ({ key: "o" + uid().slice(0, 7), title: a.name.replace(/\.\w+$/, "").slice(0, 40), setting: "", action: "", camera: "",
  characters: [], line: "", seconds: a.kind === "video" ? Math.max(1, Math.round(a.duration)) : 4, image_prompt: "", motion_prompt: "", frames: [], jobs: {}, own: a.id });
const toOwn = (s: GenScene, a: Asset): GenScene => ({ ...s, own: a.id, seconds: a.kind === "video" ? Math.max(1, Math.round(a.duration)) : s.seconds });

/** Picks one of the project's own videos/photos, or brings a new one in from the computer. */
function OwnPicker({ pick, close }: { pick(a: Asset): void; close(): void }) {
  const { project: p } = useEditor();
  const importNow = useImportNow();
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const list = p.assets.filter(a => (a.kind === "video" || a.kind === "image") && a.origin !== "generated");
  async function bring(files: File[]) {
    setBusy(true);
    try { const [a] = await importNow(files.slice(0, 1).map(f => ({ blob: f, name: f.name }))); if (a) pick(a); } finally { setBusy(false); }
  }
  const drop = useFileDrop(files => void bring(files), f => { const k = kindOf(f.type, f.name); return k === "video" || k === "image"; });
  return <div className="own-picker" role="dialog" aria-label="내 영상 고르기" onClick={e => e.target === e.currentTarget && close()}>
    <div {...drop.props} className={"box" + (drop.over ? " over" : "")}>
      <header><h3>내 영상·사진 고르기</h3><button type="button" className="ghost" onClick={close}>닫기</button></header>
      {list.length ? <ul>{list.map(a => <li key={a.id}><button type="button" onClick={() => pick(a)}>
        {a.thumbs[0] ? <img src={a.thumbs[Math.floor(a.thumbs.length / 2)]} alt="" /> : <div className="ph" />}
        <span>{a.name}</span><small>{a.kind === "video" ? `영상 ${Math.round(a.duration)}초` : "사진"}</small></button></li>)}</ul>
        : <p className="hint">이 프로젝트에 가져온 영상·사진이 없어요.</p>}
      <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => file.current?.click()}>{busy ? "가져오는 중…" : "＋ 컴퓨터에서 가져오기"}</button>
        <span className="hint">또는 여기로 끌어다 놓기</span></div>
      <input ref={file} hidden type="file" accept="video/*,image/*" onChange={e => { const f = [...(e.target.files ?? [])]; e.target.value = ""; if (f.length) void bring(f); }} />
    </div>
  </div>;
}

/** A scene that shows the user's own clip: nothing to generate. */
function OwnCard({ s, n }: { s: GenScene; n: number }) {
  const { project: p, setGen } = useGen();
  const a = p.assets.find(x => x.id === s.own);
  return <li className="gen-scene own">
    <SceneHead s={s} n={n} />
    <SceneMedia asset={s.own} video={a?.kind === "video"} tag="내 영상" own />
    <p className="job ok">내가 준 {a?.kind === "video" ? "영상" : "사진"}을 그대로 씁니다. 만들 것이 없어요.</p>
    {s.action && <p className="what"><b>내용</b> {s.action}</p>}
    <button type="button" className="ghost" onClick={() => setGen(x => mapScene(x, s.key, y => ({ ...y, own: undefined })))}>AI 생성 장면으로 바꾸기</button>
  </li>;
}
const TAKE = { final: "고품질 영상", draft: "초안 영상", frame: "그림" } as const;

function useGen() {
  const ed = useEditor();
  const g = ed.project.gen ?? newGen(ed.project.prompt);
  const setGen = (f: (g: GenState) => GenState, key?: string) => ed.commit(q => setGenIn(q, f), key);
  return { ...ed, g, setGen };
}

type Live = { started: number; step: string; thought?: string; titles: string[] };
function LiveCard({ live: l }: { live: Live }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, []);
  return <div className="live"><header><span className="spin" /><b>{l.step}</b><span>{clock((Date.now() - l.started) / 1000)}</span></header>
    {l.thought && <p className="thought">“{l.thought.trim().slice(-260)}”</p>}
    {!!l.titles.length && <ol className="live-scenes">{l.titles.map((t, i) => <li key={i}><span>{i + 1}</span><em>{t}</em></li>)}</ol>}</div>;
}

function Chat({ lines, placeholder, send, disabled }: { lines: { role: string; text: string }[]; placeholder: string; send(text: string): void; disabled?: boolean }) {
  const [text, setText] = useState("");
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [lines.length]);
  const go = () => { if (text.trim() && !disabled) { send(text.trim()); setText(""); } };
  return <div className="gen-chat">
    {!!lines.length && <ol ref={list} className="chat">{lines.map((c, i) => <li key={i} className={c.role}>{c.text}</li>)}</ol>}
    <form className="ask" onSubmit={e => { e.preventDefault(); go(); }}>
      <textarea rows={2} maxLength={1500} value={text} onChange={e => setText(e.target.value)} placeholder={placeholder}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); go(); } }} />
      <button type="submit" className="primary" disabled={!text.trim() || disabled}>보내기</button>
    </form>
  </div>;
}

// ① 기획

function PlanStep() {
  const { project: p, g, setGen, task } = useGen();
  const [liveStory, setLiveStory] = useState<Live | null>(null);
  function writeStory(instruction = "") {
    if (instruction) setGen(x => ({ ...x, chat: [...x.chat, { role: "user", text: instruction }] }));
    void task(g.scenes.length ? "AI가 스토리를 고치는 중" : "AI가 스토리를 쓰는 중", async signal => {
      setLiveStory({ started: Date.now(), step: "아이디어 보내는 중", titles: [] });
      try {
        const characters = await Promise.all(g.characters.map(async c => ({ name: c.name, description: c.description, image: c.ref ? await jpeg(c.ref, 512) : c.photo ? await jpeg(c.photo, 512) : undefined })));
        const own = await Promise.all(g.scenes.filter(s => s.own).map(async s => {
          const a = p.assets.find(x => x.id === s.own);
          const image = a?.kind === "image" ? await jpeg(a.id, 512) : a?.thumbs.length ? a.thumbs[Math.floor(a.thumbs.length / 2)].split(",")[1] : undefined;
          return { key: s.key, name: a?.name ?? s.title, kind: a?.kind === "video" ? "video" : "image", seconds: a?.duration ?? 0, note: s.ownNote ?? "", image };
        }));
        const current = g.scenes.some(s => !s.own) ? JSON.stringify({ title: g.title, style: g.styleEn,
          scenes: g.scenes.map(({ frames, frame, draft, final, jobs, drawnWith, drawnRefs, videoFrom, use, ...rest }) => rest) }) : "";
        const r = await api<StoryAnswer>("/gen/story", { idea: g.idea, style: GEN_STYLES[g.style], ratio: p.ratio, seconds: g.seconds, characters,
          story: current, instruction, history: g.chat.slice(-6), own }, signal, (e: AIProgress) => setLiveStory(l => l && ({
            ...l, step: e.stage === "thinking" ? "생각하는 중" : e.stage === "writing" ? "장면 쓰는 중" : e.stage === "checking" ? "확인하는 중" : l.step,
            thought: e.thought ?? l.thought, titles: Array.isArray(e.partial?.scenes) ? e.partial.scenes.map((x: any) => x?.title).filter(Boolean) : l.titles,
          })));
        setGen(x => {
          const old = new Map(x.scenes.map(s => [s.key, s]));
          const known = new Set(x.characters.map(c => c.name));
          const added: GenCharacter[] = r.cast.filter(c => !known.has(c.name)).map(c => ({ id: uid(), name: c.name, description: c.description, role: c.role, candidates: [], chat: [] }));
          return { ...x, title: r.title, styleEn: r.style, chat: [...x.chat, { role: "ai", text: r.reply }],
            characters: [...x.characters.map(c => { const m = r.cast.find(k => k.name === c.name); return m && !c.description.trim() ? { ...c, description: m.description, role: m.role } : { ...c, role: m?.role ?? c.role }; }), ...added],
            scenes: [...r.scenes.map(s => { const o = old.get(s.key); return o ? { ...o, ...s, ...(o.own ? { seconds: o.seconds, characters: [] } : {}) } : { ...s, frames: [], jobs: {} }; }),
              ...x.scenes.filter(s => s.own && !r.scenes.some(n => n.key === s.key))] };   // never lose the user's own clips
        }, "gen");
      } finally { setLiveStory(null); }
    });
  }
  const [picking, setPicking] = useState<string | "new" | null>(null);
  const pickOwn = (a: Asset) => { setGen(x => picking === "new" || !picking ? { ...x, scenes: [...x.scenes, ownScene(a)] } : mapScene(x, picking, s => toOwn(s, a))); setPicking(null); };
  const move = (i: number, d: number) => setGen(x => { const sc = [...x.scenes]; const [m] = sc.splice(i, 1); sc.splice(i + d, 0, m); return { ...x, scenes: sc }; });
  const setScene = (key: string, f: (s: GenScene) => GenScene, k = "") => setGen(x => mapScene(x, key, f), "gen:" + key + k);
  return <div className="step-plan">
    <section className="col">
      <label className="field">어떤 영상인가요?<textarea rows={5} maxLength={4000} value={g.idea} onChange={e => setGen(x => ({ ...x, idea: e.target.value }), "gen:idea")}
        placeholder="예) 우리 딸 지우가 숲속 무대에서 친구 토끼와 신나게 춤추다가 함께 인사하는 30초 영상" /></label>
      <Chips<GenStyle> label="화풍" value={g.style} options={GEN_STYLES} onChange={v => setGen(x => ({ ...x, style: v }), "gen:style")} />
      <div className="row">
        <label className="field">길이<select value={g.seconds} onChange={e => setGen(x => ({ ...x, seconds: Number(e.target.value) }))}>
          {[15, 30, 45, 60, 90].map(v => <option key={v} value={v}>{v}초</option>)}</select></label>
        <span className="hint">화면 {p.ratio}</span>
      </div>
      <Toggle label="영상에 소리(효과음) 넣기 — 초안 모델만" checked={g.sound} onChange={v => setGen(x => ({ ...x, sound: v }))} />
      <button type="button" className="primary" disabled={!g.idea.trim() || !!liveStory} onClick={() => {
        if (g.scenes.some(s => !s.own) && !confirm("스토리를 처음부터 다시 쓸까요? 같은 장면의 그림·영상은 남겨 둡니다.")) return;
        writeStory();
      }}>{g.scenes.some(s => !s.own) ? "스토리 다시 쓰기" : "✨ 스토리 만들기"}</button>
      <button type="button" onClick={() => setPicking("new")}>＋ 내 영상·사진을 장면으로 넣기</button>
      {g.scenes.some(s => s.own) && <p className="hint">내 영상 {g.scenes.filter(s => s.own).length}개를 넣었어요. 스토리를 만들면 AI가 이 장면들을 보고 앞뒤 생성 장면을 이어 줍니다.</p>}
      {liveStory && <LiveCard live={liveStory} />}
      {!!g.scenes.length && <Chat lines={g.chat} disabled={!!liveStory} send={writeStory}
        placeholder="AI에게 고쳐 달라고 하세요. 예) 3번 장면을 해변으로, 마지막에 둘이 하이파이브" />}
    </section>
    <section className="outline">
      {!g.scenes.length ? <p className="empty">아이디어를 적고 ‘스토리 만들기’를 누르면<br />AI가 장면별 배경·동작·대사를 짜 드려요.</p> : <>
        <h3>{g.title || "제목 없음"} <small>{g.scenes.length}장면 · {g.scenes.reduce((n, s) => n + s.seconds, 0)}초</small></h3>
        {!!g.characters.length && <p className="cast-line">등장: {g.characters.map(c => <span key={c.id}>{c.name}{c.role ? ` (${c.role})` : ""}</span>)}</p>}
        <ol className="plan-scenes">{g.scenes.map((s, i) => <li key={s.key}>
          <header><b>{i + 1}</b><input value={s.title} maxLength={40} aria-label="장면 제목" onChange={e => setScene(s.key, x => ({ ...x, title: e.target.value }), "t")} />
            {s.own && p.assets.find(a => a.id === s.own)?.kind === "video" ? <span className="hint">{s.seconds}초</span>
              : <select value={s.seconds} aria-label="장면 길이" onChange={e => setScene(s.key, x => ({ ...x, seconds: Number(e.target.value) }))}>
              {[3, 4, 5, 6, 8, 10].map(v => <option key={v} value={v}>{v}초</option>)}</select>}
            <button type="button" className="ghost" disabled={!i} aria-label="위로" onClick={() => move(i, -1)}>↑</button>
            <button type="button" className="ghost" disabled={i === g.scenes.length - 1} aria-label="아래로" onClick={() => move(i, 1)}>↓</button>
            <button type="button" className="ghost danger" aria-label="장면 삭제" onClick={() => confirm("이 장면을 뺄까요?") && setGen(x => ({ ...x, scenes: x.scenes.filter(y => y.key !== s.key) }))}>✕</button></header>
          {s.own ? <>
            <div className="own-row"><Thumb asset={s.own} /><span className="badge">내 영상</span>
              <button type="button" className="ghost" onClick={() => setPicking(s.key)}>바꾸기</button>
              <button type="button" className="ghost" onClick={() => setScene(s.key, x => ({ ...x, own: undefined }))}>AI 생성으로</button></div>
            <label>메모<textarea rows={2} maxLength={300} value={s.ownNote ?? ""} placeholder="이 영상에 무엇이 나오는지 (AI가 앞뒤 장면을 맞출 때 참고)"
              onChange={e => setScene(s.key, x => ({ ...x, ownNote: e.target.value }), "n")} /></label>
            {s.action && <p className="what"><b>AI가 본 내용</b> {s.action}</p>}
          </> : <>
          <button type="button" className="link" onClick={() => setPicking(s.key)}>이 장면을 내 영상으로 바꾸기</button>
          <label>배경<textarea rows={1} value={s.setting} onChange={e => setScene(s.key, x => ({ ...x, setting: e.target.value }), "s")} /></label>
          <label>동작<textarea rows={2} value={s.action} onChange={e => setScene(s.key, x => ({ ...x, action: e.target.value }), "a")} /></label>
          <label>대사<input value={s.line} maxLength={200} placeholder="(없음)" onChange={e => setScene(s.key, x => ({ ...x, line: e.target.value }), "l")} /></label>
          <details><summary>AI용 프롬프트 (영어)</summary>
            <label>그림<textarea rows={3} value={s.image_prompt} onChange={e => setScene(s.key, x => ({ ...x, image_prompt: e.target.value }), "i")} /></label>
            <label>움직임<textarea rows={3} value={s.motion_prompt} onChange={e => setScene(s.key, x => ({ ...x, motion_prompt: e.target.value }), "m")} /></label>
          </details></>}
        </li>)}</ol>
        <div className="row"><button type="button" className="ghost" onClick={() => setPicking("new")}>＋ 내 영상 장면</button>
        <button type="button" className="ghost" onClick={() => setGen(x => ({ ...x, scenes: [...x.scenes, { key: "n" + uid().slice(0, 6), title: "새 장면", setting: "", action: "", camera: "", characters: x.characters.map(c => c.name), line: "", seconds: 5, image_prompt: "", motion_prompt: "", frames: [], jobs: {} }] }))}>＋ AI 생성 장면</button></div>
      </>}
    </section>
    {picking && <OwnPicker pick={pickOwn} close={() => setPicking(null)} />}
  </div>;
}

// ② 캐릭터

function CharacterStep({ status }: { status: Status }) {
  const { g, setGen } = useGen();
  const [sel, setSel] = useState<string>();
  const [name, setName] = useState("");
  const c = g.characters.find(x => x.id === sel) ?? g.characters[0];
  const need = new Set(needed(g).map(x => x.id));
  return <div className="step-chars">
    <section className="col">
      <h3>등장 캐릭터</h3>
      <ul className="char-tabs">{g.characters.map(x => <li key={x.id}>
        <button type="button" aria-pressed={x.id === c?.id} onClick={() => setSel(x.id)}>
          <Thumb asset={x.ref ?? x.latest?.[0] ?? x.photo} />
          <span><b>{x.name}</b><small>{x.ref ? "✓ 정해짐" : active(x.job) ? "만드는 중…" : x.latest?.length ? "후보 중에서 고르세요" : need.has(x.id) ? "아직 없음" : "이 스토리엔 안 나옴"}</small></span>
        </button></li>)}</ul>
      <form className="row" onSubmit={e => { e.preventDefault(); if (!name.trim()) return; const id = uid();
        setGen(x => ({ ...x, characters: [...x.characters, { id, name: name.trim(), description: "", candidates: [], chat: [] }] })); setSel(id); setName(""); }}>
        <input value={name} maxLength={40} onChange={e => setName(e.target.value)} placeholder="캐릭터 추가 (이름)" aria-label="새 캐릭터 이름" />
        <button type="submit" disabled={!name.trim()}>추가</button>
      </form>
      <p className="hint">스토리에서 정한 캐릭터가 여기 나와요. 사진·그림을 주거나 설명을 고친 뒤 후보 3개 중에서 고르고, 마음에 안 들면 말로 고쳐 달라고 하세요.</p>
    </section>
    {c ? <CharacterEditor key={c.id} c={c} status={status} /> : <p className="empty">캐릭터가 없어요. 왼쪽에서 추가하거나 ① 기획에서 스토리를 만드세요.</p>}
  </div>;
}

function CharacterEditor({ c, status }: { c: GenCharacter; status: Status }) {
  const { g, setGen, task, notify, commit } = useGen();
  const importNow = useImportNow();
  const file = useRef<HTMLInputElement>(null);
  const set = (f: (c: GenCharacter) => GenCharacter, key = "") => setGen(x => mapChar(x, c.id, f), key && "gen:" + c.id + key);
  const latest = c.latest ?? [];
  const older = c.candidates.filter(a => !latest.includes(a));
  const busy = active(c.job);
  async function addPhoto(f: File) {
    const [a] = await importNow([{ blob: f, name: `${c.name} 원본${f.name.match(/\.\w+$/)?.[0] ?? ".jpg"}` }]);
    if (a) set(x => ({ ...x, photo: a.id }));
  }
  const drop = useFileDrop(files => { if (files[0]) void addPhoto(files[0]); }, "image/*");
  function make() {
    void task("캐릭터 후보를 만드는 중", async (signal, st) => {
      st("AI가 캐릭터 모습을 정하는 중");
      const sheet = await api<Sheet>("/gen/character", { name: c.name, description: c.description, style: GEN_STYLES[g.style], photo: c.photo ? await jpeg(c.photo, 640) : undefined }, signal);
      st("후보 그림을 주문하는 중");
      const job = await orderImage({ prompt: sheet.prompt, refs: c.photo ? [await jpeg(c.photo, 1280)] : [], ratio: "3:4", count: 3, tag: "character" }, signal);
      set(x => ({ ...x, description: sheet.description || x.description, job: remember(job), chat: [...(x.chat ?? []), { role: "ai", text: sheet.reply || "후보 3개를 그리고 있어요. 마음에 드는 걸 고르세요." }] }));
    });
  }
  function revise(text: string) {
    const base = c.ref ?? latest[0];
    if (!base) { notify("먼저 후보를 만들어 주세요."); return; }
    set(x => ({ ...x, chat: [...(x.chat ?? []), { role: "user", text }] }));
    void task("캐릭터를 고치는 중", async (signal, st) => {
      st("AI가 고칠 점을 정리하는 중");
      const sheet = await api<Sheet>("/gen/character", { name: c.name, description: c.description, style: GEN_STYLES[g.style], current: await jpeg(base, 640), revise: text }, signal);
      st("고친 후보를 주문하는 중");
      const job = await orderImage({ prompt: sheet.prompt, refs: [await jpeg(base, 1280)], ratio: "3:4", count: 3, tag: "character" }, signal);
      set(x => ({ ...x, description: sheet.description || x.description, job: remember(job), chat: [...(x.chat ?? []), { role: "ai", text: sheet.reply || "고친 후보 3개를 그리고 있어요." }] }));
    });
  }
  return <section className="char-editor">
    <div className="row head">
      <input className="name" value={c.name} maxLength={40} aria-label="캐릭터 이름" onChange={e => {
        const name = e.target.value, old = c.name;
        commit(q => setGenIn(q, x => ({ ...mapChar(x, c.id, y => ({ ...y, name })), scenes: x.scenes.map(s => ({ ...s, characters: s.characters.map(n => n === old ? name : n) })) })), "gen:" + c.id + "name");
      }} />
      {c.role && <span className="hint">{c.role}</span>}
      <button type="button" className="ghost danger" onClick={() => confirm(`‘${c.name}’ 캐릭터를 뺄까요?`) && setGen(x => ({ ...x, characters: x.characters.filter(y => y.id !== c.id) }))}>캐릭터 빼기</button>
    </div>
    <div className="char-inputs">
      <div {...drop.props} className={"photo-drop" + (drop.over ? " over" : "")} onClick={() => file.current?.click()} role="button" tabIndex={0} aria-label="사진이나 그림 주기">
        {c.photo ? <Thumb asset={c.photo} /> : <span>＋ 사진·그림 주기<small>(선택 · 끌어다 놓기)</small></span>}
        <input ref={file} hidden type="file" accept="image/*" onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void addPhoto(f); }} />
      </div>
      <div className="desc">
        <label className="field">모습 설명<textarea rows={4} maxLength={600} value={c.description} onChange={e => set(x => ({ ...x, description: e.target.value }), "desc")}
          placeholder="예) 7살 여자아이, 노란 원피스, 양갈래 머리. 사진을 주면 비워 둬도 돼요." /></label>
        <div className="row">
          <button type="button" className="primary" disabled={busy || (!c.description.trim() && !c.photo)} onClick={make}>
            {c.candidates.length ? "새 후보 3개" : "후보 3개 만들기"} <small>{money(status.prices.image * 3)}</small></button>
          {c.photo && <button type="button" disabled={busy} onClick={() => set(x => ({ ...x, ref: x.photo, candidates: x.candidates.includes(x.photo!) ? x.candidates : [...x.candidates, x.photo!] }))}>이 사진 그대로 쓰기 <small>무료</small></button>}
          {c.photo && <button type="button" className="ghost" onClick={() => set(x => ({ ...x, photo: undefined }))}>사진 빼기</button>}
        </div>
      </div>
    </div>
    <JobLine job={c.job} typical="20초~1분" />
    {!!latest.length && <>
      <h4>후보 <small>마음에 드는 그림을 눌러 정하세요</small></h4>
      <div className="cands">{latest.map(a => <button key={a} type="button" aria-pressed={a === c.ref} onClick={() => set(x => ({ ...x, ref: a }))}>
        <Thumb asset={a} />{a === c.ref ? <em>✓ 이걸로 정함</em> : <em className="pick">이걸로 정하기</em>}</button>)}</div>
    </>}
    {!!older.length && <><h4>이전 후보</h4><div className="picks">{older.map(a =>
      <button key={a} type="button" aria-pressed={a === c.ref} onClick={() => set(x => ({ ...x, ref: a }))} title="이 그림으로 정하기"><Thumb asset={a} /></button>)}</div></>}
    <h4>AI에게 고쳐 달라고 하기 <small>{c.ref ? "정한 그림" : "첫 후보"}을 바탕으로 새 후보 3개 · {money(status.prices.image * 3)}</small></h4>
    <Chat lines={c.chat ?? []} disabled={busy || !(c.ref ?? latest[0])} send={revise} placeholder="예) 머리를 단발로, 옷은 파란 멜빵바지, 더 활짝 웃게" />
  </section>;
}

// ③ 장면 그림

function FrameStep({ status }: { status: Status }) {
  const { project: p, g, task } = useGen();
  return <div className="step-scenes">
    <ol className="gen-scenes">{g.scenes.map((s, i) => s.own ? <OwnCard key={s.key} s={s} n={i + 1} /> : <FrameCard key={s.key} s={s} n={i + 1} status={status} />)}</ol>
    {!g.scenes.length && <p className="empty">① 기획에서 스토리를 먼저 만드세요.</p>}
    <BatchBar label="그릴 장면" todo={g.scenes.filter(s => !s.own && !s.frame && !active(s.jobs.image))} cost={() => status.prices.image}
      run={(s, signal) => drawFrame(g, s, p.ratio, signal)} task={task} />
  </div>;
}

async function drawFrame(g: GenState, s: GenScene, ratio: string, signal: AbortSignal, edit?: { base: string; text: string }) {
  const { prompt, refs } = framePrompt(g, s);
  const body = edit
    ? { prompt: `Edit reference image 1 (the current frame of this video scene): ${edit.text}. Keep the art style, the composition and every character's look unless the request changes them.`
        + (refs.length ? ` Characters: ${castOf(g, s).map((c, i) => `${c.name} looks like reference image ${i + 2}`).join("; ")}.` : "") + " No text, no watermark.",
        refs: await Promise.all([edit.base, ...refs].map(r => jpeg(r, 1280))) }
    : { prompt, refs: await Promise.all(refs.map(r => jpeg(r, 1280))) };
  const job = await orderImage({ ...body, ratio, count: 1, tag: s.key }, signal);
  return { image: remember(job, { refs }) };
}

function FrameCard({ s, n, status }: { s: GenScene; n: number; status: Status }) {
  const { project: p, g, setGen, task } = useGen();
  const busy = active(s.jobs.image);
  const cast = castOf(g, s);
  const outdated = s.frame && ((s.drawnWith && s.drawnWith !== s.image_prompt) || (s.drawnRefs && !sameRefs(s.drawnRefs, cast.map(c => c.ref!))));
  const missing = s.characters.filter(n2 => !g.characters.find(c => c.name === n2)?.ref);
  const order = (edit?: { base: string; text: string }) => task(edit ? "장면 그림 고치는 중" : "장면 그림 주문", async signal => {
    const jobs = await drawFrame(g, s, p.ratio, signal, edit);
    setGen(x => mapScene(x, s.key, y => ({ ...y, jobs: { ...y.jobs, ...jobs } })));
  });
  return <li className="gen-scene">
    <SceneHead s={s} n={n} />
    <SceneMedia asset={s.frame} tag={s.frame && "첫 장면"} />
    {s.frames.length > 1 && <div className="picks">{s.frames.map(a =>
      <button key={a} type="button" aria-pressed={a === s.frame} onClick={() => setGen(x => mapScene(x, s.key, y => ({ ...y, frame: a })))}><Thumb asset={a} /></button>)}</div>}
    <JobLine job={s.jobs.image} typical="20초~1분" />
    {outdated && <p className="job warn">장면 설명이나 캐릭터가 바뀌었어요. 다시 그리면 반영됩니다.</p>}
    {!!missing.length && <p className="job warn">{missing.join(", ")}: ② 캐릭터에서 그림을 아직 정하지 않았어요.</p>}
    <p className="what"><b>배경</b> {s.setting}<br /><b>동작</b> {s.action}</p>
    <button type="button" disabled={busy} onClick={() => void order()}>{s.frame ? "새로 그리기" : "그리기"} <small>{money(status.prices.image)}</small></button>
    {s.frame && <Chat lines={[]} disabled={busy} send={text => void order({ base: s.frame!, text })} placeholder="이 그림 고치기. 예) 더 밝게, 지우를 화면 가운데로" />}
  </li>;
}

/** A scene's picture or clip, in the project's frame shape. */
function SceneMedia({ asset, video, tag, own }: { asset?: string; video?: boolean; tag?: string | false; own?: boolean }) {
  const { project: p } = useEditor();
  return <div className={"media" + (p.ratio === "9:16" || p.ratio === "4:5" ? " tall" : "")} style={{ aspectRatio: p.ratio.replace(":", " / ") }}>
    {video && asset ? <Clip asset={asset} /> : <Thumb asset={asset} />}{tag && <em className={"tag" + (own ? " own" : "")}>{tag}</em>}</div>;
}

function SceneHead({ s, n }: { s: GenScene; n: number }) {
  return <header><b>{n}</b><strong title={s.title}>{s.title}</strong><span className="hint">{s.seconds}초</span>
    {!!s.characters.length && <span className="hint">· {s.characters.join(", ")}</span>}</header>;
}

function BatchBar({ label, todo, cost, run, task }: { label: string; todo: GenScene[]; cost(s: GenScene): number;
  run(s: GenScene, signal: AbortSignal): Promise<Partial<GenScene["jobs"]>>; task: (l: string, r: (signal: AbortSignal, st: (s: string) => void) => Promise<void>) => Promise<void> }) {
  const { setGen } = useGen();
  if (!todo.length) return null;
  const total = todo.reduce((n, s) => n + cost(s), 0);
  return <div className="batch"><span>{label} {todo.length}개 남음</span>
    <button type="button" onClick={() => {
      if (!confirm(`${todo.length}개 장면을 한꺼번에 만들까요? 약 ${money(total)}이 듭니다.`)) return;
      void task("한꺼번에 주문하는 중", async (signal, st) => {
        for (const [i, s] of todo.entries()) {
          st(`주문하는 중 ${i + 1}/${todo.length}`);
          const jobs = await run(s, signal);
          setGen(x => mapScene(x, s.key, y => ({ ...y, jobs: { ...y.jobs, ...jobs } })));
        }
      });
    }}>남은 {todo.length}개 모두 만들기 <small>{money(total)}</small></button></div>;
}

// ④ 영상

async function animate(g: GenState, s: GenScene, quality: "draft" | "final", signal: AbortSignal) {
  const job = await orderVideo({ image: await jpeg(s.frame!, 1600), prompt: motionPrompt(g, s), seconds: s.seconds, quality, sound: g.sound, tag: s.key }, signal);
  return { [quality]: remember(job, { from: s.frame }) };
}

function VideoStep({ status }: { status: Status }) {
  const { g, task } = useGen();
  return <div className="step-scenes">
    <ol className="gen-scenes">{g.scenes.map((s, i) => s.own ? <OwnCard key={s.key} s={s} n={i + 1} /> : <VideoCard key={s.key} s={s} n={i + 1} status={status} />)}</ol>
    <BatchBar label="초안 영상이 없는 장면" todo={g.scenes.filter(s => !s.own && s.frame && !s.draft && !s.final && !active(s.jobs.draft))}
      cost={s => status.prices.draft_per_second * s.seconds} run={(s, signal) => animate(g, s, "draft", signal)} task={task} />
  </div>;
}

function VideoCard({ s, n, status }: { s: GenScene; n: number; status: Status }) {
  const { g, setGen, task } = useGen();
  const [open, setOpen] = useState(false);
  const video = s.final ?? s.draft;
  const outdated = video && s.videoFrom && s.frame !== s.videoFrom;
  const order = (q: "draft" | "final") => task(q === "draft" ? "초안 영상 주문" : "고품질 영상 주문", async signal => {
    const jobs = await animate(g, s, q, signal);
    setGen(x => mapScene(x, s.key, y => ({ ...y, jobs: { ...y.jobs, ...jobs } })));
  });
  const cost = { draft: status.prices.draft_per_second * s.seconds, final: status.prices.final_per_second * s.seconds };
  return <li className="gen-scene">
    <SceneHead s={s} n={n} />
    <SceneMedia asset={video ?? s.frame} video={!!video} tag={s.final ? "고품질" : s.draft ? "초안" : s.frame ? "그림만" : "그림 없음"} />
    <JobLine job={s.jobs.draft} typical="1~3분" />
    <JobLine job={s.jobs.final} typical="2~6분" />
    {outdated && <p className="job warn">첫 장면 그림이 바뀌었어요. 영상을 다시 만들면 반영됩니다.</p>}
    {!s.frame && <p className="job warn">③ 장면 그림을 먼저 그려 주세요.</p>}
    <p className="what"><b>동작</b> {s.action}</p>
    <div className="acts two">
      <button type="button" disabled={!s.frame || active(s.jobs.draft)} onClick={() => void order("draft")}>{s.draft ? "초안 다시" : "초안 영상"} <small>{money(cost.draft)}</small></button>
      <button type="button" className="primary" disabled={!s.frame || active(s.jobs.final)} onClick={() => {
        if (confirm(`고품질 영상(${s.seconds}초)을 만들까요? 약 ${money(cost.final)}이 듭니다.`)) void order("final");
      }}>고품질 <small>{money(cost.final)}</small></button>
    </div>
    <button type="button" className="link" onClick={() => setOpen(!open)}>{open ? "접기" : "움직임 고치기"}</button>
    {open && <div className="edit">
      <label className="field">동작 (설명)<textarea rows={2} value={s.action} onChange={e => setGen(x => mapScene(x, s.key, y => ({ ...y, action: e.target.value })), "gen:" + s.key + "a")} /></label>
      <label className="field">움직임 프롬프트 (영어, 영상 AI에 그대로 전달)<textarea rows={3} value={s.motion_prompt} onChange={e => setGen(x => mapScene(x, s.key, y => ({ ...y, motion_prompt: e.target.value })), "gen:" + s.key + "m")} /></label>
    </div>}
  </li>;
}

// ⑤ 완성

function FinishStep({ close }: { close(): void }) {
  const { project: p, g, setGen, commit, task, notify, select } = useGen();
  const importNow = useImportNow();
  const [mood, setMood] = useState<Mood | "none">("bright");
  function toTimeline() {
    const ready = g.scenes.filter(s => take(s));
    if (!ready.length) { notify("타임라인에 넣을 장면이 없습니다. ③에서 장면 그림을 먼저 그려 주세요."); return; }
    if ((p.main.length || p.subtitles.length) && !confirm("지금 타임라인을 AI 제작 결과로 바꿀까요? (실행 취소로 되돌릴 수 있습니다)")) return;
    void task("타임라인에 넣는 중", async (signal, st) => {
      const assets = new Map(p.assets.map(a => [a.id, a]));
      const main = ready.map(s => {
        const a = assets.get(take(s)!)!;
        if (s.own && a.kind === "video") return mediaClip(a, { transition: { type: "fade", duration: 0.4 } });     // with its own sound
        return a.kind === "video" ? mediaClip(a, { muted: !g.sound, transition: { type: "fade", duration: 0.4 }, out: a.duration })
          : mediaClip(a, { out: s.seconds, motion: "in", transition: { type: "fade", duration: 0.4 } });
      });
      const slots = layout(main);
      const subtitles = ready.flatMap((s, i) => s.line.trim() ? [{ id: uid(), start: slots[i].start + 0.2, end: slots[i].end - 0.2, text: s.line.trim() }] : []);
      let music: Asset | undefined;
      if (mood !== "none") {
        st("배경음악 만드는 중");
        [music] = await importNow([{ blob: await compose(mood, Math.ceil(slots.at(-1)!.end) + 1), name: `배경음악 · ${MOODS[mood]}.wav`, origin: "generated" }], undefined, signal);
      }
      commit(q => ({ ...q, name: g.title || q.name, main, subtitles, subtitleStyle: { ...q.subtitleStyle, enabled: subtitles.length > 0 },
        audio: music ? [...q.audio.filter(a => a.role !== "music"), { id: uid(), asset: music.id, start: 0, in: 0, duration: slots.at(-1)!.end, volume: 0.5, fadeIn: 1, fadeOut: 2, role: "music", duck: true }] : q.audio }));
      select(null); close();
      notify(`${ready.length}개 장면을 타임라인에 넣었습니다.`, "ok");
    });
  }
  const total = g.scenes.reduce((n, s) => n + (take(s) ? s.seconds : 0), 0);
  return <div className="step-finish">
    <ol className="finish-list">{g.scenes.map((s, i) => {
      const kinds = (["final", "draft", "frame"] as const).filter(k => s[k]);
      return <li key={s.key}>
        <b>{i + 1}</b><Thumb asset={s.own ?? s.frame} />
        <div><strong>{s.title}</strong><small>{s.seconds}초{s.line ? ` · “${s.line}”` : ""}</small></div>
        {s.own ? <span className="badge">내 영상</span> : kinds.length ? <select value={takeKind(s)} aria-label="넣을 결과" onChange={e => setGen(x => mapScene(x, s.key, y => ({ ...y, use: e.target.value as GenScene["use"] })))}>
          {kinds.map(k => <option key={k} value={k}>{TAKE[k]}</option>)}</select> : <span className="job warn">결과 없음 · 빠짐</span>}
      </li>;
    })}</ol>
    <footer>
      <span className="hint">약 {total}초 · 대사는 자막으로 들어갑니다</span>
      <label className="field">배경음악<select value={mood} onChange={e => setMood(e.target.value as Mood | "none")}>
        {Object.entries(MOODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="none">없음</option></select></label>
      <button type="button" className="primary" onClick={toTimeline}>타임라인에 넣고 편집하기 →</button>
    </footer>
  </div>;
}

// ---------- the dialog ----------

export function CreateStudio({ close }: { close(): void }) {
  const { g, setGen, notify } = useGen();
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<Status>();
  useEffect(() => { dialog.current?.showModal(); void apiGet<Status>("/gen/status").then(setStatus).catch(e => notify(e.message)); }, []);
  useEffect(() => { const t = setInterval(() => void apiGet<Status>("/gen/status").then(setStatus).catch(() => undefined), 15000); return () => clearInterval(t); }, []);
  const step = g.step ?? 0, reached = Math.max(g.reached ?? 0, step);
  const go = (i: number) => setGen(x => ({ ...x, step: i, reached: Math.max(x.reached ?? 0, i) }));
  function next() {
    if (step === 0 && !g.scenes.length) { notify("먼저 스토리를 만들어 주세요."); return; }
    if (step === 1) {
      const missing = needed(g).filter(c => !c.ref);
      if (missing.length && !confirm(`${missing.map(c => c.name).join(", ")}의 그림을 아직 정하지 않았어요. 그래도 넘어갈까요? (그 캐릭터는 장면마다 모습이 달라질 수 있어요)`)) return;
    }
    if (step === 2 && g.scenes.some(s => !s.own && !s.frame) && !confirm("그림이 없는 장면이 있어요. 그 장면은 영상을 만들 수 없어요. 넘어갈까요?")) return;
    go(step + 1);
  }
  const running = pendingJobs(g).length;
  const NEXT = ["다음: 캐릭터 정하기", "다음: 장면 그림", "다음: 영상 만들기", "다음: 완성"];
  return <dialog ref={dialog} className="modal create" aria-label="AI 제작실" onCancel={e => { e.preventDefault(); close(); }}>
    <header>
      <h2>AI 제작실 {g.title && <small>· {g.title}</small>}</h2>
      {status?.key_set && <nav className="stepper" aria-label="단계">{STEPS.map((label, i) =>
        <button key={label} type="button" aria-current={i === step ? "step" : undefined} disabled={i > reached}
          className={stepDone(g, i) ? "done" : ""} onClick={() => go(i)}>
          <b>{stepDone(g, i) && i !== step ? "✓" : i + 1}</b>{label}</button>)}</nav>}
      <span className="spent">{running ? <><span className="spin" /> 만드는 중 {running}개 · </> : null}이번 달 {status ? money(status.spent) : "…"}</span>
      <button type="button" className="ghost" onClick={close}>닫기</button>
    </header>
    {!status ? <p className="hint">불러오는 중…</p> : !status.key_set ? <KeySetup done={setStatus} /> : <>
      <div className="step-body">
        {step === 0 && <PlanStep />}
        {step === 1 && <CharacterStep status={status} />}
        {step === 2 && <FrameStep status={status} />}
        {step === 3 && <VideoStep status={status} />}
        {step === 4 && <FinishStep close={close} />}
      </div>
      <footer className="step-nav">
        <button type="button" className="ghost" disabled={!step} onClick={() => go(step - 1)}>← 이전: {STEPS[Math.max(0, step - 1)]}</button>
        <span className="hint">언제든 위 단계 이름을 눌러 앞 단계로 돌아가 고칠 수 있어요. 고친 내용은 다시 만들 때 반영됩니다.</span>
        {step < 4 && <button type="button" className="primary" onClick={next}>{NEXT[step]} →</button>}
      </footer>
    </>}
  </dialog>;
}

/** The rail tab: what is being made, and the button that opens the studio. */
export function CreatePanel({ open }: { open(): void }) {
  const { project: p } = useEditor();
  const g = p.gen;
  const running = pendingJobs(g).length;
  return <div className="create-panel">
    <p className="hint">① 기획 → ② 캐릭터 → ③ 장면 그림 → ④ 영상 → ⑤ 완성 순서로, AI와 함께 단계별로 만듭니다.</p>
    <button type="button" className="primary" onClick={open}>AI 제작실 열기</button>
    {g && <ul className="stats">
      <li>지금 단계: {STEPS[g.step ?? 0]}</li>
      <li>캐릭터 {g.characters.length}명 · 정함 {g.characters.filter(c => c.ref).length}</li>
      <li>장면 {g.scenes.length}개 · 그림 {g.scenes.filter(s => s.frame).length} · 영상 {g.scenes.filter(s => s.draft || s.final).length}</li>
      {running > 0 && <li><span className="spin" /> 만드는 중 {running}개</li>}
    </ul>}
    <p className="hint">생성은 fal.ai에서 하며 사용한 만큼 요금이 듭니다. 창을 닫거나 새로고침해도 서버에서 계속 만들고, 다시 열면 결과가 들어옵니다.</p>
  </div>;
}
