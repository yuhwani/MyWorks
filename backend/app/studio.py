"""EditingRoom API: Claude planning/editing, Whisper subtitles and MP4 conversion.

Media stay in the browser. Claude receives text, plus small thumbnails only when the user asks
for an edit made from their own photos and videos. Subtitles send a 16 kHz mono mix of the
voices to this server's own speech model, nothing leaves it.
"""
import base64
import contextvars
import io
import json
import logging
import os
import queue
import threading
import time
import shutil
import subprocess
import tempfile
from threading import BoundedSemaphore
from typing import Annotated, Any, Callable, Literal

import anthropic
import jiter
from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.encoders import jsonable_encoder
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.background import BackgroundTask

from . import settings_store
from .config import FFMPEG

router = APIRouter(prefix="/api/studio")
slots = BoundedSemaphore(2)
speech = BoundedSemaphore(1)
convert_slot = BoundedSemaphore(1)
MODEL = lambda: os.getenv("STUDIO_MODEL", "claude-sonnet-5-6")

Short = Annotated[str, Field(min_length=1, max_length=160)]
Ratio = Literal["16:9", "9:16", "1:1", "4:5"]
Theme = Literal["ocean", "sunset", "forest", "violet", "peach", "night", "mono"]
TextStyle = Literal["plain", "outline", "box", "highlight", "neon", "lower", "title"]
Transition = Literal["none", "fade", "black", "white", "slide", "push", "wipe", "zoom", "circle", "blur"]
Motion = Literal["none", "in", "out", "left", "right", "beat", "sway"]
Filter = Literal["none", "vivid", "warm", "cool", "film", "mono", "vintage", "dream", "noir"]
Mood = Literal["calm", "bright", "warm", "epic", "none"]


class Reply(BaseModel):
    question: Short
    answer: str = Field(max_length=500)


Role = Literal["auto", "lead", "must", "reference", "skip"]
ROLE_TEXT = {"auto": "AI가 판단", "lead": "주인공(이 사람/대상이 영상의 중심)", "must": "꼭 사용",
             "reference": "참고만(화면에 넣지 말고 인물·분위기 참고용)", "skip": "사용 안 함"}


class Media(BaseModel):
    id: str = Field(max_length=40)
    label: int = Field(0, ge=0, le=10000)
    kind: Literal["video", "image", "audio"]
    name: str = Field(max_length=120)
    seconds: float = Field(ge=0, le=36000)
    role: Role = "auto"
    note: str = Field("", max_length=300)
    transcript: str = Field("", max_length=3200)
    thumbs: list[str] = Field(default_factory=list, max_length=3)


class Brief(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    seconds: int = Field(ge=5, le=600)
    ratio: Ratio
    replies: list[Reply] = Field(default_factory=list, max_length=5)
    media: list[Media] = Field(default_factory=list, max_length=40)


class Questions(BaseModel):
    questions: list[Short] = Field(min_length=2, max_length=4)


class Scene(BaseModel):
    kind: Literal["media", "card"]
    asset: str | None = None
    start: float = Field(0, ge=0, le=36000)
    seconds: float = Field(ge=0.8, le=30)
    title: str = Field("", max_length=40)
    caption: str = Field("", max_length=80)
    theme: Theme = "violet"
    text_style: TextStyle | None = None
    transition: Transition = "fade"
    motion: Motion = "none"
    filter: Filter = "none"
    mute: bool = False


class AudioCue(BaseModel):
    asset: str
    scene: int = Field(0, ge=0, le=60)
    model_config = {"populate_by_name": True}
    start_in: float = Field(0, ge=0, le=36000, alias="in")
    seconds: float | None = Field(None, ge=0.3, le=3600)
    volume: float = Field(1, ge=0, le=2)
    role: Literal["voice", "music", "sfx"] = "voice"


class Storyboard(BaseModel):
    title: str = Field(max_length=40)
    note: str = Field("", max_length=400, description="요청 중 이 편집기로 할 수 없는 부분과 그 대신 한 것. 모두 가능했으면 빈 문자열")
    scenes: list[Scene] = Field(min_length=1, max_length=40)
    music: Mood = "none"
    audio: list[AudioCue] = Field(default_factory=list, max_length=12)


class ChatLine(BaseModel):
    role: Literal["user", "ai"]
    text: str = Field(max_length=2000)


class Command(BaseModel):
    instruction: str = Field(min_length=1, max_length=2000)
    project: str = Field(max_length=300_000)
    history: list[ChatLine] = Field(default_factory=list, max_length=10)


class Op(BaseModel):
    op: Literal["update", "delete", "reorder", "add_text", "add_card", "split", "project", "add_media", "add_overlay", "add_audio"]
    id: str | None = None
    ids: list[str] | None = None
    index: int | None = None
    at: float | None = None
    patch: dict[str, Any] | None = None


class EditPlan(BaseModel):
    reply: str = Field(max_length=800)
    ops: list[Op] = Field(default_factory=list, max_length=120)


class Line(BaseModel):
    id: str = Field(max_length=40)
    text: str = Field(max_length=300)


class Polish(BaseModel):
    items: list[Line] = Field(min_length=1, max_length=400)
    instruction: str = Field("", max_length=500)


class Polished(BaseModel):
    items: list[Line]


class CopyRequest(BaseModel):
    summary: str = Field(min_length=1, max_length=20000)


class Copy(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(max_length=1000)


def flat_schema(model: type[BaseModel]) -> dict:
    """The model's JSON schema with every $ref replaced by its definition."""
    schema = model.model_json_schema()
    defs = schema.pop("$defs", {})

    def walk(node):
        if isinstance(node, dict):
            if "$ref" in node:
                return walk(defs[node["$ref"].rsplit("/", 1)[-1]])
            return {k: walk(v) for k, v in node.items()}
        if isinstance(node, list):
            return [walk(v) for v in node]
        return node
    return walk(schema)


log = logging.getLogger(__name__)

LIMITS = (("minimum", "최소 {:g}"), ("maximum", "최대 {:g}"), ("exclusiveMinimum", "{:g} 초과"), ("exclusiveMaximum", "{:g} 미만"))


def api_schema(model: type[BaseModel]) -> dict:
    """
    The model's schema in the form structured outputs accept: no numeric or array-size limits (they are
    written into the description instead and enforced by fit()), every object closed with
    additionalProperties false, and free-form maps (such as an op's patch) sent as a JSON string,
    since a map with no listed keys could only come back empty.
    """
    def walk(node):
        if isinstance(node, list):
            return [walk(v) for v in node]
        if not isinstance(node, dict):
            return node
        node = {k: walk(v) for k, v in node.items()}
        notes = [text.format(node.pop(key)) for key, text in LIMITS if key in node]
        if "maxItems" in node:
            notes.append(f"최대 {node.pop('maxItems')}개")
        if node.get("minItems", 0) > 1:
            notes.append(f"최소 {node['minItems']}개")
            node["minItems"] = 1
        if "maxLength" in node:
            notes.append(f"최대 {node['maxLength']}자")
        if node.get("type") == "object":
            if not node.get("properties"):
                return {"type": "string", "description": '바꿀 필드의 JSON 객체를 문자열로 (예: "{\\"filter\\":\\"mono\\"}")'}
            node["additionalProperties"] = False
        if notes:
            node["description"] = (node.get("description", "") + " (" + ", ".join(notes) + ")").strip()
        return node
    return walk(flat_schema(model))


def fit(value, node: dict):
    """Clamps an answer to the limits the API doesn't enforce, and decodes maps sent as JSON strings."""
    if "anyOf" in node:
        if value is None:
            return None
        branches = [b for b in node["anyOf"] if b.get("type") != "null"]
        return fit(value, branches[0]) if len(branches) == 1 else value
    kind = node.get("type")
    if kind == "object" and not node.get("properties"):
        if isinstance(value, str):
            try:
                value = json.loads(value or "{}")
            except ValueError:
                return {}
        return value if isinstance(value, dict) else {}
    if kind in ("number", "integer") and isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in node:
            value = max(node["minimum"], value)
        if "maximum" in node:
            value = min(node["maximum"], value)
        return round(value) if kind == "integer" else value
    if kind == "string" and isinstance(value, str) and "maxLength" in node:
        return value[:node["maxLength"]]
    if kind == "array" and isinstance(value, list):
        items = [fit(v, node.get("items", {})) for v in value]
        return items[:node["maxItems"]] if "maxItems" in node else items
    if kind == "object" and isinstance(value, dict):
        props = node["properties"]
        return {k: fit(v, props[k]) if k in props else v for k, v in value.items()}
    return value


def api_error(e: anthropic.APIStatusError) -> HTTPException:
    """A message the user can act on; the API's own message goes to the server log (it holds no key)."""
    text = str(getattr(e, "message", "") or e)
    log.warning("studio AI request failed: %s %s", e.status_code, text[:500])
    if e.status_code == 401:
        return HTTPException(502, "Claude API 키가 올바르지 않습니다. 설정에서 키를 다시 확인하세요.")
    if e.status_code == 403:
        return HTTPException(502, "이 API 키로는 이 모델을 쓸 수 없습니다. 키의 권한을 확인하세요.")
    if e.status_code == 404:
        return HTTPException(502, f"AI 모델({MODEL()})을 찾을 수 없습니다. STUDIO_MODEL 설정을 확인하세요.")
    if e.status_code in (429, 529) or e.status_code >= 500:
        return HTTPException(503, "Claude가 지금 바쁩니다. 잠시 후 다시 시도하세요.")
    if "credit" in text.lower():
        return HTTPException(502, "Claude API 크레딧이 부족합니다. Console의 결제(Billing)에서 확인하세요.")
    return HTTPException(502, "AI 요청이 거절되었습니다. 잠시 후 다시 시도하고, 계속되면 관리자에게 알려주세요.")


Progress = Callable[[dict | None], None] | None


class Cancelled(Exception):
    """The browser stopped waiting (closed the page or pressed cancel)."""


def partial(text: str):
    """What has been written so far of a JSON answer, parsed leniently."""
    try:
        return jiter.from_json(text.encode(), partial_mode="trailing-strings")
    except ValueError:
        return {}


def call(client, request: dict, progress: Progress):
    """One request; with progress, streamed so the user sees the thinking summary and the answer being written."""
    if not progress:
        return client.messages.create(**request)
    text, thought, sent = "", "", 0.0
    with client.messages.stream(**request, thinking={"type": "adaptive", "display": "summarized"}) as stream:
        for event in stream:
            delta = getattr(event, "delta", None) if event.type == "content_block_delta" else None
            if delta is not None and delta.type == "thinking_delta":
                thought += delta.thinking
                progress({"stage": "thinking", "thought": thought[-700:]})
            elif delta is not None and delta.type == "text_delta":
                text += delta.text
                if time.monotonic() - sent > 0.3:
                    sent = time.monotonic()
                    progress({"stage": "writing", "partial": partial(text)})
            else:
                progress(None)                      # lets a cancel through between events
        return stream.get_final_message()


def ask(system: str, content: list[dict] | str, schema: type[BaseModel], max_tokens: int, effort: str = "medium",
        progress: Progress = None):
    key = settings_store.get_api_key()
    if not key:
        raise HTTPException(503, "현재 계정에 Claude API 키가 없습니다. 관리자 계정은 ClassRecording 설정에서 등록할 수 있습니다. 직접 편집은 계속 가능합니다.")
    if not slots.acquire(blocking=False):
        raise HTTPException(429, "AI 요청이 많습니다. 잠시 후 다시 시도하세요.")
    try:
        # Structured outputs (forced tool use is rejected by current models). Thinking is always on,
        # so max_tokens leaves room for it; effort sets how much it thinks.
        request = dict(model=MODEL(), max_tokens=max_tokens, system=system,
                       messages=[{"role": "user", "content": content}],
                       output_config={"effort": effort, "format": {"type": "json_schema", "schema": api_schema(schema)}})
        with anthropic.Anthropic(api_key=key, timeout=300, max_retries=1) as client:
            for attempt in range(2):
                result = call(client, request, progress)
                if result.stop_reason != "schema_enforcement_failed":
                    break                                     # a resend can succeed; once is enough
        if progress:
            progress({"stage": "checking"})
        if result.stop_reason == "refusal":
            raise HTTPException(422, "AI가 이 요청은 처리할 수 없다고 답했습니다. 내용을 바꿔서 다시 시도하세요.")
        if result.stop_reason == "max_tokens":
            raise HTTPException(502, "AI 응답이 너무 길어 끊겼습니다. 요청을 조금 줄여서 다시 시도하세요.")
        if result.stop_reason != "end_turn":
            log.warning("studio AI stopped: %s", result.stop_reason)
            raise HTTPException(502, "AI가 형식에 맞는 답을 만들지 못했습니다. 다시 시도하세요.")
        text = next(b.text for b in reversed(result.content) if b.type == "text")
        return schema.model_validate(fit(json.loads(text), flat_schema(schema)))
    except anthropic.APIStatusError as e:
        raise api_error(e) from None
    except anthropic.APIConnectionError:
        raise HTTPException(503, "Claude에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.") from None
    except (StopIteration, ValidationError, ValueError) as e:
        log.warning("studio AI answer unusable: %s", str(e)[:500])
        raise HTTPException(502, "AI 처리에 실패했습니다. 다시 시도하세요.") from None
    finally:
        slots.release()


def media_blocks(media: list[Media]):
    blocks: list[dict] = []
    for m in media:
        line = f"[미디어 #{m.label} id={m.id}] {m.kind}, {m.seconds:g}초, 파일명 {m.name}, 역할: {ROLE_TEXT[m.role]}"
        if m.note.strip():
            line += f"\n사용자 메모: {m.note.strip()}"
        if m.transcript.strip():
            line += f"\n말한 내용(원본 시각):\n{m.transcript.strip()}"
        blocks.append({"type": "text", "text": line})
        for t in m.thumbs:
            if len(t) > 400_000:
                raise HTTPException(413, "미리보기 이미지가 너무 큽니다.")
            try:
                if base64.b64decode(t, validate=True)[:3] != b"\xff\xd8\xff":
                    raise ValueError
            except ValueError:
                raise HTTPException(422, "미리보기 이미지 형식이 올바르지 않습니다.") from None
            blocks.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": t}})
    return blocks


def streamed(request: Request, work: Callable[[Progress], BaseModel]):
    """
    Runs work(progress). When the browser asks for application/x-ndjson, it gets live progress lines
    ({"type":"progress",...}) and then one {"type":"result"} or {"type":"error"} line; otherwise plain JSON.
    """
    if "application/x-ndjson" not in request.headers.get("accept", ""):
        return work(None)
    lines: queue.Queue = queue.Queue()
    stop = threading.Event()
    dump = lambda d: json.dumps(d, ensure_ascii=False)

    def progress(event):
        if stop.is_set():
            raise Cancelled
        if event:
            lines.put(dump({"type": "progress", **event}))

    def run():
        try:
            lines.put(dump({"type": "result", "data": jsonable_encoder(work(progress))}))
        except Cancelled:
            pass
        except HTTPException as e:
            lines.put(dump({"type": "error", "status": e.status_code, "detail": e.detail}))
        except Exception:
            log.exception("studio AI work failed")
            lines.put(dump({"type": "error", "status": 500, "detail": "AI 처리 중 오류가 났습니다. 다시 시도하세요."}))
        finally:
            lines.put(None)
    # The account is a context variable; the worker thread needs the same one.
    threading.Thread(target=contextvars.copy_context().run, args=(run,), daemon=True).start()

    def body():
        try:
            while True:
                try:
                    line = lines.get(timeout=10)
                except queue.Empty:
                    yield "\n"                     # keep-alive for proxies while Claude thinks
                    continue
                if line is None:
                    return
                yield line + "\n"
        finally:
            stop.set()                              # browser gone: the worker stops at the next event
    return StreamingResponse(body(), media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@router.post("/questions")
def questions_route(brief: Brief, request: Request):
    return streamed(request, lambda progress: questions(brief, progress))


def questions(brief: Brief, progress: Progress = None):
    system = ("너는 가족 영상 편집을 돕는 한국어 영상 PD야. 사용자의 기획과 미디어 목록(있다면 미리보기 사진)을 보고, "
              "이미 정해진 내용은 묻지 말고 더 좋은 영상을 위해 꼭 필요한 후속 질문을 2~4개 만들어. "
              "대상·핵심 메시지·분위기·음악·엔딩 중 필요한 것을 고르고 질문마다 구체적인 선택 예시를 괄호로 덧붙여.")
    content = [{"type": "text", "text": brief.model_dump_json(exclude={"media"})}, *media_blocks(brief.media)]
    return ask(system, content, Questions, 8000, "low", progress)


@router.post("/plan")
def plan_route(brief: Brief, request: Request):
    return streamed(request, lambda progress: plan(brief, progress))


def plan(brief: Brief, progress: Progress = None):
    """A full storyboard: with media, an edit of the user's own footage (like auto compose)."""
    has_media = bool(brief.media)
    system = (
        "너는 숙련된 한국어 영상 편집자야. 요청과 질문 답변을 반영해 바로 내보낼 수 있는 완성도 높은 편집안을 만들어. "
        f"전체 길이는 약 {brief.seconds}초, 화면 비율은 {brief.ratio}. "
        "scenes는 재생 순서대로이고 seconds는 장면 길이(0.8~30초)야. 도입-전개-마무리 흐름을 만들고, "
        "첫 장면은 시선을 끄는 오프닝, 마지막은 여운 있는 엔딩으로 해. title·caption은 화면에 바로 나오는 짧고 자연스러운 카피이며 지시문을 쓰지 마. "
        "transition은 분위기에 맞게 고르되 남발하지 말고(대부분 fade/none, 강조할 곳만 다른 것), filter는 영상 전체 톤을 일관되게. "
        "music은 분위기에 맞는 배경음악 무드(calm 잔잔, bright 경쾌, warm 감성, epic 웅장, none 없음). "
        "이 편집기가 할 수 있는 것: 사용자가 준 사진·영상을 고르고 자르고 순서대로 배치하기, 확대·이동(motion), "
        "음악 박자에 맞춰 화면 전체가 들썩이거나(beat) 좌우로 흔들리는(sway) 효과, 필터, 전환, 글자, 배경음악·녹음 배치. "
        "할 수 없는 것: 사진 속 인물·캐릭터를 움직이게 하거나 춤추게 하기, 표정·포즈 바꾸기, 새 장면이나 새 영상 생성, 사진에서 인물만 오려내기. "
        "요청에 할 수 없는 부분이 있으면 사용자를 속이지 말고 note에 짧고 솔직하게 쓰고(예: 사진 속 캐릭터를 실제로 춤추게 할 수는 없어서 "
        "박자에 맞춘 들썩임과 빠른 컷으로 춤추는 느낌을 냈어요), 가능한 범위에서 최선으로 구성해. "
        "춤·리듬 요청에 사진만 있으면 같은 사진을 그대로 반복하지 말고 beat/sway, 확대 위치(motion in/out/left/right)를 바꿔 가며 "
        "박자 단위의 짧은 장면(0.8~2초)으로 리듬감을 만들고 music은 bright로 해."
    )
    if has_media:
        system += (
            " 사용자의 미디어를 우선 사용해(kind=media, asset=미디어 id). 미리보기 사진을 보고 내용이 좋은 순서·장면을 골라 "
            "비슷하거나 흔들린 컷은 빼도 돼. 동영상은 start(원본 시작 초)와 seconds로 가장 좋은 구간을 잘라. "
            "사진은 motion(in/out/left/right)으로 움직임을 줘. 미디어 위 자막은 필요한 장면에만 title(짧게)과 text_style을 넣어. "
            "card 장면(그라데이션 타이틀 화면)은 오프닝·챕터·엔딩에만 적게 써. "
            "미디어마다 붙은 역할과 사용자 메모를 반드시 따라. 꼭 사용은 빠짐없이 넣고, 사용 안 함은 쓰지 마. "
            "주인공 미디어에 나온 인물(또는 대상)을 다른 사진·영상에서 찾아 그 인물이 나온 장면을 중심으로 구성하고, "
            "주인공이 잘 보이는 컷을 오프닝과 엔딩에 써. 참고만인 미디어는 화면에 넣지 말고 판단에만 써. "
            "오디오(녹음·음악)는 scenes가 아니라 audio에 넣어: asset, scene(시작할 장면 번호, 0부터), in(원본 시작 초), "
            "seconds(길이, 없으면 끝까지), volume, role(voice 내레이션/music 음악/sfx 효과음). "
            "내레이션 녹음이 있으면 말한 내용과 시각을 보고 장면 길이와 순서를 말에 맞추고, 그 장면의 영상 원본 소리는 mute로 꺼. "
            "사용자의 음악을 쓰면 music은 none으로 해. 영상 속 말한 내용이 있으면 좋은 말이 나오는 구간을 골라."
        )
    else:
        system += " 미디어가 없으니 모든 장면은 card(모션그래픽 타이틀 화면)이고 theme으로 색을 정해."
    content = [{"type": "text", "text": brief.model_dump_json(exclude={"media"})}, *media_blocks(brief.media)]
    if progress:
        progress({"stage": "sending", "images": sum(len(m.thumbs) for m in brief.media), "media": len(brief.media)})
    board = ask(system, content, Storyboard, 16000, progress=progress)
    known = {m.id: m for m in brief.media}
    for s in board.scenes:
        m = known.get(s.asset or "")
        if s.kind == "media" and (not m or m.kind == "audio"):
            s.kind, s.asset = "card", None
        if m and m.kind == "video":
            s.start = min(s.start, max(0.0, m.seconds - 0.8))
            s.seconds = max(0.8, min(s.seconds, m.seconds - s.start))
    board.audio = [a for a in board.audio if known.get(a.asset) and known[a.asset].kind != "image"]
    for a in board.audio:
        a.scene = min(a.scene, len(board.scenes) - 1)
        a.start_in = min(a.start_in, max(0.0, known[a.asset].seconds - 0.3))
    return board


COMMAND_SYSTEM = """너는 영상 편집 프로그램 EditingRoom의 AI 편집 도우미야. 사용자의 한국어 지시를 프로젝트에 적용할 작업(ops)으로 바꿔.
프로젝트 JSON의 id만 사용하고, 시간 단위는 초야. main은 메인 트랙 클립(재생 순서), texts는 텍스트, overlays는 화면 속 화면, audio는 음악/내레이션, subtitles는 자막이야.
ops (patch는 바꿀 필드만 담은 JSON 객체를 문자열로 써, 예: "{\\"filter\\":\\"mono\\"}"):
- update: id와 patch. main 클립 patch 필드: in,out(원본 초),duration(재생 길이),speed(0.25~4),volume(0~2),muted,fadeIn,fadeOut,fit(cover|contain|blur),zoom(1~3),panX,panY(-1~1),motion(none|in|out|left|right|beat|sway),filter(none|vivid|warm|cool|film|mono|vintage|dream|noir),brightness(0.5~1.6),contrast(0.5~1.8),saturation(0~2),vignette,transition(none|fade|black|white|slide|push|wipe|zoom|circle|blur, 다음 클립으로의 전환),transitionDuration(초),card 클립은 title,caption,theme(ocean|sunset|forest|violet|peach|night|mono).
  텍스트 patch: text,style(plain|outline|box|highlight|neon|lower|title),font(sans|heavy|serif),size(화면 짧은 변의 %, 보통 4~12),color,accent(#rrggbb),align,x,y(0~1 위치),animIn(none|fade|up|left|pop|type|blur),animOut(none|fade|down|pop),start,duration.
  overlay patch: x,y,scale,opacity,radius,volume,muted,start,duration. audio patch: volume,fadeIn,fadeOut,duck,start,duration. 자막 patch: text,start,end.
  main 클립은 rotate(0|90|180|270, 옆으로 누운 영상 바로 세우기), flipH(좌우 반전)도 가능.
- delete: id. reorder: ids(main 클립 id의 새 순서). split: id와 at(타임라인 초).
- add_media: index(메인 트랙 위치)와 patch{asset(media의 id), in(영상 원본 시작 초), duration, 그 밖의 클립 필드}. 사진·영상을 메인 트랙에 넣어.
- add_overlay: patch{asset, start, duration, x, y, scale}. 화면 속 화면. add_audio: patch{asset, start, in, duration, role(voice|music|sfx), volume}.
media 목록의 label(#번호), 역할, 사용자 메모, 말한 내용(transcript)을 참고해. 사용자가 "#3"이나 파일명, "주인공"으로 가리키면 그 미디어야.
- add_text: patch(텍스트 필드, start와 duration 포함). add_card: index와 patch(title,caption,theme,duration).
- project: patch(ratio 16:9|9:16|1:1|4:5, background, ducking 0~1(말할 때 음악 크기), name, subtitleStyle{enabled,style,size,y,color,accent}).
motion에는 beat(음악 박자에 맞춰 들썩)와 sway(좌우 흔들)도 있어.
지시가 모호하면 가장 자연스러운 해석으로 적용해. 할 수 없는 일(사진 속 인물을 움직이거나 춤추게 하기, 새 영상 생성, 새 촬영, 외부 음악 등)은
사용자를 속이지 말고 reply에 할 수 없다고 솔직히 말한 뒤, 가능한 대안이 있으면 적용하고 무엇을 대신 했는지 설명해.
reply는 무엇을 바꿨는지 한두 문장 한국어로."""


@router.post("/command")
def command_route(cmd: Command, request: Request):
    return streamed(request, lambda progress: command(cmd, progress))


def command(cmd: Command, progress: Progress = None):
    try:
        json.loads(cmd.project)
    except ValueError:
        raise HTTPException(422, "프로젝트 정보가 올바르지 않습니다.") from None
    history = "\n".join(f"{'사용자' if h.role == 'user' else 'AI'}: {h.text}" for h in cmd.history[-6:])
    text = f"프로젝트:\n{cmd.project}\n\n이전 대화:\n{history or '없음'}\n\n지시: {cmd.instruction}"
    return ask(COMMAND_SYSTEM, text, EditPlan, 16000, progress=progress)


@router.post("/subtitles/polish")
def polish(req: Polish):
    system = ("자동 받아쓰기 자막을 다듬어. 각 항목의 id는 그대로 두고 text만 고쳐. 맞춤법·띄어쓰기·문장부호를 바로잡고, "
              "잘못 인식된 단어는 앞뒤 문맥으로 고치되 내용을 지어내지 마. 자막은 짧게 읽히도록 하고 항목을 합치거나 나누지 마. "
              + (f"추가 지시: {req.instruction}" if req.instruction else ""))
    out = ask(system, json.dumps([i.model_dump() for i in req.items], ensure_ascii=False), Polished, 16000, "low")
    known = {i.id for i in req.items}
    return {"items": [i for i in out.items if i.id in known]}


@router.post("/copy")
def copy(req: CopyRequest):
    system = "가족 영상 공유 사이트에 올릴 영상의 제목(30자 안팎)과 설명(2~4문장, 따뜻하고 자연스럽게, 해시태그 2~4개 포함)을 한국어로 써."
    return ask(system, req.summary, Copy, 8000, "low")


# --------------------------------------------------------------------------- subtitles (Whisper)

LANGS = Literal["auto", "ko", "en", "ja", "zh"]


def lines_from(words: list[tuple[float, float, str]], cjk: bool):
    """Groups words into subtitle lines a viewer can read: short, and split at pauses and sentence ends."""
    limit, out, cur = (22 if cjk else 42), [], []
    for w in words:
        if cur:
            text = "".join(x[2] for x in cur).strip()
            gap, span = w[0] - cur[-1][1], w[1] - cur[0][0]
            if gap > 0.6 or span > 4.5 or len(text + w[2]) > limit or (text[-1:] in ".?!。？！" and len(text) >= 4):
                out.append(cur)
                cur = []
        cur.append(w)
    if cur:
        out.append(cur)
    return [{"start": round(g[0][0], 2), "end": round(max(g[-1][1], g[0][0] + 0.6), 2),
             "text": "".join(x[2] for x in g).strip()} for g in out if "".join(x[2] for x in g).strip()]


@router.post("/transcribe")
def transcribe(file: UploadFile = File(), language: LANGS = Form("auto")):
    import soundfile as sf
    from . import config, stt

    data = file.file.read(16000 * 2 * 60 * 31 + 1024)
    try:
        audio, rate = sf.read(io.BytesIO(data), dtype="float32")
    except RuntimeError:
        raise HTTPException(415, "음성을 읽지 못했습니다.") from None
    if rate != 16000:
        raise HTTPException(422, "16kHz 음성이 필요합니다.")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if len(audio) > 16000 * 60 * 30:
        raise HTTPException(413, "자막은 30분 이하 영상에서 만들 수 있습니다.")
    if not speech.acquire(blocking=False):
        raise HTTPException(429, "다른 자막을 만드는 중입니다. 잠시 후 다시 시도하세요.")
    try:
        spans = stt.group_spans(stt.speech_spans(audio), max_len_s=25.0, max_gap_s=1.0)
        if not spans:
            return {"items": [], "language": language}
        engine = stt.Engine.get(config.STT_LIVE_FINAL_MODEL)
        lang = None if language == "auto" else language
        if lang is None:
            first = audio[spans[0][0]:spans[0][0] + 16000 * 30]
            with engine.lock:
                lang = engine.model.detect_language(first)[0]
        items = []
        # One speech group at a time, so live recordings sharing the model keep their turn.
        for s, e in spans:
            with engine.lock:
                segs, _ = engine.model.transcribe(audio[s:e], language=lang, beam_size=5, word_timestamps=True,
                                                  condition_on_previous_text=False, vad_filter=False)
                segs = list(segs)
            words = [(s / 16000 + w.start, s / 16000 + w.end, w.word) for seg in segs
                     if not stt.is_hallucination(seg.text.strip(), seg.end - seg.start) for w in (seg.words or [])]
            items.extend(lines_from(words, lang in ("ko", "ja", "zh")))
        return {"items": items, "language": lang}
    finally:
        speech.release()


# --------------------------------------------------------------------------- MP4

@router.post("/convert")
def convert(file: UploadFile = File()):
    """WebM from the browser to MP4 (H.264/AAC) for phones and messengers that don't play WebM."""
    src = file.file
    src.seek(0, 2)
    if src.tell() > 1024 ** 3:
        raise HTTPException(413, "1GB 이하 영상만 변환할 수 있습니다.")
    src.seek(0)
    if src.read(4) != b"\x1a\x45\xdf\xa3":
        raise HTTPException(415, "WebM 영상이 아닙니다.")
    if not convert_slot.acquire(blocking=False):
        raise HTTPException(429, "다른 영상을 변환 중입니다. 잠시 후 다시 시도하세요.")
    work = tempfile.mkdtemp(prefix="studio-")
    try:
        inp, out = os.path.join(work, "in.webm"), os.path.join(work, "out.mp4")
        src.seek(0)
        with open(inp, "wb") as f:
            shutil.copyfileobj(src, f, 1024 ** 2)
        try:
            subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-f", "matroska",
                            "-i", inp, "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast",
                            "-crf", "19", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k",
                            "-movflags", "+faststart", out], timeout=1800, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            raise HTTPException(422, "MP4로 변환하지 못했습니다. WebM으로 받아 주세요.") from None
    except BaseException:
        shutil.rmtree(work, ignore_errors=True)
        convert_slot.release()
        raise
    convert_slot.release()
    return FileResponse(out, media_type="video/mp4", filename="EditingRoom.mp4",
                        background=BackgroundTask(shutil.rmtree, work, ignore_errors=True))
