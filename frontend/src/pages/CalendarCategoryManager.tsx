import { useState, type FormEvent } from "react";
import { api, type CalendarCategory } from "../api/client";
import { notifyFamilyUpdate } from "../familyWindows";

export function CalendarCategoryManager({ categories, initial, onSaved, onDeleted, onClose }: {
  categories: CalendarCategory[];
  initial?: CalendarCategory | "new";
  onSaved: (category: CalendarCategory, created: boolean) => void;
  onDeleted: (id: number, replacement?: number) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<CalendarCategory | "new" | null>(initial ?? null);
  const [removing, setRemoving] = useState<CalendarCategory | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target) return;
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name")).trim();
    if (!name) { setError("카테고리 이름을 입력하세요."); return; }
    setBusy(true);
    setError("");
    try {
      const category = await api.saveCalendarCategory({ name, color: String(form.get("color")) },
        target === "new" ? undefined : target.id);
      setTarget(null);
      onSaved(category, target === "new");
      notifyFamilyUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "카테고리를 저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!removing) return;
    const replacement = Number(new FormData(event.currentTarget).get("replacement")) || undefined;
    setBusy(true);
    setError("");
    try {
      await api.deleteCalendarCategory(removing.id, replacement);
      setRemoving(null);
      onDeleted(removing.id, replacement);
      notifyFamilyUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "카테고리를 삭제하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack-sm calendar-category-manager">
      <div className="field-row">
        <h3>카테고리 관리</h3>
        <button className="btn tiny" disabled={busy} onClick={onClose}>닫기</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {categories.length ? <ul className="category-manager-list">
        {categories.map(category => (
          <li className="field-row" key={category.id}>
            <div className="row">
              <i className="category-swatch" style={{ backgroundColor: category.color }} />
              <strong>{category.name}</strong>
              <small className="muted">일정 {category.event_count ?? 0}개</small>
            </div>
            <div className="row">
              <button className="btn tiny" disabled={busy} aria-label={`${category.name} 편집`}
                onClick={() => { setRemoving(null); setTarget(category); setError(""); }}>편집</button>
              <button className="btn tiny danger-outline" disabled={busy} aria-label={`${category.name} 삭제`}
                onClick={() => { setTarget(null); setRemoving(category); setError(""); }}>삭제</button>
            </div>
          </li>
        ))}
      </ul> : <p className="muted">등록된 카테고리가 없습니다.</p>}
      {!target && !removing && <div><button className="btn primary" onClick={() => setTarget("new")}>새 카테고리 추가</button></div>}
      {target && <form className="stack-sm calendar-category-editor" key={target === "new" ? "new" : target.id} onSubmit={save}>
        <h3>{target === "new" ? "새 카테고리" : "카테고리 편집"}</h3>
        <div className="row calendar-category-row">
          <label className="field"><span>카테고리 이름</span>
            <input name="name" defaultValue={target === "new" ? "" : target.name} required maxLength={40} /></label>
          <label className="field"><span>색상</span>
            <input name="color" type="color" defaultValue={target === "new" ? "#176253" : target.color} /></label>
        </div>
        <div className="row">
          <button className="btn primary" disabled={busy}>저장</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setTarget(null)}>취소</button>
        </div>
      </form>}
      {removing && <form className="stack-sm calendar-category-editor" key={removing.id} onSubmit={remove}>
        <h3>「{removing.name}」 카테고리 삭제</h3>
        {!!removing.event_count && (categories.length > 1 ? (
          <label className="field">
            <span>기존 일정을 옮길 카테고리</span>
            <select name="replacement" required defaultValue="">
              <option value="" disabled>카테고리 선택</option>
              {categories.filter(category => category.id !== removing.id).map(category =>
                <option key={category.id} value={category.id}>{category.name}</option>)}
            </select>
          </label>
        ) : <p>연결된 일정을 옮길 카테고리를 먼저 추가하세요.</p>)}
        <div className="row">
          <button className="btn danger" disabled={busy || !!removing.event_count && categories.length === 1}>삭제 확인</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setRemoving(null)}>취소</button>
        </div>
      </form>}
    </section>
  );
}
