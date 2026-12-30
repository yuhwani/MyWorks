"""SQLite access. Text files in each session folder are the source of truth; the DB indexes them."""
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path

from .accounts import account_dir

_lock = threading.RLock()
_connections: dict[Path, sqlite3.Connection] = {}

SCHEMA = """
CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  language TEXT NOT NULL DEFAULT 'ko',
  glossary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  materials_subdir TEXT
);
CREATE TABLE IF NOT EXISTS syllabi (
  course_id INTEGER PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  name TEXT NOT NULL, content BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS notebooks (
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY(course_id, document)
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  date TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 1,
  language TEXT NOT NULL,
  source TEXT NOT NULL,
  dir TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_s REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE(course_id, date, seq)
);
CREATE TABLE IF NOT EXISTS deck_links (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  source_course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  source_name TEXT NOT NULL,
  PRIMARY KEY(session_id,filename)
);
CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  lang TEXT NOT NULL, text TEXT NOT NULL, text_ko TEXT,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segments_session ON segments(session_id, source, start_ms);
CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  at_ms INTEGER NOT NULL, note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS ai_outputs (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL,
  path TEXT NOT NULL, created_at TEXT NOT NULL
);
-- Which slide/page the student had open, in audio time. A segment belongs to the last mark
-- at or before its start. Marks follow the student's page turns exactly (they may lag the lecture).
CREATE TABLE IF NOT EXISTS slide_marks (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  at_ms INTEGER NOT NULL, page INTEGER NOT NULL, label TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slide_marks_session ON slide_marks(session_id, at_ms);
"""


def _connection():
    root = account_dir()
    if root not in _connections:
        root.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(root / "app.db", check_same_thread=False, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.executescript(SCHEMA)

        # Columns added after the first release (SQLite has no ADD COLUMN IF NOT EXISTS).
        for _sql in ("ALTER TABLE slide_marks ADD COLUMN deck TEXT",
                     "ALTER TABLE slide_marks ADD COLUMN note_id TEXT",
                     "ALTER TABLE courses ADD COLUMN parent_id INTEGER REFERENCES courses(id) ON DELETE RESTRICT",
                     "ALTER TABLE courses ADD COLUMN folder_title TEXT",
                     "ALTER TABLE courses ADD COLUMN materials_subdir TEXT",
                     "ALTER TABLE courses ADD COLUMN material_order TEXT NOT NULL DEFAULT '[]'",
                     "ALTER TABLE sessions ADD COLUMN deck_order TEXT NOT NULL DEFAULT '[]'",
                     "ALTER TABLE courses ADD COLUMN description TEXT NOT NULL DEFAULT ''",
                     "ALTER TABLE sessions ADD COLUMN deck TEXT",            # PDF file name in materials/
                     "ALTER TABLE sessions ADD COLUMN deck_prefix TEXT",     # e.g. "7" -> labels "7-12"
                     "ALTER TABLE sessions ADD COLUMN original_deleted INTEGER NOT NULL DEFAULT 0",
                     # refined segments: who spoke, and whether the line is hidden from the transcript/notes
                     "ALTER TABLE segments ADD COLUMN speaker TEXT NOT NULL DEFAULT 'lecturer'",   # lecturer | other
                     "ALTER TABLE segments ADD COLUMN excluded TEXT",        # NULL | other_speaker | off_topic | manual
                     "ALTER TABLE segments ADD COLUMN excluded_note TEXT"):  # why (from Claude for off_topic)
            try:
                conn.execute(_sql)
            except sqlite3.OperationalError:
                pass
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS sibling_names ON courses(parent_id, folder_title)")
        _connections[root] = conn
    return _connections[root]


@contextmanager
def tx():
    with _lock:
        _conn = _connection()
        _conn.execute("BEGIN")
        try:
            yield _conn
            _conn.execute("COMMIT")
        except Exception:
            _conn.execute("ROLLBACK")
            raise


def query(sql: str, args=()) -> list[dict]:
    with _lock:
        _conn = _connection()
        return [dict(r) for r in _conn.execute(sql, args).fetchall()]


def one(sql: str, args=()) -> dict | None:
    rows = query(sql, args)
    return rows[0] if rows else None


def execute(sql: str, args=()) -> int:
    with _lock:
        _conn = _connection()
        cur = _conn.execute(sql, args)
        return cur.lastrowid
