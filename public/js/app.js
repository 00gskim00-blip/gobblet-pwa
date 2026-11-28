/**
 * Gobblet Gobblers (고블렛 고블러스) PWA 메인 UI 컨트롤러.
 * 게임 규칙(engine.js), AI(ai.js), 네트워크(network.js)와 분리된 순수 UI/상태 조율 계층.
 *
 * 숨겨진 컵 표시 규칙 준수:
 * - 보드 셀 DOM에는 오직 visibleBoard[cell] (가장 위 컵 1개)만 렌더링한다.
 * - 숨겨진 컵은 화면/DOM에 어떠한 배지나 텍스트로도 노출하지 않는다.
 *
 * GitHub Pages(정적 호스팅) 겸용:
 * - 백엔드(/api/health)가 없는 환경을 감지하면 온라인 카드를 안내 문구와 함께 비활성화한다.
 */

import { applyMove, createInitialState, getVisibleBoard } from './engine.js';
import { AI_DIFFICULTIES, chooseAIMove } from './ai.js';
import { RealtimeSocket, apiRequest, isStaticHost } from './network.js';

const SIZE_LABELS = { 1: '소형', 2: '중형', 3: '대형' };
const STORAGE_KEYS = {
  offlineSession: 'gg_offline_session_v1',
  onlineRoom: 'gg_online_room_v1',
  onlineLeague: 'gg_online_league_v1',
  muted: 'gg_muted_v1',
  stats: 'gg_ai_stats_v1',
};
const DIFFICULTY_ORDER = ['easy', 'normal', 'hard', 'nightmare'];
const TURN_TIMEOUT_SECONDS = 90; // 상대 무응답 기권 처리 기준
const AI_DELAY_MS = { easy: 150, normal: 240, hard: 330, nightmare: 430 };

const appState = {
  mode: null, // 'ai' | 'local' | 'online_room' | 'online_league'
  aiDifficulty: 'easy',
  leagueMaxPlayers: 4,
  localState: null, // 오프라인(AI/2P) 전체 게임 상태
  aiThinking: false,
  aiTimerId: null,
  selected: null, // { type: 'place', size } | { type: 'move', from } | null
  undoStack: [],
  resultRecorded: false,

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

  // 호스팅/부가 기능
  onlineAvailable: true,
  staticMode: false,
  muted: false,
  stats: { easy: { wins: 0, draws: 0, losses: 0 }, normal: { wins: 0, draws: 0, losses: 0 }, hard: { wins: 0, draws: 0, losses: 0 }, nightmare: { wins: 0, draws: 0, losses: 0 } },

  // 효과음/애니메이션 중복 방지용 렌더 상태
  sndMoveCount: 0,
  sndStatus: null,
  sndBoard: null,
  animMoveCount: -1,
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
  document.body.dataset.view = name;
  $('btn-back-home').classList.toggle('hidden', name === 'menu');
  window.scrollTo(0, 0);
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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// ---------- 효과음 & 진동 ----------

let audioCtx = null;

function ensureAudioContext() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
  } catch {
    audioCtx = null;
  }
  return audioCtx;
}

function tone(freq, startOffset, duration, type = 'triangle', peak = 0.06) {
  const ctx = ensureAudioContext();
  if (!ctx) return;
  const start = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

function playSound(kind) {
  if (appState.muted) return;
  switch (kind) {
    case 'place':
      tone(620, 0, 0.09, 'triangle', 0.05);
      break;
    case 'cover':
      tone(430, 0, 0.07, 'square', 0.035);
      tone(300, 0.055, 0.11, 'triangle', 0.05);
      break;
    case 'win':
      [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.085, 0.16, 'triangle', 0.055));
      break;
    case 'lose':
      tone(392, 0, 0.16, 'sine', 0.05);
      tone(262, 0.13, 0.24, 'sine', 0.045);
      break;
    case 'draw':
      tone(440, 0, 0.12, 'sine', 0.045);
      tone(440, 0.15, 0.14, 'sine', 0.04);
      break;
    case 'undo':
      tone(360, 0, 0.08, 'sine', 0.04);
      break;
    default:
      break;
  }
}

function vibrate(pattern) {
  if (appState.muted) return;
  if (typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      /* 무시 */
    }
  }
}

function playEndSound(view) {
  if (view.winner === 'draw') {
    playSound('draw');
    vibrate(30);
    return;
  }
  if (appState.mode === 'local') {
    playSound('win');
    vibrate([18, 40, 18, 40, 60]);
    return;
  }
  if (view.myColor && view.winner !== view.myColor) {
    playSound('lose');
    vibrate(60);
  } else {
    playSound('win');
    vibrate([18, 40, 18, 40, 60]);
  }
}

function applyMuteUi() {
  const btn = $('btn-mute');
  const label = appState.muted ? '효과음 켜기' : '효과음 끄기';
  btn.textContent = appState.muted ? '🔇' : '🔊';
  btn.setAttribute('aria-pressed', String(appState.muted));
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.classList.toggle('muted', appState.muted);
}

// ---------- AI 전적 ----------

function loadStats() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.stats) || 'null');
    if (raw && typeof raw === 'object') {
      DIFFICULTY_ORDER.forEach((diff) => {
        const s = raw[diff] || {};
        appState.stats[diff] = {
          wins: Number(s.wins) || 0,
          draws: Number(s.draws) || 0,
          losses: Number(s.losses) || 0,
        };
      });
    }
  } catch {
    /* 저장값이 깨졌으면 기본값 유지 */
  }
}

function saveStats() {
  try {
    localStorage.setItem(STORAGE_KEYS.stats, JSON.stringify(appState.stats));
  } catch {
    /* 저장 실패는 무시 */
  }
}

function recordAIResult(view) {
  if (appState.resultRecorded || appState.mode !== 'ai') return;
  appState.resultRecorded = true;
  const diff = appState.aiDifficulty;
  const s = appState.stats[diff] || { wins: 0, draws: 0, losses: 0 };
  if (view.winner === 'draw') s.draws += 1;
  else if (view.winner === 'blue') s.wins += 1;
  else s.losses += 1;
  appState.stats[diff] = s;
  saveStats();
  renderStats();
}

function renderStats() {
  const container = $('ai-record');
  const parts = [];
  DIFFICULTY_ORDER.forEach((diff) => {
    const s = appState.stats[diff];
    const total = (s?.wins || 0) + (s?.draws || 0) + (s?.losses || 0);
    if (!total) return;
    const label = el('strong', null, AI_DIFFICULTIES[diff].label);
    parts.push(el('span', 'stat-part', ''));
    const part = parts[parts.length - 1];
    part.append(label, document.createTextNode(` ${s.wins}승 ${s.draws}무 ${s.losses}패`));
  });
  container.replaceChildren();
  if (parts.length === 0) {
    container.textContent = '전적: 아직 대전 기록이 없습니다.';
    return;
  }
  container.append(document.createTextNode('전적: '));
  parts.forEach((part, idx) => {
    if (idx > 0) container.append(document.createTextNode(' · '));
    container.append(part);
  });
}

// ---------- 네트워크 상태 & PWA 설치 ----------

function updateNetworkStatus() {
  const online = navigator.onLine;
  const badge = $('network-badge');
  if (appState.staticMode) {
    badge.textContent = '오프라인 전용';
    badge.className = 'status-pill offline';
    badge.title = '정적 호스팅(AI·2인용 전용)으로 실행 중입니다.';
  } else {
    badge.textContent = online ? '온라인' : '오프라인';
    badge.className = `status-pill ${online ? 'online' : 'offline'}`;
    badge.title = '';
  }

  const usable = online && appState.onlineAvailable;
  document.querySelectorAll('.online-only').forEach((btn) => {
    btn.disabled = !usable;
    btn.title = usable
      ? ''
      : appState.staticMode
        ? '정적 호스팅에서는 온라인 대전을 사용할 수 없습니다.'
        : '오프라인 상태에서는 사용할 수 없습니다.';
  });
  document.querySelectorAll('.static-notice').forEach((node) => {
    node.classList.toggle('hidden', !appState.staticMode);
  });
}

function registerPWA() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                showToast('새 버전이 준비되었습니다. 앱을 다시 열면 적용됩니다.', 'info');
              }
            });
          });
        })
        .catch(() => {});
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

async function detectOnlineAvailability() {
  appState.onlineAvailable = true;
  appState.staticMode = false;
  if (isStaticHost()) {
    appState.onlineAvailable = false;
    appState.staticMode = true;
    return;
  }
  if (!navigator.onLine) return;
  try {
    const res = await fetch('./api/health', { cache: 'no-store' });
    if (res.status === 404) {
      // 백엔드가 아예 없는 정적 호스팅으로 판단
      appState.onlineAvailable = false;
      appState.staticMode = true;
    } else if (res.ok) {
      const data = await res.json().catch(() => ({}));
      appState.onlineAvailable = data.ok === true;
      appState.staticMode = !appState.onlineAvailable;
    }
    // 5xx 등은 서버가 깨어나는 중일 수 있으므로 온라인 기능을 유지한다.
  } catch {
    // 네트워크 문제와 정적 호스팅을 구분할 수 없으므로 기능을 유지한다.
  }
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
    if (!s) return null;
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
      myColor: 'blue',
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
      updatedAt: null,
      bothJoined: true,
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
      updatedAt: r.updatedAt || null,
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
      updatedAt: match.updatedAt || null,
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
    case 'timeout':
      return '상대방이 제한 시간 내에 수를 두지 않아 기권 처리되었습니다.';
    default:
      return '경기가 종료되었습니다.';
  }
}

function renderReserveTray(color, view) {
  const container = $(`reserve-${color}`);
  container.replaceChildren();
  const reserves = view.reserves[color];

  [3, 2, 1].forEach((size) => {
    const count = reserves[size] ?? reserves[String(size)] ?? 0;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'reserve-item';
    btn.dataset.size = String(size);
    const isMyTray = view.canAct && view.turn === color;
    const isSelected =
      appState.selected &&
      appState.selected.type === 'place' &&
      appState.selected.size === size &&
      view.turn === color;

    if (isSelected) btn.classList.add('selected');
    btn.disabled = !isMyTray || count <= 0;
    btn.setAttribute('aria-label', `${SIZE_LABELS[size]} 컵 ${count}개 남음`);

    const cup = el('span', `cup-mini ${color} size-${size}`, SIZE_LABELS[size][0]);
    const label = el('span', 'reserve-label', SIZE_LABELS[size]);
    const countEl = el('span', 'reserve-count', `${count}개`);
    btn.append(cup, label, countEl);

    btn.addEventListener('click', () => {
      if (!isMyTray || count <= 0) return;
      if (isSelected) {
        appState.selected = null;
      } else {
        appState.selected = { type: 'place', size };
      }
      playSound('place');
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

/**
 * 새 수/종료 여부를 감지해 효과음·진동을 울린다.
 * 같은 moveCount로 다시 렌더링될 때(선택 변경 등)는 조용히 넘어간다.
 */
function announceMove(view) {
  const prevStatus = appState.sndStatus;
  const prevCount = appState.sndMoveCount;
  const prevBoard = appState.sndBoard;
  const isNewMove = view.moveCount > prevCount;
  const justFinished = view.status === 'finished' && prevStatus !== 'finished';

  if (justFinished) {
    playEndSound(view);
  } else if (isNewMove && view.lastMove) {
    const target = view.lastMove.to;
    const hadCupUnder = Boolean(prevBoard && prevBoard[target]);
    playSound(hadCupUnder ? 'cover' : 'place');
    vibrate(hadCupUnder ? 22 : 12);
  }

  appState.sndMoveCount = view.moveCount;
  appState.sndStatus = view.status;
  appState.sndBoard = view.visibleBoard.slice();
  return { isNewMove, justFinished };
}

function renderGameView() {
  const view = getCurrentGameView();
  if (!view) return;

  const isOnlineRoom = appState.mode === 'online_room';
  const isOnlineLeague = appState.mode === 'online_league';
  const isOffline = appState.mode === 'ai' || appState.mode === 'local';

  const { isNewMove } = announceMove(view);
  const shouldAnimate = isNewMove || view.moveCount !== appState.animMoveCount;
  appState.animMoveCount = view.moveCount;

  if (view.status === 'finished') recordAIResult(view);

  $('game-layout').dataset.myColor = view.myColor === 'red' ? 'red' : 'blue';
  $('online-room-bar').classList.toggle('hidden', !isOnlineRoom && !isOnlineLeague);
  $('btn-new-game').classList.toggle('hidden', !isOffline);
  $('btn-back-to-league').classList.toggle('hidden', !isOnlineLeague);
  $('btn-restart-after-end').classList.toggle('hidden', !isOffline);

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
  $('blue-role-label').textContent =
    view.myColor === 'blue' && (isOnlineRoom || isOnlineLeague) ? '나 (파랑)' : '파란색';
  $('red-role-label').textContent =
    view.myColor === 'red' && (isOnlineRoom || isOnlineLeague) ? '나 (빨강)' : '빨간색';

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

  // 무승부 / 기권 / 되돌리기 컨트롤
  const canOnlineControl = (isOnlineRoom && view.bothJoined) || (isOnlineLeague && Boolean(view.myColor));
  const showDrawOffer = canOnlineControl && view.status === 'playing' && view.drawOfferBy !== view.myColor;
  const showDrawAccept =
    canOnlineControl && view.status === 'playing' && view.drawOfferBy && view.drawOfferBy !== view.myColor;
  $('btn-draw-offer').classList.toggle('hidden', !showDrawOffer || showDrawAccept);
  $('btn-draw-accept').classList.toggle('hidden', !showDrawAccept);
  $('btn-resign').classList.toggle('hidden', !canOnlineControl || view.status !== 'playing');

  const undoBtn = $('btn-undo');
  const canUndo = isOffline && view.status === 'playing' && appState.undoStack.length > 0;
  undoBtn.classList.toggle('hidden', !isOffline);
  undoBtn.disabled = !canUndo;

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
  boardEl.replaceChildren();

  for (let i = 0; i < 9; i++) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'board-cell';
    cell.dataset.cell = String(i);

    const topCup = view.visibleBoard[i];
    const isSelectedFrom =
      appState.selected && appState.selected.type === 'move' && appState.selected.from === i;
    const isLegal = isLegalTargetForSelection(i, view);
    const isWinCell = Array.isArray(view.winLine) && view.winLine.includes(i);
    const isLast = view.lastMove && view.lastMove.to === i;

    const cupText = topCup
      ? `${topCup.owner === 'blue' ? '파란색' : '빨간색'} ${SIZE_LABELS[topCup.size]} 컵`
      : '빈 칸';
    cell.setAttribute('aria-label', `${Math.floor(i / 3) + 1}행 ${(i % 3) + 1}열, ${cupText}`);
    cell.setAttribute('role', 'gridcell');

    if (isSelectedFrom) cell.classList.add('selected');
    if (isLegal) cell.classList.add('legal-target');
    if (isWinCell) cell.classList.add('win-cell');
    if (isLast) cell.classList.add('last-move');

    if (topCup) {
      const cupEl = document.createElement('div');
      cupEl.className = `cup ${topCup.owner} size-${topCup.size}`;
      cupEl.textContent = SIZE_LABELS[topCup.size][0];
      if (isLast && shouldAnimate) {
        cupEl.className += view.lastMove.type === 'move' ? ' cover' : ' pop';
      }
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

  updateIdleUi(view);
}

function updateIdleUi(view) {
  const btn = $('btn-claim-timeout');
  const isRoom = appState.mode === 'online_room';
  if (!isRoom || view.status !== 'playing' || !view.myColor || !view.updatedAt) {
    btn.classList.add('hidden');
    return;
  }
  const idleSeconds = Math.max(0, Date.now() / 1000 - view.updatedAt);
  const opponentTurn = view.turn !== view.myColor;
  btn.classList.toggle('hidden', !(opponentTurn && idleSeconds >= TURN_TIMEOUT_SECONDS));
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
    playSound('place');
    renderGameView();
    return;
  }

  if (appState.selected) {
    showToast('그 칸에는 놓을 수 없습니다. 더 큰 컵으로만 덮을 수 있습니다.', 'error');
  }
}

function pushUndo(state) {
  appState.undoStack.push(state);
  if (appState.undoStack.length > 60) appState.undoStack.shift();
}

function executeMove(move) {
  if (appState.mode === 'ai' || appState.mode === 'local') {
    const before = appState.localState;
    try {
      appState.localState = applyMove(before, before.turn, move);
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
    pushUndo(before);
    saveOfflineSession();
    renderGameView();

    if (appState.mode === 'ai' && appState.localState.status === 'playing' && appState.localState.turn === 'red') {
      triggerAITurn();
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

function cancelAITimer() {
  if (appState.aiTimerId !== null) {
    clearTimeout(appState.aiTimerId);
    appState.aiTimerId = null;
  }
  appState.aiThinking = false;
}

function triggerAITurn() {
  if (
    appState.mode !== 'ai' ||
    !appState.localState ||
    appState.localState.status !== 'playing' ||
    appState.localState.turn !== 'red'
  ) {
    return;
  }
  cancelAITimer();
  appState.aiThinking = true;
  renderGameView();

  const snapshot = appState.localState;
  const delay = AI_DELAY_MS[appState.aiDifficulty] ?? 240;

  appState.aiTimerId = window.setTimeout(() => {
    appState.aiTimerId = null;
    if (
      appState.mode !== 'ai' ||
      appState.localState !== snapshot ||
      snapshot.status !== 'playing' ||
      snapshot.turn !== 'red'
    ) {
      appState.aiThinking = false;
      renderGameView();
      return;
    }

    let aiMove = null;
    try {
      aiMove = chooseAIMove(snapshot, appState.aiDifficulty);
    } catch (err) {
      console.warn('AI 계산 실패', err);
    }
    appState.aiThinking = false;

    if (aiMove) {
      try {
        appState.localState = applyMove(snapshot, 'red', aiMove);
        saveOfflineSession();
      } catch (err) {
        console.warn('AI 수 적용 실패', err);
      }
    }
    renderGameView();
  }, delay);
}

function handleUndo() {
  if (!(appState.mode === 'ai' || appState.mode === 'local')) return;
  if (!appState.localState || appState.localState.status !== 'playing') return;
  if (appState.undoStack.length === 0) {
    showToast('되돌릴 수가 없습니다.', 'info');
    renderGameView();
    return;
  }

  cancelAITimer();
  const prev = appState.undoStack.pop();
  appState.localState = prev;
  appState.selected = null;

  // 되돌린 상태를 기준으로 렌더 상태를 맞춰 효과음이 중복되지 않게 한다.
  appState.sndMoveCount = prev.moveCount;
  appState.sndStatus = prev.status;
  appState.sndBoard = getVisibleBoard(prev);
  appState.animMoveCount = prev.moveCount;

  saveOfflineSession();
  playSound('undo');
  vibrate(10);
  renderGameView();
  showToast('한 수 되돌렸습니다.', 'info');
}

// ---------- 오프라인 모드 시작 ----------

function startOfflineGame(mode) {
  disconnectAllSockets();
  cancelAITimer();
  appState.mode = mode;
  appState.selected = null;
  appState.undoStack = [];
  appState.resultRecorded = false;
  appState.localState = createInitialState('blue');
  appState.sndMoveCount = 0;
  appState.sndStatus = 'playing';
  appState.sndBoard = getVisibleBoard(appState.localState);
  appState.animMoveCount = 0;
  $('game-alert-banner').classList.add('hidden');
  $('btn-claim-timeout').classList.add('hidden');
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
    expired: ['세션 만료', 'offline'],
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
    `./ws/room/${encodeURIComponent(session.code)}?token=${encodeURIComponent(session.token)}`,
    {
      onStatus: (st) => setWsBadge('ws-status-badge', st),
      onExpired: () => {
        showToast('방 세션이 만료되었습니다. 새 방을 만들어 주세요.', 'error');
        if (appState.roomSocket) {
          appState.roomSocket.close();
          appState.roomSocket = null;
        }
        localStorage.removeItem(STORAGE_KEYS.onlineRoom);
        appState.roomSession = null;
        appState.roomData = null;
        appState.mode = null;
        showView('menu');
      },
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
          } else if (msg.type === 'idle_notice') {
            banner.textContent = msg.notice || '상대방의 응답이 없습니다.';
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
    const res = await apiRequest('./api/rooms', {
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
    const res = await apiRequest(`./api/rooms/${encodeURIComponent(code)}/join`, {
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
  appState.mode = null;
  localStorage.removeItem(STORAGE_KEYS.onlineRoom);
  $('game-alert-banner').classList.add('hidden');
  showView('menu');
}

// ---------- 온라인 리그전 ----------

function connectLeagueSocket(session) {
  if (appState.leagueSocket) appState.leagueSocket.close();
  appState.leagueSession = session;
  localStorage.setItem(STORAGE_KEYS.onlineLeague, JSON.stringify(session));

  appState.leagueSocket = new RealtimeSocket(
    `./ws/league/${encodeURIComponent(session.code)}?token=${encodeURIComponent(session.token)}`,
    {
      onStatus: (st) => {
        setWsBadge('league-ws-badge', st);
        if (appState.mode === 'online_league') setWsBadge('ws-status-badge', st);
      },
      onExpired: () => {
        showToast('리그 세션이 만료되었습니다. 새 리그를 만들어 주세요.', 'error');
        if (appState.leagueSocket) {
          appState.leagueSocket.close();
          appState.leagueSocket = null;
        }
        localStorage.removeItem(STORAGE_KEYS.onlineLeague);
        appState.leagueSession = null;
        appState.leagueData = null;
        appState.mode = null;
        showView('menu');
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
    const res = await apiRequest('./api/leagues', {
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
    const res = await apiRequest(`./api/leagues/${encodeURIComponent(code)}/join`, {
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
    list.replaceChildren();
    L.players.forEach((p) => {
      const li = document.createElement('li');
      li.append(el('span', null, p.id === L.hostPlayerId ? `${p.name} (방장)` : p.name));
      li.append(el('span', `conn-tag ${p.connected ? '' : 'off'}`, p.connected ? '접속중' : '오프라인'));
      list.appendChild(li);
    });
  }

  // 우승 화면 바로가기 버튼
  $('btn-view-champion').classList.toggle('hidden', !(L.status === 'finished' && L.champion));

  // 실시간 순위표 (닉네임은 항상 textContent로만 렌더링 -> XSS 차단)
  const tbody = $('league-standings-body');
  tbody.replaceChildren();
  L.standings.forEach((row) => {
    const tr = document.createElement('tr');
    if (row.tied) tr.className = 'tied-row';
    const gdStr = row.goalDiff > 0 ? `+${row.goalDiff}` : String(row.goalDiff);
    const rankStr = row.tied ? `${row.rank}위(동률)` : `${row.rank}위`;
    const rankTd = document.createElement('td');
    rankTd.appendChild(el('strong', null, rankStr));
    tr.append(
      rankTd,
      el('td', null, row.name),
      el('td', null, row.played),
      el('td', null, row.wins),
      el('td', null, row.draws),
      el('td', null, row.losses)
    );
    const pointsTd = document.createElement('td');
    pointsTd.appendChild(el('strong', null, row.points));
    tr.append(pointsTd, el('td', null, gdStr));
    tbody.appendChild(tr);
  });

  // 경기 일정 및 결과
  const matchesEl = $('league-matches-list');
  matchesEl.replaceChildren();
  if (L.matches.length === 0) {
    matchesEl.appendChild(el('p', 'muted', '리그가 시작되면 라운드 로빈 경기 일정이 생성됩니다.'));
    return;
  }

  const myId = appState.leagueSession?.playerId;
  L.matches.forEach((m, idx) => {
    const card = el('div', `match-card ${m.stage === 'playoff' ? 'playoff' : ''}`);
    const info = el('div', 'match-info');

    const stageLabel =
      m.stage === 'playoff' ? `순위 결정전 #${m.roundNum}` : `정규 경기 #${idx + 1} (${m.roundNum}R)`;
    info.appendChild(el('span', 'match-stage', stageLabel));

    const players = el('span', 'match-players');
    players.append(
      el('span', 'text-blue', m.bluePlayerName),
      document.createTextNode(' vs '),
      el('span', 'text-red', m.redPlayerName)
    );
    info.appendChild(players);

    let statusText = '대기 중';
    if (m.status === 'playing') statusText = '경기 진행 중';
    else if (m.status === 'finished') {
      if (m.winner === 'draw') statusText = '무승부 (0 : 0)';
      else {
        const wName = m.winner === 'blue' ? m.bluePlayerName : m.redPlayerName;
        statusText = `${wName} 승 (${m.blueScore} : ${m.redScore})`;
      }
    }
    info.appendChild(el('span', 'match-result-tag', statusText));

    const isParticipant = myId === m.bluePlayerId || myId === m.redPlayerId;
    let actionText;
    let actionClass = 'btn btn-xs ';
    if (m.status === 'finished') {
      actionText = '보드 보기';
      actionClass += 'btn-ghost';
    } else if (isParticipant) {
      actionText = m.status === 'playing' ? '이어서 플레이' : '경기 시작';
      actionClass += 'btn-primary';
    } else {
      actionText = '관전';
      actionClass += 'btn-secondary';
    }
    const actionBtn = el('button', actionClass, actionText);
    actionBtn.type = 'button';
    actionBtn.addEventListener('click', () => {
      appState.mode = 'online_league';
      appState.activeLeagueMatchId = m.id;
      appState.selected = null;
      if (isParticipant && m.status === 'pending' && appState.leagueSocket) {
        try {
          appState.leagueSocket.send({ type: 'start_match', matchId: m.id });
        } catch {
          /* 무시 */
        }
      }
      showView('game');
      renderGameView();
    });

    card.append(info, actionBtn);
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
  tbody.replaceChildren();
  L.standings.forEach((row) => {
    const tr = document.createElement('tr');
    const gd = row.goalDiff > 0 ? `+${row.goalDiff}` : String(row.goalDiff);
    const rankTd = document.createElement('td');
    rankTd.appendChild(el('strong', null, `${row.rank}위`));
    tr.append(
      rankTd,
      el('td', null, row.name),
      el('td', null, row.wins),
      el('td', null, row.draws),
      el('td', null, row.losses)
    );
    const pointsTd = document.createElement('td');
    pointsTd.appendChild(el('strong', null, row.points));
    tr.append(pointsTd, el('td', null, gd));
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
  appState.mode = null;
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

// ---------- 메인 메뉴 복귀 ----------

function goHome() {
  cancelAITimer();
  const wasOnline = appState.mode === 'online_room' || appState.mode === 'online_league';
  if (appState.mode === 'online_room') leaveOnlineRoom();
  else if (appState.mode === 'online_league') leaveOnlineLeague();
  else {
    disconnectAllSockets();
    clearOfflineSession();
    appState.localState = null;
    appState.mode = null;
    appState.selected = null;
    appState.undoStack = [];
    appState.resultRecorded = false;
    showView('menu');
  }
  if (wasOnline) showToast('온라인 대전에서 나왔습니다.', 'info');
  renderStats();
}

// ---------- 모달 ----------

let confirmResolver = null;

function showConfirm({ title = '확인', message = '', okText = '확인', cancelText = '취소' } = {}) {
  return new Promise((resolve) => {
    if (confirmResolver) {
      confirmResolver(false);
      confirmResolver = null;
    }
    confirmResolver = resolve;
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('btn-confirm-ok').textContent = okText;
    $('btn-confirm-cancel').textContent = cancelText;
    $('confirm-modal').classList.remove('hidden');
  });
}

function closeConfirm(result) {
  $('confirm-modal').classList.add('hidden');
  const resolver = confirmResolver;
  confirmResolver = null;
  if (resolver) resolver(result);
}

function openHelpModal() {
  $('help-modal').classList.remove('hidden');
  $('btn-help-ok').focus();
}

function closeHelpModal() {
  $('help-modal').classList.add('hidden');
}

// ---------- 새로고침 후 자동 복구 ----------

async function tryRestoreSession() {
  // 1) 온라인 친구 대전 세션 복구
  const savedRoom = localStorage.getItem(STORAGE_KEYS.onlineRoom);
  if (savedRoom && navigator.onLine && appState.onlineAvailable) {
    try {
      const session = JSON.parse(savedRoom);
      const res = await apiRequest(`./api/rooms/${encodeURIComponent(session.code)}`);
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
  if (savedLeague && navigator.onLine && appState.onlineAvailable) {
    try {
      const session = JSON.parse(savedLeague);
      const res = await apiRequest(`./api/leagues/${encodeURIComponent(session.code)}`);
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
        appState.mode = data.mode === 'local' ? 'local' : 'ai';
        appState.aiDifficulty = data.aiDifficulty || 'easy';
        appState.localState = data.state;
        appState.undoStack = [];
        appState.resultRecorded = false;
        appState.sndMoveCount = data.state.moveCount;
        appState.sndStatus = data.state.status;
        appState.sndBoard = getVisibleBoard(data.state);
        appState.animMoveCount = data.state.moveCount;
        showView('game');
        renderGameView();
        showToast('진행 중이던 오프라인 게임을 복구했습니다.', 'info');
        // AI 차례에 새로고침한 경우 AI가 이어서 두도록 한다.
        if (appState.mode === 'ai' && data.state.turn === 'red') {
          triggerAITurn();
        }
      } else {
        clearOfflineSession();
      }
    } catch {
      clearOfflineSession();
    }
  }
}

// ---------- 이벤트 바인딩 ----------

function bindEvents() {
  $('brand-home').addEventListener('click', goHome);
  $('btn-back-home').addEventListener('click', goHome);

  // 효과음 토글
  $('btn-mute').addEventListener('click', () => {
    appState.muted = !appState.muted;
    try {
      localStorage.setItem(STORAGE_KEYS.muted, appState.muted ? '1' : '0');
    } catch {
      /* 무시 */
    }
    applyMuteUi();
    if (!appState.muted) {
      playSound('place');
      showToast('효과음을 켰습니다.', 'info');
    } else {
      showToast('효과음을 껐습니다.', 'info');
    }
  });

  // 규칙 도움말
  ['btn-help', 'btn-help-hero', 'btn-help-rules'].forEach((id) => {
    const node = $(id);
    if (node) node.addEventListener('click', openHelpModal);
  });
  $('btn-help-close').addEventListener('click', closeHelpModal);
  $('btn-help-ok').addEventListener('click', closeHelpModal);
  $('help-modal').addEventListener('click', (e) => {
    if (e.target === $('help-modal')) closeHelpModal();
  });

  // 확인 모달
  $('btn-confirm-ok').addEventListener('click', () => closeConfirm(true));
  $('btn-confirm-cancel').addEventListener('click', () => closeConfirm(false));
  $('btn-confirm-close').addEventListener('click', () => closeConfirm(false));
  $('confirm-modal').addEventListener('click', (e) => {
    if (e.target === $('confirm-modal')) closeConfirm(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('confirm-modal').classList.contains('hidden')) closeConfirm(false);
    else if (!$('help-modal').classList.contains('hidden')) closeHelpModal();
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
    if (!appState.onlineAvailable) {
      showToast('온라인 대전은 서버 배포 시 이용 가능합니다.', 'info');
      return;
    }
    if (!navigator.onLine) return showToast('오프라인 상태에서는 온라인 대전을 이용할 수 없습니다.', 'error');
    showView('onlineLobby');
  });
  $('btn-open-league').addEventListener('click', () => {
    if (!appState.onlineAvailable) {
      showToast('온라인 리그전은 서버 배포 시 이용 가능합니다.', 'info');
      return;
    }
    if (!navigator.onLine) return showToast('오프라인 상태에서는 온라인 리그전을 이용할 수 없습니다.', 'error');
    showView('leagueLobby');
  });

  // 게임 화면 컨트롤
  $('btn-new-game').addEventListener('click', async () => {
    if (!(appState.mode === 'ai' || appState.mode === 'local')) return;
    const st = appState.localState;
    if (st && st.status === 'playing' && st.moveCount > 0) {
      const ok = await showConfirm({
        title: '새 게임',
        message: '진행 중인 판을 그만두고 새 게임을 시작할까요?',
        okText: '새 게임 시작',
        cancelText: '계속 두기',
      });
      if (!ok) return;
    }
    startOfflineGame(appState.mode);
  });

  $('btn-restart-after-end').addEventListener('click', async () => {
    if (!(appState.mode === 'ai' || appState.mode === 'local')) return;
    const st = appState.localState;
    if (st && st.status === 'playing' && st.moveCount > 0) {
      const ok = await showConfirm({
        title: '다시 하기',
        message: '진행 중인 판을 그만두고 다시 시작할까요?',
        okText: '다시 시작',
        cancelText: '계속 두기',
      });
      if (!ok) return;
    }
    startOfflineGame(appState.mode);
  });

  $('btn-undo').addEventListener('click', handleUndo);

  $('btn-copy-room-code').addEventListener('click', () => {
    const code = $('room-code-display').textContent;
    if (code && code !== '------') copyToClipboard(code);
  });

  $('btn-leave-room').addEventListener('click', () => {
    if (appState.mode === 'online_room') leaveOnlineRoom();
    else if (appState.mode === 'online_league') {
      appState.mode = 'online_league';
      appState.activeLeagueMatchId = null;
      showView('leagueDashboard');
      renderLeagueDashboard();
    }
  });

  $('btn-back-to-league').addEventListener('click', () => {
    appState.activeLeagueMatchId = null;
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

  $('btn-claim-timeout').addEventListener('click', () => {
    if (appState.mode === 'online_room' && appState.roomSocket) {
      try {
        appState.roomSocket.send({ type: 'claim_timeout' });
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  $('btn-resign').addEventListener('click', async () => {
    const ok = await showConfirm({
      title: '기권',
      message: '정말 기권하시겠습니까? 상대방의 승리로 경기가 종료됩니다.',
      okText: '기권하기',
      cancelText: '취소',
    });
    if (!ok) return;
    if (appState.mode === 'online_room' && appState.roomSocket) {
      appState.roomSocket.send({ type: 'resign' });
    } else if (appState.mode === 'online_league' && appState.leagueSocket && appState.activeLeagueMatchId) {
      appState.leagueSocket.send({ type: 'league_resign', matchId: appState.activeLeagueMatchId });
    }
  });

  // 방/리그 코드: 대문자 자동 변환 + 숫자/영문만
  ['input-room-code', 'input-league-code'].forEach((id) => {
    const input = $(id);
    input.addEventListener('input', () => {
      const cleaned = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (input.value !== cleaned) input.value = cleaned;
    });
  });

  // 온라인 방 로비
  $('btn-create-room').addEventListener('click', handleCreateRoom);
  $('btn-join-room').addEventListener('click', handleJoinRoom);
  $('input-room-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleJoinRoom();
  });

  // 온라인 리그 로비 및 대시보드
  $('btn-create-league').addEventListener('click', handleCreateLeague);
  $('btn-join-league').addEventListener('click', handleJoinLeague);
  $('input-league-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleJoinLeague();
  });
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
  $('btn-champion-home').addEventListener('click', goHome);

  // 네트워크 상태 변화 감지
  window.addEventListener('online', () => {
    updateNetworkStatus();
    showToast('인터넷에 다시 연결되었습니다.', 'success');
  });
  window.addEventListener('offline', () => {
    updateNetworkStatus();
    showToast('오프라인 상태입니다. AI 대전과 오프라인 2인용을 계속 이용할 수 있습니다.', 'info');
  });

  // 화면을 다시 볼 때 상대 무응답 상태 갱신
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      const view = getCurrentGameView();
      if (view) updateIdleUi(view);
    }
  });
  window.setInterval(() => {
    const view = getCurrentGameView();
    if (view) updateIdleUi(view);
  }, 5000);
}

// ---------- 초기화 ----------

async function init() {
  document.body.dataset.view = 'menu';
  try {
    appState.muted = localStorage.getItem(STORAGE_KEYS.muted) === '1';
  } catch {
    appState.muted = false;
  }
  loadStats();
  applyMuteUi();
  renderStats();
  bindEvents();
  updateNetworkStatus();
  registerPWA();
  await detectOnlineAvailability();
  updateNetworkStatus();
  await tryRestoreSession();
}

init();
