"""
AI 제작 planning with Claude: the story (cast and scenes, with English prompts for the image and video models)
and each character's look. The pictures and clips themselves are made by fal.ai (see aigen.py).
"""
import base64
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .studio import ChatLine, Progress, Ratio, ask, streamed

router = APIRouter(prefix="/api/studio/gen")



class GenCharacter(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    description: str = Field("", max_length=600)
    image: str | None = Field(None, max_length=400_000)      # small JPEG (base64) of its reference picture


class GenScene(BaseModel):
    key: str = Field(max_length=20, description="장면 고유 키. 기존 장면을 고칠 때는 같은 key를 그대로 쓰고, 새 장면에만 새 key(s1, s2…)")
    title: str = Field(max_length=40, description="장면 제목(한국어)")
    setting: str = Field(max_length=200, description="배경·장소·시간대(한국어)")
    action: str = Field(max_length=300, description="이 장면에서 일어나는 일과 인물의 동작(한국어)")
    camera: str = Field("", max_length=120, description="카메라 구도·움직임(한국어)")
    characters: list[str] = Field(default_factory=list, max_length=4, description="등장하는 캐릭터 이름(캐릭터 목록의 이름 그대로)")
    line: str = Field("", max_length=200, description="화면에 자막으로 나올 대사나 내레이션(한국어). 없으면 빈 문자열")
    seconds: int = Field(5, ge=3, le=10, description="장면 길이(초)")
    image_prompt: str = Field(max_length=1500, description=(
        "장면 첫 프레임을 그릴 영어 프롬프트: 구도, 배경, 인물의 위치·포즈·표정, 조명. 화풍은 쓰지 말고(style이 따로 붙음), "
        "캐릭터는 이름으로 가리키고 외모를 새로 지어내지 마"))
    motion_prompt: str = Field(max_length=800, description=(
        "그 첫 프레임에서 시작해 seconds 동안 일어나는 움직임의 영어 프롬프트: 인물의 구체적인 동작(예: 춤 동작 순서), 표정 변화, 카메라 움직임. "
        "한 장면에 한두 가지 동작만"))


class CastMember(BaseModel):
    name: str = Field(max_length=40, description="캐릭터 이름. 캐릭터 목록에 있는 캐릭터는 그 이름 그대로")
    description: str = Field(max_length=500, description="외모 기준(한국어): 나이대, 체형, 얼굴, 머리, 옷, 색, 특징. 캐릭터 목록에 설명이 있으면 그 내용을 유지")
    role: str = Field("", max_length=60, description="이야기에서의 역할(한국어), 예) 주인공, 친구")


class Story(BaseModel):
    reply: str = Field(max_length=1200, description="사용자에게 하는 말(한국어): 무엇을 만들었거나 바꿨는지, 필요하면 짧은 제안이나 질문")
    title: str = Field(max_length=60)
    cast: list[CastMember] = Field(default_factory=list, max_length=6, description="이야기에 나오는 모든 캐릭터(사람·동물·생물). 배경 군중은 제외")
    style: str = Field(max_length=400, description="영상 전체에 똑같이 쓸 화풍·색감·조명(영어)")
    scenes: list[GenScene] = Field(min_length=1, max_length=20)


class OwnClip(BaseModel):
    """A scene that uses the user's own video or photo instead of a generated one."""
    key: str = Field(max_length=20)
    name: str = Field("", max_length=120)
    kind: Literal["video", "image"]
    seconds: float = Field(0, ge=0, le=3600)
    note: str = Field("", max_length=300)
    image: str | None = Field(None, max_length=400_000)    # a frame of it (small JPEG)


class StoryRequest(BaseModel):
    idea: str = Field(min_length=1, max_length=4000)
    style: str = Field("", max_length=200)
    ratio: Ratio
    seconds: int = Field(30, ge=5, le=300)
    characters: list[GenCharacter] = Field(default_factory=list, max_length=6)
    story: str = Field("", max_length=60000)                 # the current story (JSON), when revising
    instruction: str = Field("", max_length=2000)
    history: list[ChatLine] = Field(default_factory=list, max_length=10)
    own: list[OwnClip] = Field(default_factory=list, max_length=12)


STORY_SYSTEM = """너는 사용자와 함께 짧은 AI 영상을 기획하는 한국어 영상 감독이야. 결과는 장면별로 이미지 생성 AI가 첫 프레임을 그리고,
영상 생성 AI가 그 그림을 3~10초 동안 움직여서 만들어져. 그래서 장면마다 한 장의 그림에서 시작해 자연스럽게 이어지는 한두 가지 움직임만 담아.
- 캐릭터 목록의 캐릭터를 그대로 쓰고(이름·외모 유지), 사용자가 준 그림이 있으면 그 모습이 기준이야. 없는 캐릭터를 함부로 주인공으로 만들지 마.
- 장면 길이 합계는 요청한 길이에 가깝게. 장면은 도입-전개-절정-마무리 흐름으로, 앞 장면과 배경·의상·시간대가 이어지게.
- 춤·운동 같은 동작은 motion_prompt에 구체적인 동작 순서로 써(예: steps side to side, spins once, raises both arms on the beat).
- image_prompt와 motion_prompt는 영어, 나머지는 한국어. style은 사용자가 고른 화풍을 영어로 구체화한 것으로 모든 장면에 공통.
- cast에 등장 캐릭터를 모두 적고, 장면의 characters에는 cast의 이름만 써. 사용자가 캐릭터 그림을 줬으면 그 모습을 description에 반영해.
- 수정 요청이면 현재 스토리를 바탕으로 요청한 부분만 바꾸고, 바꾸지 않은 장면은 key와 내용을 그대로 유지해.
- [내 영상 장면]은 사용자가 직접 찍은 실제 영상·사진이야. 그 key의 장면을 반드시 scenes에 넣고 key를 그대로 써. 내용(setting·action)은 첨부한 장면 그림대로 적고,
  seconds는 그 영상 길이(사진이면 3~6초), image_prompt와 motion_prompt는 빈 문자열이 아니라 그 장면을 짧게 묘사한 영어로. 생성 장면들이 그 실제 장면과 자연스럽게 이어지게 배치해.
- 가족이 보는 영상이니 폭력·선정적인 내용은 넣지 마. 실존 유명 캐릭터나 상표를 그대로 베끼는 요청은 비슷한 분위기의 새 캐릭터로 바꾸고 reply에 알려줘."""


@router.post("/story")
def story_route(req: StoryRequest, request: Request):
    return streamed(request, lambda progress: story(req, progress))


def story(req: StoryRequest, progress: Progress = None):
    lines = [f"아이디어: {req.idea}", f"화풍: {req.style or '알아서'}", f"화면 비율: {req.ratio}", f"전체 길이: 약 {req.seconds}초"]
    if req.story:
        history = "\n".join(f"{'사용자' if h.role == 'user' else 'AI'}: {h.text}" for h in req.history[-6:])
        lines += [f"현재 스토리(JSON): {req.story}", f"이전 대화:\n{history or '없음'}", f"수정 요청: {req.instruction or '전체를 다듬어 줘'}"]
    content: list[dict] = [{"type": "text", "text": "\n".join(lines)}]
    for c in req.characters:
        content.append({"type": "text", "text": f"[캐릭터] {c.name}: {c.description or '(설명 없음, 그림 참고)'}"})
        if c.image:
            content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": checked_jpeg(c.image)}})
    for o in req.own:
        what = f"{'영상' if o.kind == 'video' else '사진'}" + (f" {o.seconds:.0f}초" if o.kind == "video" else "")
        content.append({"type": "text", "text": f"[내 영상 장면] key={o.key} · {what} · {o.name}" + (f" · 메모: {o.note}" if o.note else "")})
        if o.image:
            content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": checked_jpeg(o.image)}})
    if progress:
        progress({"stage": "sending", "images": sum(1 for c in req.characters if c.image) + sum(1 for o in req.own if o.image), "media": len(req.characters) + len(req.own)})
    out = ask(STORY_SYSTEM, content, Story, 16000, progress=progress)
    names = {c.name for c in req.characters} | {c.name for c in out.cast}
    for s in out.scenes:
        s.characters = [n for n in s.characters if n in names]
    seen = set()
    for i, s in enumerate(out.scenes):                       # keys must be unique for the browser
        if not s.key or s.key in seen:
            s.key = f"s{i + 1}-{len(seen)}"
        seen.add(s.key)
    return out


class CharacterRequest(BaseModel):
    name: str = Field(min_length=1, max_length=40)
    description: str = Field("", max_length=600)
    style: str = Field("", max_length=200)
    photo: str | None = Field(None, max_length=400_000)      # when the user gave a picture of it
    current: str | None = Field(None, max_length=400_000)    # the chosen candidate, when revising it
    revise: str = Field("", max_length=600)                  # what to change, in the user's words


class CharacterSheet(BaseModel):
    reply: str = Field("", max_length=300, description="사용자에게 하는 한두 문장(한국어): 어떤 모습으로 그렸는지 또는 무엇을 바꿨는지")
    description: str = Field(max_length=600, description="캐릭터 외모 설명(한국어): 나이대, 체형, 얼굴, 머리, 옷, 색, 특징. 이후 모든 장면에서 그대로 쓸 기준")
    prompt: str = Field(max_length=2000, description="캐릭터 기준 그림을 만들 영어 프롬프트")


@router.post("/character")
def character(req: CharacterRequest):
    system = (
        "너는 애니메이션 캐릭터 디자이너야. 영상의 모든 장면에서 같은 모습으로 다시 그릴 수 있게 캐릭터의 기준 그림(캐릭터 시트)을 기획해. "
        "prompt는 영어로: 캐릭터 한 명, 전신, 정면을 살짝 비낀 자연스러운 서 있는 자세, 밝은 단색 배경, 고른 조명, 글자·워터마크 없음, "
        "사용자가 고른 화풍 반영. 외모는 구체적으로(머리 모양·색, 눈, 옷의 종류·색, 소품). ")
    content: list[dict] = [{"type": "text", "text": f"이름: {req.name}\n설명: {req.description or '(없음)'}\n화풍: {req.style or '알아서'}"}]
    if req.revise and req.current:
        system += ("지금은 수정 단계야. 첨부한 그림이 사용자가 고른 현재 캐릭터야. description은 수정 요청을 반영한 새 외모 기준. "
                   "prompt는 이미지 편집 AI에게 주는 영어 지시: 'Edit the character in the reference image: <바꿀 점>. Keep the same character "
                   "(face, proportions, art style) and everything not mentioned unchanged; full body, plain light background.'")
        content[0]["text"] += f"\n수정 요청: {req.revise}"
        content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": checked_jpeg(req.current)}})
        return ask(system, content, CharacterSheet, 8000, "low")
    if req.photo:
        system += ("사용자가 준 그림(사진이나 그림)의 인물·캐릭터를 기준으로 해. prompt는 이미지 편집 AI에게 주는 지시야: "
                   "'the character in the reference image'를 그대로 알아볼 수 있게(얼굴, 머리, 옷 색) 유지하면서 화풍과 배경만 바꾸라고 써.")
        content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": checked_jpeg(req.photo)}})
    return ask(system, content, CharacterSheet, 8000, "low")


def checked_jpeg(b64: str) -> str:
    try:
        if base64.b64decode(b64, validate=True)[:3] != b"\xff\xd8\xff":
            raise ValueError
    except ValueError:
        raise HTTPException(422, "이미지 형식이 올바르지 않습니다.") from None
    return b64
