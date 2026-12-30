"""
AI 제작 (generative video) for the EditingRoom: character images, scene keyframes and video clips made by fal.ai.

Each generation is a job: submitted to fal's queue, then polled by a background thread that keeps the job's
file (gen/<job>.json in the account folder) up to date, downloads the results next to it and records the
estimated cost. The browser polls GET /jobs/{id}; a job whose thread is gone (server restart) is picked up
again on the next poll, since fal keeps the request for a while.
"""
import base64
import binascii
import contextvars
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import accounts, settings_store
from .accounts import account_dir, account_id

router = APIRouter(prefix="/api/studio/gen")
log = logging.getLogger(__name__)

# Models (fal endpoint ids) and list prices in USD, for the estimate shown before each generation.
MODELS = {
    "image": os.environ.get("GEN_IMAGE_MODEL", "fal-ai/nano-banana-2"),
    "edit": os.environ.get("GEN_EDIT_MODEL", "fal-ai/nano-banana-2/edit"),
    "draft": os.environ.get("GEN_DRAFT_MODEL", "minimax/h3-max-turbo/image-to-video"),
    "final": os.environ.get("GEN_FINAL_MODEL", "fal-ai/kling-video/v4/image-to-video"),
}
PRICES = {"image": 0.08, "draft_per_second": 0.04, "final_per_second": 0.157}
QUEUE = os.environ.get("FAL_QUEUE_URL", "https://queue.fal.run/")
KEY = "fal_api_key"
QUEUED_LIMIT, RUNNING_LIMIT = 3 * 3600, 3600     # give up on a job that waits or runs longer than this
KEEP_FILES_DAYS = 30                              # results stay on the server this long (the browser keeps its own copy)
Ratio = Literal["16:9", "9:16", "1:1", "4:5"]

_active: set[str] = set()
_active_lock = threading.Lock()
_job_locks: dict[str, threading.Lock] = {}


def lock(job: str) -> threading.Lock:
    """One lock per job: the poll thread and a cancel request must not write its file at the same time."""
    with _active_lock:
        return _job_locks.setdefault(job, threading.Lock())


_spent_cache: dict[str, tuple[int, str, float]] = {}


def jobs_dir():
    d = account_dir() / "gen"
    d.mkdir(parents=True, exist_ok=True)
    return d


def job_path(job: str):
    if not job.isalnum() or len(job) > 40:
        raise HTTPException(404, "작업을 찾을 수 없습니다.")
    return jobs_dir() / f"{job}.json"


def load(job: str) -> dict:
    try:
        return json.loads(job_path(job).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise HTTPException(404, "작업을 찾을 수 없습니다.") from None


def store(record: dict):
    path = job_path(record["id"])
    tmp = path.with_name(f"{path.stem}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def fal(method: str, url: str, key: str, body: dict | None = None, timeout=60):
    """One call to fal's REST API; returns (status, json)."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Key {key}", "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read() or b"{}")
        except ValueError:
            payload = {}
        return e.code, payload
    except (OSError, ValueError) as e:      # no connection, timeout, a reply that is not JSON: status 0 means "try again"
        log.warning("fal %s %s: %s", method, url.split("?")[0], e)
        return 0, {"detail": "fal.ai에 연결하지 못했습니다"}


def explain(status: int, payload: dict) -> str:
    """fal's error, in words the user can act on."""
    detail = payload.get("detail")
    if isinstance(detail, list):                                   # input validation
        detail = "; ".join(str(d.get("msg", "")) for d in detail if isinstance(d, dict))
    detail = str(detail or payload.get("error") or "")[:300]
    if status == 401:
        return "fal.ai 키가 올바르지 않습니다. AI 제작실의 설정에서 키를 다시 넣어 주세요."
    if status == 403:
        return "fal.ai에서 거절했습니다(권한, 잔액 또는 사용 한도). fal.ai 대시보드의 결제·한도를 확인하세요." + (f" ({detail})" if detail else "")
    if status == 404:
        return "생성 모델을 찾을 수 없습니다. 모델 설정을 확인하세요."
    if status == 422:
        return "생성 요청 형식이 맞지 않습니다: " + detail
    if status == 429:
        return "fal.ai가 지금 바쁩니다. 잠시 후 다시 시도하세요."
    if "safety" in detail.lower() or "nsfw" in detail.lower():
        return "안전 필터에 걸려 만들지 못했습니다. 설명을 바꿔서 다시 시도하세요."
    return "생성에 실패했습니다." + (f" ({detail})" if detail else "")


def data_uri(b64: str) -> str:
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(422, "이미지 형식이 올바르지 않습니다.") from None
    if raw[:3] != b"\xff\xd8\xff":
        raise HTTPException(422, "이미지는 JPEG여야 합니다.")
    return "data:image/jpeg;base64," + b64


def key_or_fail() -> str:
    key = settings_store.get_secret(KEY)
    if not key:
        raise HTTPException(503, "fal.ai 키가 없습니다. AI 제작실의 설정에서 키를 넣어 주세요.")
    return key


def submit(kind: str, model: str, payload: dict, cost: float, meta: dict) -> dict:
    key = key_or_fail()
    status, sent = fal("POST", QUEUE + model, key, payload)
    if status == 0:
        raise HTTPException(503, "fal.ai에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.")
    if status >= 300 or "status_url" not in sent:
        raise HTTPException(502 if status < 500 else 503, explain(status, sent))
    record = {"id": uuid.uuid4().hex[:20], "kind": kind, "model": model, "status": "queued", "queue_position": sent.get("queue_position"),
              "created": time.time(), "started": None, "finished": None, "cost": round(cost, 3), "meta": meta, "logs": [],
              "request_id": sent.get("request_id"), "status_url": sent["status_url"], "response_url": sent["response_url"],
              "cancel_url": sent.get("cancel_url"), "files": [], "error": None}
    store(record)
    watch(record["id"])
    return public(record)


def watch(job: str):
    """Starts the polling thread for a job unless one is already running."""
    with _active_lock:
        if job in _active:
            return
        _active.add(job)
    threading.Thread(target=contextvars.copy_context().run, args=(poll, job), daemon=True).start()


def poll(job: str):
    misses = 0
    try:
        key = settings_store.get_secret(KEY)
        while key:
            record = load(job)
            if record["status"] not in ("queued", "running"):
                return
            status, s = fal("GET", record["status_url"] + "?logs=1", key, timeout=30)
            if status in (200, 202) and isinstance(s, dict):
                state = s.get("status")
                if state in ("IN_PROGRESS", "COMPLETED") and not record.get("started"):
                    record.update(status="running", started=time.time())
                record["queue_position"] = s.get("queue_position")
                logs = [l.get("message", "") for l in (s.get("logs") or []) if isinstance(l, dict) and l.get("message")]
                if logs:
                    record["logs"] = logs[-3:]
                if state == "COMPLETED":
                    finish(record, key, s)
            elif status in (401, 403, 404):
                record.update(status="error", error=explain(status, s), finished=time.time())
            # (other errors are temporary: try again on the next round)
            now = time.time()
            if record["status"] == "queued" and now - record["created"] > QUEUED_LIMIT or \
               record["status"] == "running" and now - (record.get("started") or now) > RUNNING_LIMIT:
                record.update(status="error", error="fal.ai에서 너무 오래 걸려 기다리기를 멈췄습니다. 다시 시도하세요.", finished=now)
            with lock(job):
                if load(job)["status"] not in ("queued", "running"):
                    return                                 # cancelled meanwhile
                store(record)
            if record["status"] in ("queued", "running"):
                misses = 0 if status in (200, 202) else misses + 1
                time.sleep(min(30, (2 if record["status"] == "running" else 4) * (1 + misses)))
    except Exception:
        log.exception("gen job %s failed while polling", job)
        try:
            with lock(job):
                record = load(job)
                if record["status"] in ("queued", "running"):
                    record.update(status="error", error="생성 결과를 받는 중 오류가 났습니다.", finished=time.time())
                    store(record)
        except Exception:
            pass
    finally:
        with _active_lock:
            _active.discard(job)
            _job_locks.pop(job, None)


def finish(record: dict, key: str, s: dict):
    if s.get("error"):
        record.update(status="error", error=explain(500, {"detail": s.get("error")}), finished=time.time())
        return
    for attempt in range(4):
        status, out = fal("GET", record["response_url"], key, timeout=60)
        if status != 0 and status < 500:
            break
        time.sleep(3 * (attempt + 1))
    if status != 200:
        record.update(status="error", error=explain(status, out), finished=time.time())
        return
    urls = [i.get("url") for i in out.get("images", []) if isinstance(i, dict)] if "images" in out else []
    if isinstance(out.get("video"), dict):
        urls = [out["video"].get("url")]
    files = []
    for n, url in enumerate(u for u in urls if u):
        ext = ".mp4" if record["kind"] == "video" else ".png" if ".png" in url.split("?")[0] else ".jpg"
        target = jobs_dir() / f"{record['id']}-{n}{ext}"
        download(url, target)
        files.append(target.name)
    if not files:
        record.update(status="error", error="생성 결과가 비어 있습니다. 다시 시도하세요.", finished=time.time())
        return
    record.update(status="done", files=files, finished=time.time())


def download(url: str, target, tries: int = 4):
    """Fetches a result before fal deletes it (about an hour); a dropped connection is retried."""
    part = target.with_name(target.name + ".part")
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=120) as r, open(part, "wb") as f:
                while chunk := r.read(1 << 16):
                    f.write(chunk)
            os.replace(part, target)
            return
        except OSError:
            part.unlink(missing_ok=True)
            if attempt == tries - 1:
                raise
            time.sleep(3 * (attempt + 1))


def resume_all():
    """At server start: keep waiting for every unfinished job of every account (fal deletes results after an hour,
    so this must not wait for a browser to ask), and remove old result files."""
    old = time.time() - KEEP_FILES_DAYS * 86400
    root = accounts.DATA_DIR / "accounts"
    if not root.is_dir():
        return
    for folder in root.glob("*/gen"):
        token = account_id.set(folder.parent.name)
        try:
            for path in folder.iterdir():
                if path.suffix in (".mp4", ".jpg", ".png", ".part", ".tmp") and path.stat().st_mtime < old:
                    path.unlink(missing_ok=True)
                elif path.suffix == ".json":
                    try:
                        if json.loads(path.read_text(encoding="utf-8")).get("status") in ("queued", "running"):
                            watch(path.stem)
                    except ValueError:
                        pass
        except OSError:
            log.exception("could not resume gen jobs in %s", folder)
        finally:
            account_id.reset(token)


def public(r: dict) -> dict:
    now = time.time()
    return {"id": r["id"], "kind": r["kind"], "status": r["status"], "queue_position": r.get("queue_position"),
            "waited": round((r.get("started") or r.get("finished") or now) - r["created"]),
            "running": round((r.get("finished") or now) - r["started"]) if r.get("started") else 0,
            "logs": r.get("logs", [])[-2:], "error": r.get("error"), "cost": r.get("cost", 0), "meta": r.get("meta", {}),
            "files": [f"/api/studio/gen/files/{name}" for name in r.get("files", [])]}


def spent_this_month() -> float:
    """Estimated spend this month; recounted only when a job file changed (the folder's mtime moves)."""
    folder = jobs_dir()
    month = datetime.now(timezone.utc).strftime("%Y-%m")
    stamp = folder.stat().st_mtime_ns
    cached = _spent_cache.get(str(folder))
    if cached and cached[0] == stamp and cached[1] == month:
        return cached[2]
    total = 0.0
    for path in folder.glob("*.json"):
        try:
            r = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if r.get("status") != "error" and datetime.fromtimestamp(r["created"], timezone.utc).strftime("%Y-%m") == month:
            total += r.get("cost", 0)
    _spent_cache[str(folder)] = (stamp, month, round(total, 2))
    return round(total, 2)


# ---------- routes ----------

class KeyBody(BaseModel):
    key: str = Field("", max_length=300)


@router.get("/status")
def status():
    return {"key_set": settings_store.get_secret(KEY) is not None, "models": MODELS, "prices": PRICES, "spent": spent_this_month()}


@router.post("/key")
def set_key(body: KeyBody):
    if body.key and (":" not in body.key or len(body.key) < 20):
        raise HTTPException(422, "fal.ai 키 형식이 아닙니다. fal.ai 대시보드의 API Keys에서 만든 키 전체를 붙여넣으세요.")
    settings_store.set_secret(KEY, body.key or None)
    return status()


class ImageJob(BaseModel):
    prompt: str = Field(min_length=3, max_length=6000)
    refs: list[str] = Field(default_factory=list, max_length=6)          # base64 JPEG reference images
    ratio: Ratio | Literal["3:4"] = "16:9"
    count: int = Field(1, ge=1, le=4)
    tag: str = Field("", max_length=80)                                 # what the browser uses it for


@router.post("/image")
def image(job: ImageJob):
    for r in job.refs:
        if len(r) > 4_000_000:
            raise HTTPException(413, "참고 이미지가 너무 큽니다.")
    payload = {"prompt": job.prompt, "num_images": job.count, "aspect_ratio": job.ratio, "resolution": "1K", "output_format": "jpeg"}
    model = MODELS["image"]
    if job.refs:
        payload["image_urls"] = [data_uri(r) for r in job.refs]
        model = MODELS["edit"]
    return submit("image", model, payload, PRICES["image"] * job.count, {"tag": job.tag})


class VideoJob(BaseModel):
    image: str = Field(max_length=4_000_000)                             # base64 JPEG first frame
    prompt: str = Field(min_length=3, max_length=4000)
    seconds: int = Field(5, ge=3, le=10)
    quality: Literal["draft", "final"] = "draft"
    sound: bool = False
    tag: str = Field("", max_length=80)


@router.post("/video")
def video(job: VideoJob):
    first = data_uri(job.image)
    if job.quality == "draft":
        payload = {"prompt": job.prompt, "image_url": first, "duration": job.seconds, "resolution": "768P",
                   "generate_audio": job.sound, "prompt_expansion_mode": "disabled"}
        cost = PRICES["draft_per_second"] * job.seconds
    else:
        payload = {"prompt": job.prompt, "start_image_url": first, "duration": job.seconds, "resolution": "1080p"}
        cost = PRICES["final_per_second"] * job.seconds
    return submit("video", MODELS[job.quality], payload, cost, {"tag": job.tag, "quality": job.quality, "seconds": job.seconds})


@router.get("/jobs/{job}")
def get_job(job: str):
    record = load(job)
    if record["status"] in ("queued", "running"):
        watch(job)                                   # picks the job up again after a restart
    return public(record)


@router.post("/jobs/{job}/cancel")
def cancel(job: str):
    with lock(job):
        record = load(job)
        if record["status"] not in ("queued", "running"):
            return public(record)
        record.update(status="error", error="취소했습니다.", finished=time.time(), cost=0)
        store(record)
    key = settings_store.get_secret(KEY)
    if key and record.get("cancel_url"):
        fal("PUT", record["cancel_url"], key, timeout=20)
    return public(record)


@router.get("/files/{name}")
def file(name: str):
    path = jobs_dir() / name
    if not re.fullmatch(r"[0-9a-f]{20}-\d{1,2}\.(mp4|png|jpg)", name) or not path.is_file():
        raise HTTPException(404, "파일이 없습니다.")
    return FileResponse(path, headers={"Cache-Control": "private, max-age=86400"})
