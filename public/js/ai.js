/**
 * 고블렛 고블러스 4단계 AI 엔진 (쉬움 / 보통 / 어려움 / 악몽)
 * - Minimax + Alpha-Beta 가지치기 + Transposition Table + Move Ordering
 * - 숨겨진 컵의 중첩 상태, 덮기 위협, 상대 즉시 승리 차단, 포크(이중 위협) 평가
 * - 불필요한 무작위 이동 배제
 */

import {
  WIN_LINES,
  applyMove,
  computeStateSignature,
  getLegalMoves,
  getTopCup,
  opponent,
} from './engine.js';

const INF = 1_000_000;
const WIN_SCORE = 100_000;
const CELL_WEIGHTS = [3, 2, 3, 2, 5, 2, 3, 2, 3]; // 중앙 > 코너 > 변

export const AI_DIFFICULTIES = {
  easy: { label: '쉬움', depth: 1, useDeepEval: false, timeBudgetMs: 80 },
  normal: { label: '보통', depth: 2, useDeepEval: false, timeBudgetMs: 220 },
  hard: { label: '어려움', depth: 3, useDeepEval: true, timeBudgetMs: 550 },
  nightmare: { label: '악몽', depth: 4, useDeepEval: true, timeBudgetMs: 1200 },
};

/**
 * 보드 평가 함수 (aiPlayer 관점).
 * deepEval=true일수록 숨겨진 컵의 잠재적 위협, 대형 컵 제어권, 이중 위협(포크)까지 정교하게 계산한다.
 */
function evaluateState(state, aiPlayer, deepEval) {
  const opp = opponent(aiPlayer);
  if (state.status === 'finished') {
    if (state.winner === aiPlayer) return WIN_SCORE;
    if (state.winner === opp) return -WIN_SCORE;
    return 0;
  }

  let score = 0;
  const board = state.board;

  // 1) 라인별 점유 및 위협도 평가
  let aiTwoCount = 0;
  let oppTwoCount = 0;

  for (const [a, b, c] of WIN_LINES) {
    const tops = [getTopCup(board, a), getTopCup(board, b), getTopCup(board, c)];
    let aiCnt = 0;
    let oppCnt = 0;
    let aiSizeSum = 0;
    let oppSizeSum = 0;
    let emptyCnt = 0;

    for (const t of tops) {
      if (!t) {
        emptyCnt++;
      } else if (t.owner === aiPlayer) {
        aiCnt++;
        aiSizeSum += t.size;
      } else {
        oppCnt++;
        oppSizeSum += t.size;
      }
    }

    if (aiCnt === 2 && oppCnt === 0) {
      aiTwoCount++;
      score += 45 + aiSizeSum * 4;
    } else if (oppCnt === 2 && aiCnt === 0) {
      oppTwoCount++;
      score -= 52 + oppSizeSum * 4;
    } else if (aiCnt === 2 && oppCnt === 1) {
      // 상대 컵이 소/중형이면 대형으로 덮어 3목 가능
      const blocker = tops.find((t) => t && t.owner === opp);
      if (blocker && blocker.size < 3) {
        score += deepEval ? 28 : 14;
      }
    } else if (oppCnt === 2 && aiCnt === 1) {
      const blocker = tops.find((t) => t && t.owner === aiPlayer);
      if (blocker && blocker.size < 3) {
        score -= deepEval ? 34 : 16;
      }
    } else if (aiCnt === 1 && emptyCnt === 2) {
      score += 8 + aiSizeSum * 2;
    } else if (oppCnt === 1 && emptyCnt === 2) {
      score -= 8 + oppSizeSum * 2;
    }
  }

  // 이중 위협(포크) 가중치
  if (deepEval) {
    if (aiTwoCount >= 2) score += 90;
    if (oppTwoCount >= 2) score -= 105;
  }

  // 2) 위치 가치 & 컵 크기 & 숨겨진 컵 중첩 상태 평가
  for (let i = 0; i < 9; i++) {
    const stack = board[i];
    if (stack.length === 0) continue;
    const top = stack[stack.length - 1];
    const posVal = CELL_WEIGHTS[i];

    if (top.owner === aiPlayer) {
      score += posVal * (top.size + 1) * 2;
    } else {
      score -= posVal * (top.size + 1) * 2;
    }

    if (deepEval && stack.length > 1) {
      const underneath = stack[stack.length - 2];
      // 내 컵 아래에 상대 컵이 숨겨져 있으면 이동 시 노출 위험(pin), 상대 컵 아래에 내 컵이 있으면 잠재 이점
      if (top.owner === aiPlayer && underneath.owner === opp) {
        score -= 6 + underneath.size * 2;
      } else if (top.owner === opp && underneath.owner === aiPlayer) {
        score += 7 + underneath.size * 2;
      } else if (top.owner === aiPlayer && underneath.owner === aiPlayer) {
        // 자기 컵을 자기 컵으로 덮는 것은 효율이 떨어짐
        score -= 5;
      }
    }
  }

  // 3) 예비 컵(특히 대형 컵) 보유 가치
  const aiRes = state.reserves[aiPlayer];
  const oppRes = state.reserves[opp];
  score += (aiRes[3] - oppRes[3]) * (deepEval ? 14 : 6);
  score += (aiRes[2] - oppRes[2]) * (deepEval ? 6 : 3);
  score += (aiRes[1] - oppRes[1]) * 2;

  return score;
}

/**
 * Alpha-Beta 효율을 높이기 위한 수 정렬 휴리스틱.
 */
function orderMoves(state, moves) {
  const board = state.board;
  return moves
    .map((m) => {
      let prio = 0;
      const dst = getTopCup(board, m.to);
      if (m.to === 4) prio += 12; // 중앙 선호
      else if (m.to === 0 || m.to === 2 || m.to === 6 || m.to === 8) prio += 6;

      if (m.type === 'place') {
        prio += m.size * 3;
        if (dst && dst.owner !== state.turn) prio += 14; // 상대 컵 덮기 우선 탐색
        if (dst && dst.owner === state.turn) prio -= 10; // 자기 컵 덮기 후순위
      } else {
        const src = getTopCup(board, m.from);
        if (dst && dst.owner !== state.turn) prio += 15;
        if (src) prio += src.size * 2;
      }
      return { move: m, prio };
    })
    .sort((a, b) => b.prio - a.prio)
    .map((x) => x.move);
}

/**
 * AI의 최선의 수를 계산하여 반환한다.
 * @param {object} state 현재 게임 상태
 * @param {'easy'|'normal'|'hard'|'nightmare'} difficulty 난이도
 * @returns {object|null} 선택된 합법 수
 */
export function chooseAIMove(state, difficulty = 'normal') {
  if (state.status !== 'playing') return null;
  const aiPlayer = state.turn;
  const legalMoves = getLegalMoves(state, aiPlayer);
  if (legalMoves.length === 0) return null;
  if (legalMoves.length === 1) return legalMoves[0];

  const cfg = AI_DIFFICULTIES[difficulty] || AI_DIFFICULTIES.normal;
  const ordered = orderMoves(state, legalMoves);

  // 1) 모든 난이도 공통: 즉시 승리 수가 있으면 즉시 선택
  for (const m of ordered) {
    const next = applyMove(state, aiPlayer, m);
    if (next.status === 'finished' && next.winner === aiPlayer) {
      return m;
    }
  }

  // 2) 쉬움(easy): 1-ply 평가 기반 + 자멸 수(상대 즉시 승리 허용) 회피, 최상위 후보 중 합리적 선택
  if (difficulty === 'easy') {
    const scored = ordered.map((m) => {
      const next = applyMove(state, aiPlayer, m);
      let val = evaluateState(next, aiPlayer, false);
      if (next.status === 'finished' && next.winner === opponent(aiPlayer)) {
        val = -WIN_SCORE;
      }
      return { move: m, score: val };
    });
    scored.sort((a, b) => b.score - a.score);
    // 최상위 2개 후보가 큰 차이 없을 때만 가볍게 변화(무작위 남발 방지)
    const bestScore = scored[0].score;
    const nearBest = scored.filter((x) => bestScore - x.score <= 6).slice(0, 2);
    return nearBest[state.moveCount % nearBest.length].move;
  }

  // 3) 보통/어려움/악몽: Iterative Deepening + Alpha-Beta + Transposition Table
  const startTime = Date.now();
  const tt = new Map();
  let bestMove = ordered[0];
  let timedOut = false;

  function alphabeta(node, depth, alpha, beta, maximizing) {
    if (Date.now() - startTime > cfg.timeBudgetMs) {
      timedOut = true;
      return evaluateState(node, aiPlayer, cfg.useDeepEval);
    }

    if (node.status === 'finished') {
      if (node.winner === aiPlayer) return WIN_SCORE + depth * 100;
      if (node.winner === opponent(aiPlayer)) return -WIN_SCORE - depth * 100;
      return 0;
    }

    if (depth === 0) {
      return evaluateState(node, aiPlayer, cfg.useDeepEval);
    }

    const sig = computeStateSignature(node);
    const cached = tt.get(sig);
    if (cached && cached.depth >= depth) {
      if (cached.flag === 'EXACT') return cached.value;
      if (cached.flag === 'LOWER') alpha = Math.max(alpha, cached.value);
      else if (cached.flag === 'UPPER') beta = Math.min(beta, cached.value);
      if (alpha >= beta) return cached.value;
    }

    const moves = orderMoves(node, getLegalMoves(node, node.turn));
    if (moves.length === 0) return 0;

    const origAlpha = alpha;
    let value;

    if (maximizing) {
      value = -INF;
      for (const m of moves) {
        const child = applyMove(node, node.turn, m);
        const childVal = alphabeta(child, depth - 1, alpha, beta, false);
        if (childVal > value) value = childVal;
        if (value > alpha) alpha = value;
        if (alpha >= beta || timedOut) break;
      }
    } else {
      value = INF;
      for (const m of moves) {
        const child = applyMove(node, node.turn, m);
        const childVal = alphabeta(child, depth - 1, alpha, beta, true);
        if (childVal < value) value = childVal;
        if (value < beta) beta = value;
        if (alpha >= beta || timedOut) break;
      }
    }

    if (!timedOut) {
      let flag = 'EXACT';
      if (value <= origAlpha) flag = 'UPPER';
      else if (value >= beta) flag = 'LOWER';
      if (tt.size < 40000) {
        tt.set(sig, { depth, value, flag });
      }
    }

    return value;
  }

  for (let d = 1; d <= cfg.depth; d++) {
    let iterBestMove = bestMove;
    let iterBestScore = -INF;
    let alpha = -INF;
    const beta = INF;

    // 이전 깊이의 최선 수를 맨 앞에 배치하여 가지치기 극대화
    const rootMoves = [
      bestMove,
      ...ordered.filter((m) => m !== bestMove),
    ];

    for (const m of rootMoves) {
      const child = applyMove(state, aiPlayer, m);
      const val = alphabeta(child, d - 1, alpha, beta, false);
      if (timedOut) break;
      if (val > iterBestScore) {
        iterBestScore = val;
        iterBestMove = m;
      }
      if (val > alpha) alpha = val;
    }

    if (!timedOut) {
      bestMove = iterBestMove;
      if (iterBestScore >= WIN_SCORE) break; // 필승 수 발견
    } else {
      break;
    }
  }

  return bestMove;
}
