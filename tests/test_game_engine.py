import unittest
from server.game_engine import (
    apply_move,
    create_initial_state,
    get_top_cup,
    to_public_view,
    validate_move,
)


class TestGameEngine(unittest.TestCase):
    def test_cover_opponent_cup_and_uncover_on_move(self):
        """상대 컵을 더 큰 컵으로 덮고, 다시 이동하면 아래 숨겨진 컵이 드러나야 한다."""
        state = create_initial_state("blue")
        state = apply_move(state, "blue", {"type": "place", "size": 1, "to": 4})
        state = apply_move(state, "red", {"type": "place", "size": 2, "to": 4})

        self.assertEqual(len(state["board"][4]), 2)
        self.assertEqual(get_top_cup(state["board"], 4), {"owner": "red", "size": 2})

        # 공개 뷰에는 가장 위 컵만 노출되고 숨겨진 컵은 노출되지 않아야 함
        pub = to_public_view(state)
        self.assertNotIn("board", pub)
        self.assertEqual(pub["visibleBoard"][4], {"owner": "red", "size": 2})

        state = apply_move(state, "blue", {"type": "place", "size": 1, "to": 0})
        state = apply_move(state, "red", {"type": "move", "from": 4, "to": 1})

        self.assertEqual(get_top_cup(state["board"], 4), {"owner": "blue", "size": 1})
        self.assertEqual(get_top_cup(state["board"], 1), {"owner": "red", "size": 2})

    def test_cover_own_cup_and_reject_smaller_or_equal(self):
        """자기 컵도 더 큰 컵으로 덮을 수 있으며, 같거나 작은 컵으로는 덮을 수 없다."""
        state = create_initial_state("blue")
        state = apply_move(state, "blue", {"type": "place", "size": 2, "to": 0})
        state = apply_move(state, "red", {"type": "place", "size": 1, "to": 8})

        ok, _ = validate_move(state, "blue", {"type": "place", "size": 2, "to": 0})
        self.assertFalse(ok)

        ok, _ = validate_move(state, "blue", {"type": "place", "size": 1, "to": 0})
        self.assertFalse(ok)

        ok, _ = validate_move(state, "blue", {"type": "place", "size": 3, "to": 0})
        self.assertTrue(ok)
        state = apply_move(state, "blue", {"type": "place", "size": 3, "to": 0})
        self.assertEqual(len(state["board"][0]), 2)
        self.assertEqual(get_top_cup(state["board"], 0), {"owner": "blue", "size": 3})

    def test_uncovered_opponent_three_in_a_row_wins(self):
        """컵을 이동할 때 아래 숨겨진 상대방 컵이 드러나 3목이 완성되면 상대방이 승리한다."""
        s = create_initial_state("red")
        s = apply_move(s, "red", {"type": "place", "size": 1, "to": 0})
        s = apply_move(s, "blue", {"type": "place", "size": 2, "to": 0})
        s = apply_move(s, "red", {"type": "place", "size": 1, "to": 1})
        s = apply_move(s, "blue", {"type": "place", "size": 1, "to": 3})
        s = apply_move(s, "red", {"type": "place", "size": 2, "to": 2})
        s = apply_move(s, "blue", {"type": "place", "size": 1, "to": 4})
        s = apply_move(s, "red", {"type": "place", "size": 2, "to": 8})

        # Blue가 0->5 이동 시 Blue 3-4-5와 Red 0-1-2가 동시에 완성 -> 공식 규칙상 Red 승리
        s = apply_move(s, "blue", {"type": "move", "from": 0, "to": 5})
        self.assertEqual(s["status"], "finished")
        self.assertEqual(s["winner"], "red")
        self.assertEqual(s["winReason"], "uncovered_opponent_win")

    def test_threefold_repetition_draw(self):
        """동일한 보드 상태+차례가 3회 반복되면 무승부로 종료된다."""
        s = create_initial_state("blue")
        s = apply_move(s, "blue", {"type": "place", "size": 2, "to": 0})
        s = apply_move(s, "red", {"type": "place", "size": 2, "to": 8})

        for _ in range(2):
            s = apply_move(s, "blue", {"type": "move", "from": 0, "to": 1})
            s = apply_move(s, "red", {"type": "move", "from": 8, "to": 7})
            s = apply_move(s, "blue", {"type": "move", "from": 1, "to": 0})
            s = apply_move(s, "red", {"type": "move", "from": 7, "to": 8})

        self.assertEqual(s["status"], "finished")
        self.assertEqual(s["winner"], "draw")
        self.assertEqual(s["winReason"], "threefold_repetition")


if __name__ == "__main__":
    unittest.main()
