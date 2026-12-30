import { useState } from "react";
import { api } from "../api/client";
import type { Course, LibraryFolder } from "../api/types";
import { useLoad } from "../hooks";
import { Icon } from "./Icon";

interface Props {
  current: number;
  refresh: () => void;
  selected: string | null;
  ancestors: LibraryFolder[];
  disabled: boolean;
  open: (id: number, name: string) => void;
}

export function MaterialExplorer({ current, selected, ancestors, disabled, open, refresh }: Props) {
  const { data: courses, error, reload } = useLoad(api.courses, []);
  const [version, setVersion] = useState(0);
  const [scope, setScope] = useState<number | null>(null);
  const [filter, setFilter] = useState("");
  const path = (c: Course) => {
    const names = [c.name];
    for (let item = lookup.get(c.parent_id ?? 0); item; item = lookup.get(item.parent_id ?? 0)) names.unshift(item.name);
    return names.join(" / ");
  };
  const rootId = scope ?? ancestors[0]?.id ?? current;
  const root = courses?.find(c => c.id === rootId);
  const lookup = new Map(courses?.map(c => [c.id, c]));
  function tree(c: Course) {
    return <FolderNode key={c.id + ":" + version} course={c} expanded={c.id === rootId || c.id === current || ancestors.some(a => a.id === c.id)}
      selected={selected} filter={filter.trim().toLowerCase()} disabled={disabled} open={name => open(c.id, name)}
      cached={ancestors.find(a => a.id === c.id)}>
      {courses?.filter(child => child.parent_id === c.id).map(tree)}
    </FolderNode>;
  }
  return <section className="file-browser" aria-label="폴더 탐색기">
    <div className="row">
      <strong>폴더 탐색기</strong>
      <span className="spacer" />
      <button className="btn tiny ghost" onClick={() => { reload(); refresh(); setVersion(v => v + 1); }} title="폴더 다시 읽기">↻</button>
    </div>
    <select aria-label="탐색할 폴더" value={rootId} onChange={e => setScope(Number(e.target.value))}>
      {courses?.map(c => <option key={c.id} value={c.id}>{path(c)}</option>)}
    </select>
    <input type="search" aria-label="파일명 검색" placeholder="열린 폴더에서 파일 찾기" value={filter} onChange={e => setFilter(e.target.value)} />
    {error && <small role="alert">{error}</small>}
    {root ? tree(root) : <small className="muted">폴더를 읽는 중…</small>}
  </section>;
}

function FolderNode({ course, expanded, cached, open, disabled, selected, filter, children }: {
  course: Course; expanded: boolean; cached?: LibraryFolder; open: (name: string) => void;
  disabled: boolean; selected: string | null; filter: string; children: React.ReactNode;
}) {
  const [shown, setShown] = useState(expanded);
  return <div className="file-node">
    <button type="button" className="tree-dir" aria-expanded={shown} title={course.name} onClick={() => setShown(v => !v)}>
      <Icon name={shown ? "chevronDown" : "chevronRight"} size={13} />
      <Icon name="folder" size={15} /><span>{course.name}</span>
    </button>
    {shown && <div className="file-branch">
      {children}
      <FolderFiles cid={course.id} cached={cached} open={open} filter={filter} selected={selected} disabled={disabled} />
    </div>}
  </div>;
}

function FolderFiles({ cid, cached, open, selected, filter, disabled }: {
  cid: number; cached?: LibraryFolder; open: (name: string) => void; selected: string | null; filter: string; disabled: boolean;
}) {
  const { data, error } = useLoad(async () => cached ?? await api.courseMaterials(cid), [cid, cached]);
  if (error) return <small role="alert">{error}</small>;
  if (!data) return <small className="muted">불러오는 중…</small>;
  if (!data.files.length) return <small className="muted">자료 없음</small>;
  return data.files.filter(f => f.name.toLowerCase().includes(filter)).map(f =>
    <button key={f.name} className="tree-file" aria-current={selected === cid + ":" + f.name}
      title={f.name} disabled={disabled} onClick={() => open(f.name)}>
      <Icon name="file" size={13} /><span>{f.name}</span>
    </button>);
}
