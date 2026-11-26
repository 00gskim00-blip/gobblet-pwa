import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyMove,
  createInitialState,
  getTopCup,
  getVisibleBoard,
  validateMove,
} from '../public/js/engine.js';
import { chooseAIMove } from '../public/js/ai.js';

test('프론트엔드 엔진: 컵 덮기, 이동 시 숨겨진 컵 드러남, 공개 뷰 검증', () => {
  let s = createInitialState('blue');
  s = applyMove(s, 'blue', { type: 'place', size: 1, to: 4 });
  s = applyMove(s, 'red', { type: 'place', size: 2, to: 4 });

  const visible = getVisibleBoard(s);
  assert.deepEqual(visible[4], { owner: 'red', size: 2 });
  assert.equal(s.board[4].length, 2);

  s = applyMove(s, 'blue', { type: 'place', size: 1, to: 0 });
  s = applyMove(s, 'red', { type: 'move', from: 4, to: 1 });

  assert.deepEqual(getTopCup(s.board, 4), { owner: 'blue', size: 1 });
  assert.deepEqual(getTopCup(s.board, 1), { owner: 'red', size: 2 });
});

test('AI 4단계(쉬움/보통/어려움/악몽) 모두 즉시 승리 수를 포착한다', () => {
  let s = createInitialState('blue');
  s = applyMove(s, 'blue', { type: 'place', size: 1, to: 6 });
  s = applyMove(s, 'red', { type: 'place', size: 2, to: 0 });
  s = applyMove(s, 'blue', { type: 'place', size: 1, to: 7 });
  s = applyMove(s, 'red', { type: 'place', size: 2, to: 1 });
  s = applyMove(s, 'blue', { type: 'place', size: 2, to: 4 });
  // 이제 red 차례: 2번 칸에 놓으면 즉시 승리!
  for (const diff of ['easy', 'normal', 'hard', 'nightmare']) {
    const move = chooseAIMove(s, diff);
    assert.ok(move, `${diff} AI가 수를 반환해야 함`);
    assert.equal(validateMove(s, 'red', move).valid, true);
    const next = applyMove(s, 'red', move);
    assert.equal(next.winner, 'red', `${diff} AI는 즉시 승리 수를 선택해야 함`);
  }
});

test('보통/어려움/악몽 AI는 상대방의 1수 승리 위협을 차단한다', () => {
  let s = createInitialState('blue');
  s = applyMove(s, 'blue', { type: 'place', size: 2, to: 0 });
  s = applyMove(s, 'red', { type: 'place', size: 1, to: 8 });
  s = applyMove(s, 'blue', { type: 'place', size: 2, to: 1 });
  // 이제 red 차례: blue가 2번에 놓으면 즉시 승리하므로 2번을 막거나 0/1번을 대형으로 덮어야 함
  for (const diff of ['normal', 'hard', 'nightmare']) {
    const move = chooseAIMove(s, diff);
    assert.ok(move);
    const afterAI = applyMove(s, 'red', move);
    // 다음 턴에 blue가 0-1-2로 즉시 승리할 수 없어야 함
    const blueCanWin012 = afterAI.board[2].length === 0 &&
      getTopCup(afterAI.board, 0)?.owner === 'blue' &&
      getTopCup(afterAI.board, 1)?.owner === 'blue';
    assert.equal(blueCanWin012, false, `${diff} AI는 0-1-2 승리 위협을 차단해야 함`);
  }
});
