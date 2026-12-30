"""Shared family events and category colors."""
from calendar import monthrange
from datetime import date
import sqlite3
from typing import Annotated, Literal

from fastapi import APIRouter, File, Form, HTTPException, Path, Query, Request, UploadFile
from pydantic import BaseModel, Field, ValidationError, model_validator

from .accounts import account_id
from .auth import auth_db
from .family_album import record_media, staged_media

router = APIRouter(prefix="/api/calendar")


def init():
    with auth_db() as conn:
        first_setup = not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='calendar_categories'"
        ).fetchone()
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS calendar_categories (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                color TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS calendar_events (
                id INTEGER PRIMARY KEY,
                event_date TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                category_id INTEGER NOT NULL REFERENCES calendar_categories(id),
                author_id TEXT NOT NULL REFERENCES users(id),
                kind TEXT NOT NULL DEFAULT 'single',
                end_date TEXT,
                repeat_interval TEXT,
                weekday_mask INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS calendar_events_date ON calendar_events(event_date, id);
            CREATE INDEX IF NOT EXISTS calendar_events_category ON calendar_events(category_id);
        """)
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(calendar_events)")}
        for name, definition in (
            ("kind", "TEXT NOT NULL DEFAULT 'single'"),
            ("end_date", "TEXT"),
            ("repeat_interval", "TEXT"),
            ("weekday_mask", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if name not in columns:
                conn.execute(f"ALTER TABLE calendar_events ADD COLUMN {name} {definition}")
        if first_setup:
            conn.execute("INSERT OR IGNORE INTO calendar_categories(name,color) VALUES ('가족 일정','#4f46e5')")


class CategoryIn(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")


class EventIn(BaseModel):
    event_date: date
    title: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=1500)
    category_id: int = Field(gt=0, le=2**63 - 1)
    kind: Literal["single", "period", "repeat"] = "single"
    end_date: date | None = None
    repeat_interval: Literal["weekly", "monthly", "yearly"] | None = None
    weekdays: list[Annotated[int, Field(ge=0, le=6)]] = Field(default_factory=list, max_length=7)

    @model_validator(mode="after")
    def check_schedule(self):
        if self.end_date and self.end_date < self.event_date:
            raise ValueError("종료 날짜는 시작 날짜 이후여야 합니다")
        if self.kind == "period" and not self.end_date:
            raise ValueError("기간 일정은 종료 날짜를 선택하세요")
        if self.kind == "repeat" and not self.repeat_interval:
            raise ValueError("반복 유형을 선택하세요")
        if self.repeat_interval == "weekly" and not self.weekdays:
            raise ValueError("매주 반복할 요일을 하나 이상 선택하세요")
        if self.kind != "repeat" and (self.repeat_interval or self.weekdays):
            raise ValueError("반복 일정에서만 반복 유형과 요일을 선택할 수 있습니다")
        if self.kind == "single" and self.end_date:
            raise ValueError("하루 일정에는 종료 날짜가 필요하지 않습니다")
        return self


def _occurs(event, start: date, day: date) -> bool:
    if event["kind"] == "single":
        return day == start
    if event["kind"] == "period":
        return True
    interval = event["repeat_interval"]
    if interval == "yearly" and day.month != start.month:
        return False
    mask = event["weekday_mask"]
    if mask:
        matches_weekday = bool(mask & (1 << ((day.weekday() + 1) % 7)))
        return matches_weekday and (interval == "weekly" or (day.day - 1) // 7 == (start.day - 1) // 7)
    return day.day == start.day


@router.get("")
def calendar_month(request: Request, month: str = Query(pattern=r"^[0-9]{4}-[0-9]{2}$")):
    try:
        first = date.fromisoformat(month + "-01")
    except ValueError:
        raise HTTPException(400, "달력의 연도와 월을 확인하세요")
    last = first.replace(day=monthrange(first.year, first.month)[1])
    with auth_db() as conn:
        categories = conn.execute(
            "SELECT c.id,c.name,c.color,COUNT(e.id) AS event_count FROM calendar_categories c "
            "LEFT JOIN calendar_events e ON e.category_id=c.id GROUP BY c.id ORDER BY c.id"
        ).fetchall()
        events = conn.execute(
            "SELECT id,event_date,title,description,category_id,kind,end_date,repeat_interval,weekday_mask, "
            "(? OR author_id=?) AS can_delete FROM calendar_events "
            "WHERE event_date<=? AND (event_date>=? OR end_date>=? OR (kind='repeat' AND end_date IS NULL)) "
            "ORDER BY event_date,id",
            (request.state.account["admin"], account_id.get(), last.isoformat(), first.isoformat(), first.isoformat()),
        ).fetchall()
    occurrences = []
    for event in events:
        start = date.fromisoformat(event["event_date"])
        end = date.fromisoformat(event["end_date"]) if event["end_date"] else last
        for n in range(max(first, start).day, min(last, end).day + 1):
            day = first.replace(day=n)
            if _occurs(event, start, day):
                occurrences.append({**dict(event), "event_date": day.isoformat(), "start_date": start.isoformat()})
    occurrences.sort(key=lambda event: (event["event_date"], event["id"]))
    return {"categories": [dict(row) for row in categories], "events": occurrences}


@router.post("/events", status_code=201)
def add_event(event: EventIn):
    with auth_db() as conn:
        return _insert_event(conn, event)


def _insert_event(conn, event: EventIn):
    title = event.title.strip()
    if not title:
        raise HTTPException(400, "일정 이름을 입력하세요")
    day = event.event_date.isoformat()
    description = event.description.strip()
    created = conn.execute(
        "INSERT INTO calendar_events(event_date,title,description,category_id,author_id,kind,end_date,repeat_interval,weekday_mask) "
        "SELECT ?,?,?,id,?,?,?,?,? FROM calendar_categories WHERE id=?",
        (day, title, description, account_id.get(), event.kind, event.end_date.isoformat() if event.end_date else None,
         event.repeat_interval, sum(1 << weekday for weekday in set(event.weekdays)), event.category_id),
    )
    if not created.rowcount:
        raise HTTPException(404, "카테고리를 찾을 수 없습니다")
    return {"id": created.lastrowid, "event_date": day, "title": title,
            "description": description, "category_id": event.category_id, "can_delete": 1,
            "start_date": day, "kind": event.kind, "end_date": event.end_date}


@router.post("/events/with-media", status_code=201)
def add_event_with_media(event_json: str = Form(...), files: list[UploadFile] = File(...)):
    try:
        event = EventIn.model_validate_json(event_json)
    except ValidationError:
        raise HTTPException(400, "일정 이름, 날짜, 카테고리를 확인하세요")
    with staged_media(files) as entries, auth_db() as conn:
        saved = _insert_event(conn, event)
        record_media(conn, entries, saved["event_date"], saved["id"])
    return saved


@router.delete("/events/{event_id}")
def delete_event(request: Request, event_id: int = Path(ge=1, le=2**63 - 1)):
    with auth_db() as conn:
        deleted = conn.execute(
            "DELETE FROM calendar_events WHERE id=? AND (? OR author_id=?)",
            (event_id, request.state.account["admin"], account_id.get()),
        )
        if not deleted.rowcount:
            raise HTTPException(404, "삭제할 수 있는 일정을 찾을 수 없습니다")
    return {"ok": True}


def save_category(category: CategoryIn, category_id: int | None = None):
    name = category.name.strip()
    if not name:
        raise HTTPException(400, "카테고리 이름을 입력하세요")
    color = category.color.lower()
    try:
        with auth_db() as conn:
            if category_id is None:
                category_id = conn.execute(
                    "INSERT INTO calendar_categories(name,color) VALUES (?,?)", (name, color)
                ).lastrowid
            elif not conn.execute("UPDATE calendar_categories SET name=?,color=? WHERE id=?",
                                  (name, color, category_id)).rowcount:
                raise HTTPException(404, "카테고리를 찾을 수 없습니다")
    except sqlite3.IntegrityError:
        raise HTTPException(409, "이미 같은 이름의 카테고리가 있습니다")
    return {"id": category_id, "name": name, "color": color}


@router.post("/categories", status_code=201)
def add_category(category: CategoryIn):
    return save_category(category)


@router.patch("/categories/{category_id}")
def edit_category(category_id: int, category: CategoryIn):
    return save_category(category, category_id)


@router.delete("/categories/{category_id}")
def delete_category(
    category_id: int = Path(ge=1, le=2**63 - 1),
    replacement_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
):
    with auth_db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM calendar_categories WHERE id=?", (category_id,)).fetchone():
            raise HTTPException(404, "카테고리를 찾을 수 없습니다")
        if replacement_id == category_id or (
            replacement_id is not None
            and not conn.execute("SELECT 1 FROM calendar_categories WHERE id=?", (replacement_id,)).fetchone()
        ):
            raise HTTPException(400, "일정을 옮길 다른 카테고리를 선택하세요")
        if conn.execute("SELECT 1 FROM calendar_events WHERE category_id=? LIMIT 1", (category_id,)).fetchone():
            if replacement_id is None:
                raise HTTPException(409, "이 카테고리에 일정이 있습니다. 옮길 카테고리를 선택하세요")
            conn.execute("UPDATE calendar_events SET category_id=? WHERE category_id=?", (replacement_id, category_id))
        conn.execute("DELETE FROM calendar_categories WHERE id=?", (category_id,))
    return {"ok": True}
