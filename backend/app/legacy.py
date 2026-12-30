"""Copy the original single-user library to the administrator on first startup."""
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
from tempfile import TemporaryDirectory

from . import storage
from .accounts import account_dir
from .config import DATA_DIR


def import_legacy():
    target = account_dir()
    source_db = DATA_DIR / "app.db"
    if target.exists() or not source_db.is_file():
        return

    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".import-", dir=target.parent) as temporary:
        stage = Path(temporary) / "account"
        stage.mkdir()
        with closing(sqlite3.connect(source_db.as_uri() + "?mode=ro", uri=True)) as source:
            with closing(sqlite3.connect(stage / "app.db")) as dest:
                source.backup(dest)
                courses = dest.execute("SELECT name FROM courses").fetchall()
                for (name,) in courses:
                    folder = storage.safe_name(name)
                    old = DATA_DIR / folder
                    if old.resolve() == target.parent:
                        raise ValueError("Legacy course folder conflicts with the accounts directory")
                    if old.is_dir():
                        shutil.copytree(old, stage / "courses" / folder, dirs_exist_ok=True)
                with dest:
                    for table, column in (("sessions", "dir"), ("ai_outputs", "path")):
                        for row_id, value in dest.execute(f"SELECT id, {column} FROM {table}").fetchall():
                            relative = Path(value).relative_to(DATA_DIR)
                            if ".." in relative.parts:
                                raise ValueError("Invalid legacy data path")
                            new_path = target / "courses" / relative
                            dest.execute(f"UPDATE {table} SET {column}=? WHERE id=?", (str(new_path), row_id))
                    if any(column[1] == "materials_subdir" for column in dest.execute("PRAGMA table_info(courses)")):
                        dest.execute("UPDATE courses SET materials_subdir=NULL")

        for name in ("settings.json", ".secrets.json"):
            if (DATA_DIR / name).is_file():
                shutil.copy2(DATA_DIR / name, stage / name)
        if (DATA_DIR / "templates").is_dir():
            shutil.copytree(DATA_DIR / "templates", stage / "templates")
        stage.rename(target)
