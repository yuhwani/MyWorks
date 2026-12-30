"""Private feedback and in-app announcements shared through the account database."""
from fastapi import APIRouter, Depends, HTTPException, Path, Request
from pydantic import BaseModel, Field, field_validator

from .accounts import account_id
from .auth import auth_db, require_admin

router = APIRouter(prefix="/api")


def init():
    with auth_db() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS feedback (
                id INTEGER PRIMARY KEY,
                author_id TEXT NOT NULL REFERENCES users(id),
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
                resolved INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS feedback_author ON feedback(author_id, id);
            CREATE TABLE IF NOT EXISTS announcements (
                id INTEGER PRIMARY KEY,
                recipient_id TEXT REFERENCES users(id),
                author_id TEXT REFERENCES users(id),
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
            );
        """)
        columns = {column["name"] for column in conn.execute("PRAGMA table_info(announcements)")}
        if "author_id" not in columns:
            conn.execute("ALTER TABLE announcements ADD COLUMN author_id TEXT REFERENCES users(id)")
            conn.execute("UPDATE announcements SET author_id=(SELECT id FROM users WHERE admin=1)")
        if "pinned" not in columns:
            conn.execute("ALTER TABLE announcements ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")


class MessageIn(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    body: str = Field(min_length=1, max_length=4000)

    @field_validator("title", "body")
    @classmethod
    def nonblank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("제목과 내용을 입력하세요")
        return value


class FeedbackStatus(BaseModel):
    resolved: bool


class AnnouncementIn(MessageIn):
    recipient_id: str | None = Field(default=None, min_length=32, max_length=32)


class PinStatus(BaseModel):
    pinned: bool


@router.get("/feedback")
def my_feedback():
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT id, title, body, created_at, resolved FROM feedback WHERE author_id=? ORDER BY id DESC",
            (account_id.get(),),
        )]


@router.post("/feedback", status_code=201)
def send_feedback(message: MessageIn):
    with auth_db() as conn:
        conn.execute("INSERT INTO feedback(author_id,title,body) VALUES (?,?,?)",
                     (account_id.get(), message.title, message.body))
    return {"ok": True}


@router.get("/admin/feedback", dependencies=[Depends(require_admin)])
def feedback_queue():
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT f.id, f.title, f.body, f.created_at, f.resolved, u.username, u.full_name "
            "FROM feedback f JOIN users u ON u.id=f.author_id ORDER BY f.resolved, f.id DESC"
        )]


@router.patch("/admin/feedback/{feedback_id}", dependencies=[Depends(require_admin)])
def update_feedback(feedback_id: int, body: FeedbackStatus):
    with auth_db() as conn:
        if not conn.execute("UPDATE feedback SET resolved=? WHERE id=?", (int(body.resolved), feedback_id)).rowcount:
            raise HTTPException(404, "피드백을 찾을 수 없습니다")
    return {"ok": True}


@router.get("/announcements")
def announcements(request: Request):
    return _visible_announcements(request.state.account)


@router.get("/announcements/{notice_id}")
def announcement(request: Request, notice_id: int = Path(ge=1, le=2**63 - 1)):
    rows = _visible_announcements(request.state.account, notice_id)
    if not rows:
        raise HTTPException(404, "공지를 찾을 수 없습니다")
    return rows[0]


def _visible_announcements(account, notice_id: int | None = None):
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT a.id, a.title, a.body, a.created_at, a.pinned, a.recipient_id IS NOT NULL AS personal, "
            "CASE WHEN :admin THEN recipient.username END AS recipient, "
            "CASE WHEN author.admin=1 OR a.author_id IS NULL THEN '관리자' "
            "ELSE COALESCE(NULLIF(author.full_name,''), '가족 회원') END AS author, "
            "(:admin OR COALESCE(a.author_id=:user_id, 0)) AS can_edit "
            "FROM announcements a LEFT JOIN users author ON author.id=a.author_id "
            "LEFT JOIN users recipient ON recipient.id=a.recipient_id "
            "WHERE (:notice_id IS NULL OR a.id=:notice_id) "
            "AND (:admin OR a.recipient_id IS NULL OR a.recipient_id=:user_id) "
            "ORDER BY a.pinned DESC, a.id DESC",
            {"admin": account["admin"], "user_id": account["id"], "notice_id": notice_id},
        )]


@router.post("/announcements", status_code=201)
def publish_announcement(message: AnnouncementIn, request: Request):
    if message.recipient_id and not request.state.account["admin"]:
        raise HTTPException(403, "개별 메시지는 관리자만 보낼 수 있습니다")
    with auth_db() as conn:
        created = conn.execute(
            "INSERT INTO announcements(author_id,recipient_id,title,body) SELECT ?,?,?,? "
            "WHERE ? IS NULL OR EXISTS(SELECT 1 FROM users WHERE id=? AND admin=0 AND approved=1 AND suspended=0)",
            (account_id.get(), message.recipient_id, message.title, message.body, message.recipient_id, message.recipient_id),
        )
        if not created.rowcount:
            raise HTTPException(404, "공지사항을 받을 수 있는 회원을 찾을 수 없습니다")
    return {"ok": True}


@router.patch("/announcements/{notice_id}")
def update_announcement(notice_id: int, message: MessageIn, request: Request):
    account = request.state.account
    with auth_db() as conn:
        updated = conn.execute(
            "UPDATE announcements SET title=?, body=? WHERE id=? AND (? OR author_id=?)",
            (message.title, message.body, notice_id, account["admin"], account["id"]),
        )
        if not updated.rowcount:
            raise HTTPException(404, "수정할 수 있는 공지를 찾을 수 없습니다")
    return {"ok": True}


@router.delete("/announcements/{notice_id}")
def delete_announcement(notice_id: int, request: Request):
    account = request.state.account
    with auth_db() as conn:
        removed = conn.execute(
            "DELETE FROM announcements WHERE id=? AND (? OR author_id=?)",
            (notice_id, account["admin"], account["id"]),
        )
        if not removed.rowcount:
            raise HTTPException(404, "삭제할 수 있는 공지를 찾을 수 없습니다")
    return {"ok": True}


@router.patch("/announcements/{notice_id}/pin", dependencies=[Depends(require_admin)])
def pin_announcement(notice_id: int, body: PinStatus):
    with auth_db() as conn:
        if not conn.execute("UPDATE announcements SET pinned=? WHERE id=?", (int(body.pinned), notice_id)).rowcount:
            raise HTTPException(404, "공지를 찾을 수 없습니다")
    return {"ok": True}
