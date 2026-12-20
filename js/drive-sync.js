// Google Drive との同期の手順と、競合の判定
//
// Drive の中:  handnote/<ノート名>/note.json, page-<ページID>-<版>.json
//   - ページは上書きせず新しいファイルとして送り、最後に note.json を更新する。
//     途中で切れても、Drive には前回の完全な状態が残る。使わなくなった古いページはその後ゴミ箱へ。
//   - note.json の appProperties.rev は保存のたびに変わる合い札。
//     前回の同期で見た rev と違えば「他の端末が変更した」と分かる。
//
// sync ストアの記録:
//   { key, account, noteId, hidden, title,
//     folderId, fileId,            … Drive 上のノートのフォルダと note.json
//     rev,                         … 最後に同期した時の合い札(null = 未同期)
//     pendingRev, pendingUpdated,  … note.json を送る直前に書く。応答を受け取れなかった時の確認用
//     localUpdated,                … その時のこの端末のノートの更新日時(null = 送る変更あり)
//     pages: { ページID: { updated, fileId } } }
//
// 競合: 更新日時が新しい方を採用し、古い方は「競合コピー」という別ノートで残す。

import * as db from './db.js';
import * as api from './drive-api.js';
import { getAuthState } from './google-auth.js';
import { encodeNote, encodePage, decodeNote, decodePage } from './note-format.js';
import { makeThumb } from './backup.js';

const ROOT_NAME = 'handnote';
const PARALLEL = 4; // ページの送受信を同時に行う数

let running = false;
let idleWaiters = [];
export const isRunning = () => running;

// 実行中の同期が終わるまで待つ
export async function whenIdle() {
  while (running) await new Promise((r) => idleWaiters.push(r));
}

function accountId() {
  const { account } = getAuthState();
  if (!account) throw new Error('Googleにログインしてください');
  return account.id;
}

const json = (data) => new Blob([JSON.stringify(data)], { type: 'application/json' });

async function parallel(list, fn) {
  const out = new Array(list.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, async () => {
    while (next < list.length && !failed) {
      const i = next++;
      try { out[i] = await fn(list[i]); } catch (err) { failed = true; throw err; }
    }
  }));
  return out;
}

// ===== 記録 =====

async function loadRecords(account) {
  const map = new Map();
  for (const r of await db.getSyncRecords()) if (r.account === account) map.set(r.noteId, r);
  return map;
}

function newRecord(account, noteId) {
  return {
    key: `${account}:${noteId}`, account, noteId, hidden: false, title: '',
    folderId: null, fileId: null, rev: null, pendingRev: null, pendingUpdated: null, localUpdated: null, pages: {},
  };
}

// まだ Drive に保存していないノートの数
export async function countUnsaved() {
  const { account } = getAuthState();
  if (!account) return 0;
  const recs = await loadRecords(account.id);
  return (await db.listNotes()).filter((n) => canSync(n) && isLocalChanged(n, recs.get(n.id))).length;
}

// この端末で削除したが、Drive には残っているノート
export async function listHidden() {
  const { account } = getAuthState();
  if (!account) return [];
  const local = new Set((await db.listNotes()).map((n) => n.id));
  return [...(await loadRecords(account.id)).values()].filter((r) => r.hidden && r.fileId && !local.has(r.noteId));
}

// PDF のノートは、本体の送受信を作るまで同期の対象にしない
const canSync = (note) => note.type !== 'pdf';

const isLocalChanged = (note, rec) => !rec || !rec.rev || rec.localUpdated !== note.updated;

// Drive のページ一覧を記録用の形にする。更新日時が不明なページは、内容が同じと言い切れないので -1 にする
function pagesFromRemote(remoteNote) {
  return Object.fromEntries(remoteNote.pages.map((p) => [p.id, { updated: p.updated || -1, fileId: p.fileId }]));
}

// ===== Drive のノート一覧 =====

// ノートID → note.json のファイル情報
async function listRemote() {
  const map = new Map();
  for (const f of await api.findFiles('note')) {
    const p = f.appProperties;
    if (!p.noteId || !p.rev) continue;
    const prev = map.get(p.noteId);
    if (!prev || Number(p.updated) > Number(prev.appProperties.updated)) map.set(p.noteId, f);
  }
  return map;
}

// 一覧への反映が遅れている場合があるので、記録にあるファイルは直接確かめる
async function findRemote(remotes, rec, noteId) {
  return remotes.get(noteId) || (rec && rec.fileId ? await api.getFile(rec.fileId) : null);
}

async function readRemoteNote(remote) {
  return decodeNote(await api.readJson(remote.id));
}

// ===== 保存(送信) =====

async function rootFolder(account) {
  const key = `handnote.driveRoot.${account}`;
  const saved = localStorage.getItem(key);
  if (saved && await api.getFile(saved)) return saved;
  const found = (await api.findFiles('root'))[0] || await api.createFolder(ROOT_NAME, null, { handnote: 'root' });
  localStorage.setItem(key, found.id);
  return found.id;
}

// remote は、直前に比較した note.json の情報(無ければ null)
async function upload(noteId, rec, remote, getRoot, discard) {
  const snap = await db.readSnapshot(noteId);
  if (!snap) return;
  const { note, pages } = snap;
  if (pages.some((p) => !p)) throw new Error('読み込めないページがあります。ノートを開いて確認してください');

  if (!remote) { // Drive に無い(初回、または Drive 側で消された)→ すべて送り直す
    rec = { ...rec, rev: null, fileId: null, pages: {} };
    if (rec.folderId && !(await api.getFile(rec.folderId))) rec.folderId = null;
  } else {
    rec = { ...rec, fileId: remote.id, folderId: (remote.parents && remote.parents[0]) || rec.folderId };
  }
  if (!rec.folderId) {
    rec.title = note.title;
    rec.folderId = (await api.createFolder(note.title, await getRoot(), { handnote: 'folder', noteId })).id;
    await db.putSyncRecord(rec); // 途中で失敗しても、次回同じフォルダを使う
  }

  // 1. 変わったページを新しいファイルとして送る
  const sent = {};
  await parallel(pages, async (p) => {
    const old = rec.pages[p.id];
    const updated = p.updated || 0;
    if (old && old.updated === updated) { sent[p.id] = old; return; }
    const f = await api.uploadFile(null, {
      name: `page-${p.id}-${db.uid()}.json`,
      parents: [rec.folderId],
      appProperties: { handnote: 'page', noteId },
    }, json(encodePage(p)));
    sent[p.id] = { updated, fileId: f.id };
  });

  // 2. 送っている間に他の端末が保存していないか確かめる
  if (remote) {
    const now = await api.getFile(remote.id);
    if (!now || now.appProperties.rev !== remote.appProperties.rev) {
      throw new Error('他の端末でも保存中のようです。もう一度お試しください');
    }
  }

  // 3. note.json を更新する。ここで初めて新しい内容に切り替わる
  const rev = db.uid();
  await db.putSyncRecord({ ...rec, pendingRev: rev, pendingUpdated: note.updated, pendingPages: sent });
  const meta = {
    name: 'note.json',
    description: note.title,
    appProperties: { handnote: 'note', noteId, rev, updated: String(note.updated) },
    ...(remote ? {} : { parents: [rec.folderId] }),
  };
  const data = encodeNote(note, pages.map((p) => ({ id: p.id, ...sent[p.id] })));
  const file = await api.uploadFile(remote ? remote.id : null, meta, json(data));
  const before = rec.pages;
  await db.putSyncRecord({
    ...newRecord(rec.account, noteId), title: note.title,
    folderId: rec.folderId, fileId: file.id, rev, localUpdated: note.updated, pages: sent,
    hidden: !(await db.getNote(noteId)), // 送っている間に端末で削除された場合
  });

  // 4. 後片付け。失敗しても保存自体は済んでいるので無視する
  const used = new Set(Object.values(sent).map((p) => p.fileId));
  const unused = Object.values(before).map((p) => p.fileId).filter((id) => !used.has(id));
  await parallel(unused, (id) => discard(id).catch(() => {}));
  if (rec.title !== note.title) await api.updateMeta(rec.folderId, { name: note.title }).catch(() => {});
}

// ===== 読み込み(受信) =====

// Drive のノートを組み立てる(まだ端末には書かない)
async function fetchNote(data, rec) {
  const local = rec ? await db.readSnapshot(data.id) : null;
  const localPages = new Map(((local && local.pages) || []).filter(Boolean).map((p) => [p.id, p]));
  const pages = await parallel(data.pages, async (entry) => {
    // 前回の同期から変わっていないページは、端末にあるものをそのまま使う
    const r = rec && rec.pages[entry.id];
    const mine = localPages.get(entry.id);
    if (r && mine && r.fileId === entry.fileId && r.updated === (mine.updated || 0)) return mine;
    const p = decodePage(await api.readJson(entry.fileId), data.id);
    if (p.id !== entry.id) throw new Error('ページのデータが壊れています');
    p.updated = entry.updated || 0;
    return p;
  });
  const note = {
    id: data.id, type: data.type || 'blank', title: data.title, created: data.created, updated: data.updated,
    pages: pages.map((p) => p.id), thumb: await makeThumb(pages[0]),
  };
  return { note, pages };
}

function syncedRecord(account, note, pages, remote, remoteNote) {
  const files = new Map(remoteNote.pages.map((p) => [p.id, p.fileId]));
  return {
    ...newRecord(account, note.id), title: note.title,
    folderId: (remote.parents && remote.parents[0]) || null, fileId: remote.id,
    rev: remote.appProperties.rev, localUpdated: note.updated,
    pages: Object.fromEntries(pages.map((p) => [p.id, { updated: p.updated || 0, fileId: files.get(p.id) }])),
  };
}

// ===== 競合 =====

// 別のノートとして複製する(ID を付け直すので、元のノートとは独立する)
function conflictCopy({ note, pages }) {
  const d = new Date(note.updated);
  const p2 = (v) => String(v).padStart(2, '0');
  const when = `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const id = db.uid();
  const now = Date.now();
  const copies = pages.map((p) => ({ ...p, id: db.uid(), noteId: id, updated: now }));
  return {
    note: { ...note, id, title: `${note.title}(競合コピー ${when})`, pages: copies.map((p) => p.id) },
    pages: copies,
  };
}

// 両方で変更されたノートを解決する。戻り値は { rec, localWins }(今は入れ替えられない場合は null)
async function resolveConflict(local, rec, remote, canReplace) {
  if (!canReplace(local.id)) return null;
  const remoteNote = await readRemoteNote(remote);
  const mine = await db.readSnapshot(local.id);
  if (!mine || mine.pages.some((p) => !p)) throw new Error('読み込めないページがあります。ノートを開いて確認してください');
  const theirs = await fetchNote(remoteNote, rec);
  const expect = { id: local.id, updated: local.updated };
  if (!canReplace(local.id)) return null; // 受信している間に開かれた

  if (local.updated >= remoteNote.updated) {
    // この端末の方が新しい: Drive の内容をコピーとして残す。この端末の内容は次の保存で送られる
    const next = {
      ...newRecord(rec.account, local.id), title: remoteNote.title,
      folderId: (remote.parents && remote.parents[0]) || rec.folderId, fileId: remote.id,
      rev: remote.appProperties.rev, localUpdated: null, pages: pagesFromRemote(remoteNote),
    };
    await db.putNotes([conflictCopy(theirs)], { rec: next, expect });
    return { rec: next, localWins: true };
  }
  // Drive の方が新しい: この端末の内容をコピーとして残し、Drive の内容に入れ替える
  const copy = conflictCopy(mine);
  copy.note.thumb = await makeThumb(copy.pages[0]);
  const next = syncedRecord(rec.account, theirs.note, theirs.pages, remote, remoteNote);
  if (!canReplace(local.id)) return null;
  await db.putNotes([copy, theirs], { rec: next, expect });
  return { rec: next, localWins: false };
}

// ===== 1ノートの同期 =====

/**
 * @param mode 'save'(Driveに保存)/ 'load'(Driveから読み込み)/ 'auto'(自動保存)
 * 結果は total に足す
 */
async function syncNote(mode, noteId, ctx) {
  const { account, recs, remotes, getRoot, total, canReplace } = ctx;
  const saving = mode !== 'load';
  // 置き換わった古いページ: 手動保存ではゴミ箱へ。自動保存は回数が多く、ゴミ箱が容量を使い続けるので完全に消す
  const discard = mode === 'auto' ? api.remove : api.trash;
  const local = await db.getNote(noteId);
  let rec = recs.get(noteId) || newRecord(account, noteId);
  if (!local && (saving || rec.hidden)) return;
  let remote = await findRemote(remotes, rec, noteId);
  // 保存した直後は一覧が古いことがある。変わって見える時は直接確かめて、競合の誤判定を防ぐ
  if (remote && rec.rev && remote.appProperties.rev !== rec.rev) remote = await api.getFile(remote.id);

  // 前回 note.json を送ったのに応答を受け取れなかった場合、実際は届いていたなら同期済みとして扱う
  if (remote && rec.pendingRev && remote.appProperties.rev === rec.pendingRev) {
    rec = {
      ...newRecord(account, noteId), hidden: rec.hidden, title: rec.title,
      folderId: rec.folderId, fileId: remote.id,
      rev: rec.pendingRev, localUpdated: rec.pendingUpdated, pages: rec.pendingPages,
    };
    await db.putSyncRecord(rec);
  }

  if (!local) { // Drive にだけある
    if (!remote) return;
    await download(null, rec, remote, account);
    total.loaded++;
    return;
  }

  if (!remote) { // この端末にだけある
    if (saving) { await upload(noteId, rec, null, getRoot, discard); total.saved++; }
    return;
  }

  // 記録が無いが両方にあり、更新日時が同じ → 同じ内容なので、ひも付けるだけ
  if (!rec.rev && Number(remote.appProperties.updated) === local.updated) {
    const rn = await readRemoteNote(remote);
    rec = {
      ...newRecord(account, noteId), title: rn.title, folderId: (remote.parents && remote.parents[0]) || null,
      fileId: remote.id, rev: remote.appProperties.rev, localUpdated: local.updated, pages: pagesFromRemote(rn),
    };
    await db.putSyncRecord(rec);
  }

  const localChanged = isLocalChanged(local, rec);
  const remoteChanged = rec.rev !== remote.appProperties.rev;
  if (!localChanged && !remoteChanged) { total.same++; return; }

  if (localChanged && remoteChanged) {
    const r = await resolveConflict(local, rec, remote, canReplace);
    if (!r) { total.blocked++; return; }
    total.conflicts++;
    if (r.localWins) {
      if (saving) { await upload(noteId, r.rec, remote, getRoot, api.trash); total.saved++; } else total.waiting++;
    } else { total.loaded++; total.replaced.push(noteId); }
    return;
  }
  if (localChanged) {
    if (saving) { await upload(noteId, rec, remote, getRoot, discard); total.saved++; } else total.waiting++;
    return;
  }
  // Drive だけが新しい
  if (mode === 'load') { await download(local, rec, remote, account); total.loaded++; } else total.newer++;
}

async function download(local, rec, remote, account) {
  const remoteNote = await readRemoteNote(remote);
  const got = await fetchNote(remoteNote, rec);
  await db.putNotes([got], {
    rec: syncedRecord(account, got.note, got.pages, remote, remoteNote),
    expect: { id: got.note.id, updated: local ? local.updated : null },
  });
}

// ===== 外から呼ぶもの =====

async function run(mode, onProgress, { onlyId = null, canReplace = () => true } = {}) {
  if (running) throw new Error('同期中です。終わるまでお待ちください');
  running = true;
  // blocked: 開いているため競合を整理できなかった数  replaced: Drive の内容に入れ替わったノート
  // saved/loaded: 保存・読み込みした数  same: 変更なし  waiting: 未保存のまま  newer: Drive の方が新しい
  const total = { saved: 0, loaded: 0, same: 0, waiting: 0, newer: 0, conflicts: 0, errors: [], blocked: 0, replaced: [] };
  try {
    const account = accountId();
    const remotes = await listRemote();
    let root = null;
    const ctx = { account, remotes, total, canReplace, recs: await loadRecords(account), getRoot: () => (root = root || rootFolder(account)) };
    const done = new Set();
    // 保存では、途中でできた競合コピーも続けて送る
    for (;;) {
      const list = (await db.listNotes()).filter(canSync);
      const notes = new Map(list.filter((n) => mode !== 'auto' || isLocalChanged(n, ctx.recs.get(n.id))).map((n) => [n.id, n.title]));
      if (mode === 'load') for (const [id, f] of remotes) if (!notes.has(id)) notes.set(id, f.description || '');
      const ids = (onlyId ? [onlyId] : [...notes.keys()]).filter((id) => !done.has(id));
      if (!ids.length || (mode === 'load' && done.size)) break;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        done.add(id);
        onProgress(i + 1, ids.length, notes.get(id) || '');
        try {
          await syncNote(mode, id, ctx);
        } catch (err) {
          if (err.fatal) { err.total = total; throw err; }
          console.error(err);
          total.errors.push(`「${notes.get(id) || 'ノート'}」: ${err.message}`);
        }
      }
    }
    return total;
  } finally {
    running = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((r) => r());
  }
}

export const saveAll = (onProgress = () => {}) => run('save', onProgress);
// 未保存のノートだけを送る。canReplace(ノートID) が false のノートは、競合していても触らない
export const autoSave = (canReplace) => run('auto', () => {}, { canReplace });
export const loadAll = (onProgress = () => {}) => run('load', onProgress);

// この端末で削除したノートを Drive から戻す
export async function restore(noteId) {
  const rec = (await loadRecords(accountId())).get(noteId);
  if (!rec) throw new Error('記録が見つかりません');
  await db.putSyncRecord({ ...rec, hidden: false });
  try {
    const total = await run('load', () => {}, { onlyId: noteId });
    if (total.errors.length) throw new Error(total.errors[0]);
    if (!total.loaded) throw new Error('Driveに見つかりませんでした');
  } catch (err) {
    await db.putSyncRecord(rec); // 一覧に残して、もう一度試せるようにする
    throw err;
  }
}
