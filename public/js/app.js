/**
 * Gobblet Gobblers (고블렛 고블러스) PWA 메인 UI 컨트롤러.
 * 게임 규칙(engine.js), AI(ai.js), 네트워크(network.js)와 분리된 순수 UI/상태 조율 계층.
 *
 * 숨겨진 컵 표시 규칙 준수:
 * - 보드 셀 DOM에는 오직 visibleBoard[cell] (가장 위 컵 1개)만 렌더링한다.
 * - 숨겨진 컵은 화면/DOM에 어떠한 배지나 텍스트로도 노출하지 않는다.
 */

import {
  applyMove,
  createInitialState,
  getVisibleBoard,
} from './engine.js';
import { AI_DIFFICULTIES, chooseAIMove } from './ai.js';
import { RealtimeSocket, apiRequest } from './network.js';

const SIZE_LABELS = { 1: '소형', 2: '중형', 3: '대형' };
const STORAGE_KEYS = {
  offlineSession: 'gg_offline_session_v1',
  onlineRoom: 'gg_online_room_v1',
  onlineLeague: 'gg_online_league_v1',
};

const appState = {
  mode: null, // 'ai' | 'local' | 'online_room' | 'online_league'
  aiDifficulty: 'easy',
  leagueMaxPlayers: 4,
  localState: null, // 오프라인(AI/2P) 전체 게임 상태
  aiThinking: false,
  selected: null, // { type: 'place', size } | { type: 'move', from } | null

  // 온라인 친구 대전 세션
  roomSession: null, // { code, color, playerId, token }
  roomData: null,
  roomSocket: null,

  // 온라인 리그 세션
  leagueSession: null, // { code, playerId, token }
  leagueData: null,
  leagueSocket: null,
  activeLeagueMatchId: null,
  championShownForCode: null,

  deferredInstallPrompt: null,
};

// DOM 캐시
const $ = (id) => document.getElementById(id);

const views = {
  menu: $('view-menu'),
  onlineLobby: $('view-online-lobby'),
  game: $('view-game'),
  leagueLobby: $('view-league-lobby'),
  leagueDashboard: $('view-league-dashboard'),
  champion: $('view-champion'),
};

function showView(name) {
  Object.entries(views).forEach(([k, el]) => {
    el.classList.toggle('active', k === name);
  });
  $('btn-back-home').classList.toggle('hidden', name === 'menu');
}

function showToast(message, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`코드(${text})가 복사되었습니다.`, 'success');
  } catch {
    showToast(`코드: ${text} (직접 복사해 주세요)`, 'info');
  }
}

// ---------- 네트워크 상태 & PWA 설치 ----------

function updateNetworkStatus() {
  const online = navigator.onLine;
  const badge = $('network-badge');
  badge.textContent = online ? '온라인' : '오프라인';
  badge.className = `status-pill ${online ? 'online' : 'offline'}`;

  document.querySelectorAll('.online-only').forEach((btn) => {
    btn.disabled = !online;
    btn.title = online ? '' : '오프라인 상태에서는 사용할 수 없습니다.';
  });
}

function registerPWA() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    appState.deferredInstallPrompt = e;
    $('btn-install-pwa').classList.remove('hidden');
  });

  $('btn-install-pwa').addEventListener('click', async () => {
    if (!appState.deferredInstallPrompt) return;
    appState.deferredInstallPrompt.prompt();
    await appState.deferredInstallPrompt.userChoice;
    appState.deferredInstallPrompt = null;
    $('btn-install-pwa').classList.add('hidden');
  });
}

// ---------- 오프라인 상태 저장/복구 ----------

function saveOfflineSession() {
  if ((appState.mode === 'ai' || appState.mode === 'local') && appState.localState) {
    localStorage.setItem(
      STORAGE_KEYS.offlineSession,
      JSON.stringify({
        mode: appState.mode,
        aiDifficulty: appState.aiDifficulty,
        state: appState.localState,
      })
    );
  }
}

function clearOfflineSession() {
  localStorage.removeItem(STORAGE_KEYS.offlineSession);
}

// ---------- 공용 게임 뷰 렌더링 ----------

function getCurrentGameView() {
  if (appState.mode === 'ai' || appState.mode === 'local') {
    const s = appState.localState;
    return {
      visibleBoard: getVisibleBoard(s),
      reserves: s.reserves,
      turn: s.turn,
      status: s.status,
      winner: s.winner,
      winLine: s.winLine,
      winReason: s.winReason,
      moveCount: s.moveCount,
      lastMove: s.lastMove,
      myColor: appState.mode === 'ai' ? 'blue' : s.turn,
      canAct:
        s.status === 'playing' &&
        (appState.mode === 'local' || (appState.mode === 'ai' && s.turn === 'blue' && !appState.aiThinking)),
      blueName: appState.mode === 'ai' ? '나 (파란색)' : '파란색 플레이어',
      redName:
        appState.mode === 'ai'
          ? `AI (${AI_DIFFICULTIES[appState.aiDifficulty].label})`
          : '빨간색 플레이어',
      blueConn: null,
      redConn: null,
      drawOfferBy: null,
      rematchVotes: [],
    };
  }

  if (appState.mode === 'online_room' && appState.roomData) {
    const r = appState.roomData;
    const g = r.game;
    const myColor = appState.roomSession?.color;
    const bothJoined = Boolean(r.players.blue && r.players.red);
    return {
      ...g,
      myColor,
      canAct: bothJoined && g.status === 'playing' && g.turn === myColor,
      blueName: r.players.blue ? r.players.blue.name : '파란색 (대기)',
      redName: r.players.red ? r.players.red.name : '상대방 대기 중...',
      blueConn: r.players.blue ? r.players.blue.connected : false,
      redConn: r.players.red ? r.players.red.connected : null,
      drawOfferBy: r.drawOfferBy,
      rematchVotes: r.rematchVotes || [],
      bothJoined,
    };
  }

  if (appState.mode === 'online_league' && appState.leagueData && appState.activeLeagueMatchId) {
    const match = appState.leagueData.matches.find((m) => m.id === appState.activeLeagueMatchId);
    if (!match) return null;
    const g = match.game;
    const myId = appState.leagueSession?.playerId;
    const myColor =
      myId === match.bluePlayerId ? 'blue' : myId === match.redPlayerId ? 'red' : null;
    const pBlue = appState.leagueData.players.find((p) => p.id === match.bluePlayerId);
    const pRed = appState.leagueData.players.find((p) => p.id === match.redPlayerId);
    return {
      ...g,
      myColor,
      canAct: Boolean(myColor) && g.status === 'playing' && g.turn === myColor,
      blueName: match.bluePlayerName,
      redName: match.redPlayerName,
      blueConn: pBlue ? pBlue.connected : false,
      redConn: pRed ? pRed.connected : false,
      drawOfferBy: match.drawOfferBy,
      rematchVotes: [],
      matchMeta: match,
    };
  }

  return null;
}

function getWinReasonText(reason) {
  switch (reason) {
    case 'three_in_a_row':
      return '가로·세로·대각선 3줄을 완성했습니다.';
    case 'uncovered_opponent_win':
      return '컵 이동으로 숨겨져 있던 상대방의 3줄이 드러났습니다.';
    case 'threefold_repetition':
      return '동일한 보드 상태가 3회 반복되어 무승부 처리되었습니다.';
    case 'max_moves':
      return '최대 수(60수)에 도달하여 무승부 처리되었습니다.';
    case 'mutual_draw':
      return '양측 합의로 무승부가 확정되었습니다.';
    case 'resign':
      return '상대방의 기권으로 경기가 종료되었습니다.';
    default:
      return '경기가 종료되었습니다.';
  }
}

function renderReserveTray(color, view) {
  const container = $(`reserve-${color}`);
  container.innerHTML = '';
  const reserves = view.reserves[color];

  [3, 2, 1].forEach((size) => {
    const count = reserves[size] ?? reserves[String(size)] ?? 0;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'reserve-item';
    const isMyTray = view.canAct && view.turn === color;
    const isSelected =
      appState.selected &&
      appState.selected.type === 'place' &&
      appState.selected.size === size &&
      view.turn === color;

    if (isSelected) btn.classList.add('selected');
    btn.disabled = !isMyTray || count <= 0;

    btn.innerHTML = `
      <span class="cup-mini ${color} size-${size}">${SIZE_LABELS[size][0]}</span>
      <span class="reserve-label">${SIZE_LABELS[size]}</span>
      <span class="reserve-count">${count}개</span>
    `;

    btn.addEventListener('click', () => {
      if (!isMyTray || count <= 0) return;
      if (isSelected) {
        appState.selected = null;
      } else {
        appState.selected = { type: 'place', size };
      }
      renderGameView();
    });

    container.appendChild(btn);
  });
}

function isLegalTargetForSelection(cellIndex, view) {
  if (!appState.selected || !view.canAct) return false;
  const targetTop = view.visibleBoard[cellIndex];
  if (appState.selected.type === 'place') {
    return !targetTop || appState.selected.size > targetTop.size;
  }
  if (appState.selected.type === 'move') {
    if (appState.selected.from === cellIndex) return false;
    const srcTop = view.visibleBoard[appState.selected.from];
    if (!srcTop) return false;
    return !targetTop || srcTop.size > targetTop.size;
  }
  return false;
}

function renderGameView() {
  const view = getCurrentGameView();
  if (!view) return;

  const isOnlineRoom = appState.mode === 'online_room';
  const isOnlineLeague = appState.mode === 'online_league';

  $('online-room-bar').classList.toggle('hidden', !isOnlineRoom && !isOnlineLeague);
  $('btn-new-game').classList.toggle('hidden', isOnlineRoom || isOnlineLeague);
  $('btn-back-to-league').classList.toggle('hidden', !isOnlineLeague);
  $('btn-restart-after-end').classList.toggle('hidden', isOnlineRoom || isOnlineLeague);

  if (isOnlineRoom && appState.roomSession) {
    $('room-mode-label').textContent = '친구 대전 방';
    $('room-code-display').textContent = appState.roomSession.code;
  } else if (isOnlineLeague && appState.leagueSession) {
    const m = view.matchMeta;
    const stageTxt = m?.stage === 'playoff' ? `순위 결정전 #${m.roundNum}` : `정규 ${m?.roundNum}R`;
    $('room-mode-label').textContent = `리그 경기 (${stageTxt})`;
    $('room-code-display').textContent = appState.leagueSession.code;
  }

  // 플레이어 이름 & 접속 배지
  $('blue-player-name').textContent = view.blueName;
  $('red-player-name').textContent = view.redName;
  $('blue-role-label').textContent = view.myColor === 'blue' && (isOnlineRoom || isOnlineLeague) ? '나 (파랑)' : '파란색';
  $('red-role-label').textContent = view.myColor === 'red' && (isOnlineRoom || isOnlineLeague) ? '나 (빨강)' : '빨간색';

  ['blue', 'red'].forEach((c) => {
    const connVal = c === 'blue' ? view.blueConn : view.redConn;
    const badge = $(`${c}-conn-badge`);
    if (connVal === null || connVal === undefined) {
      badge.classList.add('hidden');
    } else {
      badge.classList.remove('hidden');
      badge.textContent = connVal ? '접속중' : '연결끊김';
      badge.classList.toggle('off', !connVal);
    }
    $(`panel-${c}`).classList.toggle('active-turn', view.status === 'playing' && view.turn === c);
  });

  // 무승부 / 기권 컨트롤 (온라인)
  const canOnlineControl = (isOnlineRoom && view.bothJoined) || (isOnlineLeague && Boolean(view.myColor));
  const showDrawOffer = canOnlineControl && view.status === 'playing' && view.drawOfferBy !== view.myColor;
  const showDrawAccept =
    canOnlineControl && view.status === 'playing' && view.drawOfferBy && view.drawOfferBy !== view.myColor;
  $('btn-draw-offer').classList.toggle('hidden', !showDrawOffer || showDrawAccept);
  $('btn-draw-accept').classList.toggle('hidden', !showDrawAccept);
  $('btn-resign').classList.toggle('hidden', !canOnlineControl || view.status !== 'playing');

  // 차례 표시
  const turnEl = $('turn-indicator');
  if (view.status === 'finished') {
    turnEl.className = 'turn-indicator finished';
    if (view.winner === 'draw') turnEl.textContent = '무승부로 종료';
    else turnEl.textContent = `${view.winner === 'blue' ? view.blueName : view.redName} 승리!`;
  } else if (isOnlineRoom && !view.bothJoined) {
    turnEl.className = 'turn-indicator blue';
    turnEl.textContent = '상대방 참가 대기 중...';
  } else if (appState.aiThinking) {
    turnEl.className = 'turn-indicator red';
    turnEl.textContent = 'AI가 다음 수를 계산 중...';
  } else {
    turnEl.className = `turn-indicator ${view.turn}`;
    const who = view.turn === 'blue' ? view.blueName : view.redName;
    turnEl.textContent = `${who} 차례`;
  }

  // 종료 배너
  const resultBanner = $('game-result-banner');
  if (view.status === 'finished') {
    resultBanner.classList.remove('hidden');
    if (view.winner === 'draw') {
      $('result-title').textContent = '무승부!';
    } else {
      const winnerName = view.winner === 'blue' ? view.blueName : view.redName;
      $('result-title').textContent = `${winnerName} 승리!`;
    }
    $('result-subtitle').textContent = getWinReasonText(view.winReason);

    const rematchBtn = $('btn-rematch');
    if (isOnlineRoom) {
      rematchBtn.classList.remove('hidden');
      const voted = view.rematchVotes.includes(view.myColor);
      rematchBtn.disabled = voted;
      rematchBtn.textContent = voted ? '상대방 재대결 수락 대기 중...' : '재대결 요청';
    } else {
      rematchBtn.classList.add('hidden');
    }
  } else {
    resultBanner.classList.add('hidden');
  }

  // 컵 재고 렌더
  renderReserveTray('blue', view);
  renderReserveTray('red', view);

  // 3x3 보드 렌더 (오직 visibleBoard[i] 최상단 컵 1개만 DOM에 표시, 숨겨진 컵은 절대 표시하지 않음)
  const boardEl = $('game-board');
  boardEl.innerHTML = '';

  for (let i = 0; i < 9; i++) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'board-cell';
    cell.dataset.cell = String(i);
    cell.setAttribute('aria-label', `${Math.floor(i / 3) + 1}행 ${(i % 3) + 1}열`);

    const topCup = view.visibleBoard[i];
    const isSelectedFrom =
      appState.selected && appState.selected.type === 'move' && appState.selected.from === i;
    const isLegal = isLegalTargetForSelection(i, view);
    const isWinCell = Array.isArray(view.winLine) && view.winLine.includes(i);
    const isLast = view.lastMove && view.lastMove.to === i;

    if (isSelectedFrom) cell.classList.add('selected');
    if (isLegal) cell.classList.add('legal-target');
    if (isWinCell) cell.classList.add('win-cell');
    if (isLast) cell.classList.add('last-move');

    if (topCup) {
      const cupEl = document.createElement('div');
      cupEl.className = `cup ${topCup.owner} size-${topCup.size}`;
      cupEl.textContent = SIZE_LABELS[topCup.size][0];
      cell.appendChild(cupEl);
    }

    cell.addEventListener('click', () => handleCellClick(i, view));
    boardEl.appendChild(cell);
  }

  // 선택 안내 문구
  const hint = $('selection-hint');
  if (view.status === 'finished') {
    hint.textContent = '경기가 종료되었습니다.';
  } else if (!view.canAct) {
    hint.textContent =
      isOnlineRoom && !view.bothJoined
        ? '친구에게 방 코드를 공유해 입장을 기다리세요.'
        : '상대방의 차례입니다.';
  } else if (!appState.selected) {
    hint.textContent = '남은 컵을 선택해 배치하거나, 보드 위 자기 컵을 눌러 이동하세요.';
  } else if (appState.selected.type === 'place') {
    hint.textContent = `${SIZE_LABELS[appState.selected.size]} 컵을 놓을 초록색 칸을 선택하세요.`;
  } else {
    hint.textContent = '선택한 컵을 이동할 초록색 칸을 선택하세요.';
  }
}

function handleCellClick(cellIndex, view) {
  if (!view.canAct) return;
  const topCup = view.visibleBoard[cellIndex];

  // 이미 선택된 상태에서 합법 목표 칸 클릭 -> 이동 실행
  if (appState.selected && isLegalTargetForSelection(cellIndex, view)) {
    const move =
      appState.selected.type === 'place'
        ? { type: 'place', size: appState.selected.size, to: cellIndex }
        : { type: 'move', from: appState.selected.from, to: cellIndex };
    appState.selected = null;
    executeMove(move);
    return;
  }

  // 같은 출발 칸 다시 클릭 -> 선택 해제
  if (appState.selected && appState.selected.type === 'move' && appState.selected.from === cellIndex) {
    appState.selected = null;
    renderGameView();
    return;
  }

  // 자기 컵 선택 -> 이동 출발지로 지정
  if (topCup && topCup.owner === view.turn) {
    appState.selected = { type: 'move', from: cellIndex };
    renderGameView();
    return;
  }

  if (appState.selected) {
    showToast('그 칸에는 놓을 수 없습니다. 더 큰 컵으로만 덮을 수 있습니다.', 'error');
  }
}

function executeMove(move) {
  if (appState.mode === 'ai' || appState.mode === 'local') {
    try {
      appState.localState = applyMove(appState.localState, appState.localState.turn, move);
      saveOfflineSession();
      renderGameView();

      if (appState.mode === 'ai' && appState.localState.status === 'playing' && appState.localState.turn === 'red') {
        triggerAITurn();
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }

  if (appState.mode === 'online_room' && appState.roomSocket) {
    try {
      appState.roomSocket.send({ type: 'move', move });
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }

  if (appState.mode === 'online_league' && appState.leagueSocket && appState.activeLeagueMatchId) {
    try {
      appState.leagueSocket.send({
        type: 'league_move',
        matchId: appState.activeLeagueMatchId,
        move,
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
}

function triggerAITurn() {
  appState.aiThinking = true;
  renderGameView();

  window.setTimeout(() => {
    if (appState.mode !== 'ai' || !appState.localState || appState.localState.status !== 'playing') {
      appState.aiThinking = false;
      return;
    }
    const aiMove = chooseAIMove(appState.localState, appState.aiDifficulty);
    appState.aiThinking = false;
    if (aiMove) {
      appState.localState = applyMove(appState.localState, 'red', aiMove);
      saveOfflineSession();
    }
    renderGameView();
  }, 220);
}

// ---------- 오프라인 모드 시작 ----------

function startOfflineGame(mode) {
  disconnectAllSockets();
  appState.mode = mode;
  appState.selected = null;
  appState.aiThinking = false;
  appState.localState = createInitialState('blue');
  $('game-alert-banner').classList.add('hidden');
  saveOfflineSession();
  showView('game');
  renderGameView();
}

// ---------- 온라인 친구 대전 ----------

function setWsBadge(elId, status) {
  const badge = $(elId);
  const map = {
    online: ['연결됨', 'online'],
    connecting: ['연결 중...', 'reconnecting'],
    reconnecting: ['재접속 중...', 'reconnecting'],
    offline: ['오프라인', 'offline'],
    closed: ['연결 종료', 'offline'],
  };
  const [text, cls] = map[status] || ['연결 대기', 'reconnecting'];
  badge.textContent = text;
  badge.className = `status-pill ${cls}`;
}

function connectRoomSocket(session) {
  if (appState.roomSocket) appState.roomSocket.close();
  appState.roomSession = session;
  localStorage.setItem(STORAGE_KEYS.onlineRoom, JSON.stringify(session));

  appState.roomSocket = new RealtimeSocket(
    `/ws/room/${encodeURIComponent(session.code)}?token=${encodeURIComponent(session.token)}`,
    {
      onStatus: (st) => setWsBadge('ws-status-badge', st),
      onMessage: (msg) => {
        if (msg.type === 'error') {
          showToast(msg.message, 'error');
          return;
        }
        if (msg.room) {
          appState.roomData = msg.room;
          appState.mode = 'online_room';
          const banner = $('game-alert-banner');
          if (msg.type === 'player_disconnected') {
            banner.textContent = msg.notice || '상대방의 접속이 끊어졌습니다.';
            banner.classList.remove('hidden');
          } else {
            banner.classList.add('hidden');
            if (msg.notice) showToast(msg.notice, 'info');
          }
          showView('game');
          renderGameView();
        }
      },
    }
  );
  appState.roomSocket.connect();
}

async function handleCreateRoom() {
  const name = $('online-player-name').value.trim() || '파란색 플레이어';
  try {
    const res = await apiRequest('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    appState.roomData = res.room;
    appState.mode = 'online_room';
    appState.selected = null;
    connectRoomSocket({
      code: res.code,
      color: res.color,
      playerId: res.playerId,
      token: res.token,
    });
    showView('game');
    renderGameView();
    showToast(`방(${res.code})이 생성되었습니다. 코드를 친구에게 공유하세요!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleJoinRoom() {
  const code = $('input-room-code').value.trim().toUpperCase();
  const name = $('online-player-name').value.trim() || '빨간색 플레이어';
  if (!code) {
    showToast('방 코드를 입력해 주세요.', 'error');
    return;
  }
  try {
    const res = await apiRequest(`/api/rooms/${encodeURIComponent(code)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    appState.roomData = res.room;
    appState.mode = 'online_room';
    appState.selected = null;
    connectRoomSocket({
      code: res.code,
      color: res.color,
      playerId: res.playerId,
      token: res.token,
    });
    showView('game');
    renderGameView();
    showToast(`방(${res.code})에 참가했습니다!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function leaveOnlineRoom() {
  if (appState.roomSocket) {
    appState.roomSocket.close();
    appState.roomSocket = null;
  }
  appState.roomSession = null;
  appState.roomData = null;
  appState.selected = null;
  localStorage.removeItem(STORAGE_KEYS.onlineRoom);
  showView('menu');
}

// ---------- 온라인 리그전 ----------

function connectLeagueSocket(session) {
  if (appState.leagueSocket) appState.leagueSocket.close();
  appState.leagueSession = session;
  localStorage.setItem(STORAGE_KEYS.onlineLeague, JSON.stringify(session));

  appState.leagueSocket = new RealtimeSocket(
    `/ws/league/${encodeURIComponent(session.code)}?token=${encodeURIComponent(session.token)}`,
    {
      onStatus: (st) => {
        setWsBadge('league-ws-badge', st);
        if (appState.mode === 'online_league') setWsBadge('ws-status-badge', st);
      },
      onMessage: (msg) => {
        if (msg.type === 'error') {
          showToast(msg.message, 'error');
          return;
        }
        if (msg.league) {
          appState.leagueData = msg.league;
          const banner = $('league-alert-banner');
          if (msg.type === 'player_disconnected') {
            banner.textContent = msg.notice || '참가자 연결이 끊어졌습니다.';
            banner.classList.remove('hidden');
          } else if (msg.league.status === 'playoff') {
            banner.textContent = `동률 해소를 위한 순위 결정전(Playoff #${msg.league.currentPlayoffRound})이 진행 중입니다!`;
            banner.classList.remove('hidden');
          } else {
            banner.classList.add('hidden');
          }

          if (msg.notice && msg.type !== 'player_disconnected') {
            showToast(msg.notice, 'info');
          }

          renderLeagueDashboard();

          // 현재 리그 경기를 보고 있는 중이라면 보드 갱신
          if (views.game.classList.contains('active') && appState.mode === 'online_league') {
            renderGameView();
          }

          // 최종 우승자 확정 시 별도 우승 화면 자동 표시 (최초 1회)
          if (
            msg.league.status === 'finished' &&
            msg.league.champion &&
            appState.championShownForCode !== msg.league.code
          ) {
            appState.championShownForCode = msg.league.code;
            renderChampionView();
            showView('champion');
          }
        }
      },
    }
  );
  appState.leagueSocket.connect();
}

async function handleCreateLeague() {
  const name = $('league-player-name').value.trim() || '방장';
  try {
    const res = await apiRequest('/api/leagues', {
      method: 'POST',
      body: JSON.stringify({ name, maxPlayers: appState.leagueMaxPlayers }),
    });
    appState.leagueData = res.league;
    appState.activeLeagueMatchId = null;
    appState.championShownForCode = null;
    connectLeagueSocket({
      code: res.code,
      playerId: res.playerId,
      token: res.token,
    });
    renderLeagueDashboard();
    showView('leagueDashboard');
    showToast(`리그(${res.code})가 생성되었습니다!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleJoinLeague() {
  const code = $('input-league-code').value.trim().toUpperCase();
  const name = $('league-player-name').value.trim() || '참가자';
  if (!code) {
    showToast('리그 코드를 입력해 주세요.', 'error');
    return;
  }
  try {
    const res = await apiRequest(`/api/leagues/${encodeURIComponent(code)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    appState.leagueData = res.league;
    appState.activeLeagueMatchId = null;
    appState.championShownForCode = null;
    connectLeagueSocket({
      code: res.code,
      playerId: res.playerId,
      token: res.token,
    });
    renderLeagueDashboard();
    showView('leagueDashboard');
    showToast(`리그(${res.code})에 참가했습니다!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderLeagueDashboard() {
  const L = appState.leagueData;
  if (!L) return;

  $('league-code-display').textContent = L.code;

  const statusLabels = {
    waiting: '참가자 대기 중',
    playing: '정규 리그 진행 중',
    playoff: `순위 결정전 (#${L.currentPlayoffRound})`,
    finished: '리그 종료 (우승자 확정)',
  };
  $('league-status-text').textContent = statusLabels[L.status] || L.status;
  $('league-player-count').textContent = `${L.players.length} / ${L.maxPlayers}명`;
  $('league-progress-text').textContent = `${L.completedMatches} / ${L.totalMatches}경기`;
  $('league-remaining-text').textContent = `${L.remainingMatches}경기`;

  // 대기 카드 및 시작 버튼
  const waitingCard = $('league-waiting-card');
  waitingCard.classList.toggle('hidden', L.status !== 'waiting');
  if (L.status === 'waiting') {
    const isHost = appState.leagueSession?.playerId === L.hostPlayerId;
    const startBtn = $('btn-start-league');
    startBtn.classList.toggle('hidden', !isHost);
    startBtn.disabled = L.players.length < 2;

    const list = $('league-players-list');
    list.innerHTML = '';
    L.players.forEach((p) => {
      const li = document.createElement('li');
      const hostTag = p.id === L.hostPlayerId ? ' (방장)' : '';
      li.innerHTML = `
        <span>${p.name}${hostTag}</span>
        <span class="conn-tag ${p.connected ? '' : 'off'}">${p.connected ? '접속중' : '오프라인'}</span>
      `;
      list.appendChild(li);
    });
  }

  // 우승 화면 바로가기 버튼
  $('btn-view-champion').classList.toggle('hidden', !(L.status === 'finished' && L.champion));

  // 실시간 순위표
  const tbody = $('league-standings-body');
  tbody.innerHTML = '';
  L.standings.forEach((row) => {
    const tr = document.createElement('tr');
    if (row.tied) tr.className = 'tied-row';
    const gdStr = row.goalDiff > 0 ? `+${row.goalDiff}` : String(row.goalDiff);
    const rankStr = row.tied ? `${row.rank}위(동률)` : `${row.rank}위`;
    tr.innerHTML = `
      <td><strong>${rankStr}</strong></td>
      <td>${row.name}</td>
      <td>${row.played}</td>
      <td>${row.wins}</td>
      <td>${row.draws}</td>
      <td>${row.losses}</td>
      <td><strong>${row.points}</strong></td>
      <td>${gdStr}</td>
    `;
    tbody.appendChild(tr);
  });

  // 경기 일정 및 결과
  const matchesEl = $('league-matches-list');
  matchesEl.innerHTML = '';
  if (L.matches.length === 0) {
    matchesEl.innerHTML = '<p class="muted">리그가 시작되면 라운드 로빈 경기 일정이 생성됩니다.</p>';
    return;
  }

  const myId = appState.leagueSession?.playerId;
  L.matches.forEach((m, idx) => {
    const card = document.createElement('div');
    card.className = `match-card ${m.stage === 'playoff' ? 'playoff' : ''}`;

    const stageLabel =
      m.stage === 'playoff' ? `순위 결정전 #${m.roundNum}` : `정규 경기 #${idx + 1} (${m.roundNum}R)`;

    let statusText = '대기 중';
    if (m.status === 'playing') statusText = '경기 진행 중';
    else if (m.status === 'finished') {
      if (m.winner === 'draw') statusText = '무승부 (0 : 0)';
      else {
        const wName = m.winner === 'blue' ? m.bluePlayerName : m.redPlayerName;
        statusText = `${wName} 승 (${m.blueScore} : ${m.redScore})`;
      }
    }

    const isParticipant = myId === m.bluePlayerId || myId === m.redPlayerId;
    const actionBtnHtml =
      m.status === 'finished'
        ? `<button class="btn btn-xs btn-ghost" data-open-match="${m.id}" type="button">보드 보기</button>`
        : isParticipant
          ? `<button class="btn btn-xs btn-primary" data-open-match="${m.id}" type="button">${m.status === 'playing' ? '이어서 플레이' : '경기 시작'}</button>`
          : `<button class="btn btn-xs btn-secondary" data-open-match="${m.id}" type="button">관전</button>`;

    card.innerHTML = `
      <div class="match-info">
        <span class="match-stage">${stageLabel}</span>
        <span class="match-players"><span class="text-blue">${m.bluePlayerName}</span> vs <span class="text-red">${m.redPlayerName}</span></span>
        <span class="match-result-tag">${statusText}</span>
      </div>
      <div>${actionBtnHtml}</div>
    `;

    card.querySelector('[data-open-match]').addEventListener('click', () => {
      appState.mode = 'online_league';
      appState.activeLeagueMatchId = m.id;
      appState.selected = null;
      if (isParticipant && m.status === 'pending' && appState.leagueSocket) {
        try {
          appState.leagueSocket.send({ type: 'start_match', matchId: m.id });
        } catch {}
      }
      showView('game');
      renderGameView();
    });

    matchesEl.appendChild(card);
  });
}

function renderChampionView() {
  const L = appState.leagueData;
  if (!L || !L.champion) return;
  const c = L.champion;
  $('champion-name').textContent = c.name;
  const gdStr = c.goalDiff > 0 ? `+${c.goalDiff}` : String(c.goalDiff);
  $('champion-record').textContent = `승점 ${c.points}점 (${c.wins}승 ${c.draws}무 ${c.losses}패 · 득실차 ${gdStr})`;

  const tbody = $('champion-standings-body');
  tbody.innerHTML = '';
  L.standings.forEach((row) => {
    const tr = document.createElement('tr');
    const gd = row.goalDiff > 0 ? `+${row.goalDiff}` : String(row.goalDiff);
    tr.innerHTML = `
      <td><strong>${row.rank}위</strong></td>
      <td>${row.name}</td>
      <td>${row.wins}</td>
      <td>${row.draws}</td>
      <td>${row.losses}</td>
      <td><strong>${row.points}</strong></td>
      <td>${gd}</td>
    `;
    tbody.appendChild(tr);
  });
}

function leaveOnlineLeague() {
  if (appState.leagueSocket) {
    appState.leagueSocket.close();
    appState.leagueSocket = null;
  }
  appState.leagueSession = null;
  appState.leagueData = null;
  appState.activeLeagueMatchId = null;
  appState.championShownForCode = null;
  localStorage.removeItem(STORAGE_KEYS.onlineLeague);
  showView('menu');
}

function disconnectAllSockets() {
  if (appState.roomSocket) {
    appState.roomSocket.close();
    appState.roomSocket = null;
  }
  if (appState.leagueSocket) {
    appState.leagueSocket.close();
    appState.leagueSocket = null;
  }
}

// ---------- 새로고침 후 자동 복구 ----------

async function tryRestoreSession() {
  // 1) 온라인 친구 대전 세션 복구
  const savedRoom = localStorage.getItem(STORAGE_KEYS.onlineRoom);
  if (savedRoom && navigator.onLine) {
    try {
      const session = JSON.parse(savedRoom);
      const res = await apiRequest(`/api/rooms/${encodeURIComponent(session.code)}`);
      appState.roomData = res.room;
      appState.mode = 'online_room';
      connectRoomSocket(session);
      showView('game');
      renderGameView();
      showToast(`방(${session.code})에 자동으로 재접속했습니다.`, 'success');
      return;
    } catch {
      localStorage.removeItem(STORAGE_KEYS.onlineRoom);
    }
  }

  // 2) 온라인 리그 세션 복구
  const savedLeague = localStorage.getItem(STORAGE_KEYS.onlineLeague);
  if (savedLeague && navigator.onLine) {
    try {
      const session = JSON.parse(savedLeague);
      const res = await apiRequest(`/api/leagues/${encodeURIComponent(session.code)}`);
      appState.leagueData = res.league;
      connectLeagueSocket(session);
      renderLeagueDashboard();
      showView('leagueDashboard');
      showToast(`리그(${session.code})에 자동으로 재접속했습니다.`, 'success');
      return;
    } catch {
      localStorage.removeItem(STORAGE_KEYS.onlineLeague);
    }
  }

  // 3) 오프라인 진행 중이던 게임 복구
  const savedOffline = localStorage.getItem(STORAGE_KEYS.offlineSession);
  if (savedOffline) {
    try {
      const data = JSON.parse(savedOffline);
      if (data.state && data.state.status === 'playing' && data.state.moveCount > 0) {
        appState.mode = data.mode;
        appState.aiDifficulty = data.aiDifficulty || 'easy';
        appState.localState = data.state;
        showView('game');
        renderGameView();
        showToast('진행 중이던 오프라인 게임을 복구했습니다.', 'info');
      }
    } catch {
      clearOfflineSession();
    }
  }
}

// ---------- 이벤트 바인딩 ----------

function bindEvents() {
  $('brand-home').addEventListener('click', () => {
    clearOfflineSession();
    showView('menu');
  });
  $('btn-back-home').addEventListener('click', () => {
    clearOfflineSession();
    showView('menu');
  });

  // AI 난이도 선택
  $('ai-difficulty-selector').querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('ai-difficulty-selector').querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      appState.aiDifficulty = chip.dataset.diff;
    });
  });

  // 리그 인원 선택
  $('league-size-selector').querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('league-size-selector').querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      appState.leagueMaxPlayers = Number(chip.dataset.size);
    });
  });

  // 메인 메뉴 버튼
  $('btn-start-ai').addEventListener('click', () => startOfflineGame('ai'));
  $('btn-start-local').addEventListener('click', () => startOfflineGame('local'));
  $('btn-open-online').addEventListener('click', () => {
    if (!navigator.onLine) return showToast('오프라인 상태에서는 온라인 대전을 이용할 수 없습니다.', 'error');
    showView('onlineLobby');
  });
  $('btn-open-league').addEventListener('click', () => {
    if (!navigator.onLine) return showToast('오프라인 상태에서는 온라인 리그전을 이용할 수 없습니다.', 'error');
    showView('leagueLobby');
  });

  // 게임 화면 컨트롤
  $('btn-new-game').addEventListener('click', () => startOfflineGame(appState.mode));
  $('btn-restart-after-end').addEventListener('click', () => startOfflineGame(appState.mode));

  $('btn-copy-room-code').addEventListener('click', () => {
    const code = $('room-code-display').textContent;
    if (code && code !== '------') copyToClipboard(code);
  });

  $('btn-leave-room').addEventListener('click', () => {
    if (appState.mode === 'online_room') leaveOnlineRoom();
    else if (appState.mode === 'online_league') {
      showView('leagueDashboard');
      renderLeagueDashboard();
    }
  });

  $('btn-back-to-league').addEventListener('click', () => {
    showView('leagueDashboard');
    renderLeagueDashboard();
  });

  $('btn-rematch').addEventListener('click', () => {
    if (appState.mode === 'online_room' && appState.roomSocket) {
      appState.roomSocket.send({ type: 'rematch_request' });
    }
  });

  $('btn-draw-offer').addEventListener('click', () => {
    if (appState.mode === 'online_room' && appState.roomSocket) {
      appState.roomSocket.send({ type: 'draw_offer' });
    } else if (appState.mode === 'online_league' && appState.leagueSocket && appState.activeLeagueMatchId) {
      appState.leagueSocket.send({ type: 'league_draw_offer', matchId: appState.activeLeagueMatchId });
    }
  });

  $('btn-draw-accept').addEventListener('click', () => {
    if (appState.mode === 'online_room' && appState.roomSocket) {
      appState.roomSocket.send({ type: 'draw_accept' });
    } else if (appState.mode === 'online_league' && appState.leagueSocket && appState.activeLeagueMatchId) {
      appState.leagueSocket.send({ type: 'league_draw_accept', matchId: appState.activeLeagueMatchId });
    }
  });

  $('btn-resign').addEventListener('click', () => {
    if (!window.confirm('정말 기권하시겠습니까?')) return;
    if (appState.mode === 'online_room' && appState.roomSocket) {
      appState.roomSocket.send({ type: 'resign' });
    } else if (appState.mode === 'online_league' && appState.leagueSocket && appState.activeLeagueMatchId) {
      appState.leagueSocket.send({ type: 'league_resign', matchId: appState.activeLeagueMatchId });
    }
  });

  // 온라인 방 로비
  $('btn-create-room').addEventListener('click', handleCreateRoom);
  $('btn-join-room').addEventListener('click', handleJoinRoom);

  // 온라인 리그 로비 및 대시보드
  $('btn-create-league').addEventListener('click', handleCreateLeague);
  $('btn-join-league').addEventListener('click', handleJoinLeague);
  $('btn-copy-league-code').addEventListener('click', () => {
    const code = $('league-code-display').textContent;
    if (code && code !== '------') copyToClipboard(code);
  });
  $('btn-start-league').addEventListener('click', () => {
    if (appState.leagueSocket) {
      appState.leagueSocket.send({ type: 'start_league' });
    }
  });
  $('btn-leave-league').addEventListener('click', leaveOnlineLeague);
  $('btn-view-champion').addEventListener('click', () => {
    renderChampionView();
    showView('champion');
  });

  // 우승 화면
  $('btn-champion-back-league').addEventListener('click', () => showView('leagueDashboard'));
  $('btn-champion-home').addEventListener('click', () => showView('menu'));

  // 네트워크 상태 변화 감지
  window.addEventListener('online', () => {
    updateNetworkStatus();
    showToast('인터넷에 다시 연결되었습니다.', 'success');
  });
  window.addEventListener('offline', () => {
    updateNetworkStatus();
    showToast('오프라인 상태입니다. AI 대전과 오프라인 2인용을 계속 이용할 수 있습니다.', 'info');
  });
}

// 초기화
bindEvents();
updateNetworkStatus();
registerPWA();
tryRestoreSession();
