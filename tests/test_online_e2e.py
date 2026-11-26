"""
실제 FastAPI + SQLite + WebSocket 통합 E2E 테스트 (unittest / pytest 호환).
"""

import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from server.main import create_app


class TestOnlineE2E(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        db_file = Path(self._tmp.name) / "test_gobblet.db"
        self.app = create_app(db_path=str(db_file))
        self.client = TestClient(self.app)
        self.client.__enter__()

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self._tmp.cleanup()

    def test_online_friend_room_sync_validation_disconnect_reconnect_rematch(self):
        c = self.client

        # 1) 방 생성 (파란색) & 참가 (빨간색)
        res_create = c.post("/api/rooms", json={"name": "민수"})
        self.assertEqual(res_create.status_code, 200)
        d1 = res_create.json()
        code = d1["code"]
        self.assertEqual(d1["color"], "blue")

        res_join = c.post(f"/api/rooms/{code}/join", json={"name": "지연"})
        self.assertEqual(res_join.status_code, 200)
        d2 = res_join.json()
        self.assertEqual(d2["color"], "red")

        # 2) 두 기기 WebSocket 연결 및 실시간 동기화
        with c.websocket_connect(f"/ws/room/{code}?token={d1['token']}") as ws_blue:
            msg = ws_blue.receive_json()
            self.assertEqual(msg["type"], "room_state")

            with c.websocket_connect(f"/ws/room/{code}?token={d2['token']}") as ws_red:
                _ = ws_blue.receive_json()
                init_red = ws_red.receive_json()
                self.assertTrue(init_red["room"]["players"]["blue"]["connected"])
                self.assertTrue(init_red["room"]["players"]["red"]["connected"])

                # 3) 불법 수 검증: 빨간색 차례가 아닌데 착수 시도 -> 서버가 거부
                ws_red.send_json({"type": "move", "move": {"type": "place", "size": 1, "to": 4}})
                err_msg = ws_red.receive_json()
                self.assertEqual(err_msg["type"], "error")

                # 4) 합법 수: 파란색 중앙 소형 배치 -> 양쪽 동기화
                ws_blue.send_json({"type": "move", "move": {"type": "place", "size": 1, "to": 4}})
                b1 = ws_blue.receive_json()
                r1 = ws_red.receive_json()
                self.assertEqual(b1["room"]["game"]["visibleBoard"][4], {"owner": "blue", "size": 1})
                self.assertEqual(r1["room"]["game"]["visibleBoard"][4], {"owner": "blue", "size": 1})

                # 빨간색이 중앙의 파란 소형 컵을 중형 컵으로 덮기 -> 공개 뷰에 숨겨진 컵 비노출
                ws_red.send_json({"type": "move", "move": {"type": "place", "size": 2, "to": 4}})
                b2 = ws_blue.receive_json()
                r2 = ws_red.receive_json()
                self.assertNotIn("board", b2["room"]["game"])
                self.assertEqual(b2["room"]["game"]["visibleBoard"][4], {"owner": "red", "size": 2})
                self.assertEqual(r2["room"]["game"]["visibleBoard"][4], {"owner": "red", "size": 2})

            # 5) ws_red 접속 종료 -> ws_blue가 player_disconnected 수신
            disc = ws_blue.receive_json()
            self.assertEqual(disc["type"], "player_disconnected")
            self.assertEqual(disc["color"], "red")
            self.assertFalse(disc["room"]["players"]["red"]["connected"])

            # 6) 빨간색 재접속 (기존 토큰) -> 기존 보드 상태 복구 확인
            with c.websocket_connect(f"/ws/room/{code}?token={d2['token']}") as ws_red2:
                _ = ws_blue.receive_json()
                reconn = ws_red2.receive_json()
                self.assertEqual(reconn["room"]["game"]["visibleBoard"][4], {"owner": "red", "size": 2})

                # 7) 기권 후 양측 재대결 요청 -> 새 보드로 초기화
                ws_red2.send_json({"type": "resign"})
                b_end = ws_blue.receive_json()
                _ = ws_red2.receive_json()
                self.assertEqual(b_end["room"]["game"]["status"], "finished")
                self.assertEqual(b_end["room"]["game"]["winner"], "blue")

                ws_blue.send_json({"type": "rematch_request"})
                _ = ws_blue.receive_json()
                _ = ws_red2.receive_json()

                ws_red2.send_json({"type": "rematch_request"})
                b_new = ws_blue.receive_json()
                r_new = ws_red2.receive_json()
                self.assertEqual(b_new["room"]["game"]["status"], "playing")
                self.assertEqual(b_new["room"]["game"]["moveCount"], 0)
                self.assertEqual(r_new["room"]["game"]["visibleBoard"], [None] * 9)

    def test_online_league_three_way_tie_playoff_and_duplicate_guard(self):
        c = self.client

        r1 = c.post("/api/leagues", json={"name": "철수", "maxPlayers": 3}).json()
        code = r1["code"]
        r2 = c.post(f"/api/leagues/{code}/join", json={"name": "영희"}).json()
        r3 = c.post(f"/api/leagues/{code}/join", json={"name": "민지"}).json()

        start_res = c.post(f"/api/leagues/{code}/start", json={"token": r1["token"]})
        self.assertEqual(start_res.status_code, 200)
        league = start_res.json()["league"]
        self.assertEqual(league["totalMatches"], 3)

        with (
            c.websocket_connect(f"/ws/league/{code}?token={r1['token']}") as ws1,
            c.websocket_connect(f"/ws/league/{code}?token={r2['token']}") as ws2,
            c.websocket_connect(f"/ws/league/{code}?token={r3['token']}") as ws3,
        ):
            sockets = {r1["playerId"]: ws1, r2["playerId"]: ws2, r3["playerId"]: ws3}
            for _ in range(3):
                ws1.receive_json()
            for _ in range(2):
                ws2.receive_json()
            ws3.receive_json()

            # 3경기를 모두 합의 무승부로 종료시켜 3인 완전 동률 유도
            latest_league = league
            for m in league["matches"]:
                mid = m["id"]
                sockets[m["bluePlayerId"]].send_json({"type": "league_draw_offer", "matchId": mid})
                for ws in sockets.values():
                    ws.receive_json()

                sockets[m["redPlayerId"]].send_json({"type": "league_draw_accept", "matchId": mid})
                for ws in sockets.values():
                    msg = ws.receive_json()
                    latest_league = msg["league"]

            # 정규 3경기 완료 후 3인 완전 동률 -> 순위 결정전(Playoff #1, 3경기) 자동 편성!
            self.assertEqual(latest_league["status"], "playoff")
            self.assertIsNone(latest_league["champion"])
            self.assertEqual(latest_league["currentPlayoffRound"], 1)
            self.assertEqual(latest_league["totalMatches"], 6)
            self.assertEqual(latest_league["remainingMatches"], 3)

            # 중복 결과 저장 방지 검증
            first_match = self.app.state.db.get_league_match(league["matches"][0]["id"])
            dup_ok = self.app.state.db.record_league_match_result(
                first_match["id"], first_match["state"], "blue", 9, 0
            )
            self.assertFalse(dup_ok)

            # 순위 결정전 3경기 진행 -> 철수 2승, 영희 1승 1패, 민지 2패
            playoff_matches = [m for m in latest_league["matches"] if m["stage"] == "playoff"]
            self.assertEqual(len(playoff_matches), 3)

            priority = {r1["playerId"]: 3, r2["playerId"]: 2, r3["playerId"]: 1}
            for pm in playoff_matches:
                loser_id = (
                    pm["bluePlayerId"]
                    if priority[pm["bluePlayerId"]] < priority[pm["redPlayerId"]]
                    else pm["redPlayerId"]
                )
                sockets[loser_id].send_json({"type": "league_resign", "matchId": pm["id"]})
                for ws in sockets.values():
                    msg = ws.receive_json()
                    latest_league = msg["league"]

            self.assertEqual(latest_league["status"], "finished")
            self.assertIsNotNone(latest_league["champion"])
            self.assertEqual(latest_league["champion"]["name"], "철수")
            self.assertEqual([s["name"] for s in latest_league["standings"]], ["철수", "영희", "민지"])

        # SQLite 영구 저장 확인
        persisted = c.get(f"/api/leagues/{code}").json()["league"]
        self.assertEqual(persisted["status"], "finished")
        self.assertEqual(persisted["champion"]["name"], "철수")


if __name__ == "__main__":
    unittest.main()
