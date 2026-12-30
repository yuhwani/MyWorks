import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type CalendarCategory, type CalendarEvent } from "../api/client";
import { Icon } from "../components/Icon";
import { dateKey, validDate } from "../familyDates";
import { notifyFamilyUpdate, openFamilyWindow, useCompleteFamilyWindow, useFamilyUpdate } from "../familyWindows";
import { useLoad } from "../hooks";
import { albumPath, calendarPath } from "../routes";
import { albumAccept } from "./AlbumPage";
import { CalendarCategoryManager } from "./CalendarCategoryManager";

const weekdays = ["일", "월", "화", "수", "목", "금", "토"];

export function CalendarPage({ embedded = false }: { embedded?: boolean }) {
  const [params] = useSearchParams();
  const initialDay = params.get("day") ?? "";
  const [selected, setSelected] = useState(() => validDate(initialDay) ? initialDay : dateKey(new Date()));
  const [blockedDay, setBlockedDay] = useState("");
  const [deleting, setDeleting] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [managing, setManaging] = useState(false);
  const month = selected.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const firstWeekday = new Date(year, monthNumber - 1, 1).getDay();
  const daysInMonth = new Date(year, monthNumber, 0).getDate();
  const { data, error, setData, reload } = useLoad(() => api.calendar(month), [month]);
  const categories = data?.categories ?? [];
  const eventsByDay = new Map<string, CalendarEvent[]>();
  for (const event of data?.events ?? []) {
    const events = eventsByDay.get(event.event_date) ?? [];
    events.push(event);
    eventsByDay.set(event.event_date, events);
  }
  const categoriesById = new Map(categories.map(category => [category.id, category]));
  const today = dateKey(new Date());
  const goMonth = (offset: number) => setSelected(dateKey(new Date(year, monthNumber - 1 + offset, 1)));
  const Heading = embedded ? "h2" : "h1";

  useFamilyUpdate(reload);

  function openDay(day: string, add = false) {
    setSelected(day);
    const path = `${calendarPath}/day/${day}${add ? "?add=1" : ""}`;
    setBlockedDay(openFamilyWindow(path) ? "" : path);
  }

  async function removeEvent(event: CalendarEvent) {
    if (deleting !== null || !window.confirm(`「${event.title}」 ${event.kind === "repeat" ? "반복 일정 전체" : "일정"}를 삭제할까요?`)) return;
    setDeleting(event.id);
    setDeleteError("");
    try {
      await api.deleteCalendarEvent(event.id);
      setData(current => current && { ...current, events: current.events.filter(item => item.id !== event.id) });
      reload();
      notifyFamilyUpdate();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "일정을 삭제하지 못했습니다.");
    } finally {
      setDeleting(null);
    }
  }

  return (
    <section className={embedded ? "family-calendar family-calendar-embedded" : "page family-calendar"}>
      <div className="page-head">
        <Heading>가족 달력</Heading>
      </div>
      {error && <p role="alert">{error}</p>}
      {blockedDay && <p role="status">새 창이 차단되었습니다. <Link to={blockedDay}>일정 화면 열기</Link></p>}
      <div className="calendar-layout">
        <section className="card calendar-panel">
          <div className="calendar-toolbar">
            <button className="btn" type="button" aria-label="이전 달" disabled={year <= 1900 && monthNumber === 1}
              onClick={() => goMonth(-1)}><Icon name="chevronLeft" /></button>
            <h2 aria-live="polite">{year}년 {monthNumber}월</h2>
            <button className="btn" type="button" aria-label="다음 달" disabled={year >= 9999 && monthNumber === 12}
              onClick={() => goMonth(1)}><Icon name="chevronRight" /></button>
            <button className="btn tiny" type="button" onClick={() => setSelected(today)}>오늘</button>
          </div>
          <div className="calendar-grid">
            {weekdays.map(day => <div className="calendar-weekday" key={day}>{day}</div>)}
            {Array.from({ length: firstWeekday }, (_, index) => <div className="calendar-blank" key={`blank-${index}`} />)}
            {Array.from({ length: daysInMonth }, (_, index) => {
              const day = index + 1;
              const dayKey = `${month}-${String(day).padStart(2, "0")}`;
              const events = [...(eventsByDay.get(dayKey) ?? [])]
                .sort((a, b) => Number(b.kind === "period") - Number(a.kind === "period"));
              return (
                <button key={dayKey} type="button" className={`calendar-day${dayKey === today ? " today" : ""}`}
                  aria-label={`${monthNumber}월 ${day}일${dayKey === today ? ", 오늘" : ""}${events.length ? `, 일정 ${events.length}개` : ""}`}
                  aria-current={dayKey === today ? "date" : undefined}
                  aria-pressed={dayKey === selected} onClick={() => { setSelected(dayKey); setBlockedDay(""); }}
                  onDoubleClick={() => openDay(dayKey)}>
                  <span className="calendar-date-row">
                    <span className="calendar-date">{day}</span>
                    {dayKey === today && <span className="calendar-today-label">오늘</span>}
                  </span>
                  {events.slice(0, 2).map(event => {
                    const color = categoriesById.get(event.category_id)?.color;
                    const period = event.kind === "period";
                    const fromPrevious = period && dayKey !== event.start_date && (firstWeekday + index) % 7 !== 0 && day > 1;
                    const toNext = period && dayKey !== event.end_date && (firstWeekday + index) % 7 !== 6 && day < daysInMonth;
                    return <span className={`calendar-chip${period ? " period-chip" : ""}${fromPrevious ? " from-previous" : ""}${toNext ? " to-next" : ""}`}
                      key={event.id} title={event.title}
                      style={{ borderInlineStartColor: color, backgroundColor: period && color ? `${color}40` : undefined }}>
                      {event.title}
                    </span>;
                  })}
                  {events.length > 2 && <span className="calendar-extra">+{events.length - 2}</span>}
                </button>
              );
            })}
          </div>
          <div className="calendar-legend">
            {categories.map(category => (
              <span key={category.id}><i style={{ backgroundColor: category.color }} />{category.name}</span>
            ))}
            <button className="btn tiny" aria-expanded={managing} onClick={() => setManaging(value => !value)}>카테고리 관리</button>
          </div>
        </section>
        <section className="card calendar-day-panel stack-sm">
          <DayEvents selected={selected} categories={categories} events={eventsByDay.get(selected) ?? []}
            onAdd={() => openDay(selected, true)} onDelete={event => void removeEvent(event)} deleting={deleting} />
          {deleteError && <p role="alert">{deleteError}</p>}
          <Link to={`${albumPath}?day=${selected}`}>이 날짜의 사진첩</Link>
        </section>
      </div>
      {managing && <CalendarCategoryManager categories={categories} onSaved={reload} onDeleted={reload}
        onClose={() => setManaging(false)} />}
    </section>
  );
}

function DayEvents({ selected, categories, events, onAdd, onDelete, deleting }: {
  selected: string;
  categories: CalendarCategory[];
  events: CalendarEvent[];
  onAdd?: () => void;
  onDelete?: (event: CalendarEvent) => void;
  deleting?: number | null;
}) {
  const [, month, day] = selected.split("-").map(Number);
  return (
    <div>
      <div className="field-row">
        <h2>{month}월 {day}일 일정</h2>
        {onAdd && <button className="btn primary tiny" onClick={onAdd}><Icon name="plus" size={14} /> 일정 추가</button>}
      </div>
      {events.length ? <ul className="calendar-day-events">
        {events.map(event => {
          const category = categories.find(item => item.id === event.category_id);
          return <li key={event.id} style={{ borderInlineStartColor: category?.color }}>
            <div className="field-row">
              <strong>{event.title}</strong>
              {!!event.can_delete && onDelete && <button className="btn tiny danger-outline" type="button"
                disabled={deleting != null} aria-label={`${event.title} 일정 삭제`}
                onClick={() => onDelete(event)}>{deleting === event.id ? "삭제 중…" : "삭제"}</button>}
            </div>
            <small className="muted">{category?.name}
              {event.kind === "period" && ` · ${event.start_date} ~ ${event.end_date}`}
              {event.kind === "repeat" && " · 반복 일정"}
            </small>
            {event.description && <p>{event.description}</p>}
          </li>;
        })}
      </ul> : <p className="muted">등록된 일정이 없습니다.</p>}
    </div>
  );
}

export function CalendarDayPage({ selected }: { selected: string }) {
  const [params] = useSearchParams();
  const { data, error, setData, reload } = useLoad(() => api.calendar(selected.slice(0, 7)), [selected]);
  const categories = data?.categories ?? [];
  const events = data?.events.filter(event => event.event_date === selected) ?? [];
  const [choosing, setChoosing] = useState(params.get("add") === "1");
  const [categoryId, setCategoryId] = useState<number>();
  const [editing, setEditing] = useState<"new" | "manage" | null>(null);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<CalendarEvent["kind"]>("single");
  const [interval, setInterval] = useState<"weekly" | "monthly" | "yearly">("weekly");
  const [start, setStart] = useState(selected);
  const [end, setEnd] = useState("");
  const chosen = categories.find(category => category.id === categoryId);
  const complete = useCompleteFamilyWindow(`${calendarPath}?day=${selected}`);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const title = String(data.get("title")).trim();
    const description = String(data.get("description")).trim();
    const repeatDays = data.getAll("weekdays").map(Number);
    if (!title || !chosen) {
      setFormError("일정 이름과 카테고리를 입력하세요.");
      return;
    }
    if (kind === "repeat" && interval === "weekly" && !repeatDays.length) {
      setFormError("매주 반복할 요일을 하나 이상 선택하세요.");
      return;
    }
    if (end && kind !== "single" && end < start) {
      setFormError("종료 날짜는 시작 날짜 이후여야 합니다.");
      return;
    }
    const files = data.getAll("files").filter((file): file is File => file instanceof File && !!file.name);
    setFormError("");
    setBusy(true);
    try {
      await api.createCalendarEvent({
        title, description, category_id: chosen.id, event_date: start, kind,
        end_date: kind === "single" ? null : end || null,
        ...(kind === "repeat" ? { repeat_interval: interval, weekdays: repeatDays } : {}),
      }, files);
      complete();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "일정을 추가하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  function applyCategory(saved: CalendarCategory, created: boolean) {
    setData(result => result && {
      ...result, categories: created ? [...result.categories, saved]
        : result.categories.map(item => item.id === saved.id ? { ...item, ...saved } : item),
    });
    if (editing === "new") {
      setCategoryId(saved.id);
      setEditing(null);
    }
  }

  return (
    <main className="family-app family-popup">
      <section className="page narrow stack">
        <div className="page-head">
          <h1>{choosing ? "일정 추가" : "하루 일정"}</h1>
          <Link className="btn" to={`${calendarPath}?day=${selected}`}>달력 보기</Link>
        </div>
        {error && <p role="alert">{error}</p>}
        <section className="card calendar-day-panel">
          <DayEvents selected={selected} categories={categories} events={events}
            onAdd={choosing ? undefined : () => setChoosing(true)} />
          <Link to={`${albumPath}?day=${selected}`}>이 날짜의 사진첩</Link>
        </section>
        {choosing && !chosen && (
          <section className="card stack-sm">
            <div className="field-row">
              <h2>카테고리 선택</h2>
              <button className="btn tiny" disabled={busy || !data} onClick={() => setEditing("manage")}>카테고리 관리</button>
            </div>
            <div className="calendar-category-cards">
              {categories.map(category => (
                <button type="button" className="calendar-category-card" key={category.id} disabled={busy}
                  onClick={() => { setCategoryId(category.id); setEditing(null); }}>
                  <span style={{ backgroundColor: category.color }}><Icon name="calendar" size={25} /></span>
                  <strong>{category.name}</strong>
                </button>
              ))}
              <button type="button" className="calendar-category-card" disabled={busy || !data}
                onClick={() => setEditing("new")}>
                <span className="category-card-add"><Icon name="plus" size={26} /></span>
                <strong>새 카테고리 추가</strong>
              </button>
            </div>
          </section>
        )}
        {chosen && (
          <form className="card stack-sm" onSubmit={submit}>
            <div className="field-row">
              <h2 className="calendar-chosen-category"><i style={{ backgroundColor: chosen.color }} />{chosen.name}</h2>
              <div className="row">
                <button className="btn tiny" type="button" disabled={busy}
                  onClick={() => { setCategoryId(undefined); setEditing(null); }}>카테고리 바꾸기</button>
                <button className="btn tiny" type="button" aria-expanded={!!editing} disabled={busy}
                  onClick={() => setEditing(editing ? null : "manage")}>카테고리 편집</button>
              </div>
            </div>
            <label className="field"><span>일정 이름</span><input name="title" required maxLength={120} /></label>
            <label className="field"><span>일정 설명 <small>선택</small></span><textarea name="description" rows={2} maxLength={1500} /></label>
            <label className="field">
              <span>일정 유형</span>
              <select value={kind} onChange={e => {
                const next = e.target.value as CalendarEvent["kind"];
                setKind(next);
                setEnd(next === "period" ? start : "");
              }}>
                <option value="single">일반 · 하루만</option>
                <option value="period">기간</option>
                <option value="repeat">반복</option>
              </select>
            </label>
            <div className="calendar-schedule-dates">
              <label className="field">
                <span>{kind === "single" ? "날짜" : "시작 날짜"}</span>
                <input type="date" value={start} onChange={e => setStart(e.target.value)} required />
              </label>
              {kind !== "single" && <label className="field">
                <span>종료 날짜 {kind === "repeat" && <small>{end ? "선택" : "없음"}</small>}</span>
                <input type="date" min={start} value={end} onChange={e => setEnd(e.target.value)} required={kind === "period"} />
              </label>}
            </div>
            {kind === "repeat" && (
              <>
                <label className="field">
                  <span>반복 유형</span>
                  <select value={interval} onChange={e => setInterval(e.target.value as typeof interval)}>
                    <option value="weekly">매주</option><option value="monthly">매월</option><option value="yearly">매년</option>
                  </select>
                </label>
                <fieldset className="signup-selection calendar-weekdays" key={interval}>
                  <legend>반복 요일 {interval !== "weekly" && <small>선택</small>}</legend>
                  <div className="signup-options">
                    {weekdays.map((day, index) => (
                      <label key={day}><input name="weekdays" type="checkbox" value={index}
                        defaultChecked={interval === "weekly" && index === new Date(selected + "T00:00:00").getDay()} />{day}</label>
                    ))}
                  </div>
                  {interval !== "weekly" && <small className="muted">
                    요일을 고르면 시작 날짜와 같은 주차의 해당 요일에 반복합니다. 비워 두면 시작 날짜와 같은 일자에 반복합니다.
                  </small>}
                </fieldset>
              </>
            )}
            <label className="field">
              <span>사진·동영상 <small>선택</small></span>
              <input type="file" name="files" accept={albumAccept} multiple disabled={busy} />
              <small>첨부 파일은 시작 날짜의 가족 사진첩에도 표시됩니다.</small>
            </label>
            {formError && <span role="alert">{formError}</span>}
            <div><button className="btn primary" disabled={busy}>{busy ? "저장 중…" : "일정 등록"}</button></div>
          </form>
        )}
        {editing && <CalendarCategoryManager key={editing} categories={categories}
          initial={editing === "new" ? "new" : chosen} onSaved={applyCategory}
          onDeleted={(id, replacement) => {
            if (categoryId === id) setCategoryId(replacement);
            setData(result => result && { ...result, categories: result.categories.filter(item => item.id !== id) });
            reload();
          }}
          onClose={() => setEditing(null)} />}
      </section>
    </main>
  );
}
