import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, fmtTime, today } from "../api/client";
import type { Course, CourseMaterials, Job, Lang, Material, SessionSummary } from "../api/types";
import { canShareTab, ensureMicPermission, listMics, micBlockedReason, type CaptureSource } from "../audio/capture";
import { recorder } from "../audio/recorder";
import { preopenPopout } from "../components/Popout";
import { DECK_ACCEPT, useDeckDrop } from "../deckDrop";
import { useLoad, useRecorder } from "../hooks";
import { liveWindow } from "../liveWindow";
import { Icon } from "../components/Icon";

/**
 * 실시간 녹음: folders (one per course) that can be made, renamed and deleted. Inside a folder,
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
  const recording = rec.active && !!rec.sessionId;

  const openFolder = (id: number | null) => setParams(id ? { folder: String(id) } : {});

  return (
    <div className="page">
      <div className="crumbs">
        <button className={`crumb${folder ? "" : " here"}`} onClick={() => openFolder(null)}>실시간 녹음</button>
        {folder && <><span className="crumb-sep">›</span><span className="crumb here">{folder.name}</span></>}
      </div>

      {recording && (
        <div className="banner live-banner">
          <span className="rec-dot" />
          <strong>녹음 중</strong>
          <span className="muted">다른 녹음은 지금 녹음을 끝낸 뒤에 시작할 수 있습니다.</span>
          <span className="spacer" />
          <button className="btn primary" onClick={() => rec.sessionId && liveWindow.open(rec.sessionId)}>녹음 창 보기</button>
          <button className="btn" onClick={() => nav(`/sessions/${rec.sessionId}`)}>원본 보기</button>
        </div>
      )}

      {!courses ? "불러오는 중…"
        : folderId && !folder ? (
          <div className="card empty">폴더가 없습니다. <button className="btn tiny" onClick={() => openFolder(null)}>폴더 목록</button></div>
        ) : folder ? (
          <FolderView key={folder.id} folder={folder} recording={recording} onChanged={reload}
            onDeleted={() => { openFolder(null); reload(); }} />
        ) : (
          <FolderGrid courses={courses} onOpen={openFolder} onChanged={reload} />
        )}
    </div>
  );
}

// ----------------------------------------------------------------------------- folder list

function FolderGrid({ courses, onOpen, onChanged }: { courses: Course[]; onOpen: (id: number) => void; onChanged: () => void }) {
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
        <h1>실시간 녹음</h1>
        <button className="btn primary" onClick={() => setAdding(true)}>＋ 새 폴더</button>
      </div>
      {err && <div className="banner error">{err}</div>}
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
            <span className={`lang lang-${c.language} folder-lang`}>{c.language === "ko" ? "한국어" : "영어"}</span>
            <div className="folder-actions" onClick={(e) => e.stopPropagation()}>
              <button className="btn tiny ghost" onClick={() => setRenaming(c.id)} title="이름 바꾸기"><Icon name="pencil" size={14} /></button>
              <button className="btn tiny ghost" onClick={() => remove(c)} title="삭제"><Icon name="trash" size={14} /></button>
            </div>
          </div>
        ))}
      </div>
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

function FolderView({ folder, recording, onChanged, onDeleted }: {
  folder: Course; recording: boolean; onChanged: () => void; onDeleted: () => void;
}) {
  const nav = useNavigate();
  const { data: sessions } = useLoad(() => api.sessions(folder.id), [folder.id]);
  const materials = useLoad(() => api.courseMaterials(folder.id), [folder.id], (d) => jobRunning(d.job));
  const [renaming, setRenaming] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const remove = async () => {
    const n = folder.session_count ?? 0;
    if (!confirm(`'${folder.name}' 폴더${n ? `와 안에 있는 녹음 ${n}개(원본·요약·정리 노트 포함)` : ""}를 지울까요? 되돌릴 수 없습니다.`)) return;
    try {
      await api.deleteCourse(folder.id);
      onDeleted();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <>
      <div className="page-head">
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
          <div className="row">
            <button className="btn" onClick={() => setRenaming(true)}><Icon name="pencil" /> 이름 바꾸기</button>
            <button className="btn danger-outline" onClick={remove}><Icon name="trash" /> 폴더 삭제</button>
          </div>
        )}
      </div>
      {err && <div className="banner error">{err}</div>}

      <div className="folder-layout">
        <NewRecording folder={folder} disabled={recording} files={materials.data?.files ?? []} />
        <div className="stack">
        <MaterialsCard folder={folder} data={materials.data} reload={materials.reload} onChanged={onChanged} />
        <section>
          <h2 className="list-group-title">이 폴더의 녹음 <span className="muted small">{sessions?.length ?? 0}개</span></h2>
          {sessions && sessions.length === 0 && <div className="card empty">아직 녹음이 없습니다. 왼쪽에서 녹음을 시작하세요.</div>}
          {sessions && sessions.length > 0 && (
            <div className="table-wrap">
              <table className="result-table">
                <thead><tr><th>날짜</th><th>길이</th><th className="c">원본</th><th className="c">요약</th><th className="c">정리</th></tr></thead>
                <tbody>
                  {sessions.map((s) => (
                    <tr key={s.id} onClick={() => nav(`/sessions/${s.id}`, { state: { fromList: true } })}>
                      <td className="nowrap">
                        {dayLabel(s.date)}{s.seq > 1 && <span className="muted small"> ({s.seq}번째)</span>}
                        {s.status === "recording" && <span className="status status-recording"> 녹음 중</span>}
                      </td>
                      <td className="nowrap">{s.duration_s ? fmtTime(s.duration_s * 1000) : "-"}</td>
                      <Mark on={!s.original_deleted && s.segment_count > 0} />
                      <Mark on={!!s.has_summary} />
                      <Mark on={!!s.has_notes} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        </div>
      </div>
    </>
  );
}

const jobRunning = (j: Job | null | undefined) => j?.status === "queued" || j?.status === "running";
const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1e3))}KB`);

/** Decks uploaded to the course (kept on the desktop) and the course glossary picked from them. */
function MaterialsCard({ folder, data, reload, onChanged }: {
  folder: Course; data: CourseMaterials | null; reload: () => void; onChanged: () => void;
}) {
  const { data: settings } = useLoad(api.settings, []);
  const [uploading, setUploading] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [glossary, setGlossary] = useState(folder.glossary);
  const [savingG, setSavingG] = useState(false);
  const files = data?.files ?? [];
  const job = data?.job ?? null;
  const running = jobRunning(job);

  // A finished glossary job changed the course: reload it, and show the new glossary unless it is being edited.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) onChanged();
    wasRunning.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  const shownGlossary = useRef(folder.glossary);
  useEffect(() => {
    setGlossary((g) => (g === shownGlossary.current ? folder.glossary : g));
    shownGlossary.current = folder.glossary;
  }, [folder.glossary]);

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
  const drop = useDeckDrop((f) => void upload([f]), (name) => setErr(`${name}: PDF 또는 PPT 파일만 올릴 수 있습니다.`));

  const saveGlossary = async () => {
    setSavingG(true);
    await act(() => api.patchCourse(folder.id, { glossary }));
    setSavingG(false);
    onChanged();
  };

  return (
    <section className="card stack-sm">
      <h2 className="list-group-title">수업 자료 <span className="muted small">{files.length}개</span></h2>
      <label className={`drop${drop.over ? " over" : ""}${uploading ? " busy" : ""}`} {...drop.handlers}>
        <input type="file" accept={DECK_ACCEPT} multiple disabled={!!uploading}
          onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ""; if (fs.length) void upload(fs); }} />
        {uploading ? <><Icon name="file" /> {uploading} 올리는 중…</> : <><Icon name="plus" /> PDF·PPT 올리기 (여러 개 가능)</>}
      </label>
      {err && <div className="error-text">{err}</div>}
      {files.length > 0 && (
        <ul className="mat-list">
          {files.map((f) => (
            <li key={`${f.origin}:${f.name}`}>
              <Icon name="file" size={14} />
              <span className="mat-name" title={f.name}>{f.name}</span>
              <span className="muted small nowrap">{fmtSize(f.size)}</span>
              {f.origin === "library" ? (
                <span className="row nowrap">
                  {settings?.anthropic_key_set && (
                    <button className="btn tiny ghost" disabled={running} title="이 자료에서 용어를 다시 골라 용어집에 넣기"
                      onClick={() => act(() => api.materialGlossary(folder.id, f.name))}><Icon name="sparkles" size={14} /></button>
                  )}
                  <button className="btn tiny ghost" title="삭제 (이미 녹음에 쓴 자료는 그 녹음에 남습니다)"
                    onClick={() => confirm(`'${f.name}'을(를) 수업 자료에서 지울까요?`) && act(() => api.deleteMaterial(folder.id, f.name))}>
                    <Icon name="trash" size={14} /></button>
                </span>
              ) : <span className="muted small nowrap">자료 폴더</span>}
            </li>
          ))}
        </ul>
      )}
      <small className="muted">녹음을 시작할 때 여기 있는 자료를 골라서 볼 수 있습니다. 파일은 데스크톱의 데이터 폴더에 저장됩니다.</small>

      <h3 className="mat-sub">용어집</h3>
      {job && (
        <div className={job.status === "error" ? "error-text" : "muted small"}>
          {running ? "용어 정리 중… " : ""}{job.message}
        </div>
      )}
      {settings && !settings.anthropic_key_set && (
        <small className="muted">설정에서 Claude API 키를 등록하면 자료를 올릴 때 전공 용어를 자동으로 골라 여기에 넣습니다.</small>
      )}
      <textarea rows={4} value={glossary} onChange={(e) => setGlossary(e.target.value)}
        placeholder="이 과목에 자주 나오는 전공 용어를 쉼표로 구분해서 (예: 세마포어(semaphore), 교착 상태(deadlock), TLB)" />
      <div className="row">
        <small className="muted">받아쓰기 정확도를 높이고 노트의 용어 표기에 쓰입니다. 받아쓰기에는 길이 제한 때문에 뒤쪽(최근에 넣은) 용어가 우선 쓰입니다.</small>
        <span className="spacer" />
        <button className="btn tiny primary nowrap" disabled={glossary === folder.glossary || savingG} onClick={saveGlossary}>
          {savingG ? "저장 중…" : "용어집 저장"}</button>
      </div>
    </section>
  );
}

const Mark = ({ on }: { on: boolean }) => <td className="c">{on ? <span className="mark-on"><Icon name="check" size={14} /></span> : <span className="doc-off">-</span>}</td>;

function NewRecording({ folder, disabled, files }: { folder: Course; disabled: boolean; files: Material[] }) {
  const nav = useNavigate();
  const [date, setDate] = useState(today());
  const [lang, setLang] = useState<Lang>(folder.language);
  const [source, setSource] = useState<CaptureSource>("mic");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState<string>("");
  const [deckFile, setDeckFile] = useState<File | null>(null);
  const [deckFolderName, setDeckFolderName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const deckDrop = useDeckDrop((f) => { setDeckFile(f); setDeckFolderName(""); setErr(null); },
    (name) => setErr(`${name}: PDF 또는 PPT 파일만 불러올 수 있습니다.`));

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
        if (deckFile) await api.uploadDeck(s.id, deckFile);
        else if (deckFolderName) await api.linkDeck(s.id, deckFolderName);
      } catch (e) {
        alert(`강의자료를 불러오지 못했습니다: ${(e as Error).message}\n녹음 화면에서 다시 불러올 수 있습니다.`);
      }
      if (source === "tab") popup = preopenPopout();
      // recording screen in its own window; this window shows the session (원본 as it is written)
      if (popup) {
        liveWindow.adopt(s.id);
        nav(`/sessions/${s.id}`);
      } else {
        nav(`/live/${s.id}`);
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
      <h2 className="list-group-title">새 녹음</h2>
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
        <span>강의자료 불러오기 <small>(선택)</small></span>
        {files.length > 0 && (
          <select value={deckFolderName} onChange={(e) => { setDeckFolderName(e.target.value); setDeckFile(null); }}>
            <option value="">수업 자료에서 고르기…</option>
            {files.map((f) => <option key={`${f.origin}:${f.name}`} value={f.name}>{f.name}</option>)}
          </select>
        )}
        <label className={`drop${deckDrop.over ? " over" : ""}`} {...deckDrop.handlers}>
          <input type="file" accept={DECK_ACCEPT}
            onChange={(e) => { setDeckFile(e.target.files?.[0] ?? null); setDeckFolderName(""); }} />
          {deckFile ? <><Icon name="file" /> {deckFile.name}</> : files.length > 0 ? "또는 다른 파일을 끌어다 놓거나 눌러서 선택" : "PDF·PPT 파일을 여기로 끌어다 놓거나 눌러서 선택"}
        </label>
        <small>불러오면 왼쪽에 자료, 오른쪽에 자막이 나오고, 넘기는 페이지가 [ 7-12 ]처럼 자막에 함께 저장됩니다.
          파일 이름의 숫자(예: Chapter7.pdf → 7)가 챕터 표시가 되며, 녹음 화면에서 바꿀 수 있습니다. 없어도 녹음은 됩니다.</small>
      </div>
      {err && <div className="error-text">{err}</div>}
      <div className="rec-start">
        <button className={`rec-btn record big${busy ? " busy" : ""}`} disabled={busy || disabled} onClick={start}
          aria-label="녹음 시작" title={disabled ? "지금 녹음을 끝낸 뒤에 시작할 수 있습니다" : busy ? "준비 중…" : "녹음 시작"}>
          <Icon name="play" size={28} className="play-nudge" />
        </button>
      </div>
      <small className="muted">녹음과 노트는 이 폴더({folder.name})에 저장됩니다.</small>
    </section>
  );
}
