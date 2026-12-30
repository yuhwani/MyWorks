"""User settings (JSON) and the Claude API key (separate file, never returned by the API)."""
import json
import os
import threading

from .accounts import account_dir, materials_dir
from .config import DEFAULT_MODEL, STT_DEVICE

_lock = threading.RLock()

AI_KINDS = ["summary", "notes"]
DEFAULTS = {
    "models": {k: DEFAULT_MODEL for k in AI_KINDS + ["live_translate"]},
    "audio_retention": "keep",  # keep recordings to compare STT settings on the same lectures
    "live_load": "balanced",
}


def load() -> dict:
    path = account_dir() / "settings.json"
    with _lock:
        data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    merged = {**DEFAULTS, **data}
    merged["models"] = {**DEFAULTS["models"], **data.get("models", {})}
    return merged


def save(patch: dict) -> dict:
    path = account_dir() / "settings.json"
    with _lock:
        cur = load()
        if "models" in patch:
            cur["models"].update(patch["models"])
        for k in ("audio_retention", "live_load"):
            if k in patch:
                cur[k] = patch[k]
        _write(path, cur)
    return cur


def _write(path, values):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(values, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(temporary, path)


def get_api_key() -> str | None:
    path = account_dir() / ".secrets.json"
    if path.exists():
        raw = path.read_text(encoding="utf-8-sig").strip()
        try:
            key = json.loads(raw).get("anthropic_api_key") if raw else None
        except (ValueError, AttributeError):
            # The key pasted into the file by hand (no JSON): accept it and store it properly.
            key = raw.splitlines()[0].strip().strip('"') if raw.startswith("sk-") else None
            if key:
                set_api_key(key)
        if key:
            return key
    return None


def _secrets() -> dict:
    path = account_dir() / ".secrets.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig") or "{}")
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def set_secret(name: str, value: str | None):
    """Stores one secret of this account and keeps the others (an empty value removes it)."""
    path = account_dir() / ".secrets.json"
    with _lock:
        data = _secrets()
        if value and value.strip():
            data[name] = value.strip()
        else:
            data.pop(name, None)
        _write(path, data)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def get_secret(name: str) -> str | None:
    value = _secrets().get(name)
    return value if isinstance(value, str) and value else None


def set_api_key(key: str):
    set_secret("anthropic_api_key", key)


def public() -> dict:
    s = load()
    root = materials_dir()
    return {
        **s,
        "anthropic_key_set": get_api_key() is not None,
        "data_dir": str(account_dir()),
        "stt_device": STT_DEVICE,
        "materials_dir": str(root) if root and root.is_dir() else None,
    }
