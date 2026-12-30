"""Member-only UVideo library. Clip files are kept outside the public web root."""
import shutil
import subprocess
from threading import BoundedSemaphore
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .accounts import account_id
from .auth import auth_db
from .config import DATA_DIR, FFMPEG

router = APIRouter(prefix="/api/uvideo")
ROOT = DATA_DIR / "uvideo"
Kind = Literal["long", "short"]
slots = BoundedSemaphore(2)


def init():
    with auth_db() as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS uv_video(
            id TEXT PRIMARY KEY, author TEXT NOT NULL REFERENCES users(id),
            title TEXT NOT NULL, description TEXT NOT NULL, kind TEXT NOT NULL,
            mime TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0,
            created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
        CREATE INDEX IF NOT EXISTS uv_date ON uv_video(created DESC);
        CREATE INDEX IF NOT EXISTS uv_kind_date ON uv_video(kind,created DESC);
        CREATE INDEX IF NOT EXISTS uv_author ON uv_video(author);
        CREATE TABLE IF NOT EXISTS uv_like(
            video TEXT REFERENCES uv_video(id) ON DELETE CASCADE,
            author TEXT REFERENCES users(id), PRIMARY KEY(video,author));
        CREATE TABLE IF NOT EXISTS uv_comment(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            video TEXT NOT NULL REFERENCES uv_video(id) ON DELETE CASCADE,
            author TEXT NOT NULL REFERENCES users(id), body TEXT NOT NULL,
            created TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
        CREATE INDEX IF NOT EXISTS uv_thread ON uv_comment(video,id);
        """)


def required(value: str):
    if not value.strip():
        raise HTTPException(422, "내용을 입력하세요.")
    return value.strip()


@router.post("", status_code=201)
def upload(title: str = Form(max_length=100), kind: Kind = Form(),
           description: str = Form("", max_length=2000), file: UploadFile = File()):
    title = required(title)
    src = file.file
    src.seek(0, 2)
    if src.tell() > 500 * 1024**2:
        raise HTTPException(413, "영상은 500MB까지 올릴 수 있습니다.")
    src.seek(0)
    header = src.read(256)
    if header.startswith(b"\x1a\x45\xdf\xa3") and b"webm" in header:
        mime, demux = "video/webm", "matroska"
    elif header[4:8] == b"ftyp":
        mime, demux = "video/mp4", "mov"
    else:
        raise HTTPException(415, "MP4 또는 WebM 영상을 선택하세요.")
    if not slots.acquire(blocking=False):
        raise HTTPException(429, "다른 영상을 처리 중입니다. 잠시 후 다시 시도하세요.")
    uid = uuid4().hex
    path, poster = ROOT / uid, ROOT / (uid + ".jpg")
    try:
        ROOT.mkdir(parents=True, exist_ok=True)
        src.seek(0)
        with path.open("xb") as dest:
            shutil.copyfileobj(src, dest, 1024**2)
        # Sample a few scaled frames so the Studio fade-in doesn't produce a black poster.
        try:
            subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file",
                            "-threads", "1", "-max_pixels", "33554432", "-f", demux, "-i", str(path),
                            "-map", "0:V:0", "-frames:v", "1", "-vf",
                            "scale=640:640:force_original_aspect_ratio=decrease,setsar=1,thumbnail=16",
                            "-threads", "1", str(poster)], timeout=20, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            raise HTTPException(415, "영상을 읽지 못했습니다. 재생 가능한 MP4 또는 WebM을 선택하세요.") from None
        if not poster.exists():
            raise HTTPException(415, "영상 프레임이 없습니다.")
        with auth_db() as db:
            db.execute("INSERT INTO uv_video(id,author,title,description,kind,mime) VALUES(?,?,?,?,?,?)",
                       (uid, account_id.get(), title, description.strip(), kind, mime))
    except BaseException:
        path.unlink(missing_ok=True)
        poster.unlink(missing_ok=True)
        raise
    finally:
        slots.release()
    return {"id": uid}


SELECT = """
SELECT v.id,v.title,v.description,v.kind,v.views,v.created,u.username,
       v.author=:me AS mine,
       (SELECT count(*) FROM uv_like WHERE video=v.id) AS likes,
       EXISTS(SELECT 1 FROM uv_like WHERE video=v.id AND author=:me) AS liked,
       (SELECT count(*) FROM uv_comment WHERE video=v.id) AS comments
FROM uv_video v JOIN users u ON u.id=v.author
"""


@router.get("")
def feed(kind: Kind | None = None, q: str = Query("", max_length=100),
         channel: str = Query("", max_length=64), sort: Literal["latest", "popular", "liked", "mine"] = "latest",
         offset: int = Query(0, ge=0)):
    sql = SELECT + """
    WHERE (:kind IS NULL OR v.kind=:kind) AND (:channel='' OR u.username=:channel)
      AND (:q='' OR instr(lower(v.title || ' ' || u.username || ' ' || v.description),lower(:q))>0)
    """
    if sort == "liked":
        sql += " AND liked=1"
    if sort == "mine":
        sql += " AND v.author=:me"
    sql += " ORDER BY " + ("v.views DESC,likes DESC," if sort == "popular" else "")
    sql += "v.created DESC,v.rowid DESC LIMIT 25 OFFSET :offset"
    with auth_db() as db:
        rows = db.execute(sql, dict(me=account_id.get(), kind=kind, channel=channel, q=q.strip(), offset=offset)).fetchall()
        return {"items": [dict(r) for r in rows[:24]], "more": len(rows) > 24}


def check(db, uid):
    row = db.execute("SELECT * FROM uv_video WHERE id=?", (uid,)).fetchone()
    if not row:
        raise HTTPException(404, "영상이 삭제되었거나 존재하지 않습니다.")
    return row


@router.get("/{uid}")
def detail(uid: str):
    with auth_db() as db:
        row = db.execute(SELECT + " WHERE v.id=:id", dict(me=account_id.get(), id=uid)).fetchone()
        if not row:
            raise HTTPException(404, "영상을 찾을 수 없습니다.")
        result = dict(row)
        if row["kind"] == "short":
            # Follow the same chronological order across feed page boundaries.
            for name, op, order in (("previous", ">", "ASC"), ("next", "<", "DESC")):
                neighbor = db.execute(
                    f"SELECT id FROM uv_video WHERE kind='short' AND (created,rowid) {op} "
                    f"(SELECT created,rowid FROM uv_video WHERE id=?) ORDER BY created {order},rowid {order} LIMIT 1",
                    (uid,),
                ).fetchone()
                result[name] = neighbor["id"] if neighbor else None
        return result


@router.get("/{uid}/media")
def media(uid: str, poster: bool = False):
    with auth_db() as db:
        row = check(db, uid)
    path = ROOT / (row["id"] + (".jpg" if poster else ""))
    if not path.is_file():
        raise HTTPException(404, "파일이 없습니다.")
    return FileResponse(path, media_type="image/jpeg" if poster else row["mime"],
                        headers={"X-Content-Type-Options": "nosniff"})


@router.post("/{uid}/view")
def view(uid: str):
    with auth_db() as db:
        if not db.execute("UPDATE uv_video SET views=views+1 WHERE id=?", (uid,)).rowcount:
            raise HTTPException(404, "영상을 찾을 수 없습니다.")
        return {"views": check(db, uid)["views"]}


@router.put("/{uid}/like")
def like(uid: str, active: bool):
    with auth_db() as db:
        db.execute("BEGIN IMMEDIATE")
        check(db, uid)
        db.execute("INSERT OR IGNORE INTO uv_like VALUES(?,?)" if active else
                   "DELETE FROM uv_like WHERE video=? AND author=?", (uid, account_id.get()))
        return {"liked": int(active), "likes": db.execute("SELECT count(*) FROM uv_like WHERE video=?", (uid,)).fetchone()[0]}


class Comment(BaseModel):
    body: str = Field(min_length=1, max_length=1000)


@router.post("/{uid}/comments", status_code=201)
def comment(uid: str, item: Comment):
    with auth_db() as db:
        db.execute("BEGIN IMMEDIATE")
        check(db, uid)
        result = db.execute("INSERT INTO uv_comment(video,author,body) VALUES(?,?,?)",
                            (uid, account_id.get(), required(item.body)))
        return {"id": result.lastrowid}


@router.get("/{uid}/comments")
def comments(uid: str, before: int | None = None):
    with auth_db() as db:
        check(db, uid)
        rows = db.execute("""
            SELECT c.id,c.body,c.created,u.username,c.author=? AS mine FROM uv_comment c
            JOIN users u ON u.id=c.author WHERE c.video=? AND (? IS NULL OR c.id<?)
            ORDER BY c.id DESC LIMIT 31""", (account_id.get(), uid, before, before)).fetchall()
        return {"items": [dict(r) for r in rows[:30]], "more": len(rows) > 30}


def authorize(request, row):
    if row["author"] != account_id.get() and not request.state.account["admin"]:
        raise HTTPException(403, "작성자와 관리자만 삭제할 수 있습니다.")


@router.delete("/{uid}/comments/{cid}")
def delete_comment(uid: str, cid: int, request: Request):
    with auth_db() as db:
        row = db.execute("SELECT author FROM uv_comment WHERE video=? AND id=?", (uid, cid)).fetchone()
        if not row:
            raise HTTPException(404, "댓글이 없습니다.")
        authorize(request, row)
        db.execute("DELETE FROM uv_comment WHERE id=?", (cid,))
    return {"ok": True}


@router.delete("/{uid}")
def remove(uid: str, request: Request):
    with auth_db() as db:
        row = check(db, uid)
        authorize(request, row)
        db.execute("DELETE FROM uv_video WHERE id=?", (uid,))
    for suffix in ("", ".jpg"):
        (ROOT / (row["id"] + suffix)).unlink(missing_ok=True)
    return {"ok": True}
