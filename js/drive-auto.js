// Drive への自動保存: 編集が止まって数秒たったら、未保存のノートだけを送る
//
// - 端末への保存が常に先。ここで失敗しても、ノートは端末に残っている。
// - トークンが切れている間は何も送らず「未保存」のままにする(ログイン画面は勝手に出さない)。
// - 編集中のノートが Drive 側でも変わっていたら、開いている間は触らず、一覧に戻ってから整理する。

import * as drive from './drive-sync.js';
import { getAuthState, onAuthChange } from './google-auth.js';
import { errorText } from './errors.js';

const DELAY_MS = 5000;          // 最後の編集からこの時間後に保存
const MIN_INTERVAL_MS = 15000;  // 自動保存どうしの最短の間隔(重いページを何度も送らない)
const SOON_MS = 300;             // 再接続した時に、保存を始めるまでの時間
const RETRY_MS = [3000, 15000, 60000]; // 失敗した時に、やり直すまでの時間(続けて失敗したら延ばす)

let enabled = false;
let timer = 0;
let lastRun = 0;
let working = false;
let again = false;       // 保存中に次の依頼が来た
let urgent = false;      // 再接続の直後。編集が続いていても、保存を先延ばしにしない
let failures = 0;        // 続けて失敗した回数
let wasSignedIn = false;
let cb = {};
let state = { kind: 'off', unsaved: 0, message: '' };

/**
 * kind:
 *   off      … 未ログイン、または自動保存が切
 *   saved    … すべて保存済み
 *   pending  … 未保存あり(この後、自動で送る)
 *   saving   … 保存中
 *   expired  … 再接続が必要
 *   conflict … 開いているノートが Drive 側でも変更されている
 *   error    … 失敗(自動でやり直す)
 */
export const getAutoState = () => state;

/**
 * @param canReplace (noteId) => boolean  そのノートを入れ替えてよいか(開いていなければ true)
 * @param onState    状態が変わった時
 * @param bytesText  ({ n, size }) => 進み具合の文字
 * @param onDone     保存が終わった時(total を渡す)
 */
export function initAutoSave(options) {
  cb = options;
  onAuthChange(() => {
    const now = getAuthState().status === 'signedIn';
    if (now && !wasSignedIn) { // つながったら、たまっていた分をすぐ送る
      failures = 0;
      schedule(SOON_MS);
      urgent = true; // 保存中なら、それが終わった後にすぐ送る
    }
    if (now !== wasSignedIn) refresh();
    wasSignedIn = now;
  });
  window.addEventListener('online', () => schedule(1000));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(1000); });
}

export function setAutoSave(on) {
  enabled = on;
  clearTimeout(timer);
  if (on) schedule(1000);
  refresh();
}

// ノートが変わった時に呼ぶ
export function noteChanged() {
  if (!enabled) return refresh();
  if (!urgent) schedule(Math.max(DELAY_MS, lastRun + MIN_INTERVAL_MS - Date.now()));
  refresh();
}

// 待たずに送る(ノートを閉じた時・アプリが裏に回る時)
export function saveSoon() {
  schedule(0);
}

function schedule(ms) {
  clearTimeout(timer);
  if (enabled) timer = setTimeout(work, ms);
}

function setState(kind, unsaved, message = '') {
  state = { kind, unsaved, message };
  cb.onState(state);
}

// 未保存の数を数え直して表示を更新する
export async function refresh(problem = null) {
  let unsaved = state.unsaved;
  try {
    unsaved = await drive.countUnsaved();
  } catch (err) {
    console.warn(err);
    problem = problem || { kind: 'error', message: errorText(err) };
  }
  if (working) return;
  const { status, account } = getAuthState();
  if (!account || !enabled) setState('off', unsaved);
  else if (!unsaved && !problem) setState('saved', 0);
  else if (status !== 'signedIn') setState('expired', unsaved);
  else if (problem) setState(problem.kind, unsaved, problem.message);
  else setState('pending', unsaved);
}

async function work() {
  if (!enabled) return;
  if (working) { again = true; return; }
  urgent = false;
  if (getAuthState().status !== 'signedIn') return refresh();
  working = true;
  again = false;
  let problem = null;
  try {
    problem = await send();
  } catch (err) {
    console.warn(err);
    problem = { kind: 'error', message: errorText(err) };
  } finally {
    working = false;
  }
  const failed = problem && problem.kind === 'error';
  if (!failed) failures = 0;
  if (urgent) schedule(SOON_MS);
  else if (again) noteChanged();
  else if (failed) schedule(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
  await refresh(problem);
}

// 未保存のノートを送る。戻り値は、残った問題(無ければ null)
async function send() {
  const unsaved = await drive.countUnsaved();
  if (!unsaved) return null;
  lastRun = Date.now();
  setState('saving', unsaved);
  await drive.whenIdle(); // 手動の保存・読み込みが終わるのを待つ
  let total;
  let problem = null;
  try {
    total = await drive.autoSave(cb.canReplace, (i, n, title, bytes) => {
      if (bytes) setState('saving', state.unsaved, cb.bytesText(bytes)); // PDF 本体を送っている時は進み具合も出す
    });
    if (total.errors.length) problem = { kind: 'error', message: total.errors[0] };
    else if (total.blocked) problem = { kind: 'conflict', message: '' };
  } catch (err) {
    console.warn(err);
    total = err.total; // 途中まで保存できた分
    problem = { kind: 'error', message: errorText(err) };
  }
  if (total) await cb.onDone(total);
  return problem;
}
