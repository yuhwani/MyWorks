import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { recordingHome } from "../routes";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, deckPrefix, fmtTime, slideLabel } from "../api/client";
import type { Bookmark, LibraryFolder, SessionDetail } from "../api/types";
import type { CaptureSource } from "../audio/capture";
import { recorder, type RecorderState } from "../audio/recorder";
import { BackButton } from "../components/BackButton";
import { LevelMeter } from "../components/LevelMeter";
import { MaterialExplorer } from "../components/MaterialExplorer";
import { DeckOrderList } from "../components/DeckOrderList";
import { PdfViewer } from "../components/PdfViewer";
import { Transcript } from "../components/Transcript";
import { DECK_ACCEPT, useDeckDrop } from "../deckDrop";
import { useLoad, useRecorder } from "../hooks";
import { liveWindow, useLiveWindow } from "../liveWindow";
import { Icon } from "../components/Icon";

const CONN_LABEL = { connecting: "연결 중", open: "저장 중", reconnecting: "재연결 중 (녹음은 계속됨)", closed: "연결 안 됨" };

/** confirm() on the window the click happened in (the popup or this one). */
function ask(e: MouseEvent, msg: string) {
  const w = (e.currentTarget as HTMLElement).ownerDocument.defaultView ?? window;
  return w.confirm(msg);
}

/** /live/:id: the recording screen in this window, unless it is already open in the recording window. */
export function LivePage() {
  const id = Number(useParams().id);
  const liveWin = useLiveWindow();
  if (liveWin === id) {
    return (
      <div className="page">
        <h1>녹음 화면</h1>
        <div className="card stack-sm">
          <p>녹음 화면은 새 창에서 열려 있습니다. 이 창에서는 다른 페이지로 가도 녹음이 계속됩니다 (이 창을 닫거나 새로고침하지만 마세요).</p>
          <div className="row">
            <button className="btn primary" onClick={() => liveWindow.open(id)}>녹음 창 보기</button>
            <Link className="btn" to={`${recordingHome}/sessions/${id}`}>원본 보기</Link>
            <button className="btn ghost" onClick={() => liveWindow.close()}>이 창에서 보기</button>
          </div>
        </div>
      </div>
    );
  }
  return <div className="page live"><LiveScreen id={id} inPopup={false} /></div>;
}

/** The recording screen of one session: shown in the recording window or, as a fallback, in a page. */
export function LiveScreen({ id, inPopup }: { id: number; inPopup: boolean }) {
  const nav = useNavigate();
  const rec = useRecorder();
  const { data: session, reload, setData } = useLoad(() => api.session(id), [id]);
  const { data: features } = useLoad(api.features, []);
  const courseId = session?.course_id;
  const { data: courseMats, reload: reloadMaterials } = useLoad(() => (courseId ? api.courseMaterials(courseId) : Promise.resolve(null)), [courseId]);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [page, setPage] = useState(1);
  const [resumeNote, setResumeNote] = useState("");
  const [note, setNote] = useState({ id: "", index: 0 });
  const onNote = useCallback((id: string, index: number) => setNote({ id, index }), []);
  const [showTranscript, setShowTranscript] = useState(true);
  const [stopping, setStopping] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mine = rec.sessionId === id;
  const startedPage = useRef(false);

  // resume at the page the student was on
  useEffect(() => {
    if (session && !startedPage.current) {
      startedPage.current = true;
      const last = session.slide_marks[session.slide_marks.length - 1];
      if (last && (!last.deck || last.deck === session.deck)) {
        setPage(last.page);
        setResumeNote(last.note_id ?? "");
      }
    }
  }, [session]);

  // A swapped-in PDF is shown from the file itself at once; the upload runs behind it.
  const [localDeck, setLocalDeck] = useState<{ name: string; url: string; prefix: string; owner?: number | null } | null>(null);
  const [swapping, setSwapping] = useState<string | null>(null);
  // Free a swapped-in file's URL only once it is no longer shown (not when its name/prefix is updated).
  const localUrl = localDeck?.url;
  useEffect(() => () => { if (localUrl?.startsWith("blob:")) URL.revokeObjectURL(localUrl); }, [localUrl]);
  const deckName = localDeck?.name ?? session?.deck ?? null;
  const prefix = localDeck ? localDeck.prefix : session?.deck_prefix ?? null;
  const label = useCallback((p: number) => {
    const slide = slideLabel(prefix, p);
    return note.id ? `${slide} · 노트 ${note.index}` : slide;
  }, [prefix, note]);

  // tell the server which slide is open whenever it changes (and once recording is running)
  useEffect(() => {
    if (mine && rec.active && deckName && page > 0) recorder.setSlide(page, label(page), deckName, note.id);
  }, [mine, rec.active, deckName, page, label, note]);

  const onPage = useCallback((p: number) => setPage(p), []);

  if (!session) return <div className="card">불러오는 중…</div>;

  if (session.status !== "recording" && !mine) {
    return (
      <>
        {!inPopup && <BackButton />}
        <h1>{session.course_name} · {session.date}</h1>
        <div className="card stack-sm">
          <p>이 수업은 녹음이 끝났습니다.</p>
          <div className="row">
            <Link className="btn" to={`${recordingHome}/sessions/${id}`}>수업 보기</Link>
            {inPopup && <button className="btn ghost" onClick={() => liveWindow.close()}>창 닫기</button>}
          </div>
        </div>
      </>
    );
  }

  const resume = async (source: CaptureSource) => {
    setErr(null);
    try {
      await recorder.start(id, source, session.segments);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const star = async () => {
    const b = await api.bookmark(id, Math.round(rec.elapsedMs));
    setBookmarks((x) => [...x, b]);
  };

  const stop = async (e: MouseEvent) => {
    if (!ask(e, "녹음을 끝낼까요? 끝나면 정밀 받아쓰기가 자동으로 시작됩니다.")) return;
    setStopping(true);
    try {
      await recorder.stop();
      liveWindow.close();
      nav(`${recordingHome}/sessions/${id}`);
    } catch (er) {
      setErr((er as Error).message);
      setStopping(false);
    }
  };

  /** Swap the lecture deck mid-recording: recording and translation are not touched. */
  const saveOrder = async (names: string[]) => {
    await api.orderDecks(id, names);
    setData(current => current && { ...current, deck_order: names });
  };

  const loadDeck = async (files: File[], order: string[]) => {
    const [file, ...rest] = files;
    if (!file || swapping) return;
    setErr(null);
    const shown = file.name.toLowerCase().endsWith(".pdf")
      ? { name: file.name, url: URL.createObjectURL(file), prefix: deckPrefix(file.name) } : null;
    setResumeNote("");
    setNote({ id: "", index: 0 });
    if (shown) { setLocalDeck(shown); setPage(1); }
    setSwapping(`${file.name} 불러오는 중…`);
    let saved = false;
    try {
      const s = await api.uploadDeck(id, file);
      if (!s.deck) throw new Error("강의자료를 열 수 없습니다.");
      saved = true;
      setLocalDeck({ name: s.deck, url: shown?.url ?? api.deckUrl(id, s.deck), prefix: s.deck_prefix ?? "", owner: s.deck_course_id });
      if (!shown) setPage(1);
      const names = [s.deck];
      for (const extra of rest) {
        setSwapping(`${extra.name} 불러오는 중…`);
        names.push((await api.queueDeck(id, extra)).saved_deck);
      }
      if (rest.length || !order.includes(s.deck)) await saveOrder([...new Set([...names, ...order])]);
    } catch (e) {
      setErr((e as Error).message);
      if (!saved && shown) setLocalDeck(null);
    } finally {
      reload();
      setSwapping(null);
    }
  };

  const openDeck = async (name: string, used: boolean, last = false, source?: number) => {
    if (swapping) return;
    setErr(null);
    setSwapping(`${name} 불러오는 중…`);
    try {
      const s = used ? await api.switchDeck(id, name) : await api.linkDeck(id, name, source);
      if (!s.deck) throw new Error("강의자료를 열 수 없습니다.");
      setLocalDeck({ name: s.deck, url: api.deckUrl(id, s.deck), prefix: s.deck_prefix ?? "", owner: s.deck_course_id });
      setResumeNote("");
      setNote({ id: "", index: 0 });
      setPage(last ? 0 : 1);
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSwapping(null);
    }
  };

  const changePrefix = async (v: string) => {
    try {
      await api.setDeckPrefix(id, v);
      if (localDeck) setLocalDeck({ ...localDeck, prefix: v.trim() });
      reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <Workspace session={session} rec={rec} mine={mine} claudeAvailable={features?.claude_available ?? false} page={page} onPage={onPage} onNote={onNote} resumeNote={resumeNote}
      label={label} showTranscript={showTranscript} setShowTranscript={setShowTranscript}
      bookmarks={bookmarks} err={err} stopping={stopping} inPopup={inPopup}
      deckName={deckName} deckUrl={localDeck && localDeck.name === deckName ? localDeck.url : deckName ? api.deckUrl(id, deckName) : null}
      deckOwner={localDeck ? localDeck.owner ?? session.course_id : session.deck_course_id ?? session.course_id}
      deckPrefix={prefix} swapping={swapping} onOpenDeck={openDeck} onOrder={saveOrder}
      ancestors={courseMats?.ancestors ?? []} onRefreshLibrary={reloadMaterials}
      courseFiles={courseMats?.files.map((f) => f.name) ?? []}
      onStar={star} onStop={stop} onLoadDeck={loadDeck} onPrefix={changePrefix} onResume={resume}
      onPopout={() => {
        if (liveWindow.open(id)) nav(`${recordingHome}/sessions/${id}`);
        else setErr("팝업이 차단되었습니다. 주소창 오른쪽의 팝업 차단 아이콘에서 허용해 주세요.");
      }}
      onEndWithoutRecorder={async () => { await api.stop(id); liveWindow.close(); nav(`${recordingHome}/sessions/${id}`); }} />
  );
}

interface WsProps {
  session: SessionDetail;
  rec: RecorderState;
  mine: boolean;
  claudeAvailable: boolean;
  page: number;
  onPage: (p: number) => void;
  label: (p: number) => string;
  showTranscript: boolean;
  setShowTranscript: (v: boolean) => void;
  bookmarks: Bookmark[];
  err: string | null;
  stopping: boolean;
  inPopup: boolean;
  onStar: () => void;
  onStop: (e: MouseEvent) => void;
  onLoadDeck: (files: File[], order: string[]) => void;
  deckName: string | null;
  deckUrl: string | null;
  resumeNote: string;
  onNote: (id: string, index: number) => void;
  deckPrefix: string | null;
  swapping: string | null;
  onOpenDeck: (name: string, used: boolean, last?: boolean, source?: number) => void;
  ancestors: LibraryFolder[];
  deckOwner: number;
  onRefreshLibrary: () => void;
  onOrder: (names: string[]) => Promise<void>;
  courseFiles: string[];
  onPrefix: (v: string) => void;
  onResume: (s: CaptureSource) => void;
  onPopout: () => void;
  onEndWithoutRecorder: () => void;
}

function Workspace(p: WsProps) {
  const { session, rec, mine } = p;
  const recording = mine && rec.active;
  const segments = mine ? rec.segments : session.segments;
  const deck = p.deckName;
  const [prefix, setPrefix] = useState(p.deckPrefix ?? "");
  const [dropErr, setDropErr] = useState<string | null>(null);
  const [swapOpen, setSwapOpen] = useState(false);
  const take = (files: File[]) => {
    if (!files.length || p.swapping) return;
    setDropErr(null);
    setSwapOpen(false);
    p.onLoadDeck(files, sideDecks);
  };
  const reject = (name: string) => setDropErr(`${name}: PDF 또는 PPT 파일만 불러올 수 있습니다.`);
  const deckDrop = useDeckDrop(take, reject);
  const panelDrop = useDeckDrop(take, reject);
  useEffect(() => setPrefix(p.deckPrefix ?? ""), [p.deckPrefix]);
  const local = new Set(session.materials.map(m => m.name).filter(n => /\.pdf$/i.test(n)));
  if (deck) local.add(deck);
  // A linked presentation is stored in the session as its converted PDF.
  const resolve = (name: string) => {
    const pdf = name.replace(/\.(pptx?|odp)$/i, ".pdf");
    return local.has(pdf) ? pdf : name;
  };
  const links = session.deck_links ?? [];
  const selectedLink = links.find(l => l.filename === deck);
  // Folder references remain distinct even for equal basenames. No PDF is copied until opened.
  const sources = new Map<string, { cid: number; name: string }>();
  const aliases = new Map<string, string>();
  const folderFiles = (cid: number, names: string[]) => names.map(name => {
    const ref = `@${cid}/${name}`;
    const linked = links.find(l => l.source_course_id === cid && l.source_name === name);
    const id = linked?.filename ?? (cid === session.course_id && (!local.has(name) ||
      !links.some(l => l.filename === name)) ? resolve(name) : ref);
    aliases.set(ref, id);
    sources.set(id, { cid, name });
    return id;
  });
  const course = folderFiles(session.course_id, p.courseFiles);
  const parents = [...p.ancestors].reverse().flatMap(group => folderFiles(group.id, group.files.map(f => f.name)));
  const available = new Set([...Array.from(local).filter(n => !sources.has(n)), ...course, ...parents]);
  const ordered = (session.deck_order ?? []).map(n => aliases.get(n) ?? resolve(n)).filter(n => available.has(n));
  const sideDecks = [...new Set([...ordered, ...available])];
  const usedDecks = sideDecks.filter(n => local.has(n) && n !== deck);
  const index = deck ? sideDecks.indexOf(deck) : -1;
  const open = (name: string, last = false) => {
    if (!name || name === deck) return;
    const src = sources.get(name);
    if (local.has(name)) p.onOpenDeck(name, true, last);
    else if (src) p.onOpenDeck(src.name, false, last, src.cid);
  };
  const browser = <MaterialExplorer current={session.course_id} ancestors={p.ancestors}
    selected={deck ? (selectedLink?.source_course_id ?? p.deckOwner) + ":" + (selectedLink?.source_name ?? deck) : null}
    disabled={!!p.swapping} refresh={p.onRefreshLibrary} open={(cid, name) => {
      setSwapOpen(false);
      const inOrder = aliases.get(`@${cid}/${name}`);
      const linked = links.find(l => l.source_course_id === cid && l.source_name === name);
      if (inOrder) open(inOrder);
      else if (linked) open(linked.filename);
      else p.onOpenDeck(name, false, false, cid);
    }} />;
  const [sideOpen, setSideOpen] = useState(() => window.innerWidth >= 900);

  return (
    <div className="ws" {...deckDrop.handlers}>
      {swapOpen && (
        <div className="swap-backdrop" onClick={() => setSwapOpen(false)}>
          <div className="swap-panel card" onClick={(e) => e.stopPropagation()}>
            <div className="row"><h3>{deck ? "강의자료 교체" : "강의자료 불러오기"}</h3><span className="spacer" />
              <button className="btn tiny ghost" onClick={() => setSwapOpen(false)}>닫기</button></div>
            {browser}
            <label className={`drop big${panelDrop.over ? " over" : ""}`} {...panelDrop.handlers}>
              <Icon name="file" size={26} />
              <strong>새 강의자료를 여기로 끌어다 놓으세요</strong>
              <span>또는 눌러서 파일 선택 (PDF·PPT)</span>
              <input type="file" accept={DECK_ACCEPT} multiple onChange={e => take(Array.from(e.target.files ?? []))} />
            </label>
            {usedDecks.length > 0 && (
              <div className="stack-sm">
                <span className="muted small">이 수업에서 쓴 자료로 돌아가기</span>
                <div className="row">{usedDecks.map((n) => (
                  <button key={n} className="btn tiny" onClick={() => { setSwapOpen(false); open(n); }}><Icon name="file" size={13} /> {n}</button>
                ))}</div>
              </div>
            )}
            <span className="muted small">바꾸는 동안에도 녹음과 받아쓰기·번역은 그대로 계속됩니다. 새 자료는 1페이지부터 보이고, 파일 이름의 숫자가 챕터 표시가 됩니다.</span>
          </div>
        </div>
      )}
      {deckDrop.over && !swapOpen && (
        <div className="drop-overlay"><Icon name="file" size={20} /> 여기에 놓으면 강의자료로 불러옵니다{deck ? " (지금 자료를 바꿉니다)" : ""}</div>
      )}
      <div className="ws-head">
        <div className="ws-title">
          <strong>{session.course_name}</strong>
          <span className="muted small">{session.date} · {session.language === "ko" ? "한국어" : "영어"}</span>
        </div>
        {recording ? (
          <div className="live-controls">
            {rec.paused ? <span className="paused-dot"><Icon name="pause" size={14} /> 일시정지됨</span> : <span className="rec-dot" />}
            <span className="timer">{fmtTime(rec.elapsedMs)}</span>
            <LevelMeter rms={rec.level} />
            {rec.glossaryCount !== null && <span className="live-glossary" role="status"
              title="녹음 폴더와 상위 폴더에서 가져온 인식 힌트입니다. 긴 용어집은 일부만 사용될 수 있습니다.">
              {rec.glossaryCount > 0 ? `용어집 ${rec.glossaryCount}개 적용 중` : "등록된 용어 없음"}
            </span>}
            <span className={`conn conn-${rec.conn}`}>{CONN_LABEL[rec.conn]}</span>
            {rec.paused
              ? <button className="rec-btn play" onClick={() => recorder.resume()} aria-label="재개" title="재개"><Icon name="stop" size={14} /></button>
              : <button className="rec-btn pause" onClick={() => recorder.pause()} aria-label="일시정지" title="일시정지 (그동안은 녹음되지 않습니다)"><Icon name="pause" size={18} /></button>}
            <button className="btn star" onClick={p.onStar} title="지금 이 부분이 중요해요"><Icon name="star" size={14} /> 중요</button>
            <label className={`toggle${p.claudeAvailable ? "" : " disabled"}`}
              title={p.claudeAvailable ? "한국어가 아닌 문장을 Claude로 번역합니다" : "이 계정에서는 Claude 번역을 사용할 수 없습니다"}>
              <input type="checkbox" checked={rec.liveTranslate} disabled={!p.claudeAvailable}
                onChange={(e) => recorder.setLiveTranslate(e.target.checked)} />
              실시간 번역
            </label>
            <button className="btn danger" onClick={p.onStop} disabled={p.stopping}>{p.stopping ? (rec.finishing ? "마지막 문장 정리 중…" : "저장 중…") : <><Icon name="stop" size={12} /> 녹음 끝</>}</button>
          </div>
        ) : (
          <div className="live-controls">
            <span className="muted">녹음이 멈춘 상태입니다.</span>
            <button className="rec-btn record" onClick={() => p.onResume("mic")} aria-label="마이크로 이어서 녹음" title="마이크로 이어서 녹음 (재개)"><Icon name="stop" size={14} /></button>
            <button className="rec-btn tab" onClick={() => p.onResume("tab")} aria-label="탭 소리로 이어서 녹음" title="탭 소리로 이어서 녹음"><Icon name="speaker" size={18} /></button>
            <button className="btn danger" onClick={p.onEndWithoutRecorder}>녹음 끝내기</button>
          </div>
        )}
      </div>

      <div className="ws-tools">
        <button className={`btn tiny${sideOpen ? " on" : ""}`} onClick={() => setSideOpen(!sideOpen)} title="강의자료 목록">
          <Icon name="panelLeft" /> 자료 목록
        </button>
        <button className="btn tiny" onClick={() => setSwapOpen(true)}>
          <Icon name="file" /> {deck ? "강의자료 교체" : "강의자료 불러오기 (PDF·PPT, 끌어다 놓기 가능)"}
        </button>
        {p.swapping && <span className="swap-status small">{p.swapping}</span>}
        {deck && (
          <>
            <span className="muted small" title={deck}>{deck}</span>
            <label className="small row">
              챕터 표시
              <input className="prefix-input" value={prefix} placeholder="예: 7" onChange={(e) => setPrefix(e.target.value)}
                onBlur={() => prefix !== (p.deckPrefix ?? "") && p.onPrefix(prefix)} />
            </label>
            <button className="btn tiny" onClick={() => p.setShowTranscript(!p.showTranscript)}>
              <Icon name="panelRight" /> {p.showTranscript ? "자막 패널 닫기" : "자막 패널 열기"}
            </button>
          </>
        )}
        <span className="spacer" />
        {!p.inPopup && <button className="btn tiny" onClick={p.onPopout}>⧉ 새 창으로 열기</button>}
      </div>

      {mine && rec.error && <div className="banner error">{rec.error} <button className="btn tiny ghost" onClick={() => recorder.dismissError()}>닫기</button></div>}
      {mine && rec.notice && <div className="banner">{rec.notice}</div>}
      {mine && rec.sttLagMs > 5000 && <div className="banner">받아쓰기가 {Math.round(rec.sttLagMs / 1000)}초 밀려 있습니다. 녹음은 정상적으로 저장되고 있습니다.</div>}
      {p.err && <div className="banner error">{p.err}</div>}
      {dropErr && <div className="banner error">{dropErr}</div>}

      <div className="ws-row">
        {sideOpen && (
          <aside className="deck-side card">
            <div className="row"><strong>강의자료</strong><span className="spacer" />
              <button className="btn tiny ghost" onClick={() => setSideOpen(false)} aria-label="목록 닫기"><Icon name="chevronLeft" size={14} /></button></div>
            {!swapOpen && browser}
            {sideDecks.length > 0 && <strong className="small">녹음 자료 순서</strong>}
            {sideDecks.length > 1 && <small className="muted">끌어 놓거나 화살표로 순서 변경</small>}
            <DeckOrderList className="deck-list" names={sideDecks} disabled={!!p.swapping}
              onOrder={p.onOrder} render={name => {
                const src = sources.get(name);
                const parent = p.ancestors.find(a => a.id === src?.cid);
                const title = parent ? parent.name + " / " + src?.name : name;
                return (
                  <button className={name === deck ? "deck-open on" : "deck-open"} title={title}
                    disabled={!!p.swapping} onClick={() => open(name)}>
                    <span>{title}</span>
                  </button>
                );
              }} />
            <button className="btn tiny" onClick={() => setSwapOpen(true)}><Icon name="plus" size={14} /> 다른 파일 불러오기</button>
          </aside>
        )}
        <div className={`ws-body${deck ? " with-deck" : ""}${deck && !p.showTranscript ? " no-transcript" : ""}`}>
          {deck && (
            <PdfViewer startNote={p.resumeNote} courseId={p.deckOwner} clock={() => {
                const r = recorder.state;
                return r.sessionId === session.id && r.active && !r.paused ? { session: session.id, ms: Math.round(r.elapsedMs) } : null;
              }} onNote={p.onNote} url={p.deckUrl!} page={p.page} onPage={p.onPage} label={p.label}
              previous={sideDecks[index - 1]} next={sideDecks[index + 1]} busy={p.swapping} error={p.err}
              onBoundary={direction => open(sideDecks[index + direction], direction < 0)} />
          )}
          {(!deck || p.showTranscript) && (
            <Transcript segments={segments} partial={mine ? rec.partial : null} bookmarks={p.bookmarks} autoScroll
              currentSlide={deck && p.page ? p.label(p.page) : null} onSegmentUpdate={(s) => recorder.updateSegment(s)} />
          )}
        </div>
      </div>
    </div>
  );
}
