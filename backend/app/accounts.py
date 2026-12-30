"""Account context shared by HTTP requests, WebSockets and their background work."""
from contextvars import ContextVar, copy_context
from pathlib import Path

from .config import DATA_DIR, MATERIALS_DIR

account_id: ContextVar[str] = ContextVar("account_id")


def account_dir() -> Path:
    return DATA_DIR / "accounts" / account_id.get()


def materials_dir() -> Path | None:
    if MATERIALS_DIR:
        return MATERIALS_DIR / account_id.get()
    return None


def scoped(fn):
    """Capture the account before handing work to another thread."""
    context = copy_context()
    return lambda *args, **kwargs: context.copy().run(fn, *args, **kwargs)
