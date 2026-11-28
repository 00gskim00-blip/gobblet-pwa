"""
닉네임 새니타이즈(XSS 방지)와 WebSocket 예외 시 접속 상태 정리 검증.
"""

import tempfile
import time
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from server.main import create_app, sanitize_name


class TestSanitizeAndCleanup(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        db_file = Path(self._tmp.name) / "test_gobblet.db"
        self.app = create_app(db_path=str(db_file))
        self.client = TestClient(self.app)
        self.client.__enter__()

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self._tmp.cleanup()

    def test_sanitize_name_strips_html(self):
        self.assertEqual(sanitize_name("<img src=x onerror=alert(1)>", "기본"), "img src=x onerror=al")
        self.assertEqual(sanitize_name("  철수  ", "기본"), "철수")
        self.assertEqual(sanitize_name("   ", "기본"), "기본")
        self.assertEqual(sanitize_name(None, "기본"), "기본")
        self.assertLessEqual(len(sanitize_name("가" * 50, "기본")), 20)

    def test_rest_names_are_sanitized(self):
        c = self.client
        room = c.post("/api/rooms", json={"name": "<script>alert(1)</script>"}).json()["room"]
        blue_name = room["players"]["blue"]["name"]
        self.assertNotIn("<", blue_name)
        self.assertNotIn(">", blue_name)

        league = c.post("/api/leagues", json={"name": "철수<img src=x>", "maxPlayers": 2}).json()["league"]
        league_name = league["players"][0]["name"]
        self.assertNotIn("<", league_name)
        self.assertNotIn(">", league_name)

    def test_invalid_message_cleans_up_connected_flag(self):
        c = self.client
        created = c.post("/api/rooms", json={"name": "민수"}).json()
        code = created["code"]

        with c.websocket_connect(f"/ws/room/{code}?token={created['token']}") as ws:
            ws.receive_json()  # room_state
            self.assertTrue(self.app.state.db.get_room(code)["players"]["blue"]["connected"])
            # JSON이 아닌 메시지 -> 핸들러 예외 -> finally 정리
            ws.send_text("이건 JSON이 아닙니다")
            time.sleep(0.3)

        room = self.app.state.db.get_room(code)
        self.assertFalse(room["players"]["blue"]["connected"])

    def test_claim_timeout_rejected_before_idle_timeout(self):
        c = self.client
        created = c.post("/api/rooms", json={"name": "민수"}).json()
        code = created["code"]
        joined = c.post(f"/api/rooms/{code}/join", json={"name": "지연"}).json()

        with (
            c.websocket_connect(f"/ws/room/{code}?token={created['token']}") as ws_blue,
            c.websocket_connect(f"/ws/room/{code}?token={joined['token']}") as ws_red,
        ):
            ws_blue.receive_json()
            ws_red.receive_json()
            ws_blue.receive_json()  # red 접속 알림

            ws_blue.send_json({"type": "claim_timeout"})
            msg = ws_blue.receive_json()
            self.assertEqual(msg["type"], "error")
            self.assertIn("기다려", msg["message"])


if __name__ == "__main__":
    unittest.main()
