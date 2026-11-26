import unittest
from server.league_engine import (
    calculate_standings,
    generate_playoff_matches_for_ties,
    generate_round_robin_matches,
)


def _mk_players(names):
    return [{"id": f"p{i+1}", "name": n} for i, n in enumerate(names)]


def _mk_match(blue, red, winner, b_score, r_score, stage="regular", round_num=1):
    return {
        "stage": stage,
        "round_num": round_num,
        "blue_player_id": blue,
        "red_player_id": red,
        "status": "finished",
        "winner": winner,
        "blue_score": b_score,
        "red_score": r_score,
    }


class TestLeagueEngine(unittest.TestCase):
    def test_round_robin_match_counts(self):
        """2명=1경기, 3명=3경기, 4명=6경기 및 모든 쌍 1회 대결 검증."""
        for n, expected in [(2, 1), (3, 3), (4, 6)]:
            pids = [f"p{i+1}" for i in range(n)]
            matches = generate_round_robin_matches(pids)
            self.assertEqual(len(matches), expected)
            pairs = {tuple(sorted([m["blue_player_id"], m["red_player_id"]])) for m in matches}
            self.assertEqual(len(pairs), expected)

    def test_three_way_tie_resolved_by_mini_league_goal_diff(self):
        """4명 리그에서 3명(A,B,C)이 승점 6 동률 -> 미니 리그 득실차 및 재귀 미니 리그로 순위 결정."""
        players = _mk_players(["A", "B", "C", "D"])
        matches = [
            _mk_match("p1", "p2", "blue", 3, 0),  # A > B (+3)
            _mk_match("p2", "p3", "blue", 2, 0),  # B > C (+2)
            _mk_match("p3", "p1", "blue", 1, 0),  # C > A (+1)
            _mk_match("p1", "p4", "blue", 1, 0),
            _mk_match("p2", "p4", "blue", 1, 0),
            _mk_match("p3", "p4", "blue", 5, 0),  # 전체 득실은 C가 높지만 미니 리그가 우선
        ]
        res = calculate_standings(players, matches)
        self.assertEqual([r["name"] for r in res["standings"]], ["A", "B", "C", "D"])
        self.assertFalse(res["needsPlayoff"])
        self.assertEqual(res["champion"]["name"], "A")

    def test_three_way_tie_resolved_by_overall_goal_diff(self):
        """3명 동률에서 승점·미니 승자승·미니 득실차 모두 동일 -> 전체 경기 득실차로 결정."""
        players = _mk_players(["A", "B", "C", "D"])
        matches = [
            _mk_match("p1", "p2", "blue", 1, 0),
            _mk_match("p2", "p3", "blue", 1, 0),
            _mk_match("p3", "p1", "blue", 1, 0),
            _mk_match("p1", "p4", "blue", 4, 0),
            _mk_match("p2", "p4", "blue", 2, 0),
            _mk_match("p3", "p4", "blue", 1, 0),
        ]
        res = calculate_standings(players, matches)
        self.assertEqual([r["name"] for r in res["standings"]], ["A", "B", "C", "D"])
        self.assertFalse(res["needsPlayoff"])
        self.assertEqual(res["champion"]["name"], "A")

    def test_three_way_complete_tie_triggers_playoff_no_co_champion(self):
        """3명 리그 완전 동률 시 공동 우승 금지 -> 순위 결정전 자동 생성 및 해소 검증."""
        players = _mk_players(["A", "B", "C"])
        matches = [
            _mk_match("p1", "p2", "blue", 2, 0),
            _mk_match("p2", "p3", "blue", 2, 0),
            _mk_match("p3", "p1", "blue", 2, 0),
        ]
        res = calculate_standings(players, matches)
        self.assertIsNone(res["champion"])
        self.assertTrue(res["needsPlayoff"])
        self.assertEqual(len(res["tiedGroups"]), 1)
        self.assertEqual(set(res["tiedGroups"][0]["playerIds"]), {"p1", "p2", "p3"})

        playoffs = generate_playoff_matches_for_ties(res["tiedGroups"], next_playoff_round=1)
        self.assertEqual(len(playoffs), 3)

        playoff_results = [
            _mk_match("p1", "p2", "blue", 2, 0, stage="playoff", round_num=1),
            _mk_match("p1", "p3", "blue", 1, 0, stage="playoff", round_num=1),
            _mk_match("p2", "p3", "blue", 1, 0, stage="playoff", round_num=1),
        ]
        final_res = calculate_standings(players, matches + playoff_results)
        self.assertFalse(final_res["needsPlayoff"])
        self.assertEqual([r["name"] for r in final_res["standings"]], ["A", "B", "C"])
        self.assertEqual(final_res["champion"]["name"], "A")

    def test_four_way_complete_tie_triggers_playoff(self):
        """4명 리그에서 4명 전원 승점/승자승/득실차 완전 동률 -> 4인 순위 결정전(6경기) 생성."""
        players = _mk_players(["A", "B", "C", "D"])
        matches = [
            _mk_match("p1", "p2", "draw", 0, 0),
            _mk_match("p1", "p3", "draw", 0, 0),
            _mk_match("p1", "p4", "draw", 0, 0),
            _mk_match("p2", "p3", "draw", 0, 0),
            _mk_match("p2", "p4", "draw", 0, 0),
            _mk_match("p3", "p4", "draw", 0, 0),
        ]
        res = calculate_standings(players, matches)
        self.assertIsNone(res["champion"])
        self.assertTrue(res["needsPlayoff"])
        self.assertEqual(len(res["tiedGroups"]), 1)
        self.assertEqual(len(res["tiedGroups"][0]["playerIds"]), 4)

        playoffs = generate_playoff_matches_for_ties(res["tiedGroups"], next_playoff_round=1)
        self.assertEqual(len(playoffs), 6)


if __name__ == "__main__":
    unittest.main()
