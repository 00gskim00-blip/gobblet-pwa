"""
고블렛 고블러스 온라인 리그전 엔진.
- 2명(1경기), 3명(3경기), 4명(6경기) 라운드 로빈 일정 생성
- 승점 규칙: 승 3, 무 1, 패 0
- 5단계 순위 결정 규칙 (재귀적 미니 리그 동률 해소 포함):
  1. 승점
  2. 동률 선수끼리의 승자승 결과 (미니 리그 승점)
  3. 동률 선수끼리의 득실차 (미니 리그 득실차)
  4. 전체 경기 득실차
  5. 그래도 순위가 같으면 공동 우승 처리 금지 -> 순위 결정전(Playoff) 자동 생성
"""

from __future__ import annotations
from typing import Any, Dict, List, Optional, Tuple


def generate_round_robin_matches(
    player_ids: List[str],
    stage: str = "regular",
    round_offset: int = 1,
) -> List[Dict[str, Any]]:
    """
    참가자 리스트에 대해 모든 참가자가 서로 정확히 한 번씩 대결하는
    라운드 로빈 대진을 생성한다.
    - 2명 -> 1경기
    - 3명 -> 3경기
    - 4명 -> 6경기
    """
    n = len(player_ids)
    if n < 2:
        raise ValueError("리그는 최소 2명 이상의 참가자가 필요합니다.")

    players = list(player_ids)
    if n % 2 == 1:
        players.append("__BYE__")

    total = len(players)
    num_rounds = total - 1
    half = total // 2
    matches: List[Dict[str, Any]] = []
    rotation = list(players)

    for r in range(num_rounds):
        for i in range(half):
            p1 = rotation[i]
            p2 = rotation[total - 1 - i]
            if p1 == "__BYE__" or p2 == "__BYE__":
                continue
            # 라운드마다 선공(파란색) 균형 분배
            if (r + i) % 2 == 0:
                blue_id, red_id = p1, p2
            else:
                blue_id, red_id = p2, p1
            matches.append(
                {
                    "stage": stage,
                    "round_num": round_offset + r,
                    "blue_player_id": blue_id,
                    "red_player_id": red_id,
                }
            )
        rotation = [rotation[0]] + [rotation[-1]] + rotation[1:-1]

    return matches


def _compute_stats(
    player_ids: List[str],
    matches: List[Dict[str, Any]],
) -> Dict[str, Dict[str, Any]]:
    """주어진 선수 목록과 완료된 경기 목록으로 승/무/패/승점/득실차를 계산한다."""
    id_set = set(player_ids)
    stats: Dict[str, Dict[str, Any]] = {
        pid: {
            "playerId": pid,
            "played": 0,
            "wins": 0,
            "draws": 0,
            "losses": 0,
            "points": 0,
            "goalsFor": 0,
            "goalsAgainst": 0,
            "goalDiff": 0,
        }
        for pid in player_ids
    }

    for m in matches:
        if m.get("status") != "finished":
            continue
        b_id = m["blue_player_id"]
        r_id = m["red_player_id"]
        if b_id not in id_set or r_id not in id_set:
            continue

        winner = m.get("winner")  # "blue" | "red" | "draw"
        b_score = int(m.get("blue_score", 0))
        r_score = int(m.get("red_score", 0))

        stats[b_id]["played"] += 1
        stats[r_id]["played"] += 1
        stats[b_id]["goalsFor"] += b_score
        stats[b_id]["goalsAgainst"] += r_score
        stats[r_id]["goalsFor"] += r_score
        stats[r_id]["goalsAgainst"] += b_score

        if winner == "blue":
            stats[b_id]["wins"] += 1
            stats[b_id]["points"] += 3
            stats[r_id]["losses"] += 1
        elif winner == "red":
            stats[r_id]["wins"] += 1
            stats[r_id]["points"] += 3
            stats[b_id]["losses"] += 1
        else:
            stats[b_id]["draws"] += 1
            stats[r_id]["draws"] += 1
            stats[b_id]["points"] += 1
            stats[r_id]["points"] += 1

    for pid in player_ids:
        stats[pid]["goalDiff"] = stats[pid]["goalsFor"] - stats[pid]["goalsAgainst"]

    return stats


def _resolve_tied_group(
    group_ids: List[str],
    all_finished_matches: List[Dict[str, Any]],
    overall_stats: Dict[str, Dict[str, Any]],
) -> List[List[str]]:
    """
    동률 그룹을 다음 우선순위로 재귀 분할하여 정렬된 버킷 리스트를 반환한다.
    1. (이미 상위에서 승점 동률로 묶임)
    2. 동률 선수끼리의 승자승 결과 (미니 리그 승점)
    3. 동률 선수끼리의 득실차 (미니 리그 득실차)
    4. 전체 경기 득실차
    5. 여전히 동률이면 같은 버킷으로 남겨 순위 결정전 대상으로 반환
    """
    if len(group_ids) <= 1:
        return [group_ids]

    # 동률 선수끼리의 경기만 추출하여 미니 리그 계산
    mini_stats = _compute_stats(group_ids, all_finished_matches)

    # 기준 2 (미니 리그 승점) -> 기준 3 (미니 리그 득실차) -> 기준 4 (전체 득실차)
    def sort_key(pid: str) -> Tuple[int, int, int]:
        return (
            mini_stats[pid]["points"],
            mini_stats[pid]["goalDiff"],
            overall_stats[pid]["goalDiff"],
        )

    # 먼저 기준 2(미니 승점)으로 분할 시도
    by_h2h_pts: Dict[int, List[str]] = {}
    for pid in group_ids:
        by_h2h_pts.setdefault(mini_stats[pid]["points"], []).append(pid)

    if len(by_h2h_pts) > 1:
        # 일부라도 갈렸으면 각 하위 동률 그룹에 대해 미니 리그를 재귀 적용
        ordered: List[List[str]] = []
        for pts in sorted(by_h2h_pts.keys(), reverse=True):
            sub = by_h2h_pts[pts]
            ordered.extend(_resolve_tied_group(sub, all_finished_matches, overall_stats))
        return ordered

    # 기준 2로 갈리지 않았으면 기준 3(미니 리그 득실차)으로 분할 시도
    by_h2h_gd: Dict[int, List[str]] = {}
    for pid in group_ids:
        by_h2h_gd.setdefault(mini_stats[pid]["goalDiff"], []).append(pid)

    if len(by_h2h_gd) > 1:
        ordered = []
        for gd in sorted(by_h2h_gd.keys(), reverse=True):
            sub = by_h2h_gd[gd]
            ordered.extend(_resolve_tied_group(sub, all_finished_matches, overall_stats))
        return ordered

    # 기준 3으로도 갈리지 않았으면 기준 4(전체 경기 득실차)로 분할 시도
    by_overall_gd: Dict[int, List[str]] = {}
    for pid in group_ids:
        by_overall_gd.setdefault(overall_stats[pid]["goalDiff"], []).append(pid)

    if len(by_overall_gd) > 1:
        ordered = []
        for ogd in sorted(by_overall_gd.keys(), reverse=True):
            sub = by_overall_gd[ogd]
            ordered.extend(_resolve_tied_group(sub, all_finished_matches, overall_stats))
        return ordered

    # 기준 1~4 모두 동일 -> 순위 결정전 필요!
    return [sorted(group_ids)]


def calculate_standings(
    players: List[Dict[str, Any]],
    matches: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """
    리그 전체 순위표와 동률 그룹/우승자 확정 여부를 계산한다.

    정규 리그(`stage == "regular"`) 경기와 순위 결정전(`stage == "playoff"`)을
    단계별로 처리하여, 정규 리그 동률은 해당 동률자끼리의 순위 결정전 결과로 해소한다.
    """
    player_ids = [p["id"] for p in players]
    player_map = {p["id"]: p for p in players}

    regular_matches = [m for m in matches if m.get("stage", "regular") == "regular"]
    playoff_matches = [m for m in matches if m.get("stage", "regular") != "regular"]

    finished_regular = [m for m in regular_matches if m.get("status") == "finished"]
    finished_all = [m for m in matches if m.get("status") == "finished"]

    # 화면 표시용 전체 누적 스탯 (정규 + 결정전 포함, 또는 정규 기준)
    regular_stats = _compute_stats(player_ids, finished_regular)
    total_stats = _compute_stats(player_ids, finished_all)

    # 1단계: 정규 리그 승점 기준으로 1차 그룹화
    by_points: Dict[int, List[str]] = {}
    for pid in player_ids:
        by_points.setdefault(regular_stats[pid]["points"], []).append(pid)

    buckets: List[List[str]] = []
    for pts in sorted(by_points.keys(), reverse=True):
        group = by_points[pts]
        if len(group) == 1:
            buckets.append(group)
        else:
            buckets.extend(_resolve_tied_group(group, finished_regular, regular_stats))

    # 순위 결정전 라운드가 존재하면, 각 동률 버킷에 순위 결정전 결과를 라운드 순서대로 적용
    if playoff_matches:
        playoff_rounds = sorted({int(m.get("round_num", 1)) for m in playoff_matches})
        for pr in playoff_rounds:
            round_finished = [
                m for m in playoff_matches
                if int(m.get("round_num", 1)) == pr and m.get("status") == "finished"
            ]
            if not round_finished:
                continue
            new_buckets: List[List[str]] = []
            for bucket in buckets:
                if len(bucket) <= 1:
                    new_buckets.append(bucket)
                    continue
                bucket_set = set(bucket)
                rel = [
                    m for m in round_finished
                    if m["blue_player_id"] in bucket_set and m["red_player_id"] in bucket_set
                ]
                if not rel:
                    new_buckets.append(bucket)
                    continue
                p_stats = _compute_stats(bucket, rel)
                p_by_pts: Dict[int, List[str]] = {}
                for pid in bucket:
                    p_by_pts.setdefault(p_stats[pid]["points"], []).append(pid)
                for p_pts in sorted(p_by_pts.keys(), reverse=True):
                    sub = p_by_pts[p_pts]
                    if len(sub) == 1:
                        new_buckets.append(sub)
                    else:
                        new_buckets.extend(_resolve_tied_group(sub, rel, p_stats))
            buckets = new_buckets

    # 순위표 행 구성
    standings: List[Dict[str, Any]] = []
    tied_groups: List[Dict[str, Any]] = []
    current_rank = 1

    for bucket in buckets:
        is_tied = len(bucket) > 1
        if is_tied:
            tied_groups.append({"rank": current_rank, "playerIds": list(bucket)})
        for pid in bucket:
            st = total_stats[pid]
            standings.append(
                {
                    "rank": current_rank,
                    "tied": is_tied,
                    "playerId": pid,
                    "name": player_map[pid]["name"],
                    "played": st["played"],
                    "wins": st["wins"],
                    "draws": st["draws"],
                    "losses": st["losses"],
                    "points": st["points"],
                    "goalsFor": st["goalsFor"],
                    "goalsAgainst": st["goalsAgainst"],
                    "goalDiff": st["goalDiff"],
                    "regularPoints": regular_stats[pid]["points"],
                    "regularGoalDiff": regular_stats[pid]["goalDiff"],
                }
            )
        current_rank += len(bucket)

    total_matches = len(matches)
    completed_matches = sum(1 for m in matches if m.get("status") == "finished")
    remaining_matches = total_matches - completed_matches

    all_done = total_matches > 0 and remaining_matches == 0
    needs_playoff = all_done and len(tied_groups) > 0

    champion: Optional[Dict[str, Any]] = None
    if all_done and not needs_playoff and standings:
        champion = {
            "playerId": standings[0]["playerId"],
            "name": standings[0]["name"],
            "points": standings[0]["points"],
            "wins": standings[0]["wins"],
            "draws": standings[0]["draws"],
            "losses": standings[0]["losses"],
            "goalDiff": standings[0]["goalDiff"],
        }

    return {
        "standings": standings,
        "tiedGroups": tied_groups,
        "needsPlayoff": needs_playoff,
        "champion": champion,
        "totalMatches": total_matches,
        "completedMatches": completed_matches,
        "remainingMatches": remaining_matches,
    }


def generate_playoff_matches_for_ties(
    tied_groups: List[Dict[str, Any]],
    next_playoff_round: int,
) -> List[Dict[str, Any]]:
    """
    모든 순위 기준(승점 -> 미니리그 승자승 -> 미니리그 득실차 -> 전체 득실차)을
    적용해도 남아있는 동률 그룹들에 대해 순위 결정전 경기를 생성한다.
    """
    playoff_matches: List[Dict[str, Any]] = []
    for grp in tied_groups:
        pids = grp["playerIds"]
        if len(pids) >= 2:
            sub = generate_round_robin_matches(
                pids,
                stage="playoff",
                round_offset=next_playoff_round,
            )
            # 같은 결정전 라운드 번호로 통일 (3~4인 결정전 전체를 한 회차로 평가)
            for m in sub:
                m["round_num"] = next_playoff_round
            playoff_matches.extend(sub)
    return playoff_matches
