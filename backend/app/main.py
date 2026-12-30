"""FastAPI app: REST + WebSocket (docs/API.md) and the built frontend."""
import datetime as dt
import json
import logging
import mimetypes
import re
import shutil
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import syllabus, auth, ai, communications, db, family_album, family_calendar, jobs, legacy, live, settings_store, storage
from .accounts import account_id, materials_dir
from . import aigen, aistory, studio, uvideo
from .notebooks import router as notebook_router
from .config import STATIC_DIR

mimetypes.add_type("text/javascript", ".mjs")  # pdf.js worker must be served as JavaScript
mimetypes.add_type("image/webp", ".webp")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
app = FastAPI(title="ClassRecording")

app.include_router(auth.router)
app.include_router(studio.router)
app.include_router(aigen.router)
app.include_router(aistory.router)
app.include_router(notebook_router)
app.include_router(communications.router)
app.include_router(family_calendar.router)
app.include_router(family_album.router)
app.include_router(uvideo.router)
app.add_middleware(auth.AccountMiddleware)

Lang = Literal["ko", "en"]
MATERIAL_EXT = {".pdf", ".ppt", ".pptx", ".odp"}  # lecture decks that can be loaded


@app.on_event("startup")
def _startup():
    auth.init()
    communications.init()
    family_calendar.init()
    family_album.init()
    uvideo.init()
    try:
        aigen.resume_all()          # keep waiting for AI 제작 jobs that were running when the server stopped
    except Exception:
        logging.getLogger(__name__).exception("could not resume AI 제작 jobs")
    # Load the live STT model in the background now, not when the first recording starts:
    # model loading holds the GIL and would stall WebSocket keepalives mid-connection.
    import threading
    from . import stt
    from .config import STT_LIVE_FINAL_MODEL, STT_LIVE_MODEL

    def preload():
        for name in dict.fromkeys((STT_LIVE_MODEL, STT_LIVE_FINAL_MODEL)):
            stt.Engine.get(name)
    threading.Thread(target=preload, daemon=True).start()
    for user_id, admin in auth.approved_accounts():
        token = account_id.set(user_id)
        try:
            if admin:
                legacy.import_legacy()
            jobs.resume_pending()
            for r in db.query(storage.EMPTY_SESSIONS_SQL):
                storage.drop_session(r["id"])
        finally:
            account_id.reset(token)



# --------------------------------------------------------------------------- courses


class CourseIn(BaseModel):
    parent_id: int | None = None
    name: str
    language: Lang = "ko"


class CoursePatch(BaseModel):
    name: str | None = None
    description: str = Field(default="", max_length=6000)
    language: Lang | None = None
    glossary: str | None = None
    materials_subdir: str | None = None


@app.get("/api/courses")
def list_courses():
    """Courses are the folders of 실시간 녹음; each comes with how many recordings it holds."""
    courses = db.query("SELECT c.*, COUNT(s.id) AS session_count, MAX(s.date) AS last_date, "
                    "COALESCE(SUM(s.duration_s), 0) AS total_s FROM courses c LEFT JOIN sessions s ON s.course_id=c.id "
                    "GROUP BY c.id ORDER BY COALESCE(c.folder_title,c.name)")
    return [_folder_title(c) for c in courses]


def _folder_title(course: dict) -> dict:
    # The original unique name also identifies the on-disk directory. Nested
    # folders use a stable internal name so siblings in different parents can share a title.
    if course and course.get("folder_title"):
        course["name"] = course["folder_title"]
    return course


def _course_busy(cid: int) -> bool:
    course_task = jobs.course_task(cid)
    return (
        bool(course_task and course_task["status"] in ("queued", "running"))
        or bool(db.one("SELECT 1 FROM sessions WHERE course_id=? AND status IN ('recording','recorded','transcribing')", (cid,)))
        or any(j["status"] in ("queued", "running") for j in jobs.for_course(cid))
    )


@app.delete("/api/courses/{cid}")
def delete_course(cid: int):
    """Delete a folder with every recording and note in it."""
    c = db.one("SELECT * FROM courses WHERE id=?", (cid,))
    if not c:
        raise HTTPException(404, "폴더가 없습니다")
    if db.one("SELECT 1 FROM courses WHERE parent_id=?", (cid,)):
        raise HTTPException(409, "하위 폴더를 먼저 정리해 주세요.")
    if _course_busy(cid):
        raise HTTPException(409, "녹음, 받아쓰기 또는 용어집 생성 중에는 폴더를 지울 수 없습니다")
    for r in db.query("SELECT id FROM sessions WHERE course_id=?", (cid,)):
        storage.drop_session(r["id"])
    shutil.rmtree(storage.courses_dir() / storage.safe_name(c["name"]), ignore_errors=True)
    db.execute("DELETE FROM courses WHERE id=?", (cid,))
    return {"deleted": cid}


@app.post("/api/courses")
def create_course(body: CourseIn):
    name = body.name.strip()
    if not name:
        raise HTTPException(400, "과목 이름을 입력하세요")
    parent = body.parent_id
    if parent is None and storage.safe_name(name).lower().startswith("_folder_"):
        raise HTTPException(400, "다른 폴더 이름을 사용하세요")
    with db.tx() as conn:
        if parent is not None and not conn.execute("SELECT 1 FROM courses WHERE id=?", (parent,)).fetchone():
            raise HTTPException(404, "상위 폴더가 없습니다")
        if conn.execute("SELECT 1 FROM courses WHERE parent_id IS ? AND COALESCE(folder_title,name)=?",
                        (parent, name)).fetchone():
            raise HTTPException(409, "이 위치에 같은 이름의 폴더가 있습니다")
        disk_name = "_folder_" + uuid.uuid4().hex if parent is not None else name
        cid = conn.execute("INSERT INTO courses(name,language,parent_id,folder_title) VALUES(?,?,?,?)",
                           (disk_name, body.language, parent, name if parent is not None else None)).lastrowid
    return _folder_title(db.one("SELECT * FROM courses WHERE id=?", (cid,)))


@app.patch("/api/courses/{cid}")
def patch_course(cid: int, body: CoursePatch):
    fields = body.model_dump(exclude_unset=True)
    c = db.one("SELECT * FROM courses WHERE id=?", (cid,))
    if not c:
        raise HTTPException(404, "폴더가 없습니다")
    if "name" in fields:
        new = (fields["name"] or "").strip()
        if not new:
            raise HTTPException(400, "폴더 이름을 입력하세요")
        if db.one("SELECT id FROM courses WHERE parent_id IS ? AND COALESCE(folder_title,name)=? AND id<>?",
                  (c["parent_id"], new, cid)):
            raise HTTPException(409, "같은 이름의 폴더가 있습니다")
        if c["parent_id"] is None and storage.safe_name(new).lower().startswith("_folder_"):
            raise HTTPException(400, "다른 폴더 이름을 사용하세요")
        if c["parent_id"] is not None:
            fields["folder_title"] = new
            del fields["name"]
        elif new != c["name"]:
            if _course_busy(cid):
                raise HTTPException(409, "녹음, 받아쓰기 또는 용어집 생성이 끝난 뒤 이름을 바꿀 수 있습니다")
            _move_course_dir(c["name"], new)
        if c["parent_id"] is None:
            fields["name"] = new
    if "materials_subdir" in fields and fields["materials_subdir"]:
        _materials_folder(fields["materials_subdir"])  # validates
    for k, v in fields.items():
        db.execute(f"UPDATE courses SET {k}=? WHERE id=?", (v, cid))
    return _folder_title(db.one("SELECT * FROM courses WHERE id=?", (cid,)))


def _move_course_dir(old: str, new: str):
    """Rename the course's folder on disk and the paths stored for its sessions and notes."""
    src, dst = storage.courses_dir() / storage.safe_name(old), storage.courses_dir() / storage.safe_name(new)
    if src == dst or not src.exists():
        return
    if dst.exists():
        raise HTTPException(409, f"'{dst.name}' 폴더가 이미 디스크에 있습니다")
    src.rename(dst)
    with db.tx() as t:
        for table, col in (("sessions", "dir"), ("ai_outputs", "path")):
            t.execute(f"UPDATE {table} SET {col} = ? || substr({col}, ?) WHERE {col} LIKE ?",
                      (str(dst), len(str(src)) + 1, str(src) + "/%"))
            t.execute(f"UPDATE {table} SET {col} = ? WHERE {col} = ?", (str(dst), str(src)))


def _materials_folder(subdir: str) -> Path:
    root = materials_dir()
    if not root:
        raise HTTPException(400, "자료 폴더(MATERIALS_DIR)가 설정되지 않았습니다")
    p = (root / subdir).resolve()
    if root not in p.parents and p != root:
        raise HTTPException(400, "자료 폴더 밖의 경로입니다")
    if not p.is_dir():
        raise HTTPException(404, "폴더가 없습니다")
    return p


@app.get("/api/materials-folders")
def materials_folders():
    root = materials_dir()
    if not root or not root.is_dir():
        return []
    return sorted(str(p.relative_to(root)).replace("\\", "/")
                  for p in root.rglob("*") if p.is_dir())


@app.get("/api/courses/{cid}/folder-materials")
def folder_materials(cid: int):
    c = db.one("SELECT * FROM courses WHERE id=?", (cid,))
    if not c or not c["materials_subdir"]:
        return []
    folder = _materials_folder(c["materials_subdir"])
    files = [f for f in folder.iterdir() if f.is_file() and f.suffix.lower() in MATERIAL_EXT]
    files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
    return [{"name": f.name, "size": f.stat().st_size, "origin": "folder"} for f in files]


# --------------------------------------------------------------------------- course materials (uploaded)

_glossary_lock = threading.Lock()
_description_glossary_submit_lock = threading.Lock()


def _course_or_404(cid: int) -> dict:
    c = db.one("SELECT * FROM courses WHERE id=?", (cid,))
    if not c:
        raise HTTPException(404, "폴더가 없습니다")
    return c


def _library_file(c: dict, name: str) -> Path | None:
    lib = storage.course_library(c["name"]).resolve()
    p = (lib / name).resolve()
    return p if p.parent == lib and p.is_file() and p.suffix.lower() == ".pdf" else None


def _course_files(cid: int) -> list[dict]:
    c = _course_or_404(cid)
    lib = storage.course_library(c["name"])
    files = sorted((f for f in lib.iterdir() if f.is_file() and f.suffix.lower() == ".pdf"),
                   key=lambda f: (f.stat().st_mtime_ns, f.name)) if lib.is_dir() else []
    out = [{"name": f.name, "size": f.stat().st_size, "origin": "library"} for f in files]
    if c["materials_subdir"]:
        names = {m["name"] for m in out}
        out += [m for m in folder_materials(cid) if m["name"] not in names]
    positions = {name: index for index, name in enumerate(json.loads(c["material_order"]))}
    out.sort(key=lambda item: positions.get(item["name"], len(positions)))
    return out


@app.get("/api/courses/{cid}/materials")
def course_materials(cid: int):
    folders = storage.course_path(cid)
    if not folders:
        raise HTTPException(404, "폴더가 없습니다")
    parents = []
    for item in folders[:-1]:
        try:
            files = _course_files(item["id"])
        except HTTPException:
            # A disconnected linked directory in a parent must not disable the child library.
            files = []
        parents.append({"id": item["id"], "name": item["title"], "files": files})
    plan = db.one("SELECT name,length(content) AS size FROM syllabi WHERE course_id=?", (cid,))
    return {"files": _course_files(cid), "ancestors": parents, "job": jobs.course_task(cid),
            "syllabus": plan, "effective_glossary": storage.course_prompt(cid)}


class DeckOrderIn(BaseModel):
    names: list[str] = Field(max_length=5000)


@app.put("/api/courses/{cid}/materials/order")
def order_course_materials(cid: int, body: DeckOrderIn):
    names = {file["name"] for file in _course_files(cid)}
    if len(set(body.names)) != len(body.names) or not set(body.names) <= names:
        raise HTTPException(409, "자료 목록이 변경되었습니다. 목록을 다시 확인하세요")
    db.execute("UPDATE courses SET material_order=? WHERE id=?", (json.dumps(body.names, ensure_ascii=False), cid))
    return {"names": body.names}


def _queue_glossary(cid: int, pdf: Path) -> dict:
    def work(job):
        job["message"] = f"{pdf.name}에서 용어 고르는 중"
        with _glossary_lock:  # two uploads in a row must not overwrite each other's terms
            c = _course_or_404(cid)
            terms = ai.glossary_terms(c, pdf)
            merged, added = ai.merge_glossary(db.one("SELECT glossary FROM courses WHERE id=?", (cid,))["glossary"], terms)
            db.execute("UPDATE courses SET glossary=? WHERE id=?", (merged, cid))
        return f"{pdf.name}: 새 용어 {added}개를 용어집에 넣었습니다" if added else f"{pdf.name}: 새로 넣을 용어가 없습니다"
    return jobs.submit_course("glossary", cid, work)


def _description_glossary_config() -> tuple[str, str] | None:
    key = settings_store.get_api_key()
    if key:
        return key, settings_store.load()["models"]["summary"]
    admin_id = auth.administrator_id()
    if admin_id and admin_id != account_id.get():
        token = account_id.set(admin_id)
        try:
            key = settings_store.get_api_key()
            if key:
                return key, settings_store.load()["models"]["summary"]
        finally:
            account_id.reset(token)
    return None


class CourseDescription(BaseModel):
    description: str = Field(min_length=1, max_length=6000)


@app.post("/api/courses/{cid}/glossary")
def create_description_glossary(cid: int, body: CourseDescription, request: Request):
    description = body.description.strip()
    if not description:
        raise HTTPException(400, "강의 설명을 입력하세요")
    config = _description_glossary_config()
    if not config:
        raise HTTPException(400, "관리자가 Claude API 키를 등록한 후 용어집을 만들 수 있습니다")
    key, model = config

    def work(job):
        job["message"] = "강의 설명에서 용어를 정리하는 중"
        with _glossary_lock:
            course = _course_or_404(cid)
            terms = ai.glossary_from_description(course, description, model=model, api_key=key)
            previous = _course_or_404(cid)["glossary"]
            merged, added = ai.merge_glossary(previous, terms)
            db.execute("UPDATE courses SET glossary=? WHERE id=?", (merged, cid))
        return f"용어집에 새 용어 {added}개를 추가했습니다" if added else "추가할 새 용어가 없습니다"

    with _description_glossary_submit_lock:
        _course_or_404(cid)
        current = jobs.course_task(cid)
        if current and current["status"] in ("queued", "running"):
            raise HTTPException(409, "이 과목의 용어집을 정리하는 중입니다")
        auth.limit_attempts(request, "description-glossary", account_id.get())
        db.execute("UPDATE courses SET description=? WHERE id=?", (description, cid))
        return jobs.submit_course("glossary", cid, work)


@app.post("/api/courses/{cid}/syllabus")
def upload_syllabus(cid: int, file: UploadFile = File(...)):
    _course_or_404(cid)
    name = storage.safe_name(Path(file.filename or "syllabus.pdf").name)
    content = file.file.read(syllabus.MAX_SIZE + 1)
    syllabus.read_text(name, content)
    db.execute("INSERT INTO syllabi(course_id,name,content) VALUES(?,?,?) "
               "ON CONFLICT(course_id) DO UPDATE SET name=excluded.name, content=excluded.content", (cid, name, content))
    return {"name": name, "size": len(content)}


@app.get("/api/courses/{cid}/syllabus")
def read_syllabus(cid: int):
    plan = db.one("SELECT * FROM syllabi WHERE course_id=?", (cid,))
    if not plan:
        raise HTTPException(404, "강의계획서가 없습니다")
    return Response(plan["content"], media_type="application/octet-stream",
                    headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(plan["name"])})


@app.delete("/api/courses/{cid}/syllabus")
def remove_syllabus(cid: int):
    _course_or_404(cid)
    db.execute("DELETE FROM syllabi WHERE course_id=?", (cid,))
    return {"deleted": True}


@app.post("/api/courses/{cid}/syllabus/glossary")
def syllabus_glossary(cid: int, request: Request):
    _course_or_404(cid)
    config = _description_glossary_config()
    if not config:
        raise HTTPException(400, "관리자가 Claude API 키를 등록한 뒤 이용할 수 있습니다")
    key, model = config
    with _description_glossary_submit_lock:
        current = jobs.course_task(cid)
        if current and current["status"] in ("queued", "running"):
            raise HTTPException(409, "이미 용어집 생성이 진행 중입니다")
        plan = db.one("SELECT name,content FROM syllabi WHERE course_id=?", (cid,))
        if not plan:
            raise HTTPException(404, "먼저 강의계획서를 올려 주세요")
        auth.limit_attempts(request, "description-glossary", account_id.get())

        def work(job):
            job["message"] = "강의계획서에서 주차별 주제와 용어를 정리하는 중"
            with _glossary_lock:
                course = _course_or_404(cid)
                content = plan["content"]
                text = syllabus.read_text(plan["name"], content)
                terms = ai.glossary_from_syllabus(course, plan["name"], content, text, model=model, api_key=key)
                previous = _course_or_404(cid)["glossary"]
                merged, added = ai.merge_glossary(previous, terms)
                db.execute("UPDATE courses SET glossary=? WHERE id=?", (merged, cid))
            return f"강의계획서에서 새 용어 {added}개를 추가했습니다"

        return jobs.submit_course("glossary", cid, work)


@app.post("/api/courses/{cid}/materials")
def upload_material(cid: int, file: UploadFile = File(...)):
    """Save a deck to the course (PPT -> PDF) and, with an API key, add its terms to the glossary."""
    c = _course_or_404(cid)
    name = storage.safe_name(Path(file.filename or "material.pdf").name)
    if Path(name).suffix.lower() not in DECK_EXT:
        raise HTTPException(400, "PDF 또는 PPT 파일만 올릴 수 있습니다")
    lib = storage.course_library(c["name"])
    lib.mkdir(parents=True, exist_ok=True)
    with open(lib / name, "wb") as dst:
        shutil.copyfileobj(file.file, dst)
    pdf = _to_pdf(lib / name)
    job = _queue_glossary(cid, pdf) if settings_store.get_api_key() else None
    return {"material": {"name": pdf.name, "size": pdf.stat().st_size, "origin": "library"}, "job": job}


@app.post("/api/courses/{cid}/materials/{name}/glossary")
def material_glossary(cid: int, name: str):
    """Pick terms from an uploaded deck again (e.g. it was uploaded before the API key was set)."""
    pdf = _library_file(_course_or_404(cid), name)
    if not pdf:
        raise HTTPException(404, "수업 자료에 없는 파일입니다")
    if not settings_store.get_api_key():
        raise HTTPException(400, "Claude API 키가 등록되지 않았습니다. 설정에서 등록하세요.")
    return _queue_glossary(cid, pdf)


@app.delete("/api/courses/{cid}/materials/{name}")
def delete_material(cid: int, name: str):
    """Remove an uploaded deck. Recordings that used it keep their own copy; glossary terms stay."""
    pdf = _library_file(_course_or_404(cid), name)
    if not pdf:
        raise HTTPException(404, "수업 자료에 없는 파일입니다")
    pdf.unlink()
    with db.tx() as conn:
        saved = conn.execute("SELECT material_order FROM courses WHERE id=?", (cid,)).fetchone()
        if saved:
            names = [item for item in json.loads(saved["material_order"]) if item != name]
            conn.execute("UPDATE courses SET material_order=? WHERE id=?", (json.dumps(names, ensure_ascii=False), cid))
    return {"deleted": name}


# --------------------------------------------------------------------------- sessions

SESSION_COLS = ("s.id, s.course_id, COALESCE(c.folder_title,c.name) AS course_name, s.date, s.seq, s.language, s.source, s.status, "
                "s.duration_s, s.started_at, s.dir, s.deck, s.deck_prefix, s.original_deleted, "
                "(SELECT source_course_id FROM deck_links l WHERE l.session_id=s.id AND l.filename=s.deck) AS deck_course_id, "
                # what the session holds, for the session list
                "(SELECT COUNT(*) FROM segments g WHERE g.session_id=s.id) AS segment_count, "
                "EXISTS(SELECT 1 FROM ai_outputs o WHERE o.session_id=s.id AND o.kind='summary') AS has_summary, "
                "EXISTS(SELECT 1 FROM ai_outputs o WHERE o.session_id=s.id AND o.kind='notes') AS has_notes")


def _summary(sid: int) -> dict:
    return db.one(f"SELECT {SESSION_COLS} FROM sessions s JOIN courses c ON c.id=s.course_id WHERE s.id=?", (sid,))


class SessionIn(BaseModel):
    course_id: int
    date: str
    language: Lang
    source: Literal["mic", "tab", "system"]


def _create_session(course_id: int, date: str, language: str, source: str, status: str) -> dict:
    c = db.one("SELECT * FROM courses WHERE id=?", (course_id,))
    if not c:
        raise HTTPException(404, "과목이 없습니다")
    try:
        date = dt.date.fromisoformat(date).isoformat()
    except ValueError:
        raise HTTPException(400, "날짜 형식은 YYYY-MM-DD 입니다")
    seq = (db.one("SELECT MAX(seq) AS m FROM sessions WHERE course_id=? AND date=?", (course_id, date))["m"] or 0) + 1
    d = storage.session_dir(c["name"], date, seq)
    d.mkdir(parents=True, exist_ok=True)
    sid = db.execute("INSERT INTO sessions(course_id,date,seq,language,source,dir,status,started_at) "
                     "VALUES(?,?,?,?,?,?,?,datetime('now','localtime'))",
                     (course_id, date, seq, language, source, str(d), status))
    return _summary(sid)


@app.get("/api/sessions")
def list_sessions(course_id: int | None = None, include_materials: bool = False):
    where, args = ("WHERE s.course_id=?", (course_id,)) if course_id else ("", ())
    sessions = db.query(f"SELECT {SESSION_COLS} FROM sessions s JOIN courses c ON c.id=s.course_id {where} "
                        "ORDER BY s.date DESC, s.seq DESC, s.id DESC", args)
    if include_materials:
        for session in sessions:
            folder = Path(session["dir"]) / "materials"
            session["deck_links"] = db.query("SELECT filename,source_course_id,source_name FROM deck_links WHERE session_id=?",
                                             (session["id"],))
            session["pdf_names"] = sorted(p.name for p in folder.glob("*")
                                          if p.suffix.lower() == ".pdf" and p.is_file() and not p.is_symlink())
    return sessions


@app.post("/api/sessions")
def create_session(body: SessionIn):
    return _create_session(body.course_id, body.date, body.language, body.source, "recording")


@app.get("/api/sessions/{sid}")
def session_detail(sid: int):
    s = _summary(sid)
    if not s:
        raise HTTPException(404, "수업이 없습니다")
    d = Path(s["dir"])
    s["deck_links"] = db.query("SELECT filename,source_course_id,source_name FROM deck_links WHERE session_id=?", (sid,))
    s["segments"] = ai.transcript_lines(sid)
    s["slide_marks"] = storage.slide_marks(sid)
    s["bookmarks"] = db.query("SELECT id, at_ms, note FROM bookmarks WHERE session_id=? ORDER BY at_ms", (sid,))
    mdir = d / "materials"
    s["deck_order"] = json.loads(db.one("SELECT deck_order FROM sessions WHERE id=?", (sid,))["deck_order"])
    s["materials"] = ([{"name": f.name, "size": f.stat().st_size, "origin": "upload"} for f in
                      sorted(mdir.iterdir(), key=lambda f: (f.stat().st_mtime_ns, f.name))]
                      if mdir.exists() else [])
    outputs = {}
    for o in db.query("SELECT * FROM ai_outputs WHERE session_id=?", (sid,)):
        p = Path(o["path"])
        if p.exists():
            outputs[o["kind"]] = {"kind": o["kind"], "markdown": p.read_text(encoding="utf-8"), "model": o["model"],
                                  "created_at": o["created_at"], "cost_usd": o["cost_usd"]}
    s["outputs"] = outputs
    s["elaborated"] = "summary" in outputs and "notes" in outputs
    s["audio_available"] = (d / "audio.opus").exists()
    s["job"] = jobs.for_session(sid)
    return s


@app.post("/api/sessions/{sid}/stop")
async def stop_session(sid: int):
    s = _summary(sid)
    if not s:
        raise HTTPException(404, "수업이 없습니다")
    if s["status"] != "recording":
        raise HTTPException(409, "녹음 중인 수업이 아닙니다")
    await live.stop(sid)
    return _summary(sid)


class BookmarkIn(BaseModel):
    at_ms: int
    note: str = ""


@app.post("/api/sessions/{sid}/bookmarks")
def add_bookmark(sid: int, body: BookmarkIn):
    bid = db.execute("INSERT INTO bookmarks(session_id, at_ms, note) VALUES(?,?,?)", (sid, body.at_ms, body.note))
    return {"id": bid, "at_ms": body.at_ms, "note": body.note}


# --------------------------------------------------------------------------- lecture deck (PDF / PPT)

DECK_EXT = {".pdf", ".ppt", ".pptx", ".odp"}


def _deck_prefix(filename: str) -> str:
    """'Chapter 7 - Trees.pdf' -> '7'; used for slide labels like 7-12."""
    m = re.search(r"(\d+(?:[-_.]\d+)*)", Path(filename).stem)
    return m.group(1)[:10] if m else ""


def _to_pdf(src: Path) -> Path:
    """PPT/ODP -> PDF next to it (the PPT is removed); a PDF is returned as is."""
    if src.suffix.lower() == ".pdf":
        return src
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        src.unlink(missing_ok=True)
        raise HTTPException(400, "PPT 변환 도구가 없습니다. PDF로 저장해서 불러오세요.")
    try:
        subprocess.run([soffice, "--headless", "--convert-to", "pdf", "--outdir", str(src.parent), str(src)],
                       check=True, timeout=300, capture_output=True)
    except (subprocess.SubprocessError, OSError):
        pass
    src.unlink(missing_ok=True)  # keep only the PDF (the copy Claude and the viewer use)
    pdf = src.with_suffix(".pdf")
    if not pdf.exists():
        raise HTTPException(400, "PPT를 PDF로 바꾸지 못했습니다. PDF로 저장해서 불러오세요.")
    return pdf


def _install_deck(sid: int, src: Path, prefix: str | None) -> dict:
    """src is already inside the session's materials/ folder. Converts PPT to PDF and records it."""
    src = _to_pdf(src)
    prefix = _deck_prefix(src.name) if prefix is None else prefix.strip()[:10]
    db.execute("UPDATE sessions SET deck=?, deck_prefix=? WHERE id=?", (src.name, prefix, sid))
    return _summary(sid)


def _session_or_404(sid: int) -> dict:
    s = _summary(sid)
    if not s:
        raise HTTPException(404, "수업이 없습니다")
    return s


@app.put("/api/sessions/{sid}/deck/order")
def order_session_decks(sid: int, body: DeckOrderIn):
    s = _session_or_404(sid)
    folder = Path(s["dir"]) / "materials"
    names = {p.name for p in folder.iterdir() if p.is_file() and p.suffix.lower() == ".pdf"} if folder.is_dir() else set()
    for folder in storage.course_path(s["course_id"]):
        files = _course_files(folder["id"])
        if folder["id"] == s["course_id"]:
            names.update(f["name"] for f in files)
        names.update(f"@{folder['id']}/{f['name']}" for f in files)
    if len(set(body.names)) != len(body.names) or not set(body.names) <= names:
        raise HTTPException(409, "자료 목록이 변경되었습니다. 녹음 화면에서 다시 확인하세요")
    db.execute("UPDATE sessions SET deck_order=? WHERE id=?", (json.dumps(body.names, ensure_ascii=False), sid))
    return {"names": body.names}


@app.post("/api/sessions/{sid}/deck")
def upload_deck(sid: int, file: UploadFile = File(...), prefix: str | None = Form(None), activate: bool = Form(True)):
    s = _session_or_404(sid)
    name = storage.safe_name(Path(file.filename or "deck.pdf").name)
    if Path(name).suffix.lower() not in DECK_EXT:
        raise HTTPException(400, "PDF 또는 PPT 파일만 불러올 수 있습니다")
    mdir = Path(s["dir"]) / "materials"
    mdir.mkdir(exist_ok=True)
    with open(mdir / name, "wb") as dst:
        shutil.copyfileobj(file.file, dst)
    db.execute("DELETE FROM deck_links WHERE session_id=? AND filename=?", (sid, Path(name).with_suffix(".pdf").name))
    if not activate:
        pdf = _to_pdf(mdir / name)
        return {"saved_deck": pdf.name}
    return _install_deck(sid, mdir / name, prefix)


class DeckLinkIn(BaseModel):
    source_course_id: int | None = None
    name: str
    prefix: str | None = None


def _course_deck(cid: int, name: str) -> Path:
    c = _course_or_404(cid)
    src = _library_file(c, name)
    if not src:
        if not c["materials_subdir"]:
            raise HTTPException(400, f"수업 자료에 없는 파일입니다: {name}")
        folder = _materials_folder(c["materials_subdir"])
        src = (folder / name).resolve()
        if src.parent != folder or not src.is_file() or src.suffix.lower() not in DECK_EXT:
            raise HTTPException(400, f"잘못된 파일: {name}")
    return src


@app.get("/api/courses/{cid}/materials/{name}")
def open_material(cid: int, name: str):
    return FileResponse(_course_deck(cid, name))


@app.post("/api/sessions/{sid}/deck/link")
def link_deck(sid: int, body: DeckLinkIn):
    s = _session_or_404(sid)
    source_id = body.source_course_id or s["course_id"]
    src = _course_deck(source_id, body.name)
    mdir = Path(s["dir"]) / "materials"
    mdir.mkdir(exist_ok=True)
    # A session keeps its own immutable copy. A second folder may use the same filename.
    known = db.one("SELECT filename FROM deck_links WHERE session_id=? AND source_course_id=? AND source_name=?",
                   (sid, source_id, src.name))
    if known and (mdir / known["filename"]).is_file():
        return _install_deck(sid, mdir / known["filename"], body.prefix)
    target = mdir / src.name
    copy_number = 1
    while target.exists() or target.with_suffix(".pdf").exists():
        target = mdir / f"{src.stem} (폴더 {source_id}-{copy_number}){src.suffix}"
        copy_number += 1
    shutil.copy2(src, target)
    pdf = _to_pdf(target)
    db.execute("INSERT INTO deck_links(session_id,filename,source_course_id,source_name) VALUES(?,?,?,?)",
               (sid, pdf.name, source_id, src.name))
    return _install_deck(sid, pdf, body.prefix)


class DeckPrefixIn(BaseModel):
    prefix: str


@app.patch("/api/sessions/{sid}/deck")
def set_deck_prefix(sid: int, body: DeckPrefixIn):
    _session_or_404(sid)
    db.execute("UPDATE sessions SET deck_prefix=? WHERE id=?", (body.prefix.strip()[:10], sid))
    return _summary(sid)


@app.get("/api/sessions/{sid}/deck")
def get_deck(sid: int, f: str | None = None):
    """The current deck, or `f`: any PDF this session has used (a lecture can switch decks)."""
    s = _session_or_404(sid)
    mdir = (Path(s["dir"]) / "materials").resolve()
    if f:
        p = (mdir / f).resolve()
        if p.parent == mdir and p.is_file() and p.suffix.lower() == ".pdf":
            return FileResponse(p, media_type="application/pdf")
    if not s["deck"]:
        raise HTTPException(404, "불러온 강의자료가 없습니다")
    return FileResponse(mdir / s["deck"], media_type="application/pdf")


class DeckSwitchIn(BaseModel):
    name: str


@app.post("/api/sessions/{sid}/deck/switch")
def switch_deck(sid: int, body: DeckSwitchIn):
    """Go back to a deck this session already used (it is still in the session's materials folder)."""
    s = _session_or_404(sid)
    mdir = (Path(s["dir"]) / "materials").resolve()
    p = (mdir / body.name).resolve()
    if p.parent != mdir or not p.is_file() or p.suffix.lower() != ".pdf":
        raise HTTPException(400, f"이 수업에서 쓴 자료가 아닙니다: {body.name}")
    db.execute("UPDATE sessions SET deck=?, deck_prefix=? WHERE id=?", (p.name, _deck_prefix(p.name), sid))
    return _summary(sid)


@app.get("/api/sessions/{sid}/audio")
def session_audio(sid: int):
    s = _session_or_404(sid)
    p = Path(s["dir"]) / "audio.opus"
    if not p.exists():
        raise HTTPException(404, "오디오가 보관되어 있지 않습니다")
    return FileResponse(p, media_type="audio/ogg")


# --------------------------------------------------------------------------- 구체화, original, download


@app.post("/api/sessions/{sid}/elaborate")
def elaborate(sid: int):
    """Make the summary note and the detailed note with Claude (one click, once per session)."""
    s = _session_or_404(sid)
    if s["original_deleted"]:
        raise HTTPException(409, "원본이 삭제되어 구체화할 수 없습니다")
    if s["status"] in ("recording", "recorded", "transcribing"):
        raise HTTPException(409, "녹음과 받아쓰기가 끝난 뒤에 구체화할 수 있습니다")
    done = {o["kind"] for o in db.query("SELECT kind FROM ai_outputs WHERE session_id=?", (sid,))}
    if {"summary", "notes"} <= done:
        raise HTTPException(409, "이미 구체화했습니다")
    j = jobs.for_session(sid)
    if j and j["status"] in ("queued", "running"):
        raise HTTPException(409, "진행 중인 작업이 있습니다")
    if not settings_store.get_api_key():
        raise HTTPException(400, "Claude API 키가 등록되지 않았습니다. 설정에서 등록하세요.")
    kinds = [k for k in ("summary", "notes") if k not in done]

    def work(job):
        steps = len(kinds) + (1 if not done else 0)
        if not done:  # first run: hide off-topic lines before writing the notes
            job["message"] = f"수업과 무관한 내용 고르는 중 (1/{steps})"
            ai.classify_lines(sid)
        for i, k in enumerate(kinds):
            n = steps - len(kinds) + i + 1
            msg = f"{ai.LABELS[k]} 만드는 중 ({n}/{steps})"
            job["message"] = msg
            job["progress"] = (n - 1) / steps
            ai.run_task(sid, k, progress=lambda part, msg=msg: job.update(message=f"{msg} · {part}"))

    return jobs.submit("elaborate", sid, work, heavy=False)


@app.post("/api/sessions/{sid}/delete-original")
def delete_original(sid: int):
    """Delete the transcript and audio of a session. Notes made by 구체화 are kept; when there are
    none, nothing would be left, so the whole session is removed and {"removed": true} is returned."""
    s = _session_or_404(sid)
    if s["original_deleted"]:
        raise HTTPException(409, "이미 원본을 삭제했습니다")
    if s["status"] in ("recording", "recorded", "transcribing"):
        raise HTTPException(409, "녹음과 받아쓰기가 끝난 뒤에 삭제할 수 있습니다")
    j = jobs.for_session(sid)
    if j and j["status"] in ("queued", "running"):
        raise HTTPException(409, "진행 중인 작업이 끝난 뒤에 삭제하세요")
    if not db.one("SELECT 1 FROM ai_outputs WHERE session_id=?", (sid,)):
        storage.drop_session(sid)
        return {"removed": True}
    d = Path(s["dir"])
    with db.tx() as c:
        c.execute("DELETE FROM segments WHERE session_id=?", (sid,))
        c.execute("DELETE FROM slide_marks WHERE session_id=?", (sid,))
        c.execute("DELETE FROM bookmarks WHERE session_id=?", (sid,))
        c.execute("UPDATE sessions SET original_deleted=1 WHERE id=?", (sid,))
    for name in ("live.txt", "transcript_raw.txt", "audio.pcm", "audio.wav", "audio.opus"):
        (d / name).unlink(missing_ok=True)
    return _summary(sid)


DocKind = Literal["original", "summary", "notes"]
DOC_LABELS = {"original": "원본", **ai.LABELS}


def _document(s: dict, kind: str) -> tuple[str, str] | None:
    """(file name, text) of one of a session's documents, or None if it doesn't exist."""
    sid = s["id"]
    title = f"{s['course_name']} {s['date']}" + (f" ({s['seq']})" if s["seq"] > 1 else "")
    if kind == "original":
        segs = ai.transcript_lines(sid)
        if not segs:
            return None
        hidden = sum(1 for x in segs if x.get("excluded"))
        note = f"(숨긴 문장 {hidden}개 제외: 다른 목소리, 수업과 무관한 내용)\n" if hidden else ""
        body = f"{title} 원본\n{note}\n" + storage.transcript_text(segs)
    else:
        o = db.one("SELECT path FROM ai_outputs WHERE session_id=? AND kind=?", (sid, kind))
        if not o or not Path(o["path"]).exists():
            return None
        body = Path(o["path"]).read_text(encoding="utf-8")
    return storage.safe_name(f"{title} {DOC_LABELS[kind]}.txt"), body


def _attachment(data: bytes, fname: str, media: str) -> Response:
    return Response(data, media_type=media, headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(fname)}"})


@app.get("/api/sessions/{sid}/download/{kind}")
def download(sid: int, kind: DocKind):
    doc = _document(_session_or_404(sid), kind)
    if not doc:
        raise HTTPException(404, "원본이 없습니다" if kind == "original" else "아직 만들어지지 않았습니다")
    return _attachment(doc[1].encode("utf-8"), doc[0], "text/plain; charset=utf-8")


@app.get("/api/downloads.zip")
def download_zip(ids: str, kinds: str = "original,summary,notes"):
    """Several documents at once: ids=1,2,3 and kinds=original,summary,notes -> one .zip laid out as
    <document kind>/<course>/<recording>.txt (e.g. 원본/네트워크/네트워크 2026-12-01 원본.txt).
    Documents that don't exist (e.g. notes not made yet) are skipped."""
    import io
    import zipfile
    want = [k for k in kinds.split(",") if k in DOC_LABELS]
    buf = io.BytesIO()
    n = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for sid in {int(x) for x in ids.split(",") if x.strip().isdigit()}:
            s = _summary(sid)
            if not s:
                continue
            for k in want:
                doc = _document(s, k)
                if doc:
                    z.writestr(f"{DOC_LABELS[k]}/{storage.safe_name(s['course_name'])}/{doc[0]}", doc[1])
                    n += 1
    if not n:
        raise HTTPException(404, "받을 수 있는 파일이 없습니다")
    return _attachment(buf.getvalue(), f"스크립트 {dt.date.today().isoformat()}.zip", "application/zip")


class SegmentPatch(BaseModel):
    hidden: bool


@app.patch("/api/segments/{seg_id}")
def patch_segment(seg_id: int, body: SegmentPatch):
    """Hide a line from the transcript and notes, or bring a hidden one back."""
    seg = db.one("SELECT * FROM segments WHERE id=?", (seg_id,))
    if not seg:
        raise HTTPException(404, "문장을 찾을 수 없습니다")
    if body.hidden:
        db.execute("UPDATE segments SET excluded='manual', excluded_note=NULL WHERE id=?", (seg_id,))
    else:
        db.execute("UPDATE segments SET excluded=NULL, excluded_note='직접 되살림' WHERE id=?", (seg_id,))
    return db.one("SELECT * FROM segments WHERE id=?", (seg_id,))


@app.get("/api/templates")
def templates():
    return {k: ai.template(k) for k in ("summary", "notes")}


@app.post("/api/segments/{seg_id}/translate")
def translate_segment(seg_id: int):
    try:
        ai.translate_segment(seg_id)
    except ai.AIError as e:
        raise HTTPException(400, str(e))
    return db.one("SELECT * FROM segments WHERE id=?", (seg_id,))


# --------------------------------------------------------------------------- jobs, settings


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    j = jobs.get(job_id)
    if not j:
        raise HTTPException(404, "작업이 없습니다")
    return j


class SettingsIn(BaseModel):
    models: dict[str, str] | None = None
    audio_retention: Literal["delete_after_refine", "keep", "none"] | None = None
    live_load: Literal["normal", "balanced", "low"] | None = None
    anthropic_key: str | None = None


@app.get("/api/features")
def features():
    return {
        "claude_available": settings_store.get_api_key() is not None,
        "description_glossary_available": _description_glossary_config() is not None,
    }


@app.get("/api/settings", dependencies=[Depends(auth.require_admin)])
def get_settings():
    return settings_store.public()


@app.put("/api/settings", dependencies=[Depends(auth.require_admin)])
def put_settings(body: SettingsIn):
    if body.anthropic_key:
        settings_store.set_api_key(body.anthropic_key)
    settings_store.save(body.model_dump(exclude_unset=True, exclude={"anthropic_key"}))
    return settings_store.public()


# --------------------------------------------------------------------------- websocket + static


@app.websocket("/ws/sessions/{sid}")
async def ws_session(ws: WebSocket, sid: int):
    await live.handle(ws, sid)


if STATIC_DIR.exists():
    class _Assets(StaticFiles):
        """Built assets have content hashes in their names, so browsers may keep them forever."""
        async def get_response(self, path, scope):
            response = await super().get_response(path, scope)
            if response.status_code == 200:
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            return response

    app.mount("/assets", _Assets(directory=STATIC_DIR / "assets"), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        f = STATIC_DIR / path
        if path and f.is_file() and STATIC_DIR in f.resolve().parents:
            return FileResponse(f)
        # Always revalidate the page itself: a cached copy would point at assets an update removed
        # (and would hide new pages such as EditingRoom until a hard reload).
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})
