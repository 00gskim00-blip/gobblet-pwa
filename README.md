# 고블렛 고블러스 (Gobblet Gobblers) PWA

모바일과 PC 모두에서 설치 및 오프라인 실행이 가능한 **고블렛 고블러스(Gobblet Gobblers)** 풀스택 PWA 프로젝트입니다.

## 주요 기능

- **게임 규칙 엔진 (`server/game_engine.py`, `public/js/engine.js`)**
  - 3×3 보드, 플레이어별 소형(1)·중형(2)·대형(3) 컵 각 2개 보유
  - 자기 컵·상대 컵 모두 더 큰 컵으로 덮기 가능, 이동 시 숨겨진 아래 컵 자동 드러남
  - 숨겨진 컵 비노출 규칙 준수: 화면 DOM과 온라인 공개 API(`visibleBoard`)에는 가장 위 컵 1개만 표시
  - 컵 이동으로 상대방의 숨겨진 3목이 드러날 경우 공식 규칙에 따라 상대방 승리 판정
  - 3회 동형 반복 및 60수 도달 시 무승부 판정
- **4가지 게임 모드**
  1. **AI 대전 (오프라인 지원)**: 쉬움 / 보통 / 어려움 / 악몽 4단계 (Minimax + Alpha-Beta 가지치기 + Transposition Table + 중첩/포크 평가). 같은 수순이 반복되지 않도록 개막·동률 후보에 가벼운 랜덤 변주를 넣고, 자멸 수(상대 즉시 승리 허용)는 제외한다.
  2. **오프라인 2인용 (오프라인 지원)**: 한 기기에서 파란색/빨간색 번갈아 플레이
  3. **온라인 친구 대전**: 고유 6자리 방 코드 생성/참가, WebSocket 실시간 동기화, 서버 측 턴/합법 수 검증, 접속 종료 알림, 새로고침/재접속 상태 복구, 재대결, 상대 90초 무응답 시 기권 처리
  4. **온라인 리그전 (2·3·4명)**: 라운드 로빈 자동 일정(1/3/6경기), 승점(승3/무1/패0), 5단계 순위 결정(승점 → 동률자 미니 리그 승자승 → 동률자 미니 리그 득실차 → 전체 득실차 → 순위 결정전 자동 편성), 별도 최종 우승자 화면
- **손맛과 편의 기능**
  - 컵을 놓을 때 150ms 팝 애니메이션, 승리 3목 라인 펄스, 마지막 수 강조
  - Web Audio 효과음(놓기/덮기/승/패/무) + 짧은 진동 + 상단 음소거 토글
  - AI 대전·오프라인 2인용 **되돌리기**(AI전은 내 수+AI 응수 1쌍), 난이도별 AI 전적(localStorage)
  - 메인 메뉴와 게임 중 헤더에서 여는 **규칙 도움말 모달**(덮기, 이동 시 숨은 상대 3목 공개, 동형 3회·60수 무승부 규칙 포함)
  - 모바일에서 상단바·차례바·상대 트레이·보드·내 트레이가 스크롤 없이 한 화면에 들어오는 컴팩트 레이아웃(터치 영역 40px, `safe-area-inset` 대응)
- **PWA 기능**
  - `manifest.json`, `sw.js` (HTML은 network-first, 자산은 stale-while-revalidate, 버전 상수 기반 캐시 갱신), 192×192 & 512×512 PNG 앱 아이콘
  - 홈 화면 설치 지원 (`standalone` 모드), 오프라인 감지 시 온라인 버튼 자동 비활성화
  - **GitHub Pages(정적 호스팅) 겸용**: `public/` 전체가 상대경로라 서브패스 배포에서도 동작하고, 백엔드(`/api/health`)가 없는 환경을 감지하면 온라인 카드를 안내 문구와 함께 비활성화한다.
- **백엔드 및 영구 저장소**
  - FastAPI + Uvicorn (`wsproto` WebSocket) + SQLite (`gobblet.db`, WAL 모드)
  - 원자적 DB 업데이트(`result_recorded = 0`)로 중복 경기 결과 저장 차단

## 프로젝트 구조

```text
gobblet-gobblers-pwa/
├── README.md
├── requirements.txt
├── Dockerfile
├── render.yaml
├── server/
│   ├── main.py              # FastAPI + WebSocket 서버 + PWA 정적 파일 서빙
│   ├── db.py                # SQLite 영구 저장소
│   ├── game_engine.py       # 서버 권위형 게임 규칙 엔진
│   └── league_engine.py     # 라운드 로빈 + 5단계 미니 리그 순위 + 순위 결정전
├── public/
│   ├── index.html           # 반응형 한국어 PWA UI
│   ├── manifest.json        # PWA 매니페스트
│   ├── sw.js                # 오프라인 캐싱 서비스 워커
│   ├── css/styles.css       # 모바일/PC 반응형 스타일
│   ├── icons/               # icon-192.png, icon-512.png, icon.svg
│   └── js/
│       ├── engine.js        # 프론트엔드 순수 규칙 엔진
│       ├── ai.js            # 4단계 난이도 AI
│       ├── network.js       # WebSocket 자동 재접속/하트비트 클라이언트
│       └── app.js           # UI 컨트롤러
└── tests/
    ├── test_game_engine.py
    ├── test_league_engine.py
    ├── test_online_e2e.py
    └── test_frontend_engine.mjs
```

## 1. 로컬 설치 및 실행 방법

Python 3.10 이상이 필요합니다.

```bash
cd gobblet-gobblers-pwa
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt

# 서버 실행 (PWA 프론트엔드 + WebSocket 백엔드 통합 서빙)
uvicorn server.main:app --host 0.0.0.0 --port 8000 --ws wsproto
```

브라우저에서 `http://localhost:8000` 으로 접속합니다.
같은 Wi-Fi의 스마트폰에서 테스트하려면 PC의 로컬 IP(예: `http://192.168.0.10:8000`)로 접속할 수 있습니다. (단, 모바일 PWA 홈 화면 설치 및 Service Worker 등록은 `localhost` 또는 **HTTPS** 환경에서만 브라우저가 허용합니다.)

## 2. 온라인 서버 배포 방법

실제 외부 두 기기(모바일 LTE/5G 등)에서 온라인 대전과 PWA 설치를 사용하려면 HTTPS + WebSocket(`wss://`)을 지원하는 호스팅 서비스에 배포해야 합니다.

### 방법 A: Render.com 배포 (추천, `render.yaml` 포함)
1. 이 프로젝트 폴더를 GitHub 저장소에 푸시합니다.
2. [Render](https://render.com)에서 **New + → Blueprint** 선택 후 저장소를 연결합니다.
3. `render.yaml`이 자동 인식되어 빌드 및 배포되며, 무료 HTTPS URL(`https://<앱이름>.onrender.com`)이 발급됩니다.
4. 영구 디스크(Persistent Disk)를 마운트할 경우 환경 변수 `GOBBLET_DB_PATH`를 마운트 경로(예: `/var/data/gobblet.db`)로 설정하면 재배포 후에도 리그 기록이 영구 보존됩니다.

### 방법 B: Docker 배포 (Railway, Fly.io, AWS/GCP VPS 등)
```bash
docker build -t gobblet-gobblers-pwa .
docker run -d -p 8000:8000 -v gobblet_data:/data --name gobblet gobblet-gobblers-pwa
```
리버스 프록시(Caddy, Nginx, Cloudflare 등)로 HTTPS 및 WebSocket Upgrade 헤더를 연결하면 즉시 프로덕션 서비스가 가능합니다.

### 방법 C: GitHub Pages (AI·2인용 전용, 백엔드 없음)
`public/` 폴더 내용을 `gh-pages` 브랜치 루트에 두면 `https://<사용자>.github.io/<저장소>/` 에서 바로 실행됩니다.

```bash
# gh-pages 브랜치에 public/ 내용만 배포 (상대경로라 서브패스에서도 동작)
git subtree push --prefix public origin gh-pages
```

- 이 주소에는 서버가 없으므로 **AI 대전 · 오프라인 2인용 · 리그 관전 기록 없이 오프라인 플레이**만 동작합니다. 앱이 `/api/health` 응답(404)을 보고 정적 모드를 감지해 온라인 카드를 자동으로 비활성화합니다.
- 서비스 워커는 상대경로(`./sw.js`, `./index.html` …)로 등록되어 `https://<사용자>.github.io/<저장소>/` 하위 경로에서도 오프라인 캐싱이 동작합니다.

## 3. 테스트 실행 방법

```bash
# 1) 백엔드 게임 규칙 + 리그 순위/동률/결정전 + 실시간 WebSocket E2E + 보안/정리 테스트
python3 -m unittest discover -s tests -p "test_*.py" -v
# (pytest 설치 환경에서는 pytest -v 도 동일하게 실행 가능)

# 2) 프론트엔드 JS 규칙 엔진 + 4단계 AI 테스트 (Node.js 18+)
node --test tests/test_frontend_engine.mjs
```

## 4. 솔직한 제한사항 및 외부 설정 안내

- **HTTPS 및 외부 호스팅**: 실제 서로 다른 네트워크의 두 기기에서 온라인 대전을 하거나 스마트폰 홈 화면에 PWA를 설치하려면 Render/Railway/Fly.io 등 외부 HTTPS 서버에 배포해야 합니다. (본 프로젝트에는 즉시 배포 가능한 `Dockerfile`과 `render.yaml`이 포함되어 있습니다.)
- **SQLite 영구 디스크**: 서버리스/임시 파일시스템 환경(Render 무료 플랜 등)에서는 컨테이너 재시작 시 `/tmp/gobblet.db`가 초기화될 수 있으므로, 영구 보존이 필요하면 Persistent Disk 마운트 경로를 `GOBBLET_DB_PATH`에 지정하거나 PostgreSQL로 확장하는 것을 권장합니다.
- **리그 득실차 산정 기준**: 고블렛 고블러스는 점수가 없는 보드게임이므로, 본 프로젝트에서는 경기 종료 시 `승자 득점 = max(1, 승자 보드 위 드러난 컵 수 - 패자 보드 위 드러난 컵 수)`, `패자 득점 = 0`, `무승부 = 0 : 0`으로 득실차를 계산합니다.
