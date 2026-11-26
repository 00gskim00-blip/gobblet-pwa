/**
 * 온라인 친구 대전 및 온라인 리그전 REST/WebSocket 통신 클라이언트.
 * - 자동 재접속(지수 백오프) 및 하트비트 ping/pong
 * - 오프라인 상태 감지 시 온라인 요청 사전 차단
 */

function getWsOrigin() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

export async function apiRequest(path, options = {}) {
  if (!navigator.onLine) {
    throw new Error('오프라인 상태입니다. 인터넷에 연결된 후 다시 시도하세요.');
  }
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || data.message || `요청 실패 (${res.status})`);
  }
  return data;
}

export class RealtimeSocket {
  constructor(urlPath, { onMessage, onStatus }) {
    this.urlPath = urlPath;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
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

  _open() {
    if (this.closedManually) return;
    if (!navigator.onLine) {
      this.onStatus?.('offline');
      this._scheduleReconnect();
      return;
    }

    const fullUrl = `${getWsOrigin()}${this.urlPath}`;
    this.onStatus?.(this.retryCount > 0 ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(fullUrl);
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
      if (this.closedManually || event.code === 4001) {
        this.onStatus?.('closed');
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
      throw new Error('서버와 연결되지 않았습니다. 잠시 후 다시 시도하세요.');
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
