// Google Drive との同期の手順と、競合の判定
//
// Drive の中:  handnote/<ノート名>/note.json, page-<ページID>-<版>.json
//   - ページは上書きせず新しいファイルとして送り、最後に note.json を更新する。
//     途中で切れても、Drive には前回の完全な状態が残る。使わなくなった古いページはその後ゴミ箱へ。
//   - PDF のノートには original.pdf(元の PDF)も置く。送るのは最初の1回だけ。
//     何も書いていない PDF のページは、ファイルを作らず note.json にだけ載せる。
//   - note.json の appProperties.rev は保存のたびに変わる合い札。
//     前回の同期で見た rev と違えば「他の端末が変更した」と分かる。
//
// sync ストアの記録:
//   { key, account, noteId, hidden, title,
//     trashed,                     … 端末と Drive の両方から削除した(Drive のゴミ箱にある)
//     folderId, fileId,            … Drive 上のノートのフォルダと note.json
//     rev,                         … 最後に同期した時の合い札(null = 未同期)
//     pendingRev, pendingUpdated,  … note.json を送る直前に書く。応答を受け取れなかった時の確認用
//     localUpdated,                … その時のこの端末のノートの更新日時(null = 送る変更あり)
//     pdfKey, pdfFileId,           … 端末の PDF 本体の ID と、Drive の original.pdf
//     pdfSession,                  … original.pdf を送っている途中の送り先URL(続きから送るため)
//     folder: { id, moved },       … Drive の note.json に書いてあるフォルダ(最後に同期した時点)
//     pages: { ページID: { updated, fileId } } }  … fileId が null = 何も書いていない PDF のページ
//
// フォルダ: ノートを移しても中身の更新日時は変えず、「後から移した方」を採る。移動だけなら送るのは note.json だけで、
//   移動と書き込みが別の端末で起きても競合コピーは作らない。フォルダの一覧は handnote/folders.json(下の「フォルダの一覧」)
//
// 競合: 更新日時が新しい方を採用し、古い方は「競合コピー」という別ノートで残す。

import * as db from './db.js';
import * as api from './drive-api.js';
import { errorText } from './errors.js';
import { getAuthState } from './google-auth.js';
import { encodeNote, encodePage, decodeNote, decodePage, isUntouched, untouchedPage, folderOf } from './note-format.js';
import { makeThumb, THUMB_WIDTH } from './backup.js';
import { PdfSource, cacheLib } from './pdf-view.js';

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
    folder: { id: null, moved: 0 },
    pdfKey: null, pdfFileId: null, pdfSession: null,
  };
}

// PDF についての記録だけを取り出す(記録を作り直す時に引き継ぐ)
const pdfOf = (rec) => ({ pdfKey: rec.pdfKey || null, pdfFileId: rec.pdfFileId || null });
const pdfFromRemote = (remoteNote) => (remoteNote.pdf ? { pdfKey: remoteNote.pdf.file, pdfFileId: remoteNote.pdf.fileId } : {});

// まだ Drive に保存していないノートの数(フォルダの一覧を変えていれば、それも1つと数える)
export async function countUnsaved() {
  const { account } = getAuthState();
  if (!account) return 0;
  const recs = await loadRecords(account.id);
  const notes = (await db.listNotes()).filter((n) => isLocalChanged(n, recs.get(n.id))).length;
  return notes + (await foldersChanged(account.id) ? 1 : 0);
}

// この端末で削除したが、Drive には残っているノート
export async function listHidden() {
  const { account } = getAuthState();
  if (!account) return [];
  const local = new Set((await db.listNotes()).map((n) => n.id));
  return [...(await loadRecords(account.id)).values()].filter((r) => r.hidden && r.fileId && !local.has(r.noteId));
}

// 中身を変えた、または Drive より後にフォルダを移した
const isLocalChanged = (note, rec) => !rec || !rec.rev || rec.localUpdated !== note.updated
  || folderOf(note).moved > folderOf(rec.folder && { folderId: rec.folder.id, folderMoved: rec.folder.moved }).moved;
const recFolder = (rec) => (rec && rec.folder) || { id: null, moved: 0 };

// Drive のページ一覧を記録用の形にする。更新日時が不明なページは、内容が同じと言い切れないので -1 にする
function pagesFromRemote(remoteNote) {
  return Object.fromEntries(remoteNote.pages.map((p) => [p.id, { updated: p.updated || -1, fileId: p.fileId || null }]));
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

// Drive に original.pdf がある状態にして、その ID を記録した rec を返す
async function ensureOriginal(note, rec, ctx) {
  const key = note.pdf.file;
  if (rec.pdfFileId && rec.pdfKey === key) return rec;
  const meta = { name: 'original.pdf', parents: [rec.folderId], appProperties: { handnote: 'pdf', noteId: note.id } };
  const save = async (change) => { rec = { ...rec, ...change }; await db.putSyncRecord(rec); };

  // 競合コピーなど、同じ PDF を既に送ったノートがあれば、Drive の中でコピーする
  for (const r of (await loadRecords(rec.account)).values()) {
    if (r.noteId === note.id || r.pdfKey !== key || !r.pdfFileId || !(await api.getFile(r.pdfFileId))) continue;
    const f = await api.copyFile(r.pdfFileId, meta);
    await save({ pdfKey: key, pdfFileId: f.id, pdfSession: null });
    return rec;
  }

  const blob = await db.getFileBlob(key);
  if (!blob) throw new Error('PDF本体がこの端末にないため、保存できません');
  const f = await api.uploadLarge(meta, blob, {
    session: rec.pdfKey === key ? rec.pdfSession : null,
    onSession: (url) => save({ pdfKey: key, pdfFileId: null, pdfSession: url }),
    onProgress: (n) => ctx.onBytes(n, blob.size),
  });
  await save({ pdfKey: key, pdfFileId: f.id, pdfSession: null });
  return rec;
}

// remote は、直前に比較した note.json の情報(無ければ null)
async function upload(noteId, rec, remote, ctx, discard) {
  const head = await db.getNote(noteId);
  if (!head) return;

  if (!remote) { // Drive に無い(初回、または Drive 側で消された)→ すべて送り直す
    rec = { ...rec, rev: null, fileId: null, pages: {} };
    if (rec.folderId && !(await api.getFile(rec.folderId))) Object.assign(rec, { folderId: null, pdfSession: null });
    if (rec.pdfFileId && !(await api.getFile(rec.pdfFileId))) rec.pdfFileId = null;
  } else {
    rec = { ...rec, fileId: remote.id, folderId: (remote.parents && remote.parents[0]) || rec.folderId };
  }
  if (!rec.folderId) {
    rec.title = head.title;
    rec.folderId = (await api.createFolder(head.title, await ctx.getRoot(), { handnote: 'folder', noteId })).id;
    await db.putSyncRecord(rec); // 途中で失敗しても、次回同じフォルダを使う
  }

  // 0. PDF 本体(最初の1回だけ)。時間がかかるので、ノートの内容を読むのはこの後にする
  if (head.pdf) rec = await ensureOriginal(head, rec, ctx);

  const snap = await db.readSnapshot(noteId);
  if (!snap) return; // 送っている間に削除された
  const { note, pages } = snap;
  if (pages.some((p) => !p)) throw new Error('読み込めないページがあります。ノートを開いて確認してください');

  // 1. 変わったページを新しいファイルとして送る
  const sent = {};
  await parallel(pages, async (p) => {
    const old = rec.pages[p.id];
    const updated = p.updated || 0;
    if (old && old.updated === updated) { sent[p.id] = old; return; }
    if (isUntouched(p)) { sent[p.id] = { updated, fileId: null }; return; }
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
  // フォルダは、この端末と Drive のうち後から移した方(このノートを開いていて、Drive の移動を反映できていない時のため)
  const mine = folderOf(note);
  const folder = mine.moved >= recFolder(rec).moved ? mine : recFolder(rec);
  const rev = db.uid();
  await db.putSyncRecord({ ...rec, pendingRev: rev, pendingUpdated: note.updated, pendingPages: sent, pendingFolder: folder });
  const meta = {
    name: 'note.json',
    description: note.title,
    appProperties: { handnote: 'note', noteId, rev, updated: String(note.updated) },
    ...(remote ? {} : { parents: [rec.folderId] }),
  };
  const data = encodeNote(note, pages, sent, rec.pdfFileId, folder);
  const file = await api.uploadFile(remote ? remote.id : null, meta, json(data));
  const before = rec.pages;
  await db.putSyncRecord({
    ...newRecord(rec.account, noteId), title: note.title,
    folderId: rec.folderId, fileId: file.id, rev, localUpdated: note.updated, pages: sent, folder, ...pdfOf(rec),
    hidden: !(await db.getNote(noteId)), // 送っている間に端末で削除された場合
  });

  // 4. 後片付け。失敗しても保存自体は済んでいるので無視する
  const used = new Set(Object.values(sent).map((p) => p.fileId));
  const unused = Object.values(before).map((p) => p.fileId).filter((id) => id && !used.has(id));
  await parallel(unused, (id) => discard(id).catch(() => {}));
  if (rec.title !== note.title) await api.updateMeta(rec.folderId, { name: note.title }).catch(() => {});
}

// ===== 読み込み(受信) =====

// Drive の original.pdf を受信する。少しずつ端末に置いていくので、途中で切れても続きから受け取れる
async function fetchOriginal(pdf, onBytes) {
  let parts = await db.getFileParts(pdf.file);
  let got = parts.reduce((n, b) => n + b.size, 0);
  if (got > pdf.size) { await db.clearFileParts(pdf.file); got = 0; }
  while (got < pdf.size) {
    onBytes(got, pdf.size);
    const [blob, whole] = await api.readPart(pdf.fileId, got, pdf.size);
    if (!blob.size) throw new Error('PDF本体を受信できませんでした');
    if (whole && got > 0) { await db.clearFileParts(pdf.file); got = 0; }
    await db.putFilePart(pdf.file, got, blob);
    got += blob.size;
  }
  onBytes(got, pdf.size);
  parts = await db.getFileParts(pdf.file);
  const blob = new Blob(parts, { type: 'application/pdf' });
  if (blob.size !== pdf.size) {
    await db.clearFileParts(pdf.file);
    throw new Error('PDF本体の大きさが合いません。もう一度お試しください');
  }
  cacheLib().catch(() => {}); // オフラインでも開けるように
  return { id: pdf.file, blob };
}

// 1ページ目のサムネイル。PDF を描けない時は、書き込みだけで作る
async function noteThumb(page, pdfBlob) {
  if (!page.pdf || !pdfBlob) return makeThumb(page);
  const source = new PdfSource(async () => pdfBlob);
  try {
    // アプリが裏にある間は PDF の描画が進まないので、待ちすぎない
    const c = await Promise.race([source.renderWidth(page.pdf, THUMB_WIDTH), new Promise((r) => setTimeout(r, 10000, null))]);
    return await makeThumb(page, c && { draw: (ctx, size) => ctx.drawImage(c, 0, 0, size.w, size.h) });
  } catch (err) {
    console.warn(err);
    return makeThumb(page);
  } finally {
    source.close();
  }
}

// Drive のノートを組み立てる(まだ端末には書かない)。file は、端末に無かった PDF 本体
async function fetchNote(data, rec, ctx) {
  const local = rec ? await db.readSnapshot(data.id) : null;
  const localPages = new Map(((local && local.pages) || []).filter(Boolean).map((p) => [p.id, p]));
  const pages = await parallel(data.pages, async (entry) => {
    // 前回の同期から変わっていないページは、端末にあるものをそのまま使う
    const r = rec && rec.pages[entry.id];
    const mine = localPages.get(entry.id);
    if (r && mine && r.fileId === (entry.fileId || null) && r.updated === (mine.updated || 0)) return mine;
    if (!entry.fileId) return untouchedPage(entry, data.id);
    const p = decodePage(await api.readJson(entry.fileId), data.id);
    if (p.id !== entry.id) throw new Error('ページのデータが壊れています');
    p.updated = entry.updated || 0;
    return p;
  });
  let file = null;
  let pdf = null;
  if (data.pdf) {
    const { fileId, ...rest } = data.pdf;
    pdf = rest;
    if (!(await db.hasFile(pdf.file))) file = await fetchOriginal(data.pdf, ctx.onBytes);
  }
  const body = file ? file.blob : pdf && await db.getFileBlob(pdf.file);
  const note = {
    id: data.id, type: data.type || 'blank', title: data.title, created: data.created, updated: data.updated,
    pages: pages.map((p) => p.id), thumb: await noteThumb(pages[0], body),
    ...(pdf ? { pdf } : {}),
    ...(data.folderId || data.folderMoved ? { folderId: folderOf(data).id, folderMoved: folderOf(data).moved } : {}),
  };
  return { note, pages, file };
}

function syncedRecord(account, note, pages, remote, remoteNote) {
  const files = new Map(remoteNote.pages.map((p) => [p.id, p.fileId]));
  return {
    ...newRecord(account, note.id), title: note.title,
    folderId: (remote.parents && remote.parents[0]) || null, fileId: remote.id,
    rev: remote.appProperties.rev, localUpdated: note.updated,
    pages: Object.fromEntries(pages.map((p) => [p.id, { updated: p.updated || 0, fileId: files.get(p.id) || null }])),
    folder: folderOf(remoteNote),
    ...pdfFromRemote(remoteNote),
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
async function resolveConflict(local, rec, remote, ctx) {
  const { canReplace } = ctx;
  if (!canReplace(local.id)) return null;
  const remoteNote = await readRemoteNote(remote);
  const mine = await db.readSnapshot(local.id);
  if (!mine || mine.pages.some((p) => !p)) throw new Error('読み込めないページがあります。ノートを開いて確認してください');
  const theirs = await fetchNote(remoteNote, rec, ctx);
  const { file } = theirs;
  const expect = { id: local.id, updated: local.updated };
  if (!canReplace(local.id)) return null; // 受信している間に開かれた

  if (local.updated >= remoteNote.updated) {
    // この端末の方が新しい: Drive の内容をコピーとして残す。この端末の内容は次の保存で送られる
    const next = {
      ...newRecord(rec.account, local.id), title: remoteNote.title,
      folderId: (remote.parents && remote.parents[0]) || rec.folderId, fileId: remote.id,
      rev: remote.appProperties.rev, localUpdated: null, pages: pagesFromRemote(remoteNote), folder: folderOf(remoteNote),
      ...pdfFromRemote(remoteNote),
    };
    await db.putNotes([conflictCopy(theirs)], { rec: next, expect, file });
    return { rec: next, localWins: true };
  }
  // Drive の方が新しい: この端末の内容をコピーとして残し、Drive の内容に入れ替える
  const copy = conflictCopy(mine);
  copy.note.thumb = await noteThumb(copy.pages[0], copy.note.pdf && await db.getFileBlob(copy.note.pdf.file));
  const next = syncedRecord(rec.account, theirs.note, theirs.pages, remote, remoteNote);
  if (!canReplace(local.id)) return null;
  await db.putNotes([copy, theirs], { rec: next, expect, file });
  return { rec: next, localWins: false };
}

// ===== 1ノートの同期 =====

/**
 * @param mode 'save'(Driveに保存)/ 'load'(Driveから読み込み)/ 'auto'(自動保存)
 * 結果は total に足す
 */
async function syncNote(mode, noteId, ctx) {
  const { account, recs, remotes, total } = ctx;
  const saving = mode !== 'load';
  // 置き換わった古いページ: 手動保存ではゴミ箱へ。自動保存は回数が多く、ゴミ箱が容量を使い続けるので完全に消す
  const discard = mode === 'auto' ? api.remove : api.trash;
  let local = await db.getNote(noteId);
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
      rev: rec.pendingRev, localUpdated: rec.pendingUpdated, pages: rec.pendingPages, folder: rec.pendingFolder || recFolder(rec), ...pdfOf(rec),
    };
    await db.putSyncRecord(rec);
  }

  if (!local) { // Drive にだけある
    // この端末で Drive からも削除したノート。一覧が古くてまだ出てくることがあるので、直接確かめる。
    // ゴミ箱から戻されていた時(他の端末が保存し直した時も)は、普通に読み込む
    if (remote && rec.trashed) remote = await api.getFile(remote.id);
    if (!remote) return;
    await download(null, rec, remote, ctx);
    total.loaded++;
    return;
  }

  if (!remote) { // この端末にだけある
    if (saving) { await upload(noteId, rec, null, ctx, discard); total.saved++; }
    return;
  }

  // 記録が無いが両方にあり、更新日時が同じ → 同じ内容なので、ひも付けるだけ
  if (!rec.rev && Number(remote.appProperties.updated) === local.updated) {
    const rn = await readRemoteNote(remote);
    rec = {
      ...newRecord(account, noteId), title: rn.title, folderId: (remote.parents && remote.parents[0]) || null,
      fileId: remote.id, rev: remote.appProperties.rev, localUpdated: local.updated, pages: pagesFromRemote(rn),
      folder: folderOf(rn), ...pdfFromRemote(rn),
    };
    await db.putSyncRecord(rec);
  }

  // 他の端末がフォルダを移しただけ(中身の更新日時が同じ)なら、中身の競合にはせず、記録を進める
  if (rec.rev && remote.appProperties.rev !== rec.rev && Number(remote.appProperties.updated) === rec.localUpdated) {
    rec = { ...rec, rev: remote.appProperties.rev, fileId: remote.id, folder: folderOf(await readRemoteNote(remote)) };
    await db.putSyncRecord(rec);
  }
  // Drive の方が後から移していれば、この端末のノートも移す(開いている間は、閉じてから)
  if (rec.rev && recFolder(rec).moved > folderOf(local).moved && ctx.canReplace(noteId)) {
    await db.setNoteFolder(noteId, recFolder(rec));
    ctx.total.folders = true;
    local = await db.getNote(noteId);
    if (!local) return;
  }

  // この端末ではフォルダを移しただけで、Drive では他の端末が中身を変えていた → 競合にはせず、
  // Drive の中身はそのままフォルダだけを書き換える(中身は、この後「Drive の方が新しい」として扱う)
  if (rec.rev && rec.localUpdated === local.updated && rec.rev !== remote.appProperties.rev
    && folderOf(local).moved > recFolder(rec).moved) {
    rec = await pushFolderOnly(local, rec, remote);
  }

  const localChanged = isLocalChanged(local, rec);
  const remoteChanged = rec.rev !== remote.appProperties.rev;
  // 書き込みだけのバックアップから戻したノートなど、PDF 本体が端末に無ければ受け取る
  if (mode === 'load' && local.pdf && !(await db.hasFile(local.pdf.file)) && rec.pdfFileId && rec.pdfKey === local.pdf.file) {
    await db.putFile(await fetchOriginal({ ...local.pdf, fileId: rec.pdfFileId }, ctx.onBytes));
    if (!remoteChanged) { total.loaded++; return; }
  }
  if (!localChanged && !remoteChanged) { total.same++; return; }

  if (localChanged && remoteChanged) {
    const r = await resolveConflict(local, rec, remote, ctx);
    if (!r) { total.blocked++; return; }
    total.conflicts++;
    if (r.localWins) {
      if (saving) { await upload(noteId, r.rec, remote, ctx, api.trash); total.saved++; } else total.waiting++;
    } else { total.loaded++; total.replaced.push(noteId); }
    return;
  }
  if (localChanged) {
    if (saving) { await upload(noteId, rec, remote, ctx, discard); total.saved++; } else total.waiting++;
    return;
  }
  // Drive だけが新しい
  if (mode === 'load') { await download(local, rec, remote, ctx); total.loaded++; } else total.newer++;
}

async function pushFolderOnly(local, rec, remote) {
  const data = await readRemoteNote(remote);
  const folder = folderOf(local);
  if (folderOf(data).moved < folder.moved) {
    // rev は変えるが、updated(中身の更新日時)は変えない。他の端末からは「フォルダを移しただけ」に見える
    const meta = { appProperties: { ...remote.appProperties, rev: db.uid() } };
    Object.assign(remote, await api.uploadFile(remote.id, meta, json({ ...data, folderId: folder.id, folderMoved: folder.moved })));
  }
  // 記録の rev は進めない(中身はまだ受け取っていないので)
  rec = { ...rec, folder: folderOf(local).moved > folderOf(data).moved ? folder : folderOf(data) };
  await db.putSyncRecord(rec);
  return rec;
}

async function download(local, rec, remote, ctx) {
  const remoteNote = await readRemoteNote(remote);
  const got = await fetchNote(remoteNote, rec, ctx);
  await db.putNotes([got], {
    file: got.file,
    rec: syncedRecord(ctx.account, got.note, got.pages, remote, remoteNote),
    expect: { id: got.note.id, updated: local ? local.updated : null },
  });
}

// ===== フォルダの一覧 =====
// Drive: handnote/folders.json  { format: 'handnote-folders', version: 1, folders: [ { id, name, created, updated, deleted } ] }
// フォルダごとに、更新日時(updated)の新しい方を採る。削除したフォルダも「削除した」印として残し、他の端末に伝える。

const FOLDERS_FORMAT = 'handnote-folders';
const sentKey = (account) => `handnote.foldersSent.${account}`;
// 最後に Drive と合わせた時の一覧と比べるための文字
const foldersSign = (list) => list.map((f) => `${f.id}:${f.updated}`).sort().join(',');

async function foldersChanged(account) {
  return foldersSign(await db.listFolders()) !== (localStorage.getItem(sentKey(account)) || '');
}

function mergeFolders(a, b) {
  const map = new Map(a.map((f) => [f.id, f]));
  for (const f of b) {
    const mine = map.get(f.id);
    if (!mine || f.updated > mine.updated) map.set(f.id, f);
  }
  return [...map.values()];
}

const validFolder = (f) => f && typeof f.id === 'string' && typeof f.name === 'string' && Number.isFinite(f.updated);

async function syncFolders(mode, ctx) {
  const { account } = ctx;
  if (mode === 'auto' && !(await foldersChanged(account))) return;
  const local = await db.listFolders();
  const file = (await api.findFiles('folders'))[0] || null;
  let remote = [];
  if (file) {
    const data = await api.readJson(file.id);
    if (!data || data.format !== FOLDERS_FORMAT) throw new Error('フォルダの一覧が手書きノートのデータではありません');
    if (data.version > 1) throw new Error('新しい版のアプリで保存されています。アプリを更新してください');
    remote = (data.folders || []).filter(validFolder);
  }
  const merged = mergeFolders(local, remote);
  const sign = foldersSign(merged);
  if (sign !== foldersSign(local)) ctx.total.folders = true; // 一覧を作り直してもらう
  if (sign !== foldersSign(local)) await db.putFolders(merged.filter((f) => !local.some((l) => l.id === f.id && l.updated === f.updated)));
  if (!file || sign !== foldersSign(remote)) {
    const body = { format: FOLDERS_FORMAT, version: 1, folders: merged.map(({ id, name, created, updated, deleted }) => ({ id, name, created, updated, ...(deleted ? { deleted: true } : {}) })) };
    const meta = { name: 'folders.json', mimeType: 'application/json', appProperties: { handnote: 'folders' } };
    if (!file) meta.parents = [await ctx.getRoot()];
    await api.uploadFile(file ? file.id : null, meta, new Blob([JSON.stringify(body)], { type: 'application/json' }));
  }
  localStorage.setItem(sentKey(account), sign);
}

// ===== 外から呼ぶもの =====

// 同期と削除が同時に動かないようにする
async function exclusive(job) {
  if (running) throw new Error('同期中です。終わるまでお待ちください');
  running = true;
  try {
    return await job();
  } finally {
    running = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach((r) => r());
  }
}

const run = (mode, onProgress, options) => exclusive(() => sync(mode, onProgress, options));

async function sync(mode, onProgress, { onlyId = null, canReplace = () => true } = {}) {
  // blocked: 開いているため競合を整理できなかった数  replaced: Drive の内容に入れ替わったノート
  // saved/loaded: 保存・読み込みした数  same: 変更なし  waiting: 未保存のまま  newer: Drive の方が新しい
  const total = { saved: 0, loaded: 0, same: 0, waiting: 0, newer: 0, conflicts: 0, errors: [], blocked: 0, replaced: [] };
  const account = accountId();
  const remotes = await listRemote();
  let root = null;
  const ctx = { account, remotes, total, canReplace, onBytes: () => {}, recs: await loadRecords(account), getRoot: () => (root = root || rootFolder(account)) };
  // フォルダの一覧(1件だけ戻す時は触らない)。失敗してもノートの同期は続ける
  if (!onlyId) {
    try {
      await syncFolders(mode, ctx);
    } catch (err) {
      if (err.fatal) { err.total = total; throw err; }
      console.error(err);
      total.errors.push(`フォルダの一覧: ${errorText(err)}`);
    }
  }
  const done = new Set();
  // 保存では、途中でできた競合コピーも続けて送る
  for (;;) {
    const list = await db.listNotes();
    const notes = new Map(list.filter((n) => mode !== 'auto' || isLocalChanged(n, ctx.recs.get(n.id))).map((n) => [n.id, n.title]));
    if (mode === 'load') for (const [id, f] of remotes) if (!notes.has(id)) notes.set(id, f.description || '');
    const ids = (onlyId ? [onlyId] : [...notes.keys()]).filter((id) => !done.has(id));
    // PDF 本体をまだ送っていないノートは時間がかかるので、最後に回す
    const heavy = new Set(list.filter((n) => n.pdf && !(ctx.recs.get(n.id) || {}).pdfFileId).map((n) => n.id));
    if (mode !== 'load') ids.sort((a, b) => heavy.has(a) - heavy.has(b));
    if (!ids.length || (mode === 'load' && done.size)) break;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      done.add(id);
      const title = notes.get(id) || '';
      onProgress(i + 1, ids.length, title);
      ctx.onBytes = (n, size) => onProgress(i + 1, ids.length, title, { n, size });
      try {
        await syncNote(mode, id, ctx);
      } catch (err) {
        if (err.fatal) { err.total = total; throw err; }
        console.error(err);
        total.errors.push(`「${notes.get(id) || 'ノート'}」: ${errorText(err)}`);
      }
    }
  }
  return total;
}

export const saveAll = (onProgress = () => {}) => run('save', onProgress);
// 未保存のノートだけを送る。canReplace(ノートID) が false のノートは、競合していても触らない
export const autoSave = (canReplace, onProgress = () => {}) => run('auto', onProgress, { canReplace });
export const loadAll = (onProgress = () => {}) => run('load', onProgress);

// この端末で削除したノートを Drive から戻す
export async function restore(noteId, onProgress = () => {}) {
  const rec = (await loadRecords(accountId())).get(noteId);
  if (!rec) throw new Error('記録が見つかりません');
  await db.putSyncRecord({ ...rec, hidden: false });
  try {
    const total = await run('load', onProgress, { onlyId: noteId });
    if (total.errors.length) throw new Error(total.errors[0]);
    if (!total.loaded) throw new Error('Driveに見つかりませんでした');
  } catch (err) {
    await db.putSyncRecord(rec); // 一覧に残して、もう一度試せるようにする
    throw err;
  }
}

// ===== Drive からの削除 =====

/**
 * ノートと Drive の関係(削除の選択肢を出すため)
 * saved: 今のアカウントの Drive に保存したことがある  changed: まだ送っていない変更がある
 */
export async function noteStatus(note) {
  const { account } = getAuthState();
  const rec = account && (await loadRecords(account.id)).get(note.id);
  return { saved: isOnDrive(rec), changed: isLocalChanged(note, rec) };
}
const isOnDrive = (rec) => !!rec && !!(rec.fileId || rec.folderId);

// Drive の中の、このノートのもの(ゴミ箱に入れる順)。すでに無いものは含まない
async function filesToTrash(noteId, rec) {
  // 記録が古いことも、一覧への反映が遅れていることもあるので、両方で探す
  const find = async (kind, knownId) => {
    const found = new Map((await api.findFiles(kind)).map((f) => [f.id, f]));
    if (knownId && !found.has(knownId)) found.set(knownId, await api.getFile(knownId));
    // 別のフォルダ(handnote 全体など)を巻き込まないよう、このノートの印が付いたものに限る
    return [...found.values()].filter((f) => f && f.appProperties && f.appProperties.handnote === kind && f.appProperties.noteId === noteId);
  };
  // 普通はフォルダごと入れるだけで済む(ゴミ箱から戻すのも1回で済む)
  const folders = (await find('folder', rec.folderId)).map((f) => f.id);
  const outside = (f) => !(f.parents || []).some((id) => folders.includes(id));
  const notes = (await find('note', rec.fileId)).filter(outside);
  const rest = [];
  if (notes.length || !folders.length) { // Drive の中でフォルダの外へ動かされていた時は、1つずつ入れる
    const pages = Object.values(rec.pages || {}).map((p) => p.fileId);
    for (const id of [...pages, rec.pdfFileId].filter(Boolean)) {
      const f = await api.getFile(id);
      if (f && f.appProperties && f.appProperties.noteId === noteId && outside(f)) rest.push(id);
    }
  }
  // note.json を最初にして、途中で止まっても、中身の欠けたノートが Drive に残らないようにする
  return [...notes.map((f) => f.id), ...folders, ...rest];
}

/**
 * ノートを Drive のゴミ箱に入れてから、この端末からも削除する。
 * 先に Drive を済ませるので、失敗した時は端末のノートがそのまま残る(もう一度やり直せる)
 */
export function deleteEverywhere(note) {
  return exclusive(async () => {
    const account = accountId();
    const rec = (await loadRecords(account)).get(note.id);
    if (!isOnDrive(rec)) throw new Error('このノートは、Driveに保存されていません');
    for (const id of await filesToTrash(note.id, rec)) await api.trash(id);
    await db.deleteNote(note, { ...newRecord(account, note.id), title: note.title, trashed: true });
  });
}
