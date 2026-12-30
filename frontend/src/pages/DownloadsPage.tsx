import { useMemo, useState } from "react";
import { api, fmtTime } from "../api/client";
import type { SessionSummary } from "../api/types";
import { useLoad } from "../hooks";
import { Icon } from "../components/Icon";

/**
 * 스크립트 다운로드: pick recordings (by folder, or one by one) and document kinds, then get
 * them as one .zip, or click a single document to get just that .txt.
 */

const KINDS = [
  { key: "original", label: "원본" },
  { key: "summary", label: "요약 노트" },
  { key: "notes", label: "정리 노트" },
] as const;
type Kind = (typeof KINDS)[number]["key"];

const has = (s: SessionSummary, k: Kind) =>
  k === "original" ? !s.original_deleted && s.segment_count > 0 : k === "summary" ? !!s.has_summary : !!s.has_notes;

const dayLabel = (date: string) =>
  new Date(`${date}T00:00`).toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short" });

export function DownloadsPage() {
  const { data: sessions } = useLoad(() => api.sessions(), []);
  const [folder, setFolder] = useState<string>("");
  const [kinds, setKinds] = useState<Set<Kind>>(new Set(["original", "summary", "notes"]));
  const [picked, setPicked] = useState<Set<number>>(new Set());
  // Folders start closed; the arrow opens one to pick its recordings one by one.
  const [open, setOpen] = useState<Set<string>>(new Set());

  const done = (sessions ?? []).filter((s) => s.status === "done" || s.status === "error");
  const folders = useMemo(() => [...new Set(done.map((s) => s.course_name))].sort((a, b) => a.localeCompare(b, "ko")), [done]);
  const shown = done.filter((s) => !folder || s.course_name === folder);
  const groups = useMemo(() => {
    const m = new Map<string, SessionSummary[]>();
    shown.forEach((s) => m.set(s.course_name, [...(m.get(s.course_name) ?? []), s]));
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], "ko"));
  }, [shown]);

  const toggle = <T,>(set: Set<T>, v: T) => {
    const n = new Set(set);
    if (n.has(v)) n.delete(v);
    else n.add(v);
    return n;
  };
  const setMany = (ids: number[], on: boolean) => {
    const n = new Set(picked);
    ids.forEach((id) => (on ? n.add(id) : n.delete(id)));
    setPicked(n);
  };

  const chosen = shown.filter((s) => picked.has(s.id));
  // A document kind none of the chosen recordings has yet (e.g. 요약 노트 not made) can't be picked.
  const ready = (k: Kind) => chosen.filter((s) => has(s, k)).length;
  const usable = (k: Kind) => !chosen.length || ready(k) > 0;
  const want = [...kinds].filter(usable);
  const files = chosen.reduce((n, s) => n + want.filter((k) => has(s, k)).length, 0);
  const allShown = shown.length > 0 && shown.every((s) => picked.has(s.id));

  return (
    <div className="page">
      <h1>스크립트 다운로드</h1>

      <section className="search-box">
        <div className="search-form">
          <label className="sf-label">폴더</label>
          <div className="sf-field">
            <select className="sf-wide" value={folder} onChange={(e) => setFolder(e.target.value)}>
              <option value="">전체 폴더</option>
              {folders.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </div>
          <label className="sf-label">받을 문서</label>
          <div className="sf-field sf-radios">
            {KINDS.map((k) => {
              const ok = usable(k.key), n = ready(k.key);
              return (
                <label key={k.key} className={`radio${ok ? "" : " disabled"}`}
                  title={ok ? undefined : `선택한 수업에 아직 ${k.label}${k.key === "original" ? "이" : "가"} 없습니다`}>
                  <input type="checkbox" disabled={!ok} checked={ok && kinds.has(k.key)} onChange={() => setKinds(toggle(kinds, k.key))} /> {k.label}
                  {ok && chosen.length > 0 && n < chosen.length && <span className="muted small"> ({n}/{chosen.length}개)</span>}
                </label>
              );
            })}
          </div>
          <span />
          <div className="sf-field">
            <a className={`btn primary${files ? "" : " disabled-link"}`} aria-disabled={!files}
              href={files ? api.zipUrl(chosen.map((s) => s.id), want) : undefined} download
              title={files ? `수업 ${chosen.length}개 · 파일 ${files}개 (.zip: 문서 종류 / 수업 폴더 / 녹음)` : "받을 수업을 고르세요"}>
              <Icon name="download" /> 다운로드
            </a>
            {picked.size > 0 && <button className="btn ghost" onClick={() => setPicked(new Set())}>선택 해제</button>}
          </div>
        </div>
      </section>

      {!sessions ? "불러오는 중…" : shown.length === 0 ? (
        <div className="card empty">받을 수 있는 수업이 없습니다. 녹음이 끝나고 정밀 받아쓰기가 끝난 수업이 여기에 나옵니다.</div>
      ) : (
        <div className="table-wrap">
          <table className="result-table dl-table">
            <thead>
              <tr>
                <th className="c"><input type="checkbox" checked={allShown} onChange={(e) => setMany(shown.map((s) => s.id), e.target.checked)}
                  title="모두 선택" /></th>
                <th>폴더</th><th>날짜</th><th>길이</th>
                {KINDS.map((k) => <th key={k.key} className="c">{k.label}</th>)}
              </tr>
            </thead>
            <tbody>
              {groups.map(([name, list]) => {
                const allIn = list.every((s) => picked.has(s.id));
                const count = list.filter((s) => picked.has(s.id)).length;
                const expanded = open.has(name);
                return [
                  <tr key={`g-${name}`} className="dl-group" onClick={() => setMany(list.map((s) => s.id), !allIn)}>
                    <td className="c"><input type="checkbox" checked={allIn} readOnly aria-label={`${name} 전체 선택`}
                      ref={(el) => { if (el) el.indeterminate = count > 0 && !allIn; }} /></td>
                    <td colSpan={3 + KINDS.length}>
                      <button type="button" className="dl-fold" aria-expanded={expanded}
                        aria-label={expanded ? `${name} 접기` : `${name} 펼치기`} title={expanded ? "접기" : "녹음 목록 펼치기"}
                        onClick={(e) => { e.stopPropagation(); setOpen(toggle(open, name)); }}>
                        <Icon name={expanded ? "chevronDown" : "chevronRight"} size={16} />
                      </button>
                      <strong className="row-ico"><Icon name="folder" /> {name}</strong>{" "}
                      <span className="muted small">{list.length}개{count > 0 && ` · ${count}개 선택`}</span>
                    </td>
                  </tr>,
                  ...(expanded ? list : []).map((s) => (
                    <tr key={s.id} className={`dl-item${picked.has(s.id) ? " picked" : ""}`} onClick={() => setPicked(toggle(picked, s.id))}>
                      <td className="c"><input type="checkbox" checked={picked.has(s.id)} readOnly /></td>
                      <td className="muted">{s.course_name}</td>
                      <td className="nowrap">{dayLabel(s.date)}{s.seq > 1 && <span className="muted small"> ({s.seq}번째)</span>}</td>
                      <td className="nowrap">{s.duration_s ? fmtTime(s.duration_s * 1000) : "-"}</td>
                      {KINDS.map((k) => (
                        <td key={k.key} className="c" onClick={(e) => e.stopPropagation()}>
                          {has(s, k.key)
                            ? <a className="doc-pill" href={api.downloadUrl(s.id, k.key)} download title={`${k.label} .txt 받기`}><Icon name="download" size={13} /> .txt</a>
                            : <span className="doc-off">-</span>}
                        </td>
                      ))}
                    </tr>
                  )),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
