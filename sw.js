// Service Worker: オフライン動作のためにアプリ本体をキャッシュする。
// 方針: 「ネットワーク優先 + タイムアウト時はキャッシュ」。
//   - オンラインなら常に最新のファイルを使う(更新のたびにバージョンを上げ忘れても古いままにならない)
//   - オフライン/回線が遅い時はキャッシュから即座に表示する
// ファイルを追加したら ASSETS にも追加し、CACHE_NAME の番号を上げること。

const CACHE_NAME = 'handnote-v9';
const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/db.js',
  './js/editor.js',
  './js/renderer.js',
  './js/pdf.js',
  './js/backup.js',
  './js/sync.js',
  './js/scribble.js',
  './js/palette.js',
  './js/config.js',
  './js/google-auth.js',
  './js/drive-api.js',
  './js/drive-sync.js',
  './js/drive-auto.js',
  './js/note-format.js',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];
const NETWORK_TIMEOUT_MS = 3000;

// インストール時に全ファイルをキャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

// 古いバージョンのキャッシュを削除
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    // ネットワークから取得(HTTPキャッシュは再検証させる)。成功したらキャッシュを更新
    const network = fetch(req, { cache: 'no-cache' }).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    });
    network.catch(() => {}); // タイムアウト後に失敗しても未処理エラーにしない
    const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS, null));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
    } catch (e) {
      // オフライン等。下でキャッシュを探す
    }
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    return network; // キャッシュにも無ければネットワークの結果を待つ
  })());
});
