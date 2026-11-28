/**
 * 온라인 친구 대전 및 온라인 리그전 REST/WebSocket 통신 클라이언트.
 * - 자동 재접속(지수 백오프) 및 하트비트 ping/pong
 * - 오프라인 상태 감지 시 온라인 요청 사전 차단
 * - 모든 오류 메시지는 한국어로 안내하고, 정적 호스팅 여부를 판별한다.
 * - GitHub Pages(`/gobblet-pwa/`)와 Render(`/`) 양쪽에서 동작하도록 상대경로를 쓴다.
 */

const STATIC_HOST_SUFFIXES = [
  '.github.io',
  '.githubusercontent.com',
  '.pages.dev',
  '.netlify.app',
  '.vercel.app',
  '.gitlab.io',
  '.surge.sh',
  '.web.app',
  '.firebaseapp.com',
];

/**
 * 백엔드 API가 존재할 수 없는 정적 호스팅 도메인인지 판별한다.
 */
export function isStaticHost() {
  if (typeof location === 'undefined') return false;
  if (location.protocol === 'file:') return true;
  const host = location.hostname.toLowerCase();
  return STATIC_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function resolveUrl(path) {
  // 상대경로('./api/...')는 현재 문서 기준으로 해석된다.
  return new URL(path, window.location.href).toString();
}

export async function apiRequest(path, options = {}) {
  if (!navigator.onLine) {
    throw new Error('오프라인 상태입니다. 인터넷에 연결된 후 다시 시도하세요.');
  }

  let res;
  try {
    res = await fetch(resolveUrl(path), {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
  } catch {
    throw new Error('서버에 연결할 수 없습니다. 네트워크 상태를 확인한 뒤 다시 시도해 주세요.');
  }

  const contentType = res.headers.get('content-type') || '';
  let data = {};
  if (contentType.includes('application/json')) {
    data = await res.json().catch(() => ({}));
  }

  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        data.detail ||
          data.message ||
          '서버를 찾을 수 없습니다. 이 주소에서는 온라인 대전을 사용할 수 없습니다.'
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(data.detail || data.message || '세션이 만료되었습니다. 새로 입장해 주세요.');
    }
    if (res.status === 409) {
      throw new Error(data.detail || data.message || '이미 처리된 요청입니다.');
    }
    if (res.status >= 500) {
      throw new Error(data.detail || data.message || '서버에 일시적인 문제가 있습니다. 잠시 후 다시 시도해 주세요.');
    }
    throw new Error(data.detail || data.message || `요청을 처리하지 못했습니다. (오류 ${res.status})`);
  }

  return data;
}

export class RealtimeSocket {
  constructor(urlPath, { onMessage, onStatus, onExpired } = {}) {
    this.urlPath = urlPath;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onExpired = onExpired;
    this.ws = null;
    this.closedManually = false;
    this.retryCount = 0;
    this.retryTimer = null;
    this.pingTimer = null;
  }

  connect() {
    this.closedManually = false;
    this._open();
  }

  _buildUrl() {
    const url = new URL(this.urlPath, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
  }

  _open() {
    if (this.closedManually) return;
    if (!navigator.onLine) {
      this.onStatus?.('offline');
      this._scheduleReconnect();
      return;
    }

    this.onStatus?.(this.retryCount > 0 ? 'reconnecting' : 'connecting');

    let ws;
    try {
      ws = new WebSocket(this._buildUrl());
    } catch {
      this.onStatus?.('offline');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.retryCount = 0;
      this.onStatus?.('online');
      this._startPing();
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'pong') return;
        this.onMessage?.(msg);
      } catch {
        // 무시
      }
    };

    ws.onclose = (event) => {
      this._stopPing();
      if (this.closedManually) {
        this.onStatus?.('closed');
        return;
      }
      if (event.code === 4001) {
        this.closedManually = true;
        this.onStatus?.('expired');
        this.onExpired?.();
        return;
      }
      this.onStatus?.('reconnecting');
      this._scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose에서 재접속 처리
    };
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 20000);
  }

  _stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.closedManually) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = Math.min(1000 * Math.pow(1.6, this.retryCount), 8000);
    this.retryCount += 1;
    this.retryTimer = window.setTimeout(() => this._open(), delay);
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('서버와 연결되지 않았습니다. 연결이 복구된 뒤 다시 시도해 주세요.');
    }
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    this.closedManually = true;
    this._stopPing();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
