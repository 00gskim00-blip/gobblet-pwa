/**
 * Gobblet Gobblers (고블렛 고블러스) 프론트엔드 순수 게임 규칙 엔진.
 * UI와 완전히 분리되어 오프라인 AI 대전, 오프라인 2인용, 클라이언트 검증에 사용된다.
 */

export const PLAYERS = ['blue', 'red'];
export const SIZES = [1, 2, 3]; // 1: 소형, 2: 중형, 3: 대형
export const WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];
export const MAX_MOVES_DRAW = 60;

export function opponent(player) {
  return player === 'blue' ? 'red' : 'blue';
}

export function cloneState(state) {
  return {
    board: state.board.map((stack) => stack.map((c) => ({ owner: c.owner, size: c.size }))),
    reserves: {
      blue: { ...state.reserves.blue },
      red: { ...state.reserves.red },
    },
    turn: state.turn,
    status: state.status,
    winner: state.winner,
    winLine: state.winLine ? [...state.winLine] : null,
    winReason: state.winReason,
    moveCount: state.moveCount,
    lastMove: state.lastMove ? { ...state.lastMove } : null,
    positionCounts: { ...state.positionCounts },
    scores: { ...state.scores },
  };
}

export function createInitialState(startingPlayer = 'blue') {
  const start = PLAYERS.includes(startingPlayer) ? startingPlayer : 'blue';
  const state = {
    board: Array.from({ length: 9 }, () => []),
    reserves: {
      blue: { 1: 2, 2: 2, 3: 2 },
      red: { 1: 2, 2: 2, 3: 2 },
    },
    turn: start,
    status: 'playing',
    winner: null,
    winLine: null,
    winReason: null,
    moveCount: 0,
    lastMove: null,
    positionCounts: {},
    scores: { blue: 0, red: 0 },
  };
  state.positionCounts[computeStateSignature(state)] = 1;
  return state;
}

export function getTopCup(board, cell) {
  const stack = board[cell];
  return stack && stack.length > 0 ? stack[stack.length - 1] : null;
}

export function computeStateSignature(state) {
  const cells = state.board.map((stack) =>
    stack.map((c) => `${c.owner[0]}${c.size}`).join(',')
  );
  return `${state.turn}|${cells.join('|')}`;
}

export function findWinningLines(board) {
  const result = { blue: [], red: [] };
  for (const [a, b, c] of WIN_LINES) {
    const ta = getTopCup(board, a);
    const tb = getTopCup(board, b);
    const tc = getTopCup(board, c);
    if (ta && tb && tc && ta.owner === tb.owner && tb.owner === tc.owner) {
      result[ta.owner].push([a, b, c]);
    }
  }
  return result;
}

export function countVisibleCups(board) {
  const counts = { blue: 0, red: 0 };
  for (let i = 0; i < 9; i++) {
    const top = getTopCup(board, i);
    if (top) counts[top.owner] += 1;
  }
  return counts;
}

export function computeMatchScores(board, winner) {
  if (!PLAYERS.includes(winner)) return { blue: 0, red: 0 };
  const visible = countVisibleCups(board);
  const loser = opponent(winner);
  const margin = Math.max(1, visible[winner] - visible[loser]);
  return { [winner]: margin, [loser]: 0 };
}

export function validateMove(state, player, move) {
  if (state.status !== 'playing') {
    return { valid: false, reason: '이미 종료된 게임입니다.' };
  }
  if (player !== state.turn) {
    return { valid: false, reason: '현재 차례가 아닙니다.' };
  }
  if (!move || typeof move !== 'object') {
    return { valid: false, reason: '잘못된 이동 형식입니다.' };
  }

  const toCell = move.to;
  if (!Number.isInteger(toCell) || toCell < 0 || toCell > 8) {
    return { valid: false, reason: '유효하지 않은 목표 칸입니다.' };
  }

  const targetTop = getTopCup(state.board, toCell);

  if (move.type === 'place') {
    const size = Number(move.size);
    if (!SIZES.includes(size)) {
      return { valid: false, reason: '유효하지 않은 컵 크기입니다.' };
    }
    if ((state.reserves[player][size] || 0) <= 0) {
      return { valid: false, reason: '해당 크기의 남은 컵이 없습니다.' };
    }
    if (targetTop && size <= targetTop.size) {
      return { valid: false, reason: '더 큰 컵으로만 덮을 수 있습니다.' };
    }
    return { valid: true, reason: '' };
  }

  if (move.type === 'move') {
    const fromCell = move.from;
    if (!Number.isInteger(fromCell) || fromCell < 0 || fromCell > 8) {
      return { valid: false, reason: '유효하지 않은 출발 칸입니다.' };
    }
    if (fromCell === toCell) {
      return { valid: false, reason: '같은 칸으로 이동할 수 없습니다.' };
    }
    const srcTop = getTopCup(state.board, fromCell);
    if (!srcTop) {
      return { valid: false, reason: '출발 칸에 컵이 없습니다.' };
    }
    if (srcTop.owner !== player) {
      return { valid: false, reason: '상대방의 컵은 이동할 수 없습니다.' };
    }
    if (targetTop && srcTop.size <= targetTop.size) {
      return { valid: false, reason: '더 큰 컵으로만 덮을 수 있습니다.' };
    }
    return { valid: true, reason: '' };
  }

  return { valid: false, reason: '알 수 없는 행동 유형입니다.' };
}

export function getLegalMoves(state, player = state.turn) {
  if (state.status !== 'playing') return [];
  const moves = [];

  for (const size of SIZES) {
    if ((state.reserves[player][size] || 0) > 0) {
      for (let to = 0; to < 9; to++) {
        const top = getTopCup(state.board, to);
        if (!top || size > top.size) {
          moves.push({ type: 'place', size, to });
        }
      }
    }
  }

  for (let from = 0; from < 9; from++) {
    const src = getTopCup(state.board, from);
    if (src && src.owner === player) {
      for (let to = 0; to < 9; to++) {
        if (to === from) continue;
        const dst = getTopCup(state.board, to);
        if (!dst || src.size > dst.size) {
          moves.push({ type: 'move', from, to });
        }
      }
    }
  }

  return moves;
}

export function applyMove(state, player, move) {
  const check = validateMove(state, player, move);
  if (!check.valid) {
    throw new Error(check.reason);
  }

  const next = cloneState(state);
  const opp = opponent(player);

  if (move.type === 'place') {
    const size = Number(move.size);
    next.reserves[player][size] -= 1;
    next.board[move.to].push({ owner: player, size });
    next.lastMove = { player, type: 'place', size, to: move.to };
  } else {
    const cup = next.board[move.from].pop();
    next.board[move.to].push(cup);
    next.lastMove = { player, type: 'move', from: move.from, to: move.to, size: cup.size };
  }

  next.moveCount += 1;

  const lines = findWinningLines(next.board);
  const playerWins = lines[player].length > 0;
  const oppWins = lines[opp].length > 0;

  if (oppWins) {
    next.status = 'finished';
    next.winner = opp;
    next.winLine = lines[opp][0];
    next.winReason = playerWins ? 'uncovered_opponent_win' : 'three_in_a_row';
    next.scores = computeMatchScores(next.board, opp);
    return next;
  }

  if (playerWins) {
    next.status = 'finished';
    next.winner = player;
    next.winLine = lines[player][0];
    next.winReason = 'three_in_a_row';
    next.scores = computeMatchScores(next.board, player);
    return next;
  }

  next.turn = opp;
  const sig = computeStateSignature(next);
  next.positionCounts[sig] = (next.positionCounts[sig] || 0) + 1;

  if (next.positionCounts[sig] >= 3) {
    next.status = 'finished';
    next.winner = 'draw';
    next.winReason = 'threefold_repetition';
    next.scores = { blue: 0, red: 0 };
    return next;
  }

  if (next.moveCount >= MAX_MOVES_DRAW) {
    next.status = 'finished';
    next.winner = 'draw';
    next.winReason = 'max_moves';
    next.scores = { blue: 0, red: 0 };
    return next;
  }

  if (getLegalMoves(next, opp).length === 0) {
    next.status = 'finished';
    next.winner = 'draw';
    next.winReason = 'no_legal_moves';
    next.scores = { blue: 0, red: 0 };
    return next;
  }

  return next;
}

/**
 * UI 표시용 공개 보드 뷰 생성.
 * 숨겨진 컵 규칙 준수: 각 칸의 가장 위에 드러난 컵만 반환한다.
 */
export function getVisibleBoard(state) {
  return state.board.map((_, idx) => getTopCup(state.board, idx));
}
