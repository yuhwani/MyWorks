from contextlib import contextmanager
from datetime import date
import hashlib
import os
import re
import secrets
import sqlite3
from string import punctuation
import threading
import time
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.requests import HTTPConnection
from starlette.responses import JSONResponse

from .accounts import account_id
from .config import DATA_DIR

COOKIE = "classrecording_session"
SESSION_SECONDS = 7 * 24 * 3600
router = APIRouter(prefix="/api/auth")
_hash_slots = threading.BoundedSemaphore(2)
_attempt_lock = threading.Lock()
_attempts: dict[str, tuple[int, float]] = {}
_username_pattern = re.compile(r"[a-z0-9][a-z0-9_.-]{2,31}")
_public = {("POST", "/api/auth/login"), ("POST", "/api/auth/register")}
PASSWORD_RULE = "비밀번호는 10자 이상이며 영문, 숫자, 특수문자를 각각 하나 이상 포함해야 합니다"


def valid_new_password(password: str) -> bool:
    return (
        10 <= len(password) <= 128
        and bool(re.search(r"[A-Za-z]", password))
        and bool(re.search(r"[0-9]", password))
        and any(char in punctuation for char in password)
    )


@contextmanager
def auth_db():
    conn = sqlite3.connect(DATA_DIR / "accounts.sqlite3")
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def init():
    with auth_db() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                admin INTEGER NOT NULL DEFAULT 0,
                approved INTEGER NOT NULL DEFAULT 0,
                suspended INTEGER NOT NULL DEFAULT 0,
                rejected INTEGER NOT NULL DEFAULT 0,
                full_name TEXT,
                birth_date TEXT,
                gender TEXT,
                admin_message TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_admin ON users(admin) WHERE admin=1;
            CREATE TABLE IF NOT EXISTS auth_sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                expires INTEGER NOT NULL
            );
        """)
        existing = {column["name"] for column in conn.execute("PRAGMA table_info(users)")}
        for name, definition in (
            ("suspended", "INTEGER NOT NULL DEFAULT 0"),
            ("rejected", "INTEGER NOT NULL DEFAULT 0"),
            ("full_name", "TEXT"),
            ("birth_date", "TEXT"),
            ("gender", "TEXT"),
            ("admin_message", "TEXT"),
        ):
            if name not in existing:
                conn.execute(f"ALTER TABLE users ADD COLUMN {name} {definition}")
        if conn.execute("SELECT 1 FROM users WHERE admin=1").fetchone():
            return
        username = os.environ.get("ADMIN_USERNAME", "").strip().lower()
        password = os.environ.get("ADMIN_PASSWORD", "")
        if not _username_pattern.fullmatch(username):
            raise RuntimeError("Set ADMIN_USERNAME before the first startup")
        if not valid_new_password(password):
            raise RuntimeError(PASSWORD_RULE)
        conn.execute("INSERT INTO users(id, username, password_hash, admin, approved) VALUES (?, ?, ?, 1, 1)",
                     (uuid4().hex, username, password_hash(password)))


def approved_accounts():
    with auth_db() as conn:
        return [(row["id"], bool(row["admin"])) for row in conn.execute("SELECT id, admin FROM users WHERE approved=1")]


def administrator_id() -> str | None:
    with auth_db() as conn:
        row = conn.execute("SELECT id FROM users WHERE admin=1").fetchone()
    return row["id"] if row else None


def password_hash(password: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    with _hash_slots:
        digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**17, r=8, p=1,
                                maxmem=256 * 1024**2)
    return f"{salt}:{digest.hex()}"


def digest_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def user_for(token: str | None):
    if not token or len(token) != 43:
        return None
    with auth_db() as conn:
        return conn.execute(
            "SELECT u.id, u.username, u.admin FROM auth_sessions s JOIN users u ON u.id=s.user_id "
            "WHERE s.token_hash=? AND s.expires>? AND u.approved=1 AND u.suspended=0",
            (digest_token(token), int(time.time())),
        ).fetchone()


def public_user(user):
    return {"id": user["id"], "username": user["username"], "admin": bool(user["admin"])}


def set_session_cookie(response: Response, token: str):
    response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True, secure=True, samesite="strict")


class Credentials(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(min_length=1, max_length=128)


class Registration(Credentials):
    full_name: str = Field(min_length=1, max_length=80)
    birth_date: date
    gender: Literal["male", "female"]
    admin_message: str | None = Field(default=None, max_length=500)


def limit_attempts(request: Request, action: str, username: str):
    now = time.monotonic()
    # The reverse proxy can make several family members appear under one client IP.
    client = request.client.host if request.client else "unknown"
    with _attempt_lock:
        for key in list(_attempts):
            if _attempts[key][1] <= now:
                del _attempts[key]
        keys = ((f"{action}:ip:{client}", 60), (f"{action}:user:{username}", 12))
        if len(_attempts) >= 4096 or any(_attempts.get(key, (0, now))[0] >= cap for key, cap in keys):
            raise HTTPException(429, "잠시 후 다시 시도하세요")
        for key, _ in keys:
            count, expiry = _attempts.get(key, (0, now + 300))
            _attempts[key] = count + 1, expiry


@router.post("/register", status_code=201)
def register(body: Registration, request: Request):
    username = body.username.strip().lower()
    if not _username_pattern.fullmatch(username):
        raise HTTPException(400, "아이디는 영문 또는 숫자로 시작하는 3~32자여야 합니다")
    if not valid_new_password(body.password):
        raise HTTPException(400, PASSWORD_RULE)
    full_name = body.full_name.strip()
    if not full_name:
        raise HTTPException(400, "이름을 입력하세요")
    if not date(1900, 1, 1) <= body.birth_date <= date.today():
        raise HTTPException(400, "생년월일을 확인하세요")
    limit_attempts(request, "register", username)
    hashed = password_hash(body.password)
    try:
        with auth_db() as conn:
            conn.execute(
                "INSERT INTO users(id, username, password_hash, full_name, birth_date, gender, admin_message) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (uuid4().hex, username, hashed, full_name, body.birth_date.isoformat(),
                 body.gender, (body.admin_message or "").strip() or None),
            )
    except sqlite3.IntegrityError:
        raise HTTPException(409, "이미 사용 중인 아이디입니다")
    return {"pending": True}


@router.post("/login")
def login(body: Credentials, request: Request, response: Response):
    username = body.username.strip().lower()
    limit_attempts(request, "login", username)
    with auth_db() as conn:
        user = conn.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    stored = user["password_hash"] if user else f"{'0' * 32}:{'0' * 128}"
    valid = secrets.compare_digest(password_hash(body.password, stored.split(":")[0]), stored)
    if not user or not valid:
        raise HTTPException(401, "아이디 또는 비밀번호를 확인하세요")
    if user["rejected"]:
        raise HTTPException(403, "가입 신청이 거절되었습니다")
    if not user["approved"]:
        raise HTTPException(403, "관리자 승인 대기 중입니다")
    if user["suspended"]:
        raise HTTPException(403, "이용이 중지된 계정입니다")
    token = secrets.token_urlsafe(32)
    old_token = request.cookies.get(COOKIE)
    with auth_db() as conn:
        conn.execute("DELETE FROM auth_sessions WHERE expires<=? OR (token_hash=? AND user_id=?)",
                     (int(time.time()), digest_token(old_token) if old_token else "", user["id"]))
        inserted = conn.execute(
            "INSERT INTO auth_sessions SELECT ?, id, ? FROM users "
            "WHERE id=? AND approved=1 AND suspended=0 AND password_hash=? AND username=?",
            (digest_token(token), int(time.time()) + SESSION_SECONDS, user["id"], stored, username),
        )
        if not inserted.rowcount:
            raise HTTPException(401, "계정 정보가 변경되었습니다. 다시 로그인하세요")
    set_session_cookie(response, token)
    return public_user(user)


@router.get("/me")
def me(request: Request):
    return public_user(request.state.account)


@router.post("/logout")
def logout(request: Request, response: Response):
    with auth_db() as conn:
        conn.execute("DELETE FROM auth_sessions WHERE token_hash=?", (digest_token(request.cookies[COOKIE]),))
    response.delete_cookie(COOKIE, secure=True, httponly=True, samesite="strict")
    return {"ok": True}


def require_admin(request: Request):
    if not request.state.account["admin"]:
        raise HTTPException(403, "관리자만 사용할 수 있습니다")


class AdminCredentials(BaseModel):
    username: str = Field(max_length=64)
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str | None = Field(default=None, max_length=128)


@router.patch("/admin/credentials")
def change_admin_credentials(body: AdminCredentials, request: Request, response: Response):
    require_admin(request)
    user = request.state.account
    username = body.username.strip().lower()
    if not _username_pattern.fullmatch(username):
        raise HTTPException(400, "아이디는 영문 또는 숫자로 시작하는 3~32자여야 합니다")
    if body.new_password is not None and not valid_new_password(body.new_password):
        raise HTTPException(400, PASSWORD_RULE)
    limit_attempts(request, "credentials", user["id"])
    with auth_db() as conn:
        stored = conn.execute("SELECT password_hash FROM users WHERE id=?", (user["id"],)).fetchone()["password_hash"]
    if not secrets.compare_digest(password_hash(body.current_password, stored.split(":")[0]), stored):
        raise HTTPException(403, "현재 비밀번호를 확인하세요")
    hashed = password_hash(body.new_password) if body.new_password is not None else stored
    token = secrets.token_urlsafe(32)
    try:
        with auth_db() as conn:
            updated = conn.execute(
                "UPDATE users SET username=?, password_hash=? WHERE id=? AND username=? AND password_hash=? "
                "AND EXISTS(SELECT 1 FROM auth_sessions WHERE token_hash=? AND user_id=users.id)",
                (username, hashed, user["id"], user["username"], stored, digest_token(request.cookies[COOKIE])),
            )
            if not updated.rowcount:
                raise HTTPException(409, "계정 정보가 변경되었습니다. 다시 로그인하세요")
            conn.execute("DELETE FROM auth_sessions WHERE user_id=?", (user["id"],))
            conn.execute("INSERT INTO auth_sessions VALUES (?, ?, ?)",
                         (digest_token(token), user["id"], int(time.time()) + SESSION_SECONDS))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "이미 사용 중인 아이디입니다")
    set_session_cookie(response, token)
    return {"id": user["id"], "username": username, "admin": True}


@router.get("/members")
def members(request: Request):
    require_admin(request)
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT id, username, full_name, birth_date, gender, admin_message, "
            "CASE WHEN rejected=1 THEN 'rejected' WHEN suspended=1 THEN 'suspended' WHEN approved=1 THEN 'active' "
            "ELSE 'pending' END AS status FROM users WHERE admin=0 ORDER BY rejected, approved, username"
        )]


class MemberStatus(BaseModel):
    suspended: bool


@router.patch("/members/{user_id}")
def set_member_status(user_id: str, body: MemberStatus, request: Request):
    require_admin(request)
    with auth_db() as conn:
        if not conn.execute(
            "UPDATE users SET suspended=? WHERE id=? AND admin=0 AND approved=1", (int(body.suspended), user_id)
        ).rowcount:
            raise HTTPException(404, "승인된 회원을 찾을 수 없습니다")
        if body.suspended:
            conn.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


@router.get("/pending")
def pending(request: Request):
    require_admin(request)
    with auth_db() as conn:
        return [dict(row) for row in conn.execute(
            "SELECT id, username FROM users WHERE approved=0 AND rejected=0 ORDER BY username"
        )]


@router.get("/pending/count")
def pending_count(request: Request):
    require_admin(request)
    with auth_db() as conn:
        count = conn.execute("SELECT COUNT(*) FROM users WHERE approved=0 AND rejected=0").fetchone()[0]
    return {"count": count}


@router.post("/pending/{user_id}/approve")
def approve(user_id: str, request: Request):
    require_admin(request)
    with auth_db() as conn:
        if conn.execute("UPDATE users SET approved=1, rejected=0 WHERE id=? AND approved=0", (user_id,)).rowcount != 1:
            raise HTTPException(404, "승인할 가입 신청을 찾을 수 없습니다")
    return {"ok": True}


@router.post("/pending/{user_id}/reject")
def reject(user_id: str, request: Request):
    require_admin(request)
    with auth_db() as conn:
        if not conn.execute("UPDATE users SET rejected=1 WHERE id=? AND approved=0 AND rejected=0", (user_id,)).rowcount:
            raise HTTPException(404, "거절할 가입 신청을 찾을 수 없습니다")
    return {"ok": True}


class AccountMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        kind = scope["type"]
        path = scope.get("path", "")
        if kind != "websocket" and (kind != "http" or not path.startswith("/api/")):
            await self.app(scope, receive, send)
            return

        connection = HTTPConnection(scope)
        method = scope.get("method", "")
        origin = connection.headers.get("origin")
        host = connection.headers.get("host")
        if kind == "websocket" or method not in ("GET", "HEAD", "OPTIONS"):
            same_origin = origin in (f"https://{host}", f"http://{host}")
            if (origin and not same_origin) or connection.headers.get("sec-fetch-site") in ("cross-site", "same-site"):
                if kind == "websocket":
                    await send({"type": "websocket.close", "code": 4403})
                else:
                    await JSONResponse({"detail": "허용되지 않은 요청입니다"}, 403)(scope, receive, send)
                return

        async def no_store(message):
            if message["type"] == "http.response.start":
                message["headers"].append((b"cache-control", b"no-store"))
            await send(message)

        if (method, path) in _public:
            await self.app(scope, receive, no_store)
            return

        cookie = connection.cookies.get(COOKIE)
        user = await run_in_threadpool(user_for, cookie)
        if not user:
            if kind == "websocket":
                await send({"type": "websocket.close", "code": 4401})
            else:
                await JSONResponse({"detail": "로그인이 필요합니다"}, 401)(scope, receive, no_store)
            return

        expected = (connection.query_params.get("account") if kind == "websocket"
                    else connection.headers.get("x-classrecording-account"))
        if expected is not None and expected != user["id"]:
            if kind == "websocket":
                await send({"type": "websocket.close", "code": 4401})
            else:
                await JSONResponse({"detail": "로그인 계정이 변경되었습니다"}, 401)(scope, receive, no_store)
            return

        connection.state.account = user
        token = account_id.set(user["id"])
        try:
            await self.app(scope, receive, no_store)
        finally:
            account_id.reset(token)
