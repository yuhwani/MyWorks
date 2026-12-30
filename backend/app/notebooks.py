"""Per-account pen overlays, keyed by course and PDF fingerprint, independent of its file path."""
import json

from fastapi import APIRouter, HTTPException, Path
from pydantic import BaseModel, Field
from typing import Annotated

from . import db

router = APIRouter()
Document = Annotated[str, Path(pattern=r"^[a-fA-F0-9-]{1,256}$")]
Sheet = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")]


class At(BaseModel):
    """When the stroke was drawn: the recording it belongs to and the audio position."""
    session: int = Field(ge=1)
    ms: int = Field(ge=0)


class Stroke(BaseModel):
    color: str = Field(pattern=r"^#[a-fA-F0-9]{6}$")
    width: float = Field(gt=0, le=100)
    highlight: bool
    points: list[tuple[float, float]] = Field(min_length=1, max_length=50000)
    at: At | None = None
    quote: str | None = Field(None, max_length=2000)  # slide text under a highlighter stroke
    text: str | None = Field(None, max_length=5000)  # a typed text box anchored at points[0]


class NoteSheet(BaseModel):
    id: Sheet
    after: int = Field(ge=1)


class Notebook(BaseModel):
    revision: int = Field(ge=0)
    notes: list[NoteSheet] = Field(max_length=2000)
    lines: dict[Sheet, list[Stroke]]


@router.get("/api/courses/{cid}/notebooks/{document}")
def open_notebook(cid: int, document: Document):
    if not db.one("SELECT 1 FROM courses WHERE id=?", (cid,)):
        raise HTTPException(404, "과목이 없습니다")
    row = db.one("SELECT revision,data FROM notebooks WHERE course_id=? AND document=?", (cid, document))
    if not row:
        return {"revision": 0, "notes": [], "lines": {}}
    return {"revision": row["revision"], **json.loads(row["data"])}


@router.patch("/api/courses/{cid}/notebooks/{document}")
def save_notebook(cid: int, document: Document, body: Notebook):
    if len({n.id for n in body.notes}) != len(body.notes):
        raise HTTPException(400, "중복된 노트입니다")
    payload = body.model_dump_json(exclude={"revision"}, exclude_none=True)
    if len(payload) > 16000000:
        raise HTTPException(413, "필기 용량을 초과했습니다")
    with db.tx() as conn:
        if not conn.execute("SELECT 1 FROM courses WHERE id=?", (cid,)).fetchone():
            raise HTTPException(404, "과목이 없습니다")
        current = conn.execute("SELECT revision,data FROM notebooks WHERE course_id=? AND document=?",
                               (cid, document)).fetchone()
        if body.revision != (current["revision"] if current else 0):
            raise HTTPException(409, "다른 창에서 필기가 변경됐습니다. 새로고침 후 확인하세요.")
        if current:
            # Merge only the dirty sheets. The revision check prevents stale edits
            # in another window from silently overwriting saved strokes.
            saved = json.loads(current["data"])
            changes = json.loads(payload)
            saved["lines"].update(changes["lines"])
            saved["notes"] = changes["notes"]
            payload = json.dumps(saved, separators=(",", ":"))
            if len(payload) > 16000000:
                raise HTTPException(413, "필기 용량을 초과했습니다")
        conn.execute("INSERT INTO notebooks(course_id,document,revision,data) VALUES(?,?,?,?) "
                     "ON CONFLICT(course_id,document) DO UPDATE SET revision=excluded.revision,data=excluded.data",
                     (cid, document, body.revision + 1, payload))
    return {"revision": body.revision + 1}


def session_marks(session_id: int) -> list[dict]:
    """Highlighted slide text and typed memos made while this session was recording, in audio order."""
    rows = db.query("SELECT data FROM notebooks WHERE data LIKE ? OR data LIKE ?",
                    (f'%"session":{session_id},%', f'%"session":{session_id}}}%'))
    marks, seen = [], set()
    for row in rows:
        for sheet, strokes in json.loads(row["data"]).get("lines", {}).items():
            for s in strokes:
                at = s.get("at") or {}
                text = s.get("text") or (s.get("quote") if s.get("highlight") else None)
                if at.get("session") != session_id or not text or (text, sheet) in seen:
                    continue
                seen.add((text, sheet))
                marks.append({"ms": at.get("ms", 0), "page": int(sheet) if sheet.isdigit() else None,
                              "kind": "memo" if s.get("text") else "highlight", "text": text.strip()})
    marks.sort(key=lambda m: m["ms"])
    return marks[:300]
