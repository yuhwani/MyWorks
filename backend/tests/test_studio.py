"""Run from backend with python -m unittest tests.test_studio."""
import base64
import io
import json
import subprocess
import threading
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app import accounts, studio

JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"0" * 40).decode()


def reply(data, stop="end_turn"):
    """A structured-outputs response: thinking first, then the JSON in the last text block."""
    return SimpleNamespace(stop_reason=stop, content=[SimpleNamespace(type="thinking", thinking=""),
                                                      SimpleNamespace(type="text", text=json.dumps(data, ensure_ascii=False))])


def tool(mock, data):
    create = mock.return_value.__enter__.return_value.messages.create
    create.return_value = reply(data)
    return create


class StudioTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        directory = patch.object(accounts, "DATA_DIR", Path(tmp.name))
        directory.start()
        self.addCleanup(directory.stop)
        self.addCleanup(accounts.account_id.reset, accounts.account_id.set("first"))
        self.args = dict(prompt="Summer", seconds=30, ratio="16:9")

    def test_bounds(self):
        for seconds in (4, 601):
            with self.assertRaises(ValidationError):
                studio.Brief(**{**self.args, "seconds": seconds})
        with self.assertRaises(ValidationError):
            studio.Brief(**{**self.args, "ratio": "21:9"})

    def test_missing_key(self):
        studio.settings_store.set_api_key("first-key")
        accounts.account_id.set("second")
        with self.assertRaises(HTTPException) as error:
            studio.questions(studio.Brief(**self.args))
        self.assertEqual(error.exception.status_code, 503)

    @patch.object(studio.anthropic, "Anthropic")
    def test_account_keys_and_images(self, mock):
        tool(mock, {"questions": ["A?", "B?"]})
        for account, key in [("first", "one"), ("second", "two"), ("first", "updated")]:
            accounts.account_id.set(account)
            studio.settings_store.set_api_key(key)
            studio.questions(studio.Brief(**self.args))
            self.assertEqual(mock.call_args.kwargs["api_key"], key)
        create = tool(mock, {"questions": ["A?", "B?"]})
        media = [studio.Media(id="v1", kind="video", name="beach.mp4", seconds=12, thumbs=[JPEG])]
        studio.questions(studio.Brief(**self.args, media=media))
        content = create.call_args.kwargs["messages"][0]["content"]
        self.assertEqual([b["type"] for b in content], ["text", "text", "image"])
        with self.assertRaises(HTTPException) as error:   # not a JPEG
            studio.questions(studio.Brief(**self.args, media=[media[0].model_copy(update={"thumbs": [base64.b64encode(b"png").decode()]})]))
        self.assertEqual(error.exception.status_code, 422)

    @patch.object(studio.anthropic, "Anthropic")
    def test_plan_uses_only_known_media(self, mock):
        studio.settings_store.set_api_key("k")
        tool(mock, {"title": "여름", "music": "warm", "scenes": [
            {"kind": "card", "seconds": 3, "title": "시작", "theme": "ocean"},
            {"kind": "media", "asset": "v1", "start": 50, "seconds": 20, "title": "바다", "transition": "zoom"},
            {"kind": "media", "asset": "made-up", "seconds": 4, "title": "?"},
        ]})
        media = [studio.Media(id="v1", kind="video", name="beach.mp4", seconds=10)]
        board = studio.plan(studio.Brief(**self.args, media=media))
        self.assertEqual([s.kind for s in board.scenes], ["card", "media", "card"])
        s = board.scenes[1]
        self.assertLessEqual(s.start + s.seconds, 10)
        self.assertEqual(board.music, "warm")
        tool(mock, {"title": "x", "scenes": [{"kind": "card", "seconds": 99}]})   # out of range -> clamped
        self.assertEqual(studio.plan(studio.Brief(**self.args)).scenes[0].seconds, 30)
        create = tool(mock, {})
        create.return_value.content[-1].text = "not json"                         # unusable answer -> 502
        with self.assertRaises(HTTPException) as error:
            studio.plan(studio.Brief(**self.args))
        self.assertEqual(error.exception.status_code, 502)

    @patch.object(studio.anthropic, "Anthropic")
    def test_command_and_polish(self, mock):
        studio.settings_store.set_api_key("k")
        with self.assertRaises(HTTPException) as error:
            studio.command(studio.Command(instruction="흑백으로", project="{broken"))
        self.assertEqual(error.exception.status_code, 422)
        create = tool(mock, {"reply": "흑백으로 바꿨어요", "ops": [{"op": "update", "id": "c1", "patch": '{"filter": "mono"}'}]})
        out = studio.command(studio.Command(instruction="흑백으로", project='{"main":[{"id":"c1"}]}',
                                            history=[studio.ChatLine(role="user", text="안녕")]))
        self.assertEqual(out.ops[0].patch, {"filter": "mono"})
        self.assertIn("흑백으로", create.call_args.kwargs["messages"][0]["content"])
        tool(mock, {"items": [{"id": "a", "text": "안녕하세요."}, {"id": "zz", "text": "지어낸 줄"}]})
        res = studio.polish(studio.Polish(items=[studio.Line(id="a", text="안녕 하세요")]))
        self.assertEqual([i.id for i in res["items"]], ["a"])

    @patch.object(studio.anthropic, "Anthropic")
    def test_materials_roles_notes_and_audio(self, mock):
        studio.settings_store.set_api_key("k")
        create = tool(mock, {"title": "돌잔치", "music": "none", "scenes": [
            {"kind": "media", "asset": "p1", "seconds": 3, "title": "지우", "mute": True},
            {"kind": "media", "asset": "a1", "seconds": 3}],                 # audio is not a picture -> card
            "audio": [{"asset": "a1", "scene": 9, "in": 99, "role": "voice"}, {"asset": "p1", "scene": 0, "role": "music"},
                      {"asset": "ghost", "scene": 0}]})
        media = [studio.Media(id="p1", label=1, kind="image", name="jiwoo.jpg", seconds=0, role="lead", note="우리 딸 지우", thumbs=[JPEG]),
                 studio.Media(id="a1", label=2, kind="audio", name="voice.webm", seconds=20, transcript="[0:00-0:04] 지우야 생일 축하해")]
        board = studio.plan(studio.Brief(**self.args, media=media))
        sent = " ".join(b.get("text", "") for b in create.call_args.kwargs["messages"][0]["content"])
        for words in ("#1", "주인공", "우리 딸 지우", "지우야 생일 축하해"):
            self.assertIn(words, sent)
        self.assertIn("주인공 미디어에 나온 인물", create.call_args.kwargs["system"])
        self.assertEqual([s.kind for s in board.scenes], ["media", "card"])
        self.assertTrue(board.scenes[0].mute)
        self.assertEqual(len(board.audio), 1)                           # only the real audio asset
        cue = board.audio[0].model_dump(by_alias=True)
        self.assertEqual((cue["scene"], cue["in"]), (1, 19.7))           # clamped to the plan and the file

    def test_schemas_fit_structured_outputs(self):
        def nodes(n):
            if isinstance(n, dict):
                yield n
                for v in n.values(): yield from nodes(v)
            elif isinstance(n, list):
                for v in n: yield from nodes(v)
        for model in (studio.Questions, studio.Storyboard, studio.EditPlan, studio.Polished, studio.Copy):
            schema = studio.api_schema(model)
            for n in nodes(schema):
                for bad in ("minimum", "maximum", "maxItems", "$ref", "$defs", "oneOf", "nullable"):
                    self.assertNotIn(bad, n, (model.__name__, n))
                self.assertLessEqual(n.get("minItems", 0), 1)
                if n.get("type") == "object":
                    self.assertIs(n["additionalProperties"], False)
                    self.assertTrue(n["properties"])
        patch_schema = studio.api_schema(studio.EditPlan)["properties"]["ops"]["items"]["properties"]["patch"]
        self.assertIn({"type": "string"}, [{"type": b.get("type")} for b in patch_schema["anyOf"]])
        self.assertIn("최대 30", str(studio.api_schema(studio.Storyboard)))     # limits survive as text

    def test_fit_clamps_what_the_api_does_not_enforce(self):
        board = {"title": "x" * 99, "music": "none", "audio": [], "scenes": [{"kind": "card", "seconds": 99, "start": -3}] * 50}
        out = studio.Storyboard.model_validate(studio.fit(board, studio.flat_schema(studio.Storyboard)))
        self.assertEqual((len(out.title), len(out.scenes), out.scenes[0].seconds, out.scenes[0].start), (40, 40, 30, 0))
        ops = {"reply": "ok", "ops": [{"op": "add_media", "patch": '{"asset": "a1", "duration": 2}'}, {"op": "update", "id": "c", "patch": "not json"}]}
        plan = studio.EditPlan.model_validate(studio.fit(ops, studio.flat_schema(studio.EditPlan)))
        self.assertEqual([o.patch for o in plan.ops], [{"asset": "a1", "duration": 2}, {}])

    @patch.object(studio.anthropic, "Anthropic")
    def test_request_shape_and_stop_reasons(self, mock):
        studio.settings_store.set_api_key("k")
        create = tool(mock, {"questions": ["누구를 위한 영상인가요?", "분위기는요?"]})
        studio.questions(studio.Brief(**self.args))
        kw = create.call_args.kwargs
        self.assertNotIn("tool_choice", kw)
        self.assertNotIn("tools", kw)
        self.assertEqual(kw["output_config"]["format"]["type"], "json_schema")
        self.assertEqual(kw["output_config"]["effort"], "low")
        self.assertNotIn("thinking", kw)                                        # always on; never disabled
        # A schema failure is resent once, then succeeds.
        create.side_effect = [reply({}, "schema_enforcement_failed"), reply({"questions": ["a?", "b?"]})]
        self.assertEqual(studio.questions(studio.Brief(**self.args)).questions, ["a?", "b?"])
        for stop, code in (("refusal", 422), ("max_tokens", 502)):
            create.side_effect = None
            create.return_value = reply({}, stop)
            with self.assertRaises(HTTPException) as error:
                studio.questions(studio.Brief(**self.args))
            self.assertEqual(error.exception.status_code, code)

    def test_api_errors_are_explained(self):
        def err(status, message):
            response = SimpleNamespace(status_code=status, headers={}, request=None)
            e = studio.anthropic.APIStatusError.__new__(studio.anthropic.APIStatusError)
            e.status_code, e.message, e.response, e.body = status, message, response, None
            return e
        self.assertIn("키", studio.api_error(err(401, "invalid x-api-key")).detail)
        self.assertIn("모델", studio.api_error(err(404, "model not found")).detail)
        self.assertIn("크레딧", studio.api_error(err(400, "Your credit balance is too low")).detail)
        self.assertEqual(studio.api_error(err(529, "Overloaded")).status_code, 503)

    def test_tool_schemas_are_flat(self):
        for model in (studio.Questions, studio.Storyboard, studio.EditPlan, studio.Polished, studio.Copy):
            text = str(studio.flat_schema(model))
            self.assertNotIn("$ref", text)
            self.assertNotIn("$defs", text)
        self.assertIn("transition", str(studio.flat_schema(studio.Storyboard)))

    def test_subtitle_lines(self):
        words = [(0, .4, "안녕"), (.4, .8, "하세요."), (.9, 1.2, " 오늘은"), (3.0, 3.5, " 바다에"), (3.5, 4.0, " 갔어요")]
        lines = studio.lines_from(words, cjk=True)
        self.assertEqual([l["text"] for l in lines], ["안녕하세요.", "오늘은", "바다에 갔어요"])
        long = [(i * .3, i * .3 + .3, " 단어") for i in range(30)]
        self.assertTrue(all(len(l["text"]) <= 22 and l["end"] - l["start"] <= 4.6 for l in studio.lines_from(long, cjk=True)))


class HttpTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(studio.router)
        self.client = TestClient(app)

    @patch.object(studio.anthropic, "Anthropic")
    def test_plan_streams_progress(self, mock):
        answer = json.dumps({"title": "춤추는 지우", "note": "사진 속 캐릭터를 실제로 춤추게 할 수는 없어요", "music": "bright",
                             "scenes": [{"kind": "card", "seconds": 2, "title": "시작", "motion": "beat"}, {"kind": "card", "seconds": 1.5, "title": "끝"}]},
                            ensure_ascii=False)
        ev = lambda kind, **d: SimpleNamespace(type="content_block_delta", delta=SimpleNamespace(type=kind, **d))
        events = [SimpleNamespace(type="content_block_start"), ev("thinking_delta", thinking="사진 한 장으로 리듬감을 내자"),
                  *[ev("text_delta", text=answer[i:i + 20]) for i in range(0, len(answer), 20)]]
        seen = {}

        class Stream:
            def __init__(self, **kw): seen.update(kw)
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def __iter__(self):
                for e in events:
                    time.sleep(0.04)                     # so the 0.3 s throttle lets partial answers through
                    yield e
            def get_final_message(self): return reply(json.loads(answer))
        mock.return_value.__enter__.return_value.messages.stream = Stream
        with patch.object(studio.settings_store, "get_api_key", return_value="k"):
            r = self.client.post("/api/studio/plan", json={"prompt": "춤", "seconds": 10, "ratio": "9:16"},
                                 headers={"Accept": "application/x-ndjson"})
        self.assertEqual(r.status_code, 200)
        self.assertIn("ndjson", r.headers["content-type"])
        lines = [json.loads(l) for l in r.text.splitlines() if l.strip()]
        stages = [l.get("stage") for l in lines if l["type"] == "progress"]
        self.assertEqual(stages[0], "sending")
        self.assertIn("thinking", stages)
        self.assertIn("writing", stages)
        thought = next(l for l in lines if l.get("stage") == "thinking")
        self.assertEqual(thought["thought"], "사진 한 장으로 리듬감을 내자")
        partials = [l["partial"] for l in lines if l.get("stage") == "writing"]
        self.assertTrue(any(isinstance(p, dict) and p.get("scenes") for p in partials), partials[:3])
        self.assertEqual(lines[-1]["type"], "result")
        self.assertEqual(lines[-1]["data"]["note"], "사진 속 캐릭터를 실제로 춤추게 할 수는 없어요")
        self.assertEqual(lines[-1]["data"]["scenes"][0]["motion"], "beat")
        self.assertEqual(seen["thinking"], {"type": "adaptive", "display": "summarized"})
        # Errors arrive as an error line, not a broken stream.
        with patch.object(studio.settings_store, "get_api_key", return_value=None):
            r = self.client.post("/api/studio/plan", json={"prompt": "x", "seconds": 10, "ratio": "16:9"},
                                 headers={"Accept": "application/x-ndjson"})
        last = json.loads([l for l in r.text.splitlines() if l.strip()][-1])
        self.assertEqual((last["type"], last["status"]), ("error", 503))

    @patch.object(studio.anthropic, "Anthropic")
    def test_plan_json_uses_in(self, mock):
        tool(mock, {"title": "t", "scenes": [{"kind": "card", "seconds": 2}], "audio": [{"asset": "a1", "scene": 0, "in": 1.5}]})
        with patch.object(studio.settings_store, "get_api_key", return_value="k"):
            r = self.client.post("/api/studio/plan", json={"prompt": "x", "seconds": 10, "ratio": "16:9",
                                 "media": [{"id": "a1", "kind": "audio", "name": "v.webm", "seconds": 5}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["audio"][0]["in"], 1.5)

    def test_transcribe(self):
        audio = np.zeros(16000 * 3, dtype="float32")
        buf = io.BytesIO(); sf.write(buf, audio, 16000, format="WAV", subtype="PCM_16")
        word = lambda s, e, w: SimpleNamespace(start=s, end=e, word=w)
        seg = SimpleNamespace(text="안녕하세요", start=0, end=1, words=[word(0.1, 0.5, "안녕"), word(0.5, 0.9, "하세요")])
        model = SimpleNamespace(transcribe=lambda *a, **k: ([seg], None), detect_language=lambda a: ("ko", 0.9, []))
        engine = SimpleNamespace(lock=threading.Lock(), model=model)
        from app import stt
        with patch.object(stt, "speech_spans", return_value=[(16000, 32000)]), patch.object(stt.Engine, "get", return_value=engine):
            r = self.client.post("/api/studio/transcribe", files={"file": ("v.wav", buf.getvalue())}, data={"language": "auto"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["language"], "ko")
        self.assertEqual(r.json()["items"], [{"start": 1.1, "end": 1.9, "text": "안녕하세요"}])
        r = self.client.post("/api/studio/transcribe", files={"file": ("v.wav", b"nope")})
        self.assertEqual(r.status_code, 415)

    def test_convert(self):
        with TemporaryDirectory() as tmp:
            src = Path(tmp) / "a.webm"
            subprocess.run([studio.FFMPEG, "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24:duration=1",
                            "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "libvpx", "-c:a", "libopus", "-shortest", str(src)], check=True)
            r = self.client.post("/api/studio/convert", files={"file": ("a.webm", src.read_bytes())})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.content[4:8], b"ftyp")
        self.assertEqual(self.client.post("/api/studio/convert", files={"file": ("a.webm", b"not video")}).status_code, 415)
