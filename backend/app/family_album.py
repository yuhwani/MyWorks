"""Media shared by approved family accounts, organized by album date and optional event."""
from contextlib import contextmanager
from datetime import date
import shutil
from uuid import uuid4

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

from .accounts import account_id
from .auth import auth_db
from .config import DATA_DIR

router = APIRouter(prefix="/api/album")
MEDIA_DIR = DATA_DIR / "family_media"
MIB = 1024 * 1024


def init():
    with auth_db() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS album_media (
                id TEXT PRIMARY KEY,
                album_date TEXT NOT NULL,
                event_id INTEGER REFERENCES calendar_events(id) ON DELETE SET NULL,
                author_id TEXT NOT NULL REFERENCES users(id),
                filename TEXT NOT NULL,
                media_type TEXT NOT NULL,
                size INTEGER NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            );
            CREATE INDEX IF NOT EXISTS album_media_date ON album_media(album_date, created_at);
        """)


def _media_type(header: bytes) -> str | None:
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if header.startswith(b"RIFF") and header[8:12] == b"WEBP":
        return "image/webp"
    if header.startswith(b"\x1a\x45\xdf\xa3") and b"webm" in header:
        return "video/webm"
    if header[4:8] == b"ftyp":
        brand = header[8:12]
        if brand in (b"heic", b"heix", b"mif1", b"msf1", b"hevc", b"hevx"):
            return "image/heic"
        if brand == b"qt  ":
            return "video/quicktime"
        if brand in (b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V "):
            return "video/mp4"
    return None


@contextmanager
def staged_media(files: list[UploadFile]):
    if len(files) > 12:
        raise HTTPException(400, "한 번에 파일을 12개까지 올릴 수 있습니다")
    entries = []
    total = 0
    for upload in files:
        kind = _media_type(upload.file.read(256))
        upload.file.seek(0, 2)
        size = upload.file.tell()
        upload.file.seek(0)
        if not kind:
            raise HTTPException(415, "JPG, PNG, GIF, WebP, HEIC, MP4, MOV, WebM 형식만 올릴 수 있습니다")
        if size > (25 if kind.startswith("image/") else 150) * MIB:
            raise HTTPException(413, "사진은 25MB, 동영상은 150MB까지 올릴 수 있습니다")
        total += size
        if total > 300 * MIB:
            raise HTTPException(413, "한 번에 총 300MB까지 올릴 수 있습니다")
        filename = (upload.filename or "family-media").replace("\\", "/").split("/")[-1]
        filename = "".join(char for char in filename if char.isprintable()).strip()[:180] or "family-media"
        entries.append((uuid4().hex, filename, kind, size))
    paths = []
    try:
        if entries:
            MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        for upload, (media_id, _, _, _) in zip(files, entries):
            path = MEDIA_DIR / media_id
            with path.open("xb") as output:
                paths.append(path)
                shutil.copyfileobj(upload.file, output)
        yield entries
    except BaseException:
        for path in paths:
            path.unlink(missing_ok=True)
        raise


def record_media(conn, entries, album_date: str, event_id: int | None = None):
    conn.executemany(
        "INSERT INTO album_media(id,album_date,event_id,author_id,filename,media_type,size) VALUES (?,?,?,?,?,?,?)",
        [(media_id, album_date, event_id, account_id.get(), filename, kind, size)
         for media_id, filename, kind, size in entries],
    )


@router.get("")
def album(day: date):
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT m.id,m.filename,m.media_type,m.size,m.created_at,e.title AS event_title "
            "FROM album_media m LEFT JOIN calendar_events e ON e.id=m.event_id "
            "WHERE m.album_date=? ORDER BY m.created_at DESC, m.rowid DESC",
            (day.isoformat(),),
        )]


@router.get("/dates")
def album_dates():
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT album_date AS day, COUNT(*) AS count FROM album_media "
            "GROUP BY album_date ORDER BY album_date DESC LIMIT 30"
        )]


@router.post("", status_code=201)
def upload_album(day: date = Form(...), files: list[UploadFile] = File(...)):
    with staged_media(files) as entries, auth_db() as conn:
        record_media(conn, entries, day.isoformat())
    return {"count": len(entries)}


@router.get("/media/{media_id}")
def media(media_id: str, download: bool = False):
    with auth_db() as conn:
        row = conn.execute("SELECT id,filename,media_type FROM album_media WHERE id=?", (media_id,)).fetchone()
    if row is None or not (MEDIA_DIR / row["id"]).is_file():
        raise HTTPException(404, "파일을 찾을 수 없습니다")
    return FileResponse(MEDIA_DIR / row["id"], media_type=row["media_type"], filename=row["filename"],
                        content_disposition_type="attachment" if download else "inline",
                        headers={"X-Content-Type-Options": "nosniff"})
