import { useEffect, useRef, useState } from "react";
import { recordingHome } from "../routes";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, fmtTime, today } from "../api/client";
import { STATUS_LABELS, type Course, type CourseMaterials, type Job, type Lang, type SessionSummary } from "../api/types";
import { canShareTab, ensureMicPermission, listMics, micBlockedReason, type CaptureSource } from "../audio/capture";
import { recorder } from "../audio/recorder";
import { preopenPopout } from "../components/Popout";
import { DECK_ACCEPT, useDeckDrop } from "../deckDrop";
import { useLoad, useRecorder } from "../hooks";
import { liveWindow } from "../liveWindow";
import { Icon } from "../components/Icon";
import { MaterialLink } from "../components/MaterialLink";
import { DeckOrderList } from "../components/DeckOrderList";

/**
 * 수업 관리: folders (one per course) that can be made, renamed and deleted. Inside a folder,
 * 녹음 시작 records into it. The open folder is in the URL (?folder=<id>).
 */

/** "12월 9일 (수)" */
const dayLabel = (date: string) =>
  new Date(`${date}T00:00`).toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short" });

export function StartPage() {
  const rec = useRecorder();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const { data: courses, reload } = useLoad(api.courses, []);
  const folderId = Number(params.get("folder")) || null;
  const folder = courses?.find((c) => c.id === folderId) ?? null;
  const trail: Course[] = [];
  for (let item = folder; item && !trail.includes(item); item = courses?.find(c => c.id === item?.parent_id) ?? null) {
    trail.unshift(item);
  }
  const recording = rec.active && !!rec.sessionId;
  const preparing = params.get("new") === "1";

  const openFolder = (id: number | null) => setParams(id ? { folder: String(id) } : {});

  return (
    <div className="page course-page">
      <div className="crumbs">
        <button className={`crumb${folder ? "" : " here"}`} onClick={() => openFolder(null)}>수업 관리</button>
        {trail.map(c => <span key={c.id} className="crumb-path"><span className="crumb-sep">›</span>
          {preparing || c.id !== folder?.id ? <button className="crumb" onClick={() => openFolder(c.id)}>{c.name}</button>
            : <span className="crumb here">{c.name}</span>}
        </span>)}
        {folder && preparing && <><span className="crumb-sep">›</span><span className="crumb here">새 녹음</span></>}
      </div>

      {recording && (
        <div className="banner live-banner">
          <span className="rec-dot" />
          <strong>녹음 중</strong>
          <span className="muted">다른 녹음은 지금 녹음을 끝낸 뒤에 시작할 수 있습니다.</span>
          <span className="spacer" />
          <button className="btn primary" onClick={() => rec.sessionId && liveWindow.open(rec.sessionId)}>녹음 창 보기</button>
          <button className="btn" onClick={() => nav(`${recordingHome}/sessions/${rec.sessionId}`)}>원본 보기</button>
        </div>
      )}

      {!courses ? "불러오는 중…"
        : folderId && !folder ? (
          <div className="card empty">폴더가 없습니다. <button className="btn tiny" onClick={() => openFolder(null)}>폴더 목록</button></div>
        ) : folder ? (
          <FolderView key={folder.id} childrenFolders={courses.filter(c => c.parent_id === folder.id)}
            onOpen={openFolder} initialFile={params.get("file") ?? ""} folder={folder} recording={recording} preparing={preparing}
            onPrepare={(file) => setParams({ folder: String(folder.id), new: "1", ...(file ? { file } : {}) })} onChanged={reload}
            onDeleted={() => { openFolder(folder.parent_id ?? null); reload(); }} />
        ) : (
          <FolderGrid courses={courses.filter(c => !c.parent_id)} onOpen={openFolder} onChanged={reload} />
        )}
    </div>
  );
}

// ----------------------------------------------------------------------------- folder list

function FolderGrid({ courses, onOpen, onChanged }: { courses: Course[]; onOpen: (id: number) => void; onChanged: () => void }) {
  const recent = useLoad(() => api.courseRecordings(), [], pendingRecordings);
  const [adding, setAdding] = useState(courses.length === 0);
  const [renaming, setRenaming] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
      onChanged();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };

  const remove = (c: Course) => {
    const n = c.session_count ?? 0;
    if (!confirm(`'${c.name}' 폴더${n ? `와 안에 있는 녹음 ${n}개(원본·요약·정리 노트 포함)` : ""}를 지울까요? 되돌릴 수 없습니다.`)) return;
    void run(() => api.deleteCourse(c.id));
  };

  return (
    <>
      <div className="page-head">
        <h1>수업 관리</h1>
        <button className="btn primary" onClick={() => setAdding(true)}>＋ 새 폴더</button>
      </div>
      {err && <div className="banner error">{err}</div>}
      {recent.error && <p role="alert">{recent.error}</p>}
      <h2 className="list-group-title">과목 폴더 <span className="muted small">{courses.length}개</span></h2>
      <div className="folder-grid">
        {adding && (
          <FolderForm title="새 폴더" submit="만들기" onCancel={courses.length ? () => setAdding(false) : undefined}
            onSubmit={async (name, language) => {
              if (await run(() => api.createCourse(name, language))) setAdding(false);
            }} />
        )}
        {courses.map((c) => renaming === c.id ? (
          <FolderForm key={c.id} title="이름 바꾸기" submit="저장" initialName={c.name} initialLang={c.language}
            onCancel={() => setRenaming(null)}
            onSubmit={async (name, language) => {
              if (await run(() => api.patchCourse(c.id, { name, language }))) setRenaming(null);
            }} />
        ) : (
          <div key={c.id} className="folder-card" role="button" tabIndex={0} onClick={() => onOpen(c.id)}
            onKeyDown={(e) => e.key === "Enter" && onOpen(c.id)}>
            <div className="folder-icon"><Icon name="folder" size={22} /></div>
            <div className="folder-name">{c.name}</div>
            <div className="muted small">
              {c.session_count ? `녹음 ${c.session_count}개 · 최근 ${dayLabel(c.last_date!)}` : "비어 있음"}
            </div>
            {!!c.session_count && <span className="small course-time">누적 {fmtTime((c.total_s ?? 0) * 1000)}</span>}
            <span className={`lang lang-${c.language} folder-lang`}>{c.language === "ko" ? "한국어" : "영어"}</span>
            <div className="folder-actions" onClick={(e) => e.stopPropagation()}>
              <button className="btn tiny ghost" onClick={() => setRenaming(c.id)} title="이름 바꾸기"><Icon name="pencil" size={14} /></button>
              <button className="btn tiny ghost" onClick={() => remove(c)} title="삭제"><Icon name="trash" size={14} /></button>
            </div>
          </div>
        ))}
      </div>
      {recent.data && recent.data.length > 0 && <div className="course-columns">
        <CourseRecordings sessions={recent.data.slice(0, 5)} all />
        <SessionFiles sessions={recent.data.slice(0, 5)} recent />
      </div>}
      {courses.length === 0 && !adding && <div className="card empty">폴더가 없습니다. ＋ 새 폴더로 과목 폴더를 만드세요.</div>}
    </>
  );
}

function FolderForm({ title, submit, initialName = "", initialLang = "ko", onSubmit, onCancel }: {
  title: string; submit: string; initialName?: string; initialLang?: Lang;
  onSubmit: (name: string, language: Lang) => void; onCancel?: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [lang, setLang] = useState<Lang>(initialLang);
  return (
    <form className="folder-card editing" onSubmit={(e) => { e.preventDefault(); if (name.trim()) onSubmit(name.trim(), lang); }}>
      <div className="muted small">{title}</div>
      <input autoFocus placeholder="폴더 이름 (예: 자료구조)" value={name} onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onCancel?.()} />
      <select value={lang} onChange={(e) => setLang(e.target.value as Lang)} title="주로 쓰는 언어">
        <option value="ko">한국어 수업</option>
        <option value="en">영어 수업</option>
      </select>
      <div className="row">
        <button type="submit" className="btn primary tiny" disabled={!name.trim()}>{submit}</button>
        {onCancel && <button type="button" className="btn tiny ghost" onClick={onCancel}>취소</button>}
      </div>
    </form>
  );
}

// ----------------------------------------------------------------------------- inside a folder

function FolderView({ folder, recording, preparing, onPrepare, onChanged, onDeleted, childrenFolders, onOpen, initialFile }: {
  folder: Course; recording: boolean; preparing: boolean; onPrepare: (name?: string) => void; onChanged: () => void; onDeleted: () => void;
  childrenFolders: Course[]; onOpen: (id: number) => void; initialFile: string;
}) {
  const [addingChild, setAddingChild] = useState(false);
  const history = useLoad(() => api.courseRecordings(folder.id), [folder.id, preparing], pendingRecordings);
  const materials = useLoad(() => api.courseMaterials(folder.id), [folder.id], (d) => jobRunning(d.job));
  const [renaming, setRenaming] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const remove = async () => {
    const n = folder.session_count ?? 0;
    if (childrenFolders.length) { setErr("하위 폴더를 먼저 정리해 주세요."); return; }
    if (!confirm(`'${folder.name}' 폴더${n ? `와 안에 있는 녹음 ${n}개(원본·요약·정리 노트 포함)` : ""}를 지울까요? 되돌릴 수 없습니다.`)) return;
    try {
      await api.deleteCourse(folder.id);
      onDeleted();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  if (preparing) {
    return <div className="recording-setup stack">
      {materials.error && <p role="alert">{materials.error}</p>}
      <NewRecording folder={folder} disabled={recording} initialFile={initialFile} materials={materials.data} />
    </div>;
  }

  return (
    <>
      <div className="page-head course-header">
        {renaming ? (
          <FolderForm title="이름 바꾸기" submit="저장" initialName={folder.name} initialLang={folder.language}
            onCancel={() => setRenaming(false)}
            onSubmit={async (name, language) => {
              try {
                await api.patchCourse(folder.id, { name, language });
                setRenaming(false);
                onChanged();
              } catch (e) {
                setErr((e as Error).message);
              }
            }} />
        ) : (
          <h1 className="title-ico"><span className="folder-icon sm"><Icon name="folder" size={18} /></span>{folder.name}</h1>
        )}
        {!renaming && (
          <div className="row course-actions">
            <button className="btn primary" disabled={recording} onClick={() => onPrepare()}>
              <Icon name="mic" /> 녹음하기
            </button>
            <button className="btn" onClick={() => setAddingChild(true)}><Icon name="folder" /> 하위 폴더 추가</button>
            <button className="btn" onClick={() => setRenaming(true)}><Icon name="pencil" /> 이름 바꾸기</button>
            <button className="btn danger-outline" onClick={remove}><Icon name="trash" /> 폴더 삭제</button>
          </div>
        )}
      </div>
      {err && <div className="banner error">{err}</div>}

      <div className="stack">
        {(childrenFolders.length > 0 || addingChild) && <section>
          <h2 className="list-group-title">하위 폴더</h2>
          <div className="folder-grid">
            {addingChild && <FolderForm title="새 하위 폴더" submit="만들기" initialLang={folder.language}
              onCancel={() => setAddingChild(false)} onSubmit={async (name, language) => {
                try {
                  await api.createCourse(name, language, folder.id);
                  setAddingChild(false);
                  setErr(null);
                  onChanged();
                } catch (e) { setErr((e as Error).message); }
              }} />}
            {childrenFolders.map(child => <button key={child.id} className="folder-card subfolder" onClick={() => onOpen(child.id)}>
              <span className="folder-icon sm"><Icon name="folder" size={18} /></span>
              <span className="folder-name">{child.name}</span>
              <small className="muted">녹음 {child.session_count ?? 0}개</small>
            </button>)}
          </div>
        </section>}
        {history.error && <p role="alert">{history.error}</p>}
        {materials.error && <p role="alert">{materials.error}</p>}
        <div className="course-columns">
          <div className="stack">
            {history.data ? <CourseRecordings sessions={history.data} /> : <p role="status">녹음 목록을 불러오는 중…</p>}
            <SessionFiles sessions={history.data ?? []} />
          </div>
          <MaterialsCard folder={folder} data={materials.data} reload={materials.reload} onChanged={onChanged} onRecord={onPrepare} disabled={recording} />
        </div>
      </div>
    </>
  );
}

const pendingRecordings = (sessions: SessionSummary[]) =>
  sessions.some(s => ["recording", "recorded", "transcribing", "refining"].includes(s.status));

function SessionFiles({ sessions, recent = false }: { sessions: SessionSummary[]; recent?: boolean }) {
  const docs = sessions.flatMap(s => (s.pdf_names ?? []).map(name => ({ s, name })));
  return <section className="card stack-sm">
    <h2 className="list-group-title">{recent ? "최근 녹음 자료" : "녹음별 수업 자료"} <span className="muted small">{docs.length}개</span></h2>
    {!docs.length && <span className="muted small">녹음에 첨부한 자료가 없습니다.</span>}
    {docs.map(({ s, name }) => (
      <MaterialLink key={s.id + ":" + name} name={name} courseId={s.deck_links?.find(link => link.filename === name)?.source_course_id ?? s.course_id} url={api.deckUrl(s.id, name)}
        caption={`${recent ? s.course_name + " · " : ""}${dayLabel(s.date)}${s.seq > 1 ? " · " + s.seq + "번째" : ""}`} />
    ))}
  </section>;
}

function CourseRecordings({ sessions, all = false }: { sessions: SessionSummary[]; all?: boolean }) {
  return (
    <section className="course-history">
      <div className="page-head">
        <h2 className="list-group-title">{all ? "최근 녹음" : "녹음 목록"}</h2>
        {all && <Link to={`${recordingHome}/sessions`}>전체 보기</Link>}
      </div>
      {sessions.length === 0 ? <div className="card empty">이 과목에 저장된 녹음이 없습니다.</div> : (
        <div className="table-wrap">
          <table className="result-table">
            <thead><tr><th>{all ? "과목 · 날짜" : "날짜"}</th><th>길이</th><th>상태</th><th className="c">자막</th><th className="c">요약</th><th className="c">정리</th></tr></thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className="nowrap">
                    <Link to={`${recordingHome}/sessions/${s.id}`} state={{ fromList: true }}>
                      {all && `${s.course_name} · `}{dayLabel(s.date)}{s.seq > 1 && <span className="muted small"> ({s.seq}번째)</span>}
                    </Link>
                  </td>
                  <td className="nowrap">{s.duration_s ? fmtTime(s.duration_s * 1000) : "-"}</td>
                  <td><span className={`status status-${s.status}`}>{STATUS_LABELS[s.status]}</span></td>
                  <Mark session={s} tab="original" on={!s.original_deleted && s.segment_count > 0} />
                  <Mark session={s} tab="summary" on={!!s.has_summary} />
                  <Mark session={s} tab="notes" on={!!s.has_notes} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const jobRunning = (j: Job | null | undefined) => j?.status === "queued" || j?.status === "running";
const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1e3))}KB`);

/** Decks uploaded to the course (kept on the desktop) and the course glossary picked from them. */
function MaterialsCard({ folder, data, reload, onChanged, onRecord, disabled }: {
  folder: Course; onRecord: (name: string) => void; disabled: boolean; data: CourseMaterials | null; reload: () => void; onChanged: () => void;
}) {
  const { data: features } = useLoad(api.features, []);
  const [uploading, setUploading] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [description, setDescription] = useState(folder.description ?? "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [manual, setManual] = useState<string | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const files = data?.files ?? [];
  const job = data?.job ?? null;
  const running = jobRunning(job);

  // Reload the course even when a fast glossary job finishes before the first poll.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (!running && (wasRunning.current || job?.status === "done")) onChanged();
    wasRunning.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, job?.status, running]);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    reload();
  };

  const upload = async (list: File[]) => {
    setErr(null);
    for (const f of list) {
      setUploading(f.name);
      try {
        await api.uploadMaterial(folder.id, f);
      } catch (e) {
        setErr(`${f.name}: ${(e as Error).message}`);
      }
    }
    setUploading(null);
    reload();
  };
  const drop = useDeckDrop(list => { if (!uploading) void upload(list); }, (name) => setErr(`${name}: PDF 또는 PPT 파일만 올릴 수 있습니다.`));

  const saveDescription = async () => {
    setSaving(true);
    setErr(null);
    try {
      await api.patchCourse(folder.id, { description });
      setSaved(true);
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const uploadPlan = async (file: File) => {
    if (file.size > 10 * 1024 * 1024) { setErr("강의계획서는 10MB까지 올릴 수 있습니다."); return; }
    setPlanBusy(true);
    try {
      await act(() => api.uploadSyllabus(folder.id, file));
    } finally {
      setPlanBusy(false);
    }
  };

  const generateGlossary = async () => {
    setGenerating(true);
    setErr(null);
    try {
      setSaved(false);
      await api.generateGlossary(folder.id, description.trim());
      reload();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="stack course-side">
      <section className="card stack-sm">
        <h2 className="list-group-title">강의 설명</h2>
        <label className="field">
          <textarea aria-label="강의 설명" rows={3} maxLength={6000} disabled={saving || generating} value={description}
            onChange={e => { setDescription(e.target.value); setSaved(false); }}
            placeholder="예: 운영체제 수업입니다. 프로세스와 스레드의 차이, CPU 스케줄링 방식, 동시성 문제가 발생하는 상황을 다룹니다." />
          <small>설명은 따로 저장할 수 있습니다. AI 용어집을 만들 때 Claude API가 사용됩니다.</small>
        </label>
        <div className="row">
          <button className="btn" disabled={generating || saving || running || description === folder.description}
            onClick={saveDescription}>설명 저장</button>
          {saved && <small role="status">저장됨</small>}
          <button className="btn primary" disabled={running || saving || generating || !description.trim() || !features?.description_glossary_available}
            onClick={() => void generateGlossary()}>
            <Icon name="sparkles" /> {generating ? "요청 중…" : "AI 용어집 만들기"}
          </button>
          {features && !features.description_glossary_available &&
            <small className="muted">관리자가 Claude API 키를 등록한 후 이용할 수 있습니다.</small>}
        </div>
        <div className="syllabus-box stack-sm">
          <h3>강의계획서</h3>
          {data?.syllabus && <div className="row">
            <a className="mat-name" href={`/api/courses/${folder.id}/syllabus`} title={data.syllabus.name}>{data.syllabus.name}</a>
            <button className="btn tiny ghost" disabled={planBusy || running}
              onClick={() => confirm("저장된 강의계획서를 삭제할까요? 만들어 둔 용어는 유지됩니다.") &&
                void act(() => api.deleteSyllabus(folder.id))}>삭제</button>
          </div>}
          <label className="drop">
            <input type="file" accept=".pdf,.docx,.hwpx,.txt" disabled={planBusy || running}
              aria-label="강의계획서 업로드" onChange={e => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void uploadPlan(f);
              }} />
            {planBusy ? "저장 중…" : data?.syllabus ? "강의계획서 교체" : "강의계획서 올리기"}
          </label>
          <small className="muted">PDF · DOCX · HWPX · TXT, 최대 10MB</small>
          {data?.syllabus && <>
            <button className="btn primary" disabled={running || planBusy || generating || !features?.description_glossary_available}
              onClick={() => void act(() => api.generateSyllabusGlossary(folder.id))}>
              <Icon name="sparkles" /> 계획서로 용어집 만들기
            </button>
            <small className="muted">생성 버튼을 누르면 강의계획서와 저장한 강의 설명을 Claude API로 전송합니다. 비용이 발생할 수 있습니다.</small>
          </>}
        </div>
        <small className="live-prompt-hint">저장된 용어는 이 폴더와 하위 폴더에서 실시간·정밀 받아쓰기에 사용됩니다. 녹음 중 변경하면 다음 인식부터 반영됩니다.</small>
        {job && (
          <div className={job.status === "error" ? "error-text" : "muted small"}>
            {running ? "용어 정리 중… " : ""}{job.message}
          </div>
        )}
        <details className="glossary-result">
          <summary>직접 용어 추가 · 수정</summary>
          <label className="field">
            <textarea rows={4} aria-label="이 폴더의 용어집" disabled={running || generating || saving}
              placeholder="쉼표나 줄바꿈으로 구분해 주세요." value={manual ?? folder.glossary}
              onChange={e => setManual(e.target.value)} />
            <small>이 폴더에 저장된 용어를 편집합니다. 상위 폴더의 용어는 해당 폴더에서 수정할 수 있습니다.</small>
          </label>
          <button className="btn tiny" disabled={manual === null || manual === folder.glossary || running || saving || generating}
            onClick={async () => {
              if (manual === null) return;
              setSaving(true);
              try {
                const updated = await api.patchCourse(folder.id, { glossary: manual.trim() });
                setManual(updated.glossary);
                reload();
                onChanged();
              } catch (e) { setErr((e as Error).message); }
              finally { setSaving(false); }
            }}>용어 저장</button>
        </details>
        {data?.effective_glossary && <details className="glossary-result">
          <summary>적용 용어집 보기 · 상위 폴더 포함</summary><p>{data.effective_glossary}</p>
        </details>}
      </section>
      {err && <div className="error-text" role="alert">{err}</div>}
      <section className="card stack-sm library-card">
        <h2 className="list-group-title">강의자료 <span className="muted small">{files.length}개</span></h2>
        <label className={`drop${drop.over ? " over" : ""}${uploading ? " busy" : ""}`} {...drop.handlers}>
          <input type="file" accept={DECK_ACCEPT} multiple disabled={!!uploading}
            onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ""; if (fs.length) void upload(fs); }} />
          {uploading ? <><Icon name="file" /> {uploading} 올리는 중…</> : <><Icon name="plus" /> PDF·PPT 올리기 (여러 개 가능)</>}
        </label>
        {features?.claude_available && <small className="muted">자료를 올리면 AI가 용어를 추출하며 API 비용이 발생할 수 있습니다.</small>}
        {!files.length && <small className="muted">{data ? "자료를 올리면 녹음할 때 바로 선택할 수 있습니다." : "자료를 불러오는 중…"}</small>}
        {files.length > 0 && (
          <DeckOrderList className="mat-list" names={files.map(file => file.name)} disabled={!!uploading}
            onOrder={async names => { await api.orderMaterials(folder.id, names); reload(); }}
            render={(_, index) => {
              const f = files[index];
              return <>
                <Icon name="file" size={14} />
                <MaterialLink name={f.name} courseId={folder.id} url={`/api/courses/${folder.id}/materials/${encodeURIComponent(f.name)}`} />
                <button className="btn tiny" title="이 자료로 녹음하기" disabled={disabled || !!uploading}
                  onClick={() => onRecord(f.name)}><Icon name="mic" size={14} /> 녹음</button>
                <span className="muted small nowrap">{fmtSize(f.size)}</span>
                {f.origin === "library" ? (
                  <span className="row nowrap">
                    {features?.claude_available && (
                      <button className="btn tiny ghost" disabled={running} title="이 자료에서 용어를 다시 골라 용어집에 넣기"
                        onClick={() => act(() => api.materialGlossary(folder.id, f.name))}><Icon name="sparkles" size={14} /></button>
                    )}
                    <button className="btn tiny ghost" title="삭제 (이미 녹음에 쓴 자료는 그 녹음에 남습니다)"
                      onClick={() => confirm(`'${f.name}'을(를) 수업 자료에서 지울까요?`) && act(() => api.deleteMaterial(folder.id, f.name))}>
                      <Icon name="trash" size={14} /></button>
                  </span>
                ) : <span className="muted small nowrap">자료 폴더</span>}
              </>;
            }} />
        )}
        {files.length > 1 && <small className="muted">끌어 놓거나 화살표로 순서를 바꾸세요. 녹음 중 마지막 장에서 다음을 누르면 다음 자료가 열립니다.</small>}
        {data?.ancestors?.map(group => group.files.length > 0 && <details key={group.id} className="ancestor-resources">
          <summary>상위 폴더 · {group.name} ({group.files.length})</summary>
          {group.files.map(f => <div className="row" key={f.name}>
            <Icon name="file" size={14} />
            <MaterialLink name={f.name} courseId={group.id}
              url={`/api/courses/${group.id}/materials/${encodeURIComponent(f.name)}`} />
          </div>)}
        </details>)}


      </section>
    </div>
  );
}

function Mark({ session, on, tab }: { session: SessionSummary; on: boolean; tab: "original" | "summary" | "notes" }) {
  const label = { original: "자막", summary: "요약", notes: "정리" }[tab];
  return <td className="c">{on
    ? <Link className="mark-on" state={{ fromList: true }} aria-label={`${session.date} ${label} 열기`}
        to={`${recordingHome}/sessions/${session.id}?tab=${tab}`}><Icon name="check" size={16} /></Link>
    : <span className="doc-off">-</span>}</td>;
}

function NewRecording({ folder, disabled, materials, initialFile }: { folder: Course; disabled: boolean; materials: CourseMaterials | null; initialFile: string }) {
  const nav = useNavigate();
  const [date, setDate] = useState(today());
  const [lang, setLang] = useState<Lang>(folder.language);
  const [source, setSource] = useState<CaptureSource>("mic");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState<string>("");
  const [deckFolderName, setDeckFolderName] = useState(initialFile);
  const [sourceId, setSourceId] = useState(folder.id);
  const groups = [{ id: folder.id, name: folder.name, files: materials?.files ?? [] },
    ...[...(materials?.ancestors ?? [])].reverse()];
  const glossary = materials?.effective_glossary ?? folder.glossary;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (source !== "mic") return;
    const blocked = micBlockedReason();
    if (blocked) { setErr(blocked); return; }
    ensureMicPermission().then(listMics).then(setMics).catch(() => setErr("마이크 권한을 허용해야 녹음할 수 있습니다."));
  }, [source]);

  const start = async () => {
    setBusy(true);
    setErr(null);
    // The recording screen always opens in its own window. Open it now, inside the click, or the
    // browser blocks it. For tab sharing the share picker comes first (the popup would cover it).
    let popup = source === "mic" ? preopenPopout() : null;
    try {
      // Session first, then capture inside this click (needed for tab sharing permission).
      const s: SessionSummary = await api.createSession({ course_id: folder.id, date, language: lang, source });
      try {
        await recorder.start(s.id, source, [], micId || undefined);
      } catch (e) {
        await api.stop(s.id).catch(() => undefined);
        throw e;
      }
      // Capture is running; load the deck afterwards (a failure here doesn't stop the recording).
      try {
        if (deckFolderName) await api.linkDeck(s.id, deckFolderName, sourceId);
      } catch (e) {
        alert(`강의자료를 불러오지 못했습니다: ${(e as Error).message}\n녹음 화면에서 다시 불러올 수 있습니다.`);
      }
      if (source === "tab") popup = preopenPopout();
      // recording screen in its own window; this window shows the session (원본 as it is written)
      if (popup) {
        liveWindow.adopt(s.id);
        nav(`${recordingHome}/sessions/${s.id}`);
      } else {
        nav(`${recordingHome}/live/${s.id}`);
      }
    } catch (e) {
      popup?.close();
      const msg = (e as Error).message;
      setErr(msg.includes("Permission") || msg.includes("NotAllowed") ? "권한이 거부되었거나 공유를 취소했습니다." : msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card stack new-rec">
      <h2 className="list-group-title">{folder.name} · 녹음 준비</h2>
      <div className="grid2">
        <label className="field">
          <span>날짜</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="field">
          <span>주 언어</span>
          <select value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
            <option value="ko">한국어</option>
            <option value="en">영어</option>
          </select>
          <small>수업 중 다른 언어로 바뀌면 자동으로 감지합니다.</small>
        </label>
      </div>
      <div className="field">
        <span>소리 가져올 곳</span>
        <div className="choice">
          <button className={`choice-item${source === "mic" ? " on" : ""}`} onClick={() => setSource("mic")}>
            <strong><Icon name="mic" /> 마이크</strong>
            <small>강의실 대면 수업</small>
          </button>
          {canShareTab && (
            <button className={`choice-item${source === "tab" ? " on" : ""}`} onClick={() => setSource("tab")}>
              <strong><Icon name="speaker" /> 노트북 소리 (탭 공유)</strong>
              <small>노트북에서 틀어놓은 온라인 강의</small>
            </button>
          )}
        </div>
      </div>
      {source === "mic" && mics.length > 0 && (
        <label className="field">
          <span>마이크</span>
          <select value={micId} onChange={(e) => setMicId(e.target.value)}>
            <option value="">기본 마이크</option>
            {mics.map((m) => <option key={m.deviceId} value={m.deviceId}>{m.label || m.deviceId}</option>)}
          </select>
        </label>
      )}
      {source === "tab" && (
        <div className="hint">
          시작하면 공유할 화면을 고르는 창이 뜹니다. <b>강의 영상이 열린 탭</b>을 고르고 <b>'탭 오디오도 공유'</b>를 켜두세요.
          노트북은 음소거해도 됩니다. 단, 영상 플레이어의 음소거 버튼은 누르지 마세요.
        </div>
      )}
      <div className="field">
        <span>이번 녹음에 쓸 자료 <small>(선택)</small></span>
        <select aria-label="녹음 강의자료" value={deckFolderName ? JSON.stringify([sourceId, deckFolderName]) : ""}
          onChange={e => {
            const [source, name] = e.target.value ? JSON.parse(e.target.value) : [folder.id, ""];
            setSourceId(source);
            setDeckFolderName(name);
          }}>
          <option value="">자료 없이 녹음</option>
          {groups.filter(g => g.files.length).map(group => <optgroup key={group.id}
            label={group.id === folder.id ? group.name : `상위 폴더 · ${group.name}`}>
            {group.files.map(f => <option key={f.name} value={JSON.stringify([group.id, f.name])}>{f.name}</option>)}
          </optgroup>)}
        </select>
        <small>이 폴더와 상위 폴더의 자료를 선택할 수 있습니다. 녹음은 현재 폴더에 저장됩니다.</small>
        <small className="muted">{glossary ? "상위 폴더를 포함한 용어집을 실시간 받아쓰기와 정밀 받아쓰기에 적용합니다." : "등록된 용어가 없습니다."}</small>
      </div>
      {err && <div className="error-text">{err}</div>}
      <div className="rec-start course-start">
        <button className="btn primary" disabled={busy || disabled} onClick={start}
          title={disabled ? "지금 녹음을 끝낸 뒤에 시작할 수 있습니다" : undefined}>
          <Icon name="mic" /> {busy ? "준비 중…" : "녹음 시작하기"}
        </button>
      </div>
      <small className="muted">녹음과 노트는 이 폴더({folder.name})에 저장됩니다.</small>
    </section>
  );
}
