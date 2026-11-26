"""
Gobblet Gobblers (고블렛 고블러스) 서버 권위형 게임 규칙 엔진.
UI 및 네트워크 계층과 완전히 분리된 순수 규칙/상태 관리 모듈.
"""

from __future__ import annotations
from copy import deepcopy
from typing import Any, Dict, List, Optional, Tuple

PLAYERS = ("blue", "red")
SIZES = (1, 2, 3)  # 1: 소형, 2: 중형, 3: 대형
WIN_LINES: Tuple[Tuple[int, int, int], ...] = (
    (0, 1, 2),
    (3, 4, 5),
    (6, 7, 8),
    (0, 3, 6),
    (1, 4, 7),
    (2, 5, 8),
    (0, 4, 8),
    (2, 4, 6),
)
MAX_MOVES_DRAW = 60


def opponent(player: str) -> str:
    return "red" if player == "blue" else "blue"


def create_initial_state(starting_player: str = "blue") -> Dict[str, Any]:
    """초기 3x3 보드와 양 플레이어 컵 재고(소/중/대 각 2개)를 생성한다."""
    if starting_player not in PLAYERS:
        starting_player = "blue"
    state: Dict[str, Any] = {
        # 각 칸은 아래→위 순서의 스택: [{"owner": "blue"|"red", "size": 1|2|3}, ...]
        "board": [[] for _ in range(9)],
        "reserves": {
            "blue": {"1": 2, "2": 2, "3": 2},
            "red": {"1": 2, "2": 2, "3": 2},
        },
        "turn": starting_player,
        "status": "playing",  # "playing" | "finished"
        "winner": None,       # "blue" | "red" | "draw" | None
        "winLine": None,      # [i, j, k] | None
        "winReason": None,    # "three_in_a_row" | "uncovered_opponent_win" | "threefold_repetition" | "max_moves" | "mutual_draw" | "resign"
        "moveCount": 0,
        "lastMove": None,
        "positionCounts": {},
        "scores": {"blue": 0, "red": 0},
    }
    sig = compute_state_signature(state)
    state["positionCounts"][sig] = 1
    return state


def get_top_cup(board: List[List[Dict[str, Any]]], cell: int) -> Optional[Dict[str, Any]]:
    stack = board[cell]
    return stack[-1] if stack else None


def compute_state_signature(state: Dict[str, Any]) -> str:
    """3회 동형 반복 판정을 위한 보드 전체 스택 + 차례 시그니처."""
    cells = []
    for stack in state["board"]:
        cells.append(",".join(f"{c['owner'][0]}{c['size']}" for c in stack))
    return f"{state['turn']}|" + "|".join(cells)


def find_winning_lines(board: List[List[Dict[str, Any]]]) -> Dict[str, List[List[int]]]:
    """현재 가장 위에 드러난 컵 기준으로 각 플레이어의 3목 라인을 반환한다."""
    result: Dict[str, List[List[int]]] = {"blue": [], "red": []}
    for a, b, c in WIN_LINES:
        ta = get_top_cup(board, a)
        tb = get_top_cup(board, b)
        tc = get_top_cup(board, c)
        if ta and tb and tc and ta["owner"] == tb["owner"] == tc["owner"]:
            result[ta["owner"]].append([a, b, c])
    return result


def count_visible_cups(board: List[List[Dict[str, Any]]]) -> Dict[str, int]:
    counts = {"blue": 0, "red": 0}
    for cell in range(9):
        top = get_top_cup(board, cell)
        if top:
            counts[top["owner"]] += 1
    return counts


def compute_match_scores(board: List[List[Dict[str, Any]]], winner: Optional[str]) -> Dict[str, int]:
    """
    경기 종료 시 리그 득실차 산정용 득점 계산.
    - 무승부: 양측 0점 (득실차 0)
    - 승패: 보드 위 드러난 컵 수 차이(최소 1)를 승자 득점, 패자 0점으로 기록
    """
    if winner not in PLAYERS:
        return {"blue": 0, "red": 0}
    visible = count_visible_cups(board)
    loser = opponent(winner)
    margin = max(1, visible[winner] - visible[loser])
    return {winner: margin, loser: 0}


def validate_move(state: Dict[str, Any], player: str, move: Dict[str, Any]) -> Tuple[bool, str]:
    """서버 권위형 합법 수 검증."""
    if state["status"] != "playing":
        return False, "이미 종료된 게임입니다."
    if player != state["turn"]:
        return False, "현재 차례가 아닙니다."
    if not isinstance(move, dict):
        return False, "잘못된 이동 형식입니다."

    move_type = move.get("type")
    to_cell = move.get("to")

    if not isinstance(to_cell, int) or to_cell < 0 or to_cell > 8:
        return False, "유효하지 않은 목표 칸입니다."

    target_top = get_top_cup(state["board"], to_cell)

    if move_type == "place":
        size = move.get("size")
        if size not in SIZES:
            return False, "유효하지 않은 컵 크기입니다."
        reserve_count = state["reserves"][player].get(str(size), 0)
        if reserve_count <= 0:
            return False, "해당 크기의 남은 컵이 없습니다."
        if target_top is not None and size <= target_top["size"]:
            return False, "더 큰 컵으로만 덮을 수 있습니다."
        return True, ""

    if move_type == "move":
        from_cell = move.get("from")
        if not isinstance(from_cell, int) or from_cell < 0 or from_cell > 8:
            return False, "유효하지 않은 출발 칸입니다."
        if from_cell == to_cell:
            return False, "같은 칸으로 이동할 수 없습니다."
        source_top = get_top_cup(state["board"], from_cell)
        if source_top is None:
            return False, "출발 칸에 컵이 없습니다."
        if source_top["owner"] != player:
            return False, "상대방의 컵은 이동할 수 없습니다."
        if target_top is not None and source_top["size"] <= target_top["size"]:
            return False, "더 큰 컵으로만 덮을 수 있습니다."
        return True, ""

    return False, "알 수 없는 행동 유형입니다."


def get_legal_moves(state: Dict[str, Any], player: Optional[str] = None) -> List[Dict[str, Any]]:
    """현재 상태에서 가능한 모든 합법 수를 반환한다."""
    if state["status"] != "playing":
        return []
    p = player or state["turn"]
    moves: List[Dict[str, Any]] = []

    # 1) 예비 컵 배치
    for size in SIZES:
        if state["reserves"][p].get(str(size), 0) > 0:
            for to_cell in range(9):
                top = get_top_cup(state["board"], to_cell)
                if top is None or size > top["size"]:
                    moves.append({"type": "place", "size": size, "to": to_cell})

    # 2) 보드 위 자기 컵 이동
    for from_cell in range(9):
        src = get_top_cup(state["board"], from_cell)
        if src is not None and src["owner"] == p:
            for to_cell in range(9):
                if to_cell == from_cell:
                    continue
                dst = get_top_cup(state["board"], to_cell)
                if dst is None or src["size"] > dst["size"]:
                    moves.append({"type": "move", "from": from_cell, "to": to_cell})

    return moves


def apply_move(state: Dict[str, Any], player: str, move: Dict[str, Any]) -> Dict[str, Any]:
    """
    합법 수를 적용한 새 게임 상태를 반환한다.
    불법 수일 경우 ValueError를 발생시킨다.
    """
    valid, reason = validate_move(state, player, move)
    if not valid:
        raise ValueError(reason)

    next_state = deepcopy(state)
    opp = opponent(player)
    move_type = move["type"]
    to_cell = move["to"]

    if move_type == "place":
        size = int(move["size"])
        next_state["reserves"][player][str(size)] -= 1
        next_state["board"][to_cell].append({"owner": player, "size": size})
        next_state["lastMove"] = {"player": player, "type": "place", "size": size, "to": to_cell}
    else:
        from_cell = int(move["from"])
        cup = next_state["board"][from_cell].pop()
        next_state["board"][to_cell].append(cup)
        next_state["lastMove"] = {
            "player": player,
            "type": "move",
            "from": from_cell,
            "to": to_cell,
            "size": cup["size"],
        }

    next_state["moveCount"] += 1

    # 승리 판정 (이동으로 상대방 숨겨진 컵이 드러나 동시 3목이 되면 공식 규칙상 상대방 승리)
    lines = find_winning_lines(next_state["board"])
    player_wins = len(lines[player]) > 0
    opp_wins = len(lines[opp]) > 0

    if opp_wins:
        next_state["status"] = "finished"
        next_state["winner"] = opp
        next_state["winLine"] = lines[opp][0]
        next_state["winReason"] = "uncovered_opponent_win" if player_wins else "three_in_a_row"
        next_state["scores"] = compute_match_scores(next_state["board"], opp)
        return next_state

    if player_wins:
        next_state["status"] = "finished"
        next_state["winner"] = player
        next_state["winLine"] = lines[player][0]
        next_state["winReason"] = "three_in_a_row"
        next_state["scores"] = compute_match_scores(next_state["board"], player)
        return next_state

    # 턴 교대
    next_state["turn"] = opp

    # 무승부 판정 (3회 동형 반복 또는 최대 수 도달 또는 합법 수 없음)
    sig = compute_state_signature(next_state)
    counts = next_state["positionCounts"]
    counts[sig] = counts.get(sig, 0) + 1

    if counts[sig] >= 3:
        next_state["status"] = "finished"
        next_state["winner"] = "draw"
        next_state["winReason"] = "threefold_repetition"
        next_state["scores"] = {"blue": 0, "red": 0}
        return next_state

    if next_state["moveCount"] >= MAX_MOVES_DRAW:
        next_state["status"] = "finished"
        next_state["winner"] = "draw"
        next_state["winReason"] = "max_moves"
        next_state["scores"] = {"blue": 0, "red": 0}
        return next_state

    if not get_legal_moves(next_state, opp):
        next_state["status"] = "finished"
        next_state["winner"] = "draw"
        next_state["winReason"] = "no_legal_moves"
        next_state["scores"] = {"blue": 0, "red": 0}
        return next_state

    return next_state


def to_public_view(state: Dict[str, Any]) -> Dict[str, Any]:
    """
    클라이언트 화면 표시용 상태.
    숨겨진 컵 규칙 준수: 보드에는 가장 위에 드러난 컵(topCup)만 전달하고,
    아래 숨겨진 컵 정보는 클라이언트에 노출하지 않는다.
    """
    visible_board = [get_top_cup(state["board"], i) for i in range(9)]
    return {
        "visibleBoard": visible_board,
        "reserves": deepcopy(state["reserves"]),
        "turn": state["turn"],
        "status": state["status"],
        "winner": state["winner"],
        "winLine": state["winLine"],
        "winReason": state["winReason"],
        "moveCount": state["moveCount"],
        "lastMove": state["lastMove"],
        "scores": state["scores"],
    }
