import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PdfViewer } from "./PdfViewer";
import { Icon } from "./Icon";

type MaterialProps = { courseId: number; name: string; url: string; caption?: string };

export function MaterialLink(props: MaterialProps) {
  const [open, setOpen] = useState(false);
  const { name, url, caption } = props;
  const css = caption ? "course-pdf" : "mat-name";
  const text = caption ? <><Icon name="file" size={16} /><span>{name}</span><small className="muted">{caption}</small></> : name;
  if (!/\.pdf$/i.test(name)) return <a href={url} className={css} title={name} draggable={false}>{text}</a>;
  return <>
    <button className={css + " open-paper"} type="button" title={name} onClick={() => setOpen(true)}>{text}</button>
    {open && createPortal(<Reader {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function Reader({ name, url, courseId, close }: MaterialProps & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(1);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={dialog} className="paper-dialog" aria-label={name} onCancel={e => {
    e.preventDefault();
    if (!dialog.current?.querySelector(".pdf.full")) close();
  }}>
    <header className="row">
      <strong>{name}</strong>
      <span className="spacer" />
      <a className="btn tiny" href={url} target="_blank" rel="noopener">원본 열기</a>
      <button className="btn tiny" onClick={close}>닫기</button>
    </header>
    <PdfViewer url={url} courseId={courseId} page={page} onPage={setPage} label={String}
      busy={null} error={null} onBoundary={() => undefined} />
  </dialog>;
}
