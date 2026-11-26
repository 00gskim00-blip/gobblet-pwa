"""
SQLite 영구 저장소 계층 (gobblet.db).
- 온라인 친구 대전 방 상태, 참가자 세션 토큰(새로고침/재접속 복구)
- 온라인 리그전, 참가자, 경기 일정, 경기 결과 영구 저장
- 트랜잭션 기반 중복 경기 결과 저장 방지
"""

from __future__ import annotations
import json
import os
import sqlite3
import threading
import time
from typing import Any, Dict, List, Optional, Tuple


class Database:
    def __init__(self, db_path: Optional[str] = None) -> None:
        self.db_path = db_path or os.environ.get("GOBBLET_DB_PATH", "gobblet.db")
        self._lock = threading.RLock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        conn.execute("PRAGMA journal_mode = WAL;")
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS rooms (
                        code TEXT PRIMARY KEY,
                        status TEXT NOT NULL DEFAULT 'waiting',
                        state_json TEXT NOT NULL,
                        rematch_votes_json TEXT NOT NULL DEFAULT '[]',
                        draw_offer_by TEXT,
                        created_at REAL NOT NULL,
                        updated_at REAL NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS room_players (
                        room_code TEXT NOT NULL,
                        color TEXT NOT NULL,
                        player_id TEXT NOT NULL,
                        token TEXT NOT NULL UNIQUE,
                        name TEXT NOT NULL,
                        connected INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY (room_code, color),
                        FOREIGN KEY (room_code) REFERENCES rooms(code) ON DELETE CASCADE
                    );

                    CREATE TABLE IF NOT EXISTS leagues (
                        code TEXT PRIMARY KEY,
                        max_players INTEGER NOT NULL,
                        status TEXT NOT NULL DEFAULT 'waiting',
                        host_player_id TEXT NOT NULL,
                        current_playoff_round INTEGER NOT NULL DEFAULT 0,
                        champion_id TEXT,
                        created_at REAL NOT NULL,
                        updated_at REAL NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS league_players (
                        league_code TEXT NOT NULL,
                        player_id TEXT NOT NULL,
                        token TEXT NOT NULL UNIQUE,
                        name TEXT NOT NULL,
                        seat_order INTEGER NOT NULL,
                        connected INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY (league_code, player_id),
                        FOREIGN KEY (league_code) REFERENCES leagues(code) ON DELETE CASCADE
                    );

                    CREATE TABLE IF NOT EXISTS league_matches (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        league_code TEXT NOT NULL,
                        stage TEXT NOT NULL DEFAULT 'regular',
                        round_num INTEGER NOT NULL,
                        blue_player_id TEXT NOT NULL,
                        red_player_id TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'pending',
                        state_json TEXT NOT NULL,
                        draw_offer_by TEXT,
                        winner TEXT,
                        blue_score INTEGER NOT NULL DEFAULT 0,
                        red_score INTEGER NOT NULL DEFAULT 0,
                        result_recorded INTEGER NOT NULL DEFAULT 0,
                        updated_at REAL NOT NULL,
                        FOREIGN KEY (league_code) REFERENCES leagues(code) ON DELETE CASCADE
                    );
                    """
                )
                conn.commit()
            finally:
                conn.close()

    # ---------- 온라인 친구 대전 방 ----------

    def create_room(
        self,
        code: str,
        state: Dict[str, Any],
        player_id: str,
        token: str,
        name: str,
    ) -> None:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    INSERT INTO rooms (code, status, state_json, rematch_votes_json, draw_offer_by, created_at, updated_at)
                    VALUES (?, 'waiting', ?, '[]', NULL, ?, ?)
                    """,
                    (code, json.dumps(state, ensure_ascii=False), now, now),
                )
                conn.execute(
                    """
                    INSERT INTO room_players (room_code, color, player_id, token, name, connected)
                    VALUES (?, 'blue', ?, ?, ?, 0)
                    """,
                    (code, player_id, token, name),
                )
                conn.commit()
            finally:
                conn.close()

    def get_room(self, code: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT * FROM rooms WHERE code = ?", (code,)).fetchone()
                if not row:
                    return None
                players = conn.execute(
                    "SELECT color, player_id, token, name, connected FROM room_players WHERE room_code = ?",
                    (code,),
                ).fetchall()
                return {
                    "code": row["code"],
                    "status": row["status"],
                    "state": json.loads(row["state_json"]),
                    "rematchVotes": json.loads(row["rematch_votes_json"]),
                    "drawOfferBy": row["draw_offer_by"],
                    "createdAt": row["created_at"],
                    "updatedAt": row["updated_at"],
                    "players": {
                        p["color"]: {
                            "color": p["color"],
                            "playerId": p["player_id"],
                            "token": p["token"],
                            "name": p["name"],
                            "connected": bool(p["connected"]),
                        }
                        for p in players
                    },
                }
            finally:
                conn.close()

    def add_room_guest(
        self,
        code: str,
        player_id: str,
        token: str,
        name: str,
    ) -> bool:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                existing = conn.execute(
                    "SELECT 1 FROM room_players WHERE room_code = ? AND color = 'red'",
                    (code,),
                ).fetchone()
                if existing:
                    return False
                conn.execute(
                    """
                    INSERT INTO room_players (room_code, color, player_id, token, name, connected)
                    VALUES (?, 'red', ?, ?, ?, 0)
                    """,
                    (code, player_id, token, name),
                )
                conn.execute(
                    "UPDATE rooms SET status = 'playing', updated_at = ? WHERE code = ?",
                    (now, code),
                )
                conn.commit()
                return True
            finally:
                conn.close()

    def get_room_player_by_token(self, code: str, token: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT color, player_id, token, name, connected FROM room_players WHERE room_code = ? AND token = ?",
                    (code, token),
                ).fetchone()
                if not row:
                    return None
                return {
                    "color": row["color"],
                    "playerId": row["player_id"],
                    "token": row["token"],
                    "name": row["name"],
                    "connected": bool(row["connected"]),
                }
            finally:
                conn.close()

    def set_room_player_connected(self, code: str, color: str, connected: bool) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE room_players SET connected = ? WHERE room_code = ? AND color = ?",
                    (1 if connected else 0, code, color),
                )
                conn.commit()
            finally:
                conn.close()

    def update_room_state(
        self,
        code: str,
        state: Dict[str, Any],
        status: Optional[str] = None,
        rematch_votes: Optional[List[str]] = None,
        draw_offer_by: Optional[str] = None,
        clear_draw_offer: bool = False,
    ) -> None:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                room = conn.execute("SELECT status, rematch_votes_json, draw_offer_by FROM rooms WHERE code = ?", (code,)).fetchone()
                if not room:
                    return
                new_status = status if status is not None else room["status"]
                new_votes = json.dumps(rematch_votes) if rematch_votes is not None else room["rematch_votes_json"]
                new_offer = None if clear_draw_offer else (draw_offer_by if draw_offer_by is not None else room["draw_offer_by"])
                conn.execute(
                    """
                    UPDATE rooms
                    SET status = ?, state_json = ?, rematch_votes_json = ?, draw_offer_by = ?, updated_at = ?
                    WHERE code = ?
                    """,
                    (new_status, json.dumps(state, ensure_ascii=False), new_votes, new_offer, now, code),
                )
                conn.commit()
            finally:
                conn.close()

    # ---------- 온라인 리그전 ----------

    def create_league(
        self,
        code: str,
        max_players: int,
        host_player_id: str,
        token: str,
        name: str,
    ) -> None:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    INSERT INTO leagues (code, max_players, status, host_player_id, current_playoff_round, champion_id, created_at, updated_at)
                    VALUES (?, ?, 'waiting', ?, 0, NULL, ?, ?)
                    """,
                    (code, max_players, host_player_id, now, now),
                )
                conn.execute(
                    """
                    INSERT INTO league_players (league_code, player_id, token, name, seat_order, connected)
                    VALUES (?, ?, ?, ?, 1, 0)
                    """,
                    (code, host_player_id, token, name),
                )
                conn.commit()
            finally:
                conn.close()

    def get_league(self, code: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT * FROM leagues WHERE code = ?", (code,)).fetchone()
                if not row:
                    return None
                players = conn.execute(
                    """
                    SELECT player_id, token, name, seat_order, connected
                    FROM league_players
                    WHERE league_code = ?
                    ORDER BY seat_order ASC
                    """,
                    (code,),
                ).fetchall()
                matches = conn.execute(
                    """
                    SELECT * FROM league_matches
                    WHERE league_code = ?
                    ORDER BY id ASC
                    """,
                    (code,),
                ).fetchall()
                return {
                    "code": row["code"],
                    "maxPlayers": row["max_players"],
                    "status": row["status"],
                    "hostPlayerId": row["host_player_id"],
                    "currentPlayoffRound": row["current_playoff_round"],
                    "championId": row["champion_id"],
                    "createdAt": row["created_at"],
                    "updatedAt": row["updated_at"],
                    "players": [
                        {
                            "id": p["player_id"],
                            "token": p["token"],
                            "name": p["name"],
                            "seatOrder": p["seat_order"],
                            "connected": bool(p["connected"]),
                        }
                        for p in players
                    ],
                    "matches": [
                        {
                            "id": m["id"],
                            "league_code": m["league_code"],
                            "stage": m["stage"],
                            "round_num": m["round_num"],
                            "blue_player_id": m["blue_player_id"],
                            "red_player_id": m["red_player_id"],
                            "status": m["status"],
                            "state": json.loads(m["state_json"]),
                            "drawOfferBy": m["draw_offer_by"],
                            "winner": m["winner"],
                            "blue_score": m["blue_score"],
                            "red_score": m["red_score"],
                            "result_recorded": bool(m["result_recorded"]),
                            "updatedAt": m["updated_at"],
                        }
                        for m in matches
                    ],
                }
            finally:
                conn.close()

    def add_league_player(
        self,
        code: str,
        player_id: str,
        token: str,
        name: str,
    ) -> Tuple[bool, str]:
        with self._lock:
            conn = self._connect()
            try:
                league = conn.execute("SELECT max_players, status FROM leagues WHERE code = ?", (code,)).fetchone()
                if not league:
                    return False, "리그를 찾을 수 없습니다."
                if league["status"] != "waiting":
                    return False, "이미 시작된 리그입니다."
                count = conn.execute(
                    "SELECT COUNT(*) AS cnt FROM league_players WHERE league_code = ?",
                    (code,),
                ).fetchone()["cnt"]
                if count >= league["max_players"]:
                    return False, "리그 정원이 가득 찼습니다."
                conn.execute(
                    """
                    INSERT INTO league_players (league_code, player_id, token, name, seat_order, connected)
                    VALUES (?, ?, ?, ?, ?, 0)
                    """,
                    (code, player_id, token, name, count + 1),
                )
                conn.execute("UPDATE leagues SET updated_at = ? WHERE code = ?", (time.time(), code))
                conn.commit()
                return True, ""
            finally:
                conn.close()

    def get_league_player_by_token(self, code: str, token: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT player_id, token, name, seat_order, connected FROM league_players WHERE league_code = ? AND token = ?",
                    (code, token),
                ).fetchone()
                if not row:
                    return None
                return {
                    "id": row["player_id"],
                    "token": row["token"],
                    "name": row["name"],
                    "seatOrder": row["seat_order"],
                    "connected": bool(row["connected"]),
                }
            finally:
                conn.close()

    def set_league_player_connected(self, code: str, player_id: str, connected: bool) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE league_players SET connected = ? WHERE league_code = ? AND player_id = ?",
                    (1 if connected else 0, code, player_id),
                )
                conn.commit()
            finally:
                conn.close()

    def create_league_matches(
        self,
        code: str,
        matches: List[Dict[str, Any]],
        initial_state_factory,
        new_status: Optional[str] = None,
        playoff_round: Optional[int] = None,
    ) -> List[int]:
        now = time.time()
        created_ids: List[int] = []
        with self._lock:
            conn = self._connect()
            try:
                for m in matches:
                    st = initial_state_factory()
                    cur = conn.execute(
                        """
                        INSERT INTO league_matches (
                            league_code, stage, round_num, blue_player_id, red_player_id,
                            status, state_json, draw_offer_by, winner, blue_score, red_score,
                            result_recorded, updated_at
                        )
                        VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, 0, 0, 0, ?)
                        """,
                        (
                            code,
                            m["stage"],
                            m["round_num"],
                            m["blue_player_id"],
                            m["red_player_id"],
                            json.dumps(st, ensure_ascii=False),
                            now,
                        ),
                    )
                    created_ids.append(cur.lastrowid)
                if new_status is not None:
                    conn.execute(
                        "UPDATE leagues SET status = ?, updated_at = ? WHERE code = ?",
                        (new_status, now, code),
                    )
                if playoff_round is not None:
                    conn.execute(
                        "UPDATE leagues SET current_playoff_round = ?, updated_at = ? WHERE code = ?",
                        (playoff_round, now, code),
                    )
                conn.commit()
                return created_ids
            finally:
                conn.close()

    def get_league_match(self, match_id: int) -> Optional[Dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                m = conn.execute("SELECT * FROM league_matches WHERE id = ?", (match_id,)).fetchone()
                if not m:
                    return None
                return {
                    "id": m["id"],
                    "league_code": m["league_code"],
                    "stage": m["stage"],
                    "round_num": m["round_num"],
                    "blue_player_id": m["blue_player_id"],
                    "red_player_id": m["red_player_id"],
                    "status": m["status"],
                    "state": json.loads(m["state_json"]),
                    "drawOfferBy": m["draw_offer_by"],
                    "winner": m["winner"],
                    "blue_score": m["blue_score"],
                    "red_score": m["red_score"],
                    "result_recorded": bool(m["result_recorded"]),
                    "updatedAt": m["updated_at"],
                }
            finally:
                conn.close()

    def update_league_match_state(
        self,
        match_id: int,
        state: Dict[str, Any],
        status: Optional[str] = None,
        draw_offer_by: Optional[str] = None,
        clear_draw_offer: bool = False,
    ) -> None:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT status, draw_offer_by FROM league_matches WHERE id = ?",
                    (match_id,),
                ).fetchone()
                if not row:
                    return
                new_status = status if status is not None else row["status"]
                new_offer = None if clear_draw_offer else (draw_offer_by if draw_offer_by is not None else row["draw_offer_by"])
                conn.execute(
                    """
                    UPDATE league_matches
                    SET status = ?, state_json = ?, draw_offer_by = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (new_status, json.dumps(state, ensure_ascii=False), new_offer, now, match_id),
                )
                conn.commit()
            finally:
                conn.close()

    def record_league_match_result(
        self,
        match_id: int,
        state: Dict[str, Any],
        winner: str,
        blue_score: int,
        red_score: int,
    ) -> bool:
        """
        원자적(Atomic) 경기 결과 저장.
        이미 result_recorded == 1인 경기는 덮어쓰지 않고 False를 반환하여
        중복 결과 저장을 구조적으로 차단한다.
        """
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    """
                    UPDATE league_matches
                    SET status = 'finished',
                        state_json = ?,
                        draw_offer_by = NULL,
                        winner = ?,
                        blue_score = ?,
                        red_score = ?,
                        result_recorded = 1,
                        updated_at = ?
                    WHERE id = ? AND result_recorded = 0
                    """,
                    (
                        json.dumps(state, ensure_ascii=False),
                        winner,
                        int(blue_score),
                        int(red_score),
                        now,
                        match_id,
                    ),
                )
                conn.commit()
                return cur.rowcount == 1
            finally:
                conn.close()

    def finish_league(self, code: str, champion_id: str) -> None:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    UPDATE leagues
                    SET status = 'finished', champion_id = ?, updated_at = ?
                    WHERE code = ?
                    """,
                    (champion_id, now, code),
                )
                conn.commit()
            finally:
                conn.close()
