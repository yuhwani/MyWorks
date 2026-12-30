"""Run from backend with python -m unittest tests.test_aigen. fal.ai is replaced by a fake."""
import base64
import io
import json
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import accounts, aigen, aistory, settings_store, studio

JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"0" * 64).decode()


class FakeFal:
    """Queue that reports IN_QUEUE, then IN_PROGRESS, then COMPLETED."""
    def __init__(self, output, fail_submit=None):
        self.output, self.fail_submit, self.calls, self.polls = output, fail_submit, [], 0

    def __call__(self, method, url, key, body=None, timeout=60):
        self.calls.append((method, url, body))
        if method == "POST":
            if self.fail_submit:
                return self.fail_submit
            return 200, {"status": "IN_QUEUE", "request_id": "r1", "queue_position": 2,
                         "status_url": "https://q/requests/r1/status", "response_url": "https://q/requests/r1",
                         "cancel_url": "https://q/requests/r1/cancel"}
        if url.endswith("/status?logs=1"):
            self.polls += 1
            state = ["IN_QUEUE", "IN_PROGRESS", "COMPLETED"][max(0, min(self.polls - 1, 2))]
            return (200 if state == "COMPLETED" else 202), {"status": state, "queue_position": 1 if state == "IN_QUEUE" else None,
                                                            "logs": [{"message": f"step {self.polls}"}]}
        if method == "PUT":
            return 202, {}
        return 200, self.output


class GenTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for target, value in ((accounts, Path(tmp.name)),):
            p = patch.object(target, "DATA_DIR", value); p.start(); self.addCleanup(p.stop)
        self.addCleanup(accounts.account_id.reset, accounts.account_id.set("acc1"))
        app = FastAPI(); app.include_router(aigen.router); app.include_router(aistory.router); app.include_router(studio.router)
        self.client = TestClient(app)
        p = patch.object(aigen.time, "sleep", lambda s: None); p.start(); self.addCleanup(p.stop)
        p = patch.object(aigen.urllib.request, "urlopen", lambda url, timeout=0: io.BytesIO(b"VIDEO-BYTES")); p.start(); self.addCleanup(p.stop)

    def wait(self, job, until=("done", "error")):
        for _ in range(200):
            r = self.client.get(f"/api/studio/gen/jobs/{job}").json()
            if r["status"] in until:
                return r
            time.sleep(0.01)
        self.fail(r)

    def test_key_kept_apart_from_claude_key(self):
        self.assertFalse(self.client.get("/api/studio/gen/status").json()["key_set"])
        settings_store.set_api_key("sk-ant-claude")
        self.assertEqual(self.client.post("/api/studio/gen/key", json={"key": "short"}).status_code, 422)
        self.assertTrue(self.client.post("/api/studio/gen/key", json={"key": "abcdef12-3456:7890abcdef1234567890"}).json()["key_set"])
        self.assertEqual(settings_store.get_api_key(), "sk-ant-claude")            # not overwritten
        settings_store.set_api_key("sk-ant-new")
        self.assertEqual(settings_store.get_secret(aigen.KEY), "abcdef12-3456:7890abcdef1234567890")
        self.assertFalse(self.client.post("/api/studio/gen/key", json={"key": ""}).json()["key_set"])
        self.assertEqual(settings_store.get_api_key(), "sk-ant-new")

    def test_no_key(self):
        r = self.client.post("/api/studio/gen/image", json={"prompt": "a cat", "ratio": "1:1"})
        self.assertEqual(r.status_code, 503)

    def test_video_job_end_to_end(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        fake = FakeFal({"video": {"url": "https://cdn/v.mp4"}})
        with patch.object(aigen, "fal", fake):
            r = self.client.post("/api/studio/gen/video", json={"image": JPEG, "prompt": "she dances", "seconds": 5, "quality": "draft", "tag": "s1"})
            self.assertEqual(r.status_code, 200, r.text)
            job = r.json()
            self.assertEqual((job["status"], job["cost"]), ("queued", 0.2))
            done = self.wait(job["id"])
        self.assertEqual(done["status"], "done", done)
        method, url, body = fake.calls[0]
        self.assertEqual(url, aigen.QUEUE + aigen.MODELS["draft"])
        self.assertTrue(body["image_url"].startswith("data:image/jpeg;base64,"))
        self.assertEqual((body["duration"], body["resolution"], body["generate_audio"]), (5, "768P", False))
        f = self.client.get(done["files"][0])
        self.assertEqual(f.content, b"VIDEO-BYTES")
        self.assertEqual(self.client.get("/api/studio/gen/status").json()["spent"], 0.2)
        # The final model uses its own field names.
        with patch.object(aigen, "fal", FakeFal({"video": {"url": "https://cdn/f.mp4"}})) as final:
            job = self.client.post("/api/studio/gen/video", json={"image": JPEG, "prompt": "she dances", "seconds": 10, "quality": "final"}).json()
            self.wait(job["id"])
        body = final.calls[0][2]
        self.assertEqual((body["start_image_url"][:10], body["duration"], body["resolution"]), ("data:image", 10, "1080p"))
        self.assertAlmostEqual(job["cost"], 1.57)

    def test_image_with_references_uses_edit_model(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        fake = FakeFal({"images": [{"url": "https://cdn/a.jpg"}, {"url": "https://cdn/b.png"}]})
        with patch.object(aigen, "fal", fake):
            job = self.client.post("/api/studio/gen/image", json={"prompt": "the girl on a beach", "refs": [JPEG, JPEG], "ratio": "9:16", "count": 2}).json()
            done = self.wait(job["id"])
        self.assertEqual(fake.calls[0][1], aigen.QUEUE + aigen.MODELS["edit"])
        self.assertEqual(len(fake.calls[0][2]["image_urls"]), 2)
        self.assertEqual([f.rsplit(".", 1)[1] for f in done["files"]], ["jpg", "png"])
        self.assertEqual(self.client.post("/api/studio/gen/image", json={"prompt": "x y z", "refs": [base64.b64encode(b"PNG...").decode()]}).status_code, 422)

    def test_errors_and_cancel(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        with patch.object(aigen, "fal", FakeFal({}, fail_submit=(403, {"detail": "User is locked. Reason: Exhausted balance."}))):
            r = self.client.post("/api/studio/gen/image", json={"prompt": "a cat"})
        self.assertEqual(r.status_code, 502)
        self.assertIn("잔액", r.json()["detail"])
        with patch.object(aigen, "fal", FakeFal({})):                          # an empty result is an error, not a crash
            job = self.client.post("/api/studio/gen/image", json={"prompt": "a cat"}).json()
            self.assertEqual(self.wait(job["id"])["status"], "error")
        # Cancel: the job stops and costs nothing.
        slow = FakeFal({"images": [{"url": "https://cdn/a.jpg"}]})
        slow.polls = -10_000
        with patch.object(aigen, "fal", slow):
            job = self.client.post("/api/studio/gen/image", json={"prompt": "a cat"}).json()
            c = self.client.post(f"/api/studio/gen/jobs/{job['id']}/cancel").json()
        self.assertEqual((c["status"], c["cost"]), ("error", 0))
        self.assertTrue(any(m == "PUT" for m, _, _ in slow.calls))
        self.assertEqual(self.client.get("/api/studio/gen/files/../../etc-0.mp4").status_code, 404)
        self.assertEqual(self.client.get("/api/studio/gen/jobs/..%2Fx").status_code, 404)

    def test_restart_picks_job_up_again(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        record = {"id": "a" * 20, "kind": "video", "model": "m", "status": "running", "queue_position": None, "created": time.time() - 30,
                  "started": time.time() - 20, "finished": None, "cost": 0.2, "meta": {}, "logs": [], "status_url": "https://q/requests/r1/status",
                  "response_url": "https://q/requests/r1", "cancel_url": None, "files": [], "error": None}
        aigen.store(record)
        fake = FakeFal({"video": {"url": "https://cdn/v.mp4"}}); fake.polls = 2
        with patch.object(aigen, "fal", fake):
            self.assertEqual(self.wait("a" * 20)["status"], "done")


class ReliabilityTests(GenTests):
    """Network trouble must not lose a job that fal is already making (and billing)."""

    def test_network_drop_while_polling_and_downloading(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        fake = FakeFal({"video": {"url": "https://cdn/v.mp4"}})
        drops = {"status": 2, "download": 2}
        def flaky(method, url, key, body=None, timeout=60):
            if url.endswith("/status?logs=1") and drops["status"]:
                drops["status"] -= 1; return 0, {"detail": "no connection"}
            return fake(method, url, key, body, timeout)
        def urlopen(url, timeout=0):
            if drops["download"]:
                drops["download"] -= 1; raise ConnectionResetError("reset")
            return io.BytesIO(b"VIDEO-BYTES")
        with patch.object(aigen, "fal", flaky), patch.object(aigen.urllib.request, "urlopen", urlopen):
            job = self.client.post("/api/studio/gen/video", json={"image": JPEG, "prompt": "she dances"}).json()
            done = self.wait(job["id"])
        self.assertEqual(done["status"], "done", done)
        self.assertEqual(self.client.get(done["files"][0]).content, b"VIDEO-BYTES")
        self.assertEqual(list(aigen.jobs_dir().glob("*.part")), [])

    def test_connection_failure_on_submit_and_bad_image(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        with patch.object(aigen, "fal", lambda *a, **k: (0, {})):
            r = self.client.post("/api/studio/gen/image", json={"prompt": "a cat"})
        self.assertEqual(r.status_code, 503)
        self.assertIn("연결", r.json()["detail"])
        self.assertEqual(self.client.post("/api/studio/gen/video", json={"image": "not base64!!", "prompt": "x y z"}).status_code, 422)

    def test_gives_up_on_a_job_that_never_starts(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        fake = FakeFal({}); fake.polls = -10 ** 6
        with patch.object(aigen, "fal", fake), patch.object(aigen, "QUEUED_LIMIT", -1):
            job = self.client.post("/api/studio/gen/image", json={"prompt": "a cat"}).json()
            done = self.wait(job["id"])
        self.assertIn("오래", done["error"])

    def test_resume_all_at_startup_and_cleanup(self):
        settings_store.set_secret(aigen.KEY, "k:" + "x" * 30)
        record = {"id": "b" * 20, "kind": "image", "model": "m", "status": "queued", "queue_position": 1, "created": time.time(),
                  "started": None, "finished": None, "cost": 0.08, "meta": {}, "logs": [], "status_url": "https://q/requests/r1/status",
                  "response_url": "https://q/requests/r1", "cancel_url": None, "files": [], "error": None}
        aigen.store(record)
        stale = aigen.jobs_dir() / ("c" * 20 + "-0.jpg"); stale.write_bytes(b"old")
        import os as _os; _os.utime(stale, (0, 0))
        fake = FakeFal({"images": [{"url": "https://cdn/a.jpg"}]}); fake.polls = 2
        with patch.object(aigen, "fal", fake):
            token = accounts.account_id.set("nobody")     # resume_all must not depend on the caller's account
            try:
                aigen.resume_all()
            finally:
                accounts.account_id.reset(token)
            for _ in range(300):
                if aigen.load("b" * 20)["status"] == "done": break
                time.sleep(0.01)
        self.assertEqual(aigen.load("b" * 20)["status"], "done")
        self.assertFalse(stale.exists())

    def test_spent_is_cached_but_follows_changes(self):
        self.assertEqual(aigen.spent_this_month(), 0)
        aigen.store({"id": "d" * 20, "status": "done", "created": time.time(), "cost": 0.5})
        self.assertEqual(aigen.spent_this_month(), 0.5)
        aigen.store({"id": "e" * 20, "status": "done", "created": time.time(), "cost": 0.25})
        self.assertEqual(aigen.spent_this_month(), 0.75)


class StoryTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        p = patch.object(accounts, "DATA_DIR", Path(tmp.name)); p.start(); self.addCleanup(p.stop)
        self.addCleanup(accounts.account_id.reset, accounts.account_id.set("acc1"))

    @patch.object(studio.anthropic, "Anthropic")
    def test_story_keeps_known_characters_and_unique_keys(self, mock):
        settings_store.set_api_key("k")
        scene = {"key": "s1", "title": "무대", "setting": "학교 강당", "action": "지우가 춤춘다", "characters": ["지우", "유령"], "seconds": 12,
                 "image_prompt": "Jiwoo on a stage", "motion_prompt": "Jiwoo spins once"}
        create = mock.return_value.__enter__.return_value.messages.create
        create.return_value = SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(
            {"reply": "만들었어요", "title": "지우의 무대", "style": "3D animated film", "scenes": [scene, scene]}, ensure_ascii=False))])
        out = aistory.story(aistory.StoryRequest(idea="지우가 춤추는 영상", ratio="9:16", seconds=20,
                                               characters=[aistory.GenCharacter(name="지우", description="노란 원피스", image=JPEG)]))
        self.assertEqual(out.scenes[0].characters, ["지우"])                    # unknown names dropped
        self.assertEqual(out.scenes[0].seconds, 10)                             # clamped to the video model's range
        self.assertEqual(len({s.key for s in out.scenes}), 2)
        sent = create.call_args.kwargs["messages"][0]["content"]
        self.assertTrue(any(b["type"] == "image" for b in sent))
        self.assertIn("노란 원피스", json.dumps(sent, ensure_ascii=False))
        for schema in (aistory.Story, aistory.CharacterSheet):
            text = json.dumps(studio.api_schema(schema))
            self.assertNotIn('"maximum"', text)
            self.assertNotIn('"maxItems"', text)

    @patch.object(studio.anthropic, "Anthropic")
    def test_cast_names_count_and_revision_sends_current_picture(self, mock):
        settings_store.set_api_key("k")
        create = mock.return_value.__enter__.return_value.messages.create
        scene = {"key": "s1", "title": "만남", "setting": "숲", "action": "토토가 인사", "characters": ["토토", "없는애"], "seconds": 5,
                 "image_prompt": "Toto waves", "motion_prompt": "Toto waves"}
        create.return_value = SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(
            {"reply": "", "title": "t", "style": "s", "cast": [{"name": "토토", "description": "하얀 토끼", "role": "친구"}], "scenes": [scene]}, ensure_ascii=False))])
        out = aistory.story(aistory.StoryRequest(idea="토끼 이야기", ratio="16:9"))
        self.assertEqual(out.scenes[0].characters, ["토토"])
        self.assertEqual(out.cast[0].description, "하얀 토끼")
        create.return_value = SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(
            {"reply": "머리를 단발로 바꿨어요", "description": "단발 머리", "prompt": "Edit the character in the reference image: short bob hair."}, ensure_ascii=False))])
        sheet = aistory.character(aistory.CharacterRequest(name="지우", description="양갈래", current=JPEG, revise="머리를 단발로"))
        self.assertEqual(sheet.reply, "머리를 단발로 바꿨어요")
        sent = create.call_args.kwargs
        self.assertIn("수정 요청: 머리를 단발로", json.dumps(sent["messages"], ensure_ascii=False))
        self.assertTrue(any(b["type"] == "image" for b in sent["messages"][0]["content"]))
        self.assertIn("수정 단계", sent["system"] if isinstance(sent["system"], str) else json.dumps(sent["system"], ensure_ascii=False))

    @patch.object(studio.anthropic, "Anthropic")
    def test_own_clips_are_shown_to_claude(self, mock):
        settings_store.set_api_key("k")
        create = mock.return_value.__enter__.return_value.messages.create
        create.return_value = SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(
            {"reply": "", "title": "t", "style": "s", "cast": [], "scenes": [{"key": "own1", "title": "생일 파티", "setting": "거실", "action": "케이크 촛불을 끈다",
             "characters": [], "seconds": 8, "image_prompt": "birthday", "motion_prompt": "blow candles"}]}, ensure_ascii=False))])
        aistory.story(aistory.StoryRequest(idea="생일 영상", ratio="16:9", own=[aistory.OwnClip(key="own1", name="생일.mp4", kind="video", seconds=42, note="촛불 끄는 장면", image=JPEG)]))
        sent = json.dumps(create.call_args.kwargs["messages"], ensure_ascii=False)
        self.assertIn("[내 영상 장면] key=own1 · 영상 42초 · 생일.mp4 · 메모: 촛불 끄는 장면", sent)
        self.assertEqual(sent.count('"type": "image"'), 1)
