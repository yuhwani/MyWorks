import { useEffect, useRef, useState } from "react";
import { home, Publish, type Kind } from "../uvideo/Publish";
import { api } from "./ai";
import { render, supported, type ExportOptions } from "./export";
import { duration } from "./timing";
import { fmt, frameSize } from "./types";
import { bytes, Chips, download, useEditor } from "./ui";

async function keepAwake() {
  try { return await (navigator as any).wakeLock?.request("screen"); } catch { return undefined; }
}

export function ExportDialog({ close }: { close(): void }) {
  const { project: p, account, username } = useEditor();
  const dialog = useRef<HTMLDialogElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [opt, setOpt] = useState<ExportOptions>({ height: 1080, fps: 30, quality: "high" });
  const [busy, setBusy] = useState(""), [share, setShare] = useState(0), [error, setError] = useState("");
  const [ok, setOk] = useState<boolean>();
  const [publish, setPublish] = useState<Kind>();
  const total = duration(p), [w, h] = frameSize(p.ratio, opt.height);
  useEffect(() => { dialog.current?.showModal(); void supported().then(setOk); return () => controller.current?.abort(); }, []);

  async function run(signal: AbortSignal, status: (s: string) => void) {
    const lock = await keepAwake(), title = document.title;
    try {
      return await render(p, opt, signal, (n, label) => { setShare(n); status(label); document.title = `${Math.round(n * 100)}% · 내보내는 중`; });
    } finally { document.title = title; lock?.release?.(); }
  }
  async function save(mp4: boolean) {
    const task = new AbortController(); controller.current = task; setError(""); setShare(0);
    try {
      let blob = await run(task.signal, setBusy);
      if (mp4) {
        setBusy("MP4로 변환 중 (서버)");
        const form = new FormData(); form.append("file", blob, "video.webm");
        blob = await api<Blob>("/convert", form, task.signal);
      }
      download(blob, `${(p.name || "EditingRoom").replace(/[\\/:*?"<>|]/g, "_")}.${mp4 ? "mp4" : "webm"}`);
      setBusy(""); setShare(1);
    } catch (e) {
      if (!task.signal.aborted) setError(e instanceof Error ? e.message : "내보내기에 실패했습니다.");
      setBusy("");
    } finally { controller.current = null; }
  }
  const suggest = (signal: AbortSignal) => api<{ title: string; description: string }>("/copy", {
    summary: JSON.stringify({ name: p.name, prompt: p.prompt, seconds: Math.round(total),
      titles: p.main.map(c => c.card?.title).filter(Boolean), texts: p.texts.map(t => t.text).slice(0, 40),
      subtitles: p.subtitles.map(s => s.text).join(" ").slice(0, 6000) }),
  }, signal);

  // Rough size: bitrate × length.
  const estimate = total * (w * h / (1920 * 1080)) * (opt.quality === "high" ? 12e6 : 7e6) / 8 * 0.7 + total * 20000;
  return <dialog ref={dialog} className="modal export" aria-label="내보내기" onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header><h2>내보내기</h2>{!busy && <button type="button" className="ghost" onClick={close}>닫기</button>}</header>
    {ok === false && <p role="alert">이 브라우저는 영상 인코딩(WebCodecs)을 지원하지 않습니다. PC의 최신 Chrome 또는 Edge에서 열어 주세요.</p>}
    <fieldset disabled={!!busy}>
      <div className="opt"><span>해상도</span><Chips label="해상도" value={String(opt.height) as "720" | "1080"} options={{ "720": "720p", "1080": "1080p" }} onChange={v => setOpt({ ...opt, height: +v as 720 | 1080 })} /></div>
      <div className="opt"><span>프레임</span><Chips label="프레임" value={String(opt.fps) as "24" | "30"} options={{ "24": "24fps 영화", "30": "30fps" }} onChange={v => setOpt({ ...opt, fps: +v as 24 | 30 })} /></div>
      <div className="opt"><span>화질</span><Chips label="화질" value={opt.quality} options={{ standard: "표준 (빠름)", high: "고화질 VP9" }} onChange={v => setOpt({ ...opt, quality: v })} /></div>
    </fieldset>
    <p className="summary">{w}×{h} · {fmt(total)} · 예상 {bytes(estimate)}</p>
    {busy ? <div className="progress"><div style={{ width: `${Math.round(share * 100)}%` }} /><span>{busy}</span>
      <button type="button" onClick={() => controller.current?.abort()}>취소</button></div>
      : share === 1 && <p className="done">완료! 다운로드 폴더를 확인하세요.</p>}
    {error && <p role="alert">{error}</p>}
    <p className="hint">렌더링은 이 기기에서 프레임 단위로 진행되어 미리보기와 똑같이 나옵니다. 끝날 때까지 이 탭을 열어 두세요.</p>
    <footer>
      <button type="button" disabled={!!busy || !ok} onClick={() => setPublish(total <= 60 && p.ratio === "9:16" ? "short" : "long")}>UVideo에 올리기</button>
      <button type="button" disabled={!!busy || !ok} onClick={() => save(true)} title="아이폰·메신저 호환. 서버에서 H.264로 변환합니다.">MP4 다운로드</button>
      <button type="button" className="primary" disabled={!!busy || !ok} onClick={() => save(false)}>WebM 다운로드</button>
    </footer>
    {publish && <Publish account={account} username={username} title={p.name} initial={publish} render={run} suggest={suggest}
      close={() => setPublish(undefined)} done={id => location.assign(home + "/" + id)} />}
  </dialog>;
}
