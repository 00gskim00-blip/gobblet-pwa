/**
 * 고블렛 고블러스 Service Worker
 * - 버전 상수를 올리면 캐시가 통째로 갱신된다.
 * - 상대경로 기반이라 Render(루트)와 GitHub Pages(서브패스) 양쪽에서 동작한다.
 * - HTML/문서 요청은 network-first(항상 최신), 정적 자산은 stale-while-revalidate.
 * - 앱 셸 설치는 개별 파일 실패를 허용한다(아이콘 하나가 없어도 오프라인 설치가 깨지지 않음).
 */

const CACHE_VERSION = 'v2.0.0';
const CACHE_NAME = `gobblet-gobblers-${CACHE_VERSION}`;

const SHELL_PATHS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/engine.js',
  './js/ai.js',
  './js/network.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg',
];

function absolute(path) {
  return new URL(path, self.registration.scope).toString();
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // 한 파일이 404여도 설치가 실패하지 않도록 개별 처리
      await Promise.all(
        SHELL_PATHS.map(async (path) => {
          try {
            await cache.add(new Request(absolute(path), { cache: 'reload' }));
          } catch {
            /* 개별 파일 실패는 무시 */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

function isBackendPath(url) {
  return url.pathname.includes('/api/') || url.pathname.includes('/ws/');
}

function isDocumentRequest(request) {
  return request.mode === 'navigate' || request.destination === 'document';
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isBackendPath(url)) return; // API/WebSocket은 캐시하지 않음

  // HTML: network-first (배포 직후 구버전 HTML이 남지 않도록)
  if (isDocumentRequest(request)) {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.status === 200) {
            const cache = await caches.open(CACHE_NAME);
            cache.put(absolute('./index.html'), fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cached =
            (await caches.match(request)) ||
            (await caches.match(absolute('./index.html'))) ||
            (await caches.match(absolute('./')));
          if (cached) return cached;
          return new Response('오프라인 상태입니다. 인터넷에 연결한 뒤 다시 열어 주세요.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // 정적 자산: stale-while-revalidate
  event.respondWith(
    (async () => {
      const cached = await caches.match(request);
      const networkFetch = fetch(request)
        .then(async (response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })()
  );
});
