"""
Gobblet Gobblers (고블렛 고블러스) 실시간 WebSocket + REST + PWA 정적 서빙 백엔드.
- FastAPI + Uvicorn (wsproto) + SQLite 영구 저장소
- 온라인 친구 대전: 방 생성/참가, 실시간 착수 검증/동기화, 재접속, 접속 종료 알림, 재대결
- 온라인 리그전: 2/3/4인 라운드 로빈, 자동 순위표, 5단계 동률 처리, 순위 결정전 자동 생성, 우승자 확정
"""

from __future__ import annotations
import os
import secrets
import string
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .db import Database
from .game_engine import (
    apply_move,
    compute_match_scores,
    create_initial_state,
    opponent,
    to_public_view,
)
from .league_engine import (
    calculate_standings,
    generate_playoff_matches_for_ties,
    generate_round_robin_matches,
)

BASE_DIR = Path(__file__).resolve().parent.parent
PUBLIC_DIR = BASE_DIR / "public"
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def generate_code(length: int = 6) -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(length))


def generate_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


def generate_token() -> str:
    return secrets.token_urlsafe(24)


class CreateRoomRequest(BaseModel):
    name: str = Field(default="파란색 플레이어", min_length=1, max_length=20)


class JoinRoomRequest(BaseModel):
    name: str = Field(default="빨간색 플레이어", min_length=1, max_length=20)
    token: Optional[str] = None


class CreateLeagueRequest(BaseModel):
    name: str = Field(default="방장", min_length=1, max_length=20)
    maxPlayers: int = Field(default=4, ge=2, le=4)


class JoinLeagueRequest(BaseModel):
    name: str = Field(default="참가자", min_length=1, max_length=20)
    token: Optional[str] = None


class TokenRequest(BaseModel):
    token: str


class ConnectionManager:
    """방/리그별 활성 WebSocket 연결 관리."""

    def __init__(self) -> None:
        self.room_sockets: Dict[str, Dict[str, WebSocket]] = {}  # code -> {color: ws}
        self.league_sockets: Dict[str, Dict[str, WebSocket]] = {}  # code -> {player_id: ws}

    async def connect_room(self, code: str, color: str, ws: WebSocket) -> None:
        await ws.accept()
        self.room_sockets.setdefault(code, {})[color] = ws

    def disconnect_room(self, code: str, color: str, ws: WebSocket) -> None:
        conns = self.room_sockets.get(code)
        if conns and conns.get(color) is ws:
            del conns[color]
            if not conns:
                del self.room_sockets[code]

    async def broadcast_room(self, code: str, payload: Dict[str, Any]) -> None:
        conns = dict(self.room_sockets.get(code, {}))
        for color, ws in conns.items():
            try:
                await ws.send_json(payload)
            except Exception:
                self.disconnect_room(code, color, ws)

    async def connect_league(self, code: str, player_id: str, ws: WebSocket) -> None:
        await ws.accept()
        self.league_sockets.setdefault(code, {})[player_id] = ws

    def disconnect_league(self, code: str, player_id: str, ws: WebSocket) -> None:
        conns = self.league_sockets.get(code)
        if conns and conns.get(player_id) is ws:
            del conns[player_id]
            if not conns:
                del self.league_sockets[code]

    async def broadcast_league(self, code: str, payload: Dict[str, Any]) -> None:
        conns = dict(self.league_sockets.get(code, {}))
        for pid, ws in conns.items():
            try:
                await ws.send_json(payload)
            except Exception:
                self.disconnect_league(code, pid, ws)


def serialize_room_public(room: Dict[str, Any]) -> Dict[str, Any]:
    """토큰과 숨겨진 컵을 제외한 공개 방 상태."""
    players = {}
    for color, p in room["players"].items():
        players[color] = {
            "color": p["color"],
            "playerId": p["playerId"],
            "name": p["name"],
            "connected": p["connected"],
        }
    return {
        "code": room["code"],
        "status": room["status"],
        "players": players,
        "game": to_public_view(room["state"]),
        "rematchVotes": room["rematchVotes"],
        "drawOfferBy": room["drawOfferBy"],
    }


def serialize_league_public(league: Dict[str, Any]) -> Dict[str, Any]:
    """토큰과 숨겨진 컵을 제외한 공개 리그 상태 + 실시간 순위표."""
    public_players = [
        {
            "id": p["id"],
            "name": p["name"],
            "seatOrder": p["seatOrder"],
            "connected": p["connected"],
        }
        for p in league["players"]
    ]
    player_names = {p["id"]: p["name"] for p in league["players"]}

    public_matches = []
    for m in league["matches"]:
        public_matches.append(
            {
                "id": m["id"],
                "stage": m["stage"],
                "roundNum": m["round_num"],
                "bluePlayerId": m["blue_player_id"],
                "bluePlayerName": player_names.get(m["blue_player_id"], ""),
                "redPlayerId": m["red_player_id"],
                "redPlayerName": player_names.get(m["red_player_id"], ""),
                "status": m["status"],
                "winner": m["winner"],
                "blueScore": m["blue_score"],
                "redScore": m["red_score"],
                "drawOfferBy": m["drawOfferBy"],
                "game": to_public_view(m["state"]),
            }
        )

    standing_info = calculate_standings(public_players, league["matches"])

    return {
        "code": league["code"],
        "maxPlayers": league["maxPlayers"],
        "status": league["status"],
        "hostPlayerId": league["hostPlayerId"],
        "currentPlayoffRound": league["currentPlayoffRound"],
        "players": public_players,
        "matches": public_matches,
        "standings": standing_info["standings"],
        "tiedGroups": standing_info["tiedGroups"],
        "needsPlayoff": standing_info["needsPlayoff"],
        "champion": standing_info["champion"],
        "totalMatches": standing_info["totalMatches"],
        "completedMatches": standing_info["completedMatches"],
        "remainingMatches": standing_info["remainingMatches"],
    }


def create_app(db_path: Optional[str] = None) -> FastAPI:
    app = FastAPI(title="Gobblet Gobblers PWA Server", version="1.0.0")
    db = Database(db_path=db_path)
    manager = ConnectionManager()

    app.state.db = db
    app.state.manager = manager

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/health")
    def health() -> Dict[str, Any]:
        return {"ok": True, "service": "gobblet-gobblers-pwa"}

    # ================= 온라인 친구 대전 REST =================

    @app.post("/api/rooms")
    def create_room(req: CreateRoomRequest) -> Dict[str, Any]:
        name = req.name.strip() or "파란색 플레이어"
        code = generate_code()
        while db.get_room(code) is not None:
            code = generate_code()
        player_id = generate_id("p")
        token = generate_token()
        initial_state = create_initial_state("blue")
        db.create_room(code, initial_state, player_id, token, name)
        room = db.get_room(code)
        return {
            "code": code,
            "color": "blue",
            "playerId": player_id,
            "token": token,
            "room": serialize_room_public(room),
        }

    @app.post("/api/rooms/{code}/join")
    def join_room(code: str, req: JoinRoomRequest) -> Dict[str, Any]:
        code = code.strip().upper()
        room = db.get_room(code)
        if not room:
            raise HTTPException(status_code=404, detail="존재하지 않는 방 코드입니다.")

        # 기존 토큰으로 재접속
        if req.token:
            existing = db.get_room_player_by_token(code, req.token)
            if existing:
                return {
                    "code": code,
                    "color": existing["color"],
                    "playerId": existing["playerId"],
                    "token": existing["token"],
                    "room": serialize_room_public(room),
                }

        if "red" in room["players"]:
            raise HTTPException(status_code=409, detail="이미 정원이 가득 찬 방입니다.")

        name = req.name.strip() or "빨간색 플레이어"
        player_id = generate_id("p")
        token = generate_token()
        ok = db.add_room_guest(code, player_id, token, name)
        if not ok:
            raise HTTPException(status_code=409, detail="이미 다른 참가자가 입장했습니다.")

        updated = db.get_room(code)
        return {
            "code": code,
            "color": "red",
            "playerId": player_id,
            "token": token,
            "room": serialize_room_public(updated),
        }

    @app.get("/api/rooms/{code}")
    def get_room(code: str) -> Dict[str, Any]:
        code = code.strip().upper()
        room = db.get_room(code)
        if not room:
            raise HTTPException(status_code=404, detail="방을 찾을 수 없습니다.")
        return {"room": serialize_room_public(room)}

    # ================= 온라인 친구 대전 WebSocket =================

    @app.websocket("/ws/room/{code}")
    async def room_websocket(ws: WebSocket, code: str, token: str = Query(...)) -> None:
        code = code.strip().upper()
        player = db.get_room_player_by_token(code, token)
        if not player:
            await ws.close(code=4001, reason="유효하지 않은 방 또는 세션 토큰입니다.")
            return

        color = player["color"]
        await manager.connect_room(code, color, ws)
        db.set_room_player_connected(code, color, True)

        room = db.get_room(code)
        await manager.broadcast_room(
            code,
            {
                "type": "room_state",
                "room": serialize_room_public(room),
                "notice": f"{player['name']}님이 접속했습니다.",
            },
        )

        try:
            while True:
                data = await ws.receive_json()
                msg_type = data.get("type")

                if msg_type == "ping":
                    await ws.send_json({"type": "pong"})
                    continue

                room = db.get_room(code)
                if not room:
                    await ws.send_json({"type": "error", "message": "방을 찾을 수 없습니다."})
                    continue

                if msg_type == "move":
                    if "red" not in room["players"]:
                        await ws.send_json({"type": "error", "message": "상대방이 입장한 후 게임을 시작할 수 있습니다."})
                        continue
                    try:
                        next_state = apply_move(room["state"], color, data.get("move"))
                    except ValueError as err:
                        await ws.send_json({"type": "error", "message": str(err)})
                        continue

                    new_status = "finished" if next_state["status"] == "finished" else "playing"
                    db.update_room_state(
                        code,
                        next_state,
                        status=new_status,
                        rematch_votes=[] if new_status == "finished" else room["rematchVotes"],
                        clear_draw_offer=True,
                    )
                    updated = db.get_room(code)
                    await manager.broadcast_room(
                        code,
                        {"type": "room_state", "room": serialize_room_public(updated)},
                    )

                elif msg_type == "draw_offer":
                    if room["state"]["status"] != "playing" or "red" not in room["players"]:
                        continue
                    db.update_room_state(code, room["state"], draw_offer_by=color)
                    updated = db.get_room(code)
                    await manager.broadcast_room(
                        code,
                        {
                            "type": "room_state",
                            "room": serialize_room_public(updated),
                            "notice": f"{player['name']}님이 무승부를 제안했습니다.",
                        },
                    )

                elif msg_type == "draw_accept":
                    if room["state"]["status"] != "playing":
                        continue
                    if room["drawOfferBy"] and room["drawOfferBy"] != color:
                        st = room["state"]
                        st["status"] = "finished"
                        st["winner"] = "draw"
                        st["winReason"] = "mutual_draw"
                        st["scores"] = {"blue": 0, "red": 0}
                        db.update_room_state(code, st, status="finished", rematch_votes=[], clear_draw_offer=True)
                        updated = db.get_room(code)
                        await manager.broadcast_room(
                            code,
                            {
                                "type": "room_state",
                                "room": serialize_room_public(updated),
                                "notice": "양측 합의로 무승부가 확정되었습니다.",
                            },
                        )

                elif msg_type == "resign":
                    if room["state"]["status"] != "playing" or "red" not in room["players"]:
                        continue
                    st = room["state"]
                    win_color = opponent(color)
                    st["status"] = "finished"
                    st["winner"] = win_color
                    st["winReason"] = "resign"
                    st["scores"] = compute_match_scores(st["board"], win_color)
                    db.update_room_state(code, st, status="finished", rematch_votes=[], clear_draw_offer=True)
                    updated = db.get_room(code)
                    await manager.broadcast_room(
                        code,
                        {
                            "type": "room_state",
                            "room": serialize_room_public(updated),
                            "notice": f"{player['name']}님이 기권했습니다.",
                        },
                    )

                elif msg_type == "rematch_request":
                    if room["state"]["status"] != "finished":
                        continue
                    votes: List[str] = list(room["rematchVotes"])
                    if color not in votes:
                        votes.append(color)
                    if "blue" in votes and "red" in votes:
                        fresh = create_initial_state("blue")
                        db.update_room_state(code, fresh, status="playing", rematch_votes=[], clear_draw_offer=True)
                        updated = db.get_room(code)
                        await manager.broadcast_room(
                            code,
                            {
                                "type": "room_state",
                                "room": serialize_room_public(updated),
                                "notice": "재대결이 시작되었습니다!",
                            },
                        )
                    else:
                        db.update_room_state(code, room["state"], rematch_votes=votes)
                        updated = db.get_room(code)
                        await manager.broadcast_room(
                            code,
                            {
                                "type": "room_state",
                                "room": serialize_room_public(updated),
                                "notice": f"{player['name']}님이 재대결을 요청했습니다.",
                            },
                        )

        except WebSocketDisconnect:
            manager.disconnect_room(code, color, ws)
            db.set_room_player_connected(code, color, False)
            updated = db.get_room(code)
            if updated:
                await manager.broadcast_room(
                    code,
                    {
                        "type": "player_disconnected",
                        "color": color,
                        "name": player["name"],
                        "room": serialize_room_public(updated),
                        "notice": f"{player['name']}님의 연결이 끊어졌습니다. 재접속을 기다리는 중...",
                    },
                )

    # ================= 온라인 리그전 REST =================

    @app.post("/api/leagues")
    def create_league(req: CreateLeagueRequest) -> Dict[str, Any]:
        name = req.name.strip() or "방장"
        code = generate_code()
        while db.get_league(code) is not None:
            code = generate_code()
        player_id = generate_id("lp")
        token = generate_token()
        db.create_league(code, req.maxPlayers, player_id, token, name)
        league = db.get_league(code)
        return {
            "code": code,
            "playerId": player_id,
            "token": token,
            "league": serialize_league_public(league),
        }

    @app.post("/api/leagues/{code}/join")
    def join_league(code: str, req: JoinLeagueRequest) -> Dict[str, Any]:
        code = code.strip().upper()
        league = db.get_league(code)
        if not league:
            raise HTTPException(status_code=404, detail="존재하지 않는 리그 코드입니다.")

        if req.token:
            existing = db.get_league_player_by_token(code, req.token)
            if existing:
                return {
                    "code": code,
                    "playerId": existing["id"],
                    "token": existing["token"],
                    "league": serialize_league_public(league),
                }

        name = req.name.strip() or f"참가자{len(league['players']) + 1}"
        player_id = generate_id("lp")
        token = generate_token()
        ok, err = db.add_league_player(code, player_id, token, name)
        if not ok:
            raise HTTPException(status_code=409, detail=err)

        updated = db.get_league(code)
        return {
            "code": code,
            "playerId": player_id,
            "token": token,
            "league": serialize_league_public(updated),
        }

    @app.get("/api/leagues/{code}")
    def get_league(code: str) -> Dict[str, Any]:
        code = code.strip().upper()
        league = db.get_league(code)
        if not league:
            raise HTTPException(status_code=404, detail="리그를 찾을 수 없습니다.")
        return {"league": serialize_league_public(league)}

    async def _start_league_internal(code: str, requester_id: str) -> Dict[str, Any]:
        league = db.get_league(code)
        if not league:
            raise HTTPException(status_code=404, detail="리그를 찾을 수 없습니다.")
        if league["hostPlayerId"] != requester_id:
            raise HTTPException(status_code=403, detail="방장만 리그를 시작할 수 있습니다.")
        if league["status"] != "waiting":
            raise HTTPException(status_code=409, detail="이미 시작된 리그입니다.")
        if len(league["players"]) < 2:
            raise HTTPException(status_code=400, detail="최소 2명 이상 참가해야 시작할 수 있습니다.")

        pids = [p["id"] for p in league["players"]]
        schedule = generate_round_robin_matches(pids, stage="regular", round_offset=1)
        db.create_league_matches(code, schedule, create_initial_state, new_status="playing")
        updated = db.get_league(code)
        public_league = serialize_league_public(updated)
        await manager.broadcast_league(
            code,
            {
                "type": "league_state",
                "league": public_league,
                "notice": f"리그가 시작되었습니다! 총 {len(schedule)}경기가 진행됩니다.",
            },
        )
        return public_league

    @app.post("/api/leagues/{code}/start")
    async def start_league_api(code: str, req: TokenRequest) -> Dict[str, Any]:
        code = code.strip().upper()
        player = db.get_league_player_by_token(code, req.token)
        if not player:
            raise HTTPException(status_code=401, detail="유효하지 않은 토큰입니다.")
        public_league = await _start_league_internal(code, player["id"])
        return {"league": public_league}

    async def _finalize_league_match_and_check_playoff(
        code: str,
        match_id: int,
        final_state: Dict[str, Any],
    ) -> Optional[str]:
        """
        경기 결과를 원자적으로 저장하고(중복 방지),
        리그 완료/순위 결정전 자동 생성/우승자 확정을 처리한다.
        """
        winner = final_state["winner"]
        scores = final_state["scores"]
        recorded = db.record_league_match_result(
            match_id,
            final_state,
            winner=winner,
            blue_score=scores["blue"],
            red_score=scores["red"],
        )
        if not recorded:
            return None  # 이미 저장된 경기 결과(중복 방지)

        league = db.get_league(code)
        public_players = [{"id": p["id"], "name": p["name"]} for p in league["players"]]
        standing_info = calculate_standings(public_players, league["matches"])

        if standing_info["needsPlayoff"]:
            next_pr = league["currentPlayoffRound"] + 1
            playoffs = generate_playoff_matches_for_ties(standing_info["tiedGroups"], next_pr)
            if playoffs:
                db.create_league_matches(
                    code,
                    playoffs,
                    create_initial_state,
                    new_status="playoff",
                    playoff_round=next_pr,
                )
                return f"모든 순위 기준 동률! 순위 결정전(Playoff #{next_pr}) {len(playoffs)}경기가 자동 편성되었습니다."

        if standing_info["champion"]:
            db.finish_league(code, standing_info["champion"]["playerId"])
            return f"리그 종료! 최종 우승자는 {standing_info['champion']['name']}님입니다!"

        return None

    # ================= 온라인 리그전 WebSocket =================

    @app.websocket("/ws/league/{code}")
    async def league_websocket(ws: WebSocket, code: str, token: str = Query(...)) -> None:
        code = code.strip().upper()
        player = db.get_league_player_by_token(code, token)
        if not player:
            await ws.close(code=4001, reason="유효하지 않은 리그 또는 세션 토큰입니다.")
            return

        pid = player["id"]
        await manager.connect_league(code, pid, ws)
        db.set_league_player_connected(code, pid, True)

        league = db.get_league(code)
        await manager.broadcast_league(
            code,
            {
                "type": "league_state",
                "league": serialize_league_public(league),
                "notice": f"{player['name']}님이 리그에 접속했습니다.",
            },
        )

        try:
            while True:
                data = await ws.receive_json()
                msg_type = data.get("type")

                if msg_type == "ping":
                    await ws.send_json({"type": "pong"})
                    continue

                if msg_type == "start_league":
                    try:
                        await _start_league_internal(code, pid)
                    except HTTPException as exc:
                        await ws.send_json({"type": "error", "message": exc.detail})
                    continue

                if msg_type == "start_match":
                    match_id = int(data.get("matchId", 0))
                    match = db.get_league_match(match_id)
                    if not match or match["league_code"] != code:
                        await ws.send_json({"type": "error", "message": "경기를 찾을 수 없습니다."})
                        continue
                    if pid not in (match["blue_player_id"], match["red_player_id"]):
                        await ws.send_json({"type": "error", "message": "해당 경기의 참가자가 아닙니다."})
                        continue
                    if match["status"] == "pending":
                        db.update_league_match_state(match_id, match["state"], status="playing")
                    updated = db.get_league(code)
                    await manager.broadcast_league(
                        code,
                        {"type": "league_state", "league": serialize_league_public(updated)},
                    )
                    continue

                if msg_type == "league_move":
                    match_id = int(data.get("matchId", 0))
                    match = db.get_league_match(match_id)
                    if not match or match["league_code"] != code:
                        await ws.send_json({"type": "error", "message": "경기를 찾을 수 없습니다."})
                        continue
                    if match["status"] == "finished" or match["result_recorded"]:
                        await ws.send_json({"type": "error", "message": "이미 종료된 경기입니다."})
                        continue
                    if pid == match["blue_player_id"]:
                        color = "blue"
                    elif pid == match["red_player_id"]:
                        color = "red"
                    else:
                        await ws.send_json({"type": "error", "message": "해당 경기의 참가자가 아닙니다."})
                        continue

                    try:
                        next_state = apply_move(match["state"], color, data.get("move"))
                    except ValueError as err:
                        await ws.send_json({"type": "error", "message": str(err)})
                        continue

                    notice = None
                    if next_state["status"] == "finished":
                        notice = await _finalize_league_match_and_check_playoff(code, match_id, next_state)
                    else:
                        db.update_league_match_state(
                            match_id, next_state, status="playing", clear_draw_offer=True
                        )

                    updated = db.get_league(code)
                    payload: Dict[str, Any] = {
                        "type": "league_state",
                        "league": serialize_league_public(updated),
                    }
                    if notice:
                        payload["notice"] = notice
                    await manager.broadcast_league(code, payload)
                    continue

                if msg_type == "league_draw_offer":
                    match_id = int(data.get("matchId", 0))
                    match = db.get_league_match(match_id)
                    if not match or match["league_code"] != code or match["status"] == "finished":
                        continue
                    if pid == match["blue_player_id"]:
                        color = "blue"
                    elif pid == match["red_player_id"]:
                        color = "red"
                    else:
                        continue
                    db.update_league_match_state(match_id, match["state"], status="playing", draw_offer_by=color)
                    updated = db.get_league(code)
                    await manager.broadcast_league(
                        code,
                        {
                            "type": "league_state",
                            "league": serialize_league_public(updated),
                            "notice": f"{player['name']}님이 경기 #{match_id}에서 무승부를 제안했습니다.",
                        },
                    )
                    continue

                if msg_type == "league_draw_accept":
                    match_id = int(data.get("matchId", 0))
                    match = db.get_league_match(match_id)
                    if not match or match["league_code"] != code or match["status"] == "finished":
                        continue
                    if pid == match["blue_player_id"]:
                        color = "blue"
                    elif pid == match["red_player_id"]:
                        color = "red"
                    else:
                        continue
                    if match["drawOfferBy"] and match["drawOfferBy"] != color:
                        st = match["state"]
                        st["status"] = "finished"
                        st["winner"] = "draw"
                        st["winReason"] = "mutual_draw"
                        st["scores"] = {"blue": 0, "red": 0}
                        notice = await _finalize_league_match_and_check_playoff(code, match_id, st)
                        updated = db.get_league(code)
                        await manager.broadcast_league(
                            code,
                            {
                                "type": "league_state",
                                "league": serialize_league_public(updated),
                                "notice": notice or f"경기 #{match_id}가 합의 무승부로 종료되었습니다.",
                            },
                        )
                    continue

                if msg_type == "league_resign":
                    match_id = int(data.get("matchId", 0))
                    match = db.get_league_match(match_id)
                    if not match or match["league_code"] != code or match["status"] == "finished":
                        continue
                    if pid == match["blue_player_id"]:
                        color = "blue"
                    elif pid == match["red_player_id"]:
                        color = "red"
                    else:
                        continue
                    st = match["state"]
                    win_color = opponent(color)
                    st["status"] = "finished"
                    st["winner"] = win_color
                    st["winReason"] = "resign"
                    st["scores"] = compute_match_scores(st["board"], win_color)
                    notice = await _finalize_league_match_and_check_playoff(code, match_id, st)
                    updated = db.get_league(code)
                    await manager.broadcast_league(
                        code,
                        {
                            "type": "league_state",
                            "league": serialize_league_public(updated),
                            "notice": notice or f"{player['name']}님이 경기 #{match_id}에서 기권했습니다.",
                        },
                    )
                    continue

        except WebSocketDisconnect:
            manager.disconnect_league(code, pid, ws)
            db.set_league_player_connected(code, pid, False)
            updated = db.get_league(code)
            if updated:
                await manager.broadcast_league(
                    code,
                    {
                        "type": "player_disconnected",
                        "playerId": pid,
                        "name": player["name"],
                        "league": serialize_league_public(updated),
                        "notice": f"{player['name']}님의 연결이 끊어졌습니다.",
                    },
                )

    # ================= PWA 정적 파일 서빙 =================

    @app.get("/sw.js")
    def service_worker() -> FileResponse:
        return FileResponse(
            PUBLIC_DIR / "sw.js",
            media_type="application/javascript",
            headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"},
        )

    @app.get("/manifest.json")
    def manifest() -> FileResponse:
        return FileResponse(
            PUBLIC_DIR / "manifest.json",
            media_type="application/manifest+json",
            headers={"Cache-Control": "no-cache"},
        )

    if PUBLIC_DIR.exists():
        app.mount("/", StaticFiles(directory=str(PUBLIC_DIR), html=True), name="public")

    return app


app = create_app()
