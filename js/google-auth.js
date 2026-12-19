// Google ログイン(Google Identity Services のトークンモデル)
//
// - アクセストークンはメモリにだけ置く(端末に保存しない)。アプリを開き直したら再接続が必要。
// - トークンは約1時間で切れる。取り直しにはポップアップが要るので、
//   requestLogin() は必ずボタンのタップ処理の中から「await を挟まずに」呼ぶこと
//   (間に非同期処理が入ると、iPad の Safari がポップアップをブロックする)。
// - Google のスクリプトが読めなくても(オフライン等)、ノートの機能には影響しない。

const GIS_URL = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,permissionId)';
const LS_ACCOUNT = 'handnote.google';   // 前回のアカウント { id, email, name }。トークンは入れない
const EXPIRY_MARGIN_MS = 60 * 1000;     // 実際の期限より少し早めに「切れた」とみなす
const NO_REPLY_MS = 60 * 1000;          // ログイン画面から返事が無い時に案内を出すまでの時間

let clientId = '';
let client = null;        // GIS のトークンクライアント
let loading = null;       // スクリプト読み込み中の Promise
let loadFailed = false;
let token = null;         // { value, expires }
let account = readAccount();
let waiting = false;      // ログイン画面の返事待ち
let attempt = 0;          // 何回目のログイン操作か(古い操作の結果を無視するため)
let message = '';         // 直近のエラーや案内
let expiryTimer = 0;
let noReplyTimer = 0;
const listeners = new Set();

function readAccount() {
  try { return JSON.parse(localStorage.getItem(LS_ACCOUNT)); } catch { return null; }
}

// ===== 状態 =====

/**
 * status:
 *   unconfigured … config.js が未設定
 *   loading      … Google のスクリプトを読み込み中
 *   unavailable  … スクリプトを読み込めない(オフライン等)
 *   waiting      … ログイン画面の返事待ち
 *   signedIn     … 接続中
 *   expired      … 以前ログインしたが、今はトークンが無い(タップで再接続)
 *   signedOut    … 未ログイン
 */
export function getAuthState() {
  let status;
  if (hasToken()) status = 'signedIn';
  else if (!clientId) status = 'unconfigured';
  else if (waiting) status = 'waiting';
  else if (!client) status = loadFailed ? 'unavailable' : 'loading';
  else status = account ? 'expired' : 'signedOut';
  return { status, account, message, expires: token ? token.expires : 0 };
}

export function onAuthChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function notify() {
  const s = getAuthState();
  for (const fn of listeners) fn(s);
}

function hasToken() {
  return !!token && Date.now() < token.expires;
}

// 有効なトークンを返す。無ければ null(勝手にポップアップは出さない)
export function getAccessToken() {
  return hasToken() ? token.value : null;
}

// Drive から 401 が返った時など、今のトークンを使えないものとして捨てる
export function invalidateToken() {
  token = null;
  clearTimeout(expiryTimer);
  notify();
}

// ===== 準備 =====

// アプリの起動時に呼ぶ。タップした瞬間にポップアップを出せるよう、先にスクリプトを読んでおく
export function initAuth(id) {
  clientId = /\.apps\.googleusercontent\.com$/.test((id || '').trim()) ? id.trim() : '';
  if (clientId) prepare();
  notify();
}

export function prepare() {
  if (!clientId || client || loading) return;
  loadFailed = false;
  loading = loadScript()
    .then(() => {
      client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: () => {},        // 実際の処理は requestLogin で差し替える
        error_callback: () => {},
      });
    })
    .catch(() => { loadFailed = true; })
    .finally(() => { loading = null; notify(); });
}

function loadScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_URL;
    s.async = true;
    s.onload = () => (window.google?.accounts?.oauth2 ? resolve() : reject(new Error('GIS')));
    s.onerror = () => { s.remove(); reject(new Error('GIS')); };
    document.head.append(s);
  });
}

// ===== ログイン / ログアウト =====

// ★ 必ずタップ処理の中から直接呼ぶこと
export function requestLogin() {
  if (!client) {
    message = 'Googleの準備ができていません。通信を確認して、もう一度お試しください。';
    prepare();
    notify();
    return;
  }
  const my = ++attempt;
  waiting = true;
  message = '';
  clearTimeout(noReplyTimer);
  noReplyTimer = setTimeout(() => {
    if (my !== attempt || !waiting) return;
    waiting = false; // ボタンをもう一度押せるようにする(遅れて届いた結果は受け取る)
    message = 'ログイン画面から返事がありません。ログインを終えてもこの表示のままなら、この開き方では結果を受け取れていない可能性があります。[no_reply]';
    notify();
  }, NO_REPLY_MS);

  client.callback = (res) => { if (my === attempt) onToken(res, my); };
  client.error_callback = (err) => { if (my === attempt) finish(popupError(err && err.type)); };
  // 前回のアカウントがあれば選び直しを省く。無ければアカウントを選んでもらう
  client.requestAccessToken(account ? { prompt: '', login_hint: account.email } : { prompt: 'select_account' });
  notify();
}

function finish(msg) {
  waiting = false;
  clearTimeout(noReplyTimer);
  message = msg;
  notify();
}

async function onToken(res, my) {
  if (res.error) return finish(`ログインできませんでした。[${res.error}]`);
  if (!window.google.accounts.oauth2.hasGrantedAllScopes(res, SCOPE)) {
    return finish('Googleドライブの許可にチェックが入っていません。もう一度ログインして、許可してください。[scope]');
  }
  // アカウントの確認(Drive API が使えることの確認も兼ねる)
  let user;
  try {
    const r = await fetch(ABOUT_URL, { headers: { Authorization: 'Bearer ' + res.access_token }, cache: 'no-store' });
    if (!r.ok) throw new Error('http_' + r.status);
    user = (await r.json()).user;
  } catch (err) {
    if (my === attempt) finish(`ログインはできましたが、Googleドライブにつながりません。[${err.message}]`);
    return;
  }
  if (my !== attempt) return; // 待っている間にログアウト等をした
  account = { id: user.permissionId, email: user.emailAddress, name: user.displayName };
  localStorage.setItem(LS_ACCOUNT, JSON.stringify(account));
  token = { value: res.access_token, expires: Date.now() + Number(res.expires_in) * 1000 - EXPIRY_MARGIN_MS };
  clearTimeout(expiryTimer);
  expiryTimer = setTimeout(notify, Math.max(0, token.expires - Date.now()) + 100);
  finish('');
}

function popupError(type) {
  if (type === 'popup_failed_to_open') return 'ログイン画面を開けませんでした(ポップアップがブロックされました)。[popup_failed_to_open]';
  if (type === 'popup_closed') return 'ログインが終わる前に、ログイン画面が閉じられました。[popup_closed]';
  return `ログインできませんでした。[${type || 'unknown'}]`;
}

// この端末からログアウトする(ノートも Drive のデータも消えない)
export function logout() {
  attempt++;
  token = null;
  account = null;
  clearTimeout(expiryTimer);
  localStorage.removeItem(LS_ACCOUNT);
  finish('');
}

// iPad はアプリが裏にある間タイマーが止まるので、戻った時に期限を確かめ直す
document.addEventListener('visibilitychange', () => { if (!document.hidden) { prepare(); notify(); } });
window.addEventListener('online', () => { prepare(); notify(); });
