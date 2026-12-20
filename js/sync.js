// PC の同期サーバー(server/handnote_server.py)との通信
//
// サーバーへは HTTPS で送る(アプリ自体が HTTPS のため、HTTP には送れない)。
// 合言葉(トークン)をヘッダーに付けて、同じ Wi-Fi の他人が勝手に書き込めないようにしている。

import * as db from './db.js';
import { makePdf } from './pdf.js';
import { annotatePdf } from './pdf-annotate.js';
import { loadPages, noteToBackup, importBackup } from './backup.js';

const LS_SYNC = 'handnote.sync';
const LS_SYNCED = 'handnote.synced'; // ノートID → 送信済みの更新日時
const TIMEOUT_MS = 30000;
const PDF_TIMEOUT_MS = 180000;        // PDF のノートは大きいので長めに待つ
const MAX_PDF = 200 * 1024 * 1024;    // サーバーが受け付ける大きさ(server/handnote_server.py の MAX_BODY)

export function getSyncSettings() {
  try {
    return { url: '', token: '', auto: false, ...JSON.parse(localStorage.getItem(LS_SYNC)) };
  } catch {
    return { url: '', token: '', auto: false };
  }
}

export function setSyncSettings(s) {
  // 末尾の / を取り除き、https:// を補う
  let url = (s.url || '').trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  const v = { url, token: (s.token || '').trim(), auto: !!s.auto };
  localStorage.setItem(LS_SYNC, JSON.stringify(v));
  return v;
}

export function isConfigured() {
  const s = getSyncSettings();
  return !!(s.url && s.token);
}

function getSynced() {
  try { return JSON.parse(localStorage.getItem(LS_SYNCED)) || {}; } catch { return {}; }
}
function markSynced(note) {
  const m = getSynced();
  m[note.id] = note.updated;
  localStorage.setItem(LS_SYNCED, JSON.stringify(m));
}

// サーバーの API を呼ぶ
async function api(path, { method = 'GET', body = null, type = null, timeout = TIMEOUT_MS } = {}) {
  const s = getSyncSettings();
  if (!s.url || !s.token) throw new Error('PCのアドレスと合言葉を設定してください');
  const headers = { 'X-Token': s.token };
  if (type) headers['Content-Type'] = type;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(s.url + path, { method, body, headers, signal: ctrl.signal, cache: 'no-store' });
  } catch (err) {
    // 証明書が信頼されていない・PC の電源が切れている・アドレス違い などはここに来る
    throw new Error('PCに接続できません(アドレス・証明書・PCのサーバーが起動しているかを確認)');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401) throw new Error('合言葉が違います');
  if (!res.ok) throw new Error(`サーバーエラー (${res.status})`);
  return res;
}

// 接続テスト。成功するとサーバーの保存先フォルダを返す
export async function ping() {
  const res = await api('/api/ping');
  return (await res.json()).out;
}

// 1ノートを送信: バックアップ(JSON)と PDF
// 戻り値: PDF を送れなかった場合の理由(送れたら空)
export async function uploadNote(note) {
  const pages = await loadPages(note);
  const backup = await noteToBackup(note, pages);
  const q = `?id=${encodeURIComponent(note.id)}&title=${encodeURIComponent(note.title)}`;
  await api('/api/backup' + q, { method: 'PUT', body: JSON.stringify(backup), type: 'application/json' });
  let pdf = null, skipped = '';
  if (note.type === 'pdf') {
    try {
      pdf = await annotatePdf(await db.getFileBlob(note.pdf.file), pages, note.pdf.pages);
      if (pdf.size > MAX_PDF) { pdf = null; skipped = 'PDFが200MBを超えています'; }
    } catch (err) {
      if (!err.unsupported) throw err;
      skipped = err.message; // やり直しても同じなので、書き込みデータだけで送信済みにする
    }
  } else {
    pdf = await makePdf(pages, note.title);
  }
  if (pdf) await api('/api/pdf' + q, { method: 'PUT', body: pdf, type: 'application/pdf', timeout: note.pdf ? PDF_TIMEOUT_MS : TIMEOUT_MS });
  markSynced(note);
  return skipped;
}

// 前回の送信以降に変更があったノートをすべて送る
export async function uploadChanged(onProgress = () => {}) {
  const synced = getSynced();
  const notes = (await db.listNotes()).filter((n) => synced[n.id] !== n.updated);
  for (let i = 0; i < notes.length; i++) {
    onProgress(i, notes.length, notes[i]);
    await uploadNote(notes[i]);
  }
  return notes.length;
}

// PC に保存されているバックアップから復元する(新しい方を残す)
export async function restoreFromPC(onProgress = () => {}) {
  const list = await (await api('/api/backups')).json();
  const total = { added: 0, updated: 0, skipped: 0 };
  for (let i = 0; i < list.length; i++) {
    onProgress(i, list.length, list[i]);
    const local = await db.getNote(list[i].id);
    if (local && local.updated >= list[i].updated) { total.skipped++; continue; } // ダウンロード自体を省く
    const data = await (await api('/api/backup?id=' + encodeURIComponent(list[i].id))).json();
    const r = await importBackup(data);
    total.added += r.added; total.updated += r.updated; total.skipped += r.skipped;
    const note = await db.getNote(list[i].id);
    if (note) markSynced(note); // PC と同じ内容なので送信済み扱い
  }
  return total;
}
