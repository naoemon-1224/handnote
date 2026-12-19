// Google Drive API(v3)との通信だけを受け持つ。何をいつ送るかは drive-sync.js が決める。
// スコープは drive.file なので、見えるのはこのアプリが作ったファイルだけ。

import { getAccessToken, invalidateToken } from './google-auth.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,description,parents,trashed,appProperties';
const MULTIPART_MAX = 4 * 1024 * 1024; // これより大きいファイルはレジューマブルアップロード(マルチパートの上限は 5MB)
const TIMEOUT_MS = 60 * 1000;
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const RETRY_MS = [1000, 3000, 8000];   // 混雑時の待ち時間

// fatal: 続けても他のノートも失敗する種類のエラー(通信切れ・ログイン切れ・容量不足)
export class DriveError extends Error {
  constructor(message, { status = 0, fatal = false } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(url, { method = 'GET', headers = {}, body = null, timeout = TIMEOUT_MS } = {}) {
  for (let i = 0; ; i++) {
    const token = getAccessToken();
    if (!token) throw new DriveError('Googleとの接続が切れました。「再接続」を押してから、もう一度お試しください', { status: 401, fatal: true });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    let status = 0;
    let reason = '';
    try {
      const res = await fetch(url, {
        method, body, cache: 'no-store', signal: ctrl.signal,
        headers: { ...headers, Authorization: 'Bearer ' + token },
      });
      const text = await res.text(); // 本文の受信が終わるまでタイムアウトの対象にする
      if (res.ok) return { data: text ? JSON.parse(text) : null, headers: res.headers };
      status = res.status;
      try { reason = JSON.parse(text).error.errors[0].reason; } catch { /* 理由なし */ }
    } catch (err) {
      if (err instanceof SyntaxError) throw new DriveError('Driveのデータが壊れています');
      throw new DriveError('Googleドライブにつながりません。通信を確認してください', { fatal: true });
    } finally {
      clearTimeout(timer);
    }

    if (status === 401) {
      invalidateToken();
      throw new DriveError('Googleとの接続が切れました。「再接続」を押してから、もう一度お試しください', { status, fatal: true });
    }
    // 混雑は少し待ってやり直す。5xx は「実は成功していた」ことがあるので、新規作成(POST)では繰り返さない
    const busy = status === 429 || /rateLimitExceeded/i.test(reason);
    if ((busy || (status >= 500 && method !== 'POST')) && i < RETRY_MS.length) {
      await sleep(RETRY_MS[i]);
      continue;
    }
    if (reason === 'storageQuotaExceeded') throw new DriveError('Googleドライブの空き容量が足りません', { status, fatal: true });
    if (reason === 'accessNotConfigured') throw new DriveError('Google Cloud で Google Drive API が有効になっていません', { status, fatal: true });
    throw new DriveError(`Googleドライブのエラー [${status}${reason ? ' ' + reason : ''}]`, { status, fatal: busy || status >= 500 });
  }
}

// appProperties の handnote の値(root / folder / note / page)で探す
export async function findFiles(kind) {
  const files = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({
      q: `appProperties has { key='handnote' and value='${kind}' } and trashed = false`,
      fields: `nextPageToken,files(${FIELDS})`,
      orderBy: 'createdTime',
      pageSize: '1000',
      spaces: 'drive',
    });
    if (pageToken) q.set('pageToken', pageToken);
    const { data } = await request(`${API}?${q}`);
    files.push(...data.files);
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return files;
}

// ファイルの情報。無い・ゴミ箱の中なら null
export async function getFile(id) {
  try {
    const { data } = await request(`${API}/${encodeURIComponent(id)}?fields=${FIELDS}`);
    return data.trashed ? null : data;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

export async function readJson(id) {
  return (await request(`${API}/${encodeURIComponent(id)}?alt=media`)).data;
}

export async function createFolder(name, parentId, appProperties) {
  return updateMeta(null, { name, mimeType: FOLDER_MIME, appProperties, ...(parentId ? { parents: [parentId] } : {}) });
}

// 名前などの情報だけを変える(id が null なら新規作成)
export async function updateMeta(id, meta) {
  const { data } = await request(`${API}${id ? '/' + encodeURIComponent(id) : ''}?fields=${FIELDS}`, {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  });
  return data;
}

// 完全に削除する(自動保存で置き換わった古いページ用。ゴミ箱を経由しない)
export async function remove(id) {
  await request(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function trash(id) {
  return updateMeta(id, { trashed: true });
}

/**
 * ファイルの中身を送る
 * @param id    上書きするファイルのID(null なら新規作成)
 * @param meta  { name, parents, appProperties, ... }
 * @param blob  中身
 */
export async function uploadFile(id, meta, blob) {
  const method = id ? 'PATCH' : 'POST';
  const base = `${UPLOAD}${id ? '/' + encodeURIComponent(id) : ''}?fields=${FIELDS}`;
  if (blob.size <= MULTIPART_MAX) {
    const boundary = 'handnote' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${blob.type}\r\n\r\n`, blob, `\r\n--${boundary}--`,
    ]);
    const { data } = await request(base + '&uploadType=multipart', {
      method, body, timeout: UPLOAD_TIMEOUT_MS,
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    });
    return data;
  }
  // レジューマブル: 先に送り先のURLをもらい、そこへ中身を送る
  const start = await request(base + '&uploadType=resumable', {
    method,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': blob.type,
      'X-Upload-Content-Length': String(blob.size),
    },
    body: JSON.stringify(meta),
  });
  const url = start.headers.get('Location');
  if (!url) throw new DriveError('大きいファイルの送信を開始できませんでした');
  const { data } = await request(url, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob, timeout: UPLOAD_TIMEOUT_MS });
  return data;
}
