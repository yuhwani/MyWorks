"""Authentication shared by the live test scripts."""
from http.cookies import SimpleCookie
import json
import os
import urllib.request


def credentials():
    return {"username": os.environ["TEST_USERNAME"], "password": os.environ["TEST_PASSWORD"]}


class ApiClient:
    def __init__(self, base):
        self.base = base
        self.headers = {"content-type": "application/json"}
        self.request("POST", "/api/auth/login", credentials())

    def request(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=self.headers)
        with urllib.request.urlopen(request) as response:
            for header in response.headers.get_all("Set-Cookie", []):
                cookie = SimpleCookie(header).get("classrecording_session")
                if cookie:
                    self.headers["Cookie"] = cookie.key + "=" + cookie.value
            return json.load(response)

    def websocket_headers(self):
        return {"Cookie": self.headers["Cookie"]}
