import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api/client";
import { dateKey, validDate } from "../familyDates";
import { openFamilyWindow, useCompleteFamilyWindow, useFamilyUpdate } from "../familyWindows";
import { useLoad } from "../hooks";
import { albumPath, albumUploadPath, calendarPath } from "../routes";

export const albumAccept = ".jpg,.jpeg,.png,.gif,.webp,.heic,.heif,.mp4,.m4v,.mov,.webm";

function albumDay(params: URLSearchParams) {
  const day = params.get("day") ?? "";
  return validDate(day) ? day : dateKey(new Date());
}

export function AlbumPage() {
  const [params, setParams] = useSearchParams();
  const day = albumDay(params);
  const dates = useLoad(api.albumDates, []);
  const media = useLoad(async () => ({ day, items: await api.album(day) }), [day]);
  const items = media.data?.day === day ? media.data.items : null;
  const [popupBlocked, setPopupBlocked] = useState(false);
  const uploadUrl = `${albumUploadPath}?day=${day}`;
  useFamilyUpdate(() => { media.reload(); dates.reload(); });

  function chooseDay(value: string) {
    if (!validDate(value)) return;
    setPopupBlocked(false);
    setParams({ day: value });
  }

  return (
    <section className="page family-album">
      <div className="page-head">
        <h1>사진첩</h1>
        <div className="row">
          <Link className="btn" to={`${calendarPath}?day=${day}`}>달력에서 날짜 보기</Link>
          <button className="btn primary" onClick={() => setPopupBlocked(!openFamilyWindow(uploadUrl))}>사진첩에 올리기</button>
        </div>
      </div>
      {popupBlocked && <p role="status">새 창이 차단되었습니다. <Link to={uploadUrl}>사진 업로드 화면 열기</Link></p>}
      <div className="card stack-sm album-date-controls">
        <label className="field">
          <span>사진첩 날짜</span>
          <input type="date" value={day} onChange={event => chooseDay(event.target.value)} />
        </label>
        {!!dates.data?.length && (
          <label className="field">
            <span>사진·동영상이 있는 날짜</span>
            <select value={dates.data.some(item => item.day === day) ? day : ""}
              onChange={event => chooseDay(event.target.value)}>
              <option value="">날짜 선택</option>
              {dates.data.map(item => <option key={item.day} value={item.day}>{item.day} ({item.count}개)</option>)}
            </select>
          </label>
        )}
      </div>
      <h2>{day} 사진첩</h2>
      {media.error ? <p role="alert">{media.error}</p>
        : !items ? <p role="status">사진첩을 불러오는 중…</p>
          : !items.length ? <div className="card empty">이 날짜에 올린 사진이나 동영상이 없습니다.</div> : (
            <div className="album-gallery">
              {items.map(item => {
                const url = api.albumMediaUrl(item.id);
                return (
                  <figure key={item.id} className="card album-item">
                    {item.media_type.startsWith("video/") ? (
                      <video src={url} controls preload="metadata" playsInline aria-label={item.filename} />
                    ) : item.media_type === "image/heic" ? (
                      <a className="album-preview-fallback" href={api.albumMediaUrl(item.id, true)}>HEIC 사진 다운로드</a>
                    ) : (
                      <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={item.filename} loading="lazy" /></a>
                    )}
                    <figcaption className="stack-sm">
                      <strong>{item.filename}</strong>
                      {item.event_title && <span className="muted small">일정 · {item.event_title}</span>}
                      <a href={api.albumMediaUrl(item.id, true)} download={item.filename}>다운로드</a>
                    </figcaption>
                  </figure>
                );
              })}
            </div>
          )}
    </section>
  );
}

export function AlbumUploadPage() {
  const [params, setParams] = useSearchParams();
  const day = albumDay(params);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const complete = useCompleteFamilyWindow(`${albumPath}?day=${day}`);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const files = new FormData(form).getAll("files").filter((file): file is File => file instanceof File && !!file.name);
    if (!files.length) return;
    setBusy(true);
    setError("");
    try {
      await api.uploadAlbum(day, files);
      complete();
    } catch (err) {
      setError(err instanceof Error ? err.message : "파일을 올리지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="family-app family-popup">
      <section className="page narrow">
        <div className="page-head">
          <h1>사진첩에 올리기</h1>
          <Link className="btn" to={`${albumPath}?day=${day}`}>사진 목록</Link>
        </div>
        <form className="card stack-sm" onSubmit={upload}>
          <label className="field">
            <span>사진첩 날짜</span>
            <input type="date" value={day} disabled={busy} onChange={event => {
              const value = event.target.value;
              if (!validDate(value)) return;
              setParams(previous => {
                const updated = new URLSearchParams(previous);
                updated.set("day", value);
                return updated;
              }, { replace: true });
              setError("");
            }} />
          </label>
          <label className="field">
            <span>사진·동영상 선택</span>
            <input type="file" name="files" accept={albumAccept} multiple required disabled={busy} />
            <small>파일당 사진 25MB, 동영상 150MB까지 올릴 수 있습니다.</small>
          </label>
          <div><button className="btn primary" disabled={busy}>{busy ? "올리는 중…" : "사진첩에 올리기"}</button></div>
          {error && <div role="alert">{error}</div>}
        </form>
      </section>
    </main>
  );
}
