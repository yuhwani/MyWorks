"""UVideo HTTP tests use a temporary database and generated silent video."""
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import auth, uvideo


class UVideoTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.enterContext(patch.object(auth, "DATA_DIR", self.root))
        self.enterContext(patch.object(uvideo, "ROOT", self.root / "clips"))
        self.enterContext(patch.dict(os.environ, ADMIN_USERNAME="admin", ADMIN_PASSWORD="TestOnly!12345"))
        auth.init()
        uvideo.init()
        with auth.auth_db() as db:
            for name in ["alice", "bobby"]:
                db.execute("INSERT INTO users(id,username,password_hash,approved) VALUES(?,?,'',1)", (name, name))
                db.execute("INSERT INTO auth_sessions VALUES(?,?,4102444800)", (auth.digest_token(name[0]*43), name))
        app = FastAPI()
        app.include_router(uvideo.router)
        app.add_middleware(auth.AccountMiddleware)
        self.client = self.enterContext(TestClient(app))
        self.base = "/api/uvideo"

    def login(self, name):
        self.client.cookies.set(auth.COOKIE, name[0]*43)

    def publish(self, kind, ext):
        f = self.root / (kind + "." + ext)
        subprocess.run([uvideo.FFMPEG, "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=blue:size=96x64:duration=1", "-threads", "1", str(f)], check=True)
        r = self.client.post(self.base, data={"kind": kind, "title": "Travel"},
                             files={"file": (f.name, f.read_bytes())})
        self.assertEqual(r.status_code, 201, r.text)
        return self.base + "/" + r.json()["id"]

    def test_feed_and_playback(self):
        c = self.client
        self.assertEqual(c.get(self.base).status_code, 401)
        self.login("alice")
        path = self.publish("long", "mp4")
        short = self.publish("short", "webm")
        self.assertEqual(len(c.get(self.base+"?kind=short&channel=alice&q=travel").json()["items"]), 1)
        newer = self.publish("short", "mp4")
        self.assertEqual(c.get(newer).json()["next"], short.split("/")[-1])
        self.assertEqual(c.get(short).json()["previous"], newer.split("/")[-1])
        self.assertIsNone(c.get(short).json()["next"])
        self.assertEqual(c.get(path).json()["username"], "alice")
        self.assertEqual(c.get(path+"/media?poster=true").content[:2], b"\xff\xd8")
        part = c.get(path+"/media", headers={"Range": "bytes=0-9"})
        self.assertEqual((part.status_code,len(part.content)), (206,10))
        self.assertEqual(c.post(path+"/view").json()["views"], 1)
        self.assertEqual(c.post(self.base, data={"kind":"short","title":"bad"},
                                files={"file":("x.webm",b"garbage")}).status_code, 415)
        self.assertEqual(c.get(self.base,headers={"x-classrecording-account":"bobby"}).status_code,401)

    def test_reactions_and_ownership(self):
        c = self.client
        self.login("alice")
        path = self.publish("short","webm")
        self.login("bobby")
        for _ in range(2):
            self.assertEqual(c.put(path+"/like?active=true").json()["likes"],1)
        self.assertEqual(len(c.get(self.base+"?sort=liked").json()["items"]),1)
        self.assertEqual(c.put(path+"/like?active=false").json()["likes"],0)
        self.assertEqual(c.post(path+"/comments",json={"body":"  "}).status_code,422)
        cid = c.post(path+"/comments",json={"body":"Nice!"}).json()["id"]
        self.assertEqual(c.get(path+"/comments").json()["items"][0]["username"],"bobby")
        self.assertEqual(c.delete(path).status_code,403)
        self.login("alice")
        self.assertEqual(c.delete(path+"/comments/"+str(cid)).status_code,403)
        self.assertEqual(c.delete(path).status_code,200)
        self.assertEqual(c.get(path+"/media").status_code,404)
        self.assertFalse(list(uvideo.ROOT.iterdir()))
        with auth.auth_db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM uv_comment").fetchone()[0],0)
