import { useEffect, useState, type RefObject } from "react";
import { api } from "../api/client";
import type { SessionDetail } from "../api/types";
import { PdfViewer } from "./PdfViewer";

export function RecordingMaterials({ session, player }: {
  session: SessionDetail; player: RefObject<HTMLAudioElement | null>;
}) {
  const names = session.materials.map(m => m.name).filter(n => /\.pdf$/i.test(n));
  const [open, setOpen] = useState(false);
  const [follow, setFollow] = useState(true);
  const [position, setPosition] = useState({ file: "", page: 1, note: "" });
  const marks = session.slide_marks;
  const current = position.file || names.find(n => n === session.deck) || names[0];
  useEffect(() => {
    const audio = player.current;
    if (!audio || !follow || !open) return;
    let last = -1;
    const sync = () => {
      const ms = audio.currentTime * 1000;
      let index = marks.length - 1;
      while (index >= 0 && marks[index].at_ms > ms) index--;
      if (index === last) return;
      last = index;
      const mark = marks[index];
      if (mark?.deck) setPosition({ file: mark.deck, page: mark.page, note: mark.note_id ?? "" });
      else if (mark && names.length === 1) setPosition({ file: names[0], page: mark.page, note: "" });
    };
    sync();
    audio.addEventListener("timeupdate", sync);
    audio.addEventListener("seeked", sync);
    return () => {
      audio.removeEventListener("timeupdate", sync);
      audio.removeEventListener("seeked", sync);
    };
  }, [player, open, follow, marks, session.materials]);

  if (!names.length) return null;
  return <section className="review-materials">
    <div className="row">
      <button className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "자료 닫기" : "강의자료 · 필기 보기"}</button>
      {open && <>
        <select aria-label="복습 자료" value={current} onChange={e => {
          setFollow(false);
          setPosition({ file: e.target.value, page: 1, note: "" });
        }}>
          {names.map(n => <option key={n}>{n}</option>)}
        </select>
        {session.audio_available && marks.some(m => m.deck || names.length === 1) &&
          <label><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)} /> 재생 위치 따라가기</label>}
      </>}
    </div>
    {open && <PdfViewer key={current} url={api.deckUrl(session.id, current)} courseId={session.deck_links?.find(d => d.filename === current)?.source_course_id ?? session.course_id}
      page={position.page} startNote={position.note} label={String} busy={null} error={null}
      seek={session.audio_available ? { session: session.id, to: ms => {
        const audio = player.current;
        if (!audio) return;
        audio.currentTime = ms / 1000;
        void audio.play().catch(() => undefined);
      } } : undefined}
      onPage={page => setPosition(pos => ({ ...pos, page }))} onBoundary={() => undefined} />}
  </section>;
}
