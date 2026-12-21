// IndexedDB への保存・読み込み
//
// データ構造
//   notes ストア: { id, type: 'blank'|'pdf', title, created, updated, pages: [ページIDの配列(並び順)], thumb: Blob|null,
//                  folderId, folderMoved }
//     folderId: 入っているフォルダ(無い・null・消えたフォルダ = 未分類)。folderMoved: フォルダを移した日時(無ければ 0)。
//     フォルダを移しても updated(中身の更新日時)は変えない
//   folders ストア: { id, name, created, updated, deleted }  deleted のものは「削除した」印(他の端末に伝えるため残す)
//   pages ストア: { id, noteId, bg: 'blank'|'lined'|'grid', orient, updated, strokes: [ストローク] }
//     updated はページの更新日時。v1 で作ったページには無いことがある(0 とみなす)
//     PDF のノートでは加えて pdf: 元PDFのページ番号(1始まり。足した白紙には無い), size: { w, h, pt }
//   PDF のノートには pdf: { file: files のID, name, size: バイト数, pages: ページ数 } が付く
//   files ストア: { id, blob }  取り込んだ PDF 本体。競合コピーどうしは同じものを共有する
//   sync ストア:  Drive と最後に同期した時点の記録(アカウント × ノートごと)。中身は drive-sync.js を参照
//   ストローク:   { c: 色, w: 基準の太さ, pts: Float32Array [x, y, 筆圧, 時刻, ...] }
// 座標は画像ではなくベクター(点列)のまま保存する。

import { errorText } from './errors.js';

const DB_NAME = 'handnote';
const DB_VERSION = 4; // 2: ノートの種類(type)と sync ストアを追加 / 3: files ストア(PDF 本体)を追加 / 4: folders ストア
let dbPromise = null;
let current = null; // 今使っている接続

function openDB() {
  if (!dbPromise) {
    const opening = dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('sync')) db.createObjectStore('sync', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
        // v1 → v2: 既存のノートに種類を付ける。手書きデータ(pages)には触らない。
        // 途中で失敗した場合は更新全体が取り消され、元の状態に戻る
        if (ev.oldVersion === 1) {
          req.transaction.objectStore('notes').openCursor().onsuccess = (e) => {
            const cur = e.target.result;
            if (!cur) return;
            if (!cur.value.type) cur.update({ ...cur.value, type: 'blank' });
            cur.continue();
          };
        }
      };
      req.onsuccess = () => {
        const conn = current = req.result;
        // 別のタブで新しい版が開かれた時に、更新の邪魔をしない
        conn.onversionchange = () => release(conn);
        // ブラウザの都合で接続が切られた時。次に使う時に開き直す
        conn.onclose = () => release(conn);
        resolve(conn);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => alert('データの更新のため、このアプリを開いている他のタブを閉じてください。');
    });
    // 開けなかった時は、その失敗を覚えておかずに、次に使う時に開き直す
    opening.catch(() => { if (dbPromise === opening) dbPromise = null; });
  }
  return dbPromise;
}

// 使えなくなった接続を手放す。既に新しい接続に替わっていれば、そちらには触らない
function release(conn) {
  conn.close();
  if (current !== conn) return;
  current = null;
  dbPromise = null;
}

// 接続が切れた時のエラーか。ブラウザはアプリの知らないうちに接続を切ることがある
// (Safari はアプリが裏にある間など)。onclose が来ないこともあるので、エラーの種類でも見分ける
const isLost = (err) => ['InvalidStateError', 'AbortError', 'UnknownError'].includes(err && err.name);
const REOPEN_WAIT_MS = [0, 500]; // 開き直すまでの待ち時間(この回数だけやり直す)

/**
 * 接続を渡して fn を実行する。接続が切れていたら、開き直して fn を最初からやり直す。
 * 途中で切れたトランザクションは丸ごと取り消されるので、やり直しても中途半端にはならない。
 * (新しい ID は fn の外で作ること。やり直した時に二重にできるのを防ぐ)
 */
async function withDB(fn) {
  for (let i = 0; ; i++) {
    let conn = null;
    try {
      conn = await openDB();
      return await fn(conn);
    } catch (err) {
      if (!isLost(err)) throw dbError(err);
      if (conn) release(conn);
      if (i >= REOPEN_WAIT_MS.length) throw dbError(err);
      console.warn('端末内のデータベースを開き直します', err);
      await new Promise((r) => setTimeout(r, REOPEN_WAIT_MS[i]));
    }
  }
}

// ブラウザの英語のエラーを、日本語のエラーにする
function dbError(err) {
  if (!(err instanceof DOMException)) return err;
  let msg = `端末内のデータを読み書きできませんでした。もう一度お試しください。[${err.name}]`;
  if (isLost(err)) msg = `端末内の保存場所との接続が切れました。もう一度試しても直らない時は、アプリを開き直してください。[${err.name}]`;
  else if (err.name === 'VersionError') msg = 'アプリが新しくなっています。アプリを開き直してください。';
  else if (err.name === 'QuotaExceededError') msg = errorText(err);
  return new Error(msg, { cause: err });
}

// IDBRequest / IDBTransaction を Promise に変換するヘルパー
function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function complete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // 失敗したトランザクションは必ず abort で終わる(error の時点では tx.error がまだ空)
    tx.onabort = () => reject(tx.error || new DOMException('transaction aborted', 'AbortError'));
  });
}

// ユニークID(時刻 + 乱数)
export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// orient: 'portrait'(縦)/ 'landscape'(横)
export function newPage(noteId, bg = 'blank', orient = 'portrait') {
  return { id: uid(), noteId, bg, orient, updated: Date.now(), strokes: [] };
}

// ノート一覧(更新日の新しい順)
export async function listNotes() {
  return withDB(async (db) => {
    const notes = await done(db.transaction('notes').objectStore('notes').getAll());
    return notes.sort((a, b) => b.updated - a.updated);
  });
}

export async function getNote(id) {
  return withDB(async (db) => {
    return done(db.transaction('notes').objectStore('notes').get(id));
  });
}

export async function getPage(id) {
  return withDB(async (db) => {
    return done(db.transaction('pages').objectStore('pages').get(id));
  });
}

// ノートを新規作成(最初の1ページも作る)
export async function createNote(title, { bg, orient, folderId = null } = {}) {
  const now = Date.now();
  const note = { id: uid(), type: 'blank', title, created: now, updated: now, pages: [], thumb: null, ...folderFields(folderId, folderId ? now : 0) };
  const page = newPage(note.id, bg, orient);
  note.pages.push(page.id);
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages'], 'readwrite');
    tx.objectStore('notes').put(note);
    tx.objectStore('pages').put(page);
    await complete(tx);
    return note;
  });
}

// ノートとページをまとめて保存(どちらか片方だけでも可)
export async function save({ note, pages = [] }) {
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages'], 'readwrite');
    const finished = complete(tx);
    if (note) {
      // 開いている間に、一覧や同期でフォルダが移されていたら、そちらを残す
      const old = await done(tx.objectStore('notes').get(note.id));
      if (old && (old.folderMoved || 0) > (note.folderMoved || 0)) Object.assign(note, folderFields(old.folderId, old.folderMoved));
      tx.objectStore('notes').put(note);
    }
    for (const p of pages) tx.objectStore('pages').put(p);
    await finished;
  });
}

// ノートと、そのノートの全ページを削除。
// Drive に保存済みのノートなら「この端末では削除した」と記録し、読み込みで勝手に戻らないようにする。
// rec: Drive からも削除した時の、代わりに残す記録(省略可)
export async function deleteNote(note, rec = null) {
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages', 'sync', 'files'], 'readwrite');
    const finished = complete(tx);
    if (note.pdf) {
      // PDF 本体も同時に消す。同じ PDF を使う競合コピーが残っている間は消さない
      const id = note.pdf.file;
      tx.objectStore('notes').getAll().onsuccess = (e) => {
        const shared = e.target.result.some((n) => n.id !== note.id && n.pdf && n.pdf.file === id);
        if (!shared) tx.objectStore('files').delete(id);
      };
    }
    tx.objectStore('notes').delete(note.id);
    for (const pid of note.pages) tx.objectStore('pages').delete(pid);
    tx.objectStore('sync').openCursor().onsuccess = (e) => {
      const cur = e.target.result;
      if (!cur) return;
      if (rec && cur.value.key === rec.key) cur.update(rec);
      else if (cur.value.noteId === note.id) cur.update({ ...cur.value, hidden: true, title: note.title });
      cur.continue();
    };
    await finished;
  });
}

// ===== PDF =====

// 取り込んだ PDF からノートを作る。本体・ノート・全ページをまとめて保存する(途中で失敗したら何も残らない)
// sizes: [{ w, h, pt }](元PDFのページ順)
export async function createPdfNote(title, file, sizes, thumb, folderId = null) {
  const now = Date.now();
  const note = {
    id: uid(), type: 'pdf', title, created: now, updated: now, pages: [], thumb, ...folderFields(folderId, folderId ? now : 0),
    pdf: { file: uid(), name: file.name, size: file.size, pages: sizes.length },
  };
  const pages = sizes.map((size, i) => ({
    ...newPage(note.id, 'blank', size.w > size.h ? 'landscape' : 'portrait'), pdf: i + 1, size,
  }));
  note.pages = pages.map((p) => p.id);
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages', 'files'], 'readwrite');
    const finished = complete(tx);
    tx.objectStore('files').put({ id: note.pdf.file, blob: new Blob([file], { type: 'application/pdf' }) });
    tx.objectStore('notes').put(note);
    for (const p of pages) tx.objectStore('pages').put(p);
    await finished;
    return note;
  });
}

export async function getFileBlob(id) {
  return withDB(async (db) => {
    const f = await done(db.transaction('files').objectStore('files').get(id));
    return f ? f.blob : null;
  });
}

export async function hasFile(id) {
  return withDB(async (db) => {
    return (await done(db.transaction('files').objectStore('files').count(id))) > 0;
  });
}

// 受信途中の PDF の一部。ID は「<PDFのID>/<開始位置>」
const partId = (id, offset) => `${id}/${String(offset).padStart(12, '0')}`;
const partRange = (id) => IDBKeyRange.bound(`${id}/`, `${id}/~`);

export async function putFilePart(id, offset, blob) {
  return withDB(async (db) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put({ id: partId(id, offset), blob });
    await complete(tx);
  });
}

// 受信済みの部分(位置の順)
export async function getFileParts(id) {
  return withDB(async (db) => {
    return (await done(db.transaction('files').objectStore('files').getAll(partRange(id)))).map((f) => f.blob);
  });
}

export async function clearFileParts(id) {
  return withDB(async (db) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').delete(partRange(id));
    await complete(tx);
  });
}

// 完成した本体を入れて、途中のものを片付ける
function putWhole(store, file) {
  store.put(file);
  store.delete(partRange(file.id));
}
export async function putFile(file) {
  return withDB(async (db) => {
    const tx = db.transaction('files', 'readwrite');
    putWhole(tx.objectStore('files'), file);
    await complete(tx);
  });
}

// ===== 同期用 =====

// ノートと全ページを、同じ瞬間の内容として読む
export async function readSnapshot(id) {
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages']);
    const note = await done(tx.objectStore('notes').get(id));
    if (!note) return null;
    const store = tx.objectStore('pages');
    const pages = await Promise.all(note.pages.map((pid) => done(store.get(pid))));
    return { note, pages };
  });
}

/**
 * ノートを丸ごと入れ替える・追加する(全部成功するか、何も変わらないかのどちらか)
 * @param items   [{ note, pages }]
 * @param rec     一緒に保存する同期の記録(省略可)
 * @param file    一緒に保存する PDF 本体 { id, blob }(省略可)
 * @param expect  { id, updated } 今の更新日時がこれと違えば中止する(比較した後に編集された場合)
 */
export async function putNotes(items, { rec = null, expect = null, file = null } = {}) {
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages', 'sync', 'files'], 'readwrite');
    const notes = tx.objectStore('notes');
    const store = tx.objectStore('pages');
    const finished = complete(tx);
    finished.catch(() => {}); // 下で abort した時に未処理エラーにしない
    if (expect) {
      const cur = await done(notes.get(expect.id));
      if ((cur ? cur.updated : null) !== expect.updated) {
        tx.abort();
        throw new Error('同期中にノートが変更されました。もう一度お試しください');
      }
    }
    for (const { note, pages } of items) {
      const old = await done(notes.get(note.id));
      // フォルダは、中身とは別に「後から移した方」を残す(移動と書き込みが別の端末で起きても、両方を生かす)
      if (old && (old.folderMoved || 0) > (note.folderMoved || 0)) Object.assign(note, folderFields(old.folderId, old.folderMoved));
      const keep = new Set(note.pages);
      if (old) for (const pid of old.pages) if (!keep.has(pid)) store.delete(pid);
      for (const p of pages) store.put(p);
      notes.put(note);
    }
    if (rec) tx.objectStore('sync').put(rec);
    if (file) putWhole(tx.objectStore('files'), file);
    await finished;
  });
}

export async function getSyncRecords() {
  return withDB(async (db) => {
    return done(db.transaction('sync').objectStore('sync').getAll());
  });
}

export async function putSyncRecord(rec) {
  return withDB(async (db) => {
    const tx = db.transaction('sync', 'readwrite');
    tx.objectStore('sync').put(rec);
    await complete(tx);
  });
}

// ページを1枚削除し、ノート(ページ順)も更新
export async function deletePage(note, pageId) {
  return withDB(async (db) => {
    const tx = db.transaction(['notes', 'pages'], 'readwrite');
    tx.objectStore('pages').delete(pageId);
    tx.objectStore('notes').put(note);
    await complete(tx);
  });
}

// ===== フォルダ =====

// ノートに付けるフォルダの項目。未分類で、移したことも無ければ何も付けない
function folderFields(folderId, moved) {
  return folderId || moved ? { folderId: folderId || null, folderMoved: moved } : {};
}

// 削除した印も含めて、すべてのフォルダ
export async function listFolders() {
  return withDB(async (db) => done(db.transaction('folders').objectStore('folders').getAll()));
}

export async function putFolders(list) {
  return withDB(async (db) => {
    const tx = db.transaction('folders', 'readwrite');
    for (const f of list) tx.objectStore('folders').put(f);
    await complete(tx);
  });
}

/**
 * ノートを別のフォルダへ移す(folderId が null なら未分類へ)。中身の更新日時は変えない。
 * 戻り値: 移したノート
 */
export async function moveNotes(noteIds, folderId) {
  const now = Date.now();
  return withDB(async (db) => {
    const tx = db.transaction('notes', 'readwrite');
    const store = tx.objectStore('notes');
    const finished = complete(tx);
    const moved = [];
    for (const id of noteIds) {
      const n = await done(store.get(id));
      if (!n || (n.folderId || null) === (folderId || null)) continue;
      Object.assign(n, folderFields(folderId, now));
      store.put(n);
      moved.push(n);
    }
    await finished;
    return moved;
  });
}

// Drive 側のフォルダに合わせる(中身の更新日時は変えない)。この端末で後から移していたら何もしない
export async function setNoteFolder(noteId, folder) {
  return withDB(async (db) => {
    const tx = db.transaction('notes', 'readwrite');
    const store = tx.objectStore('notes');
    const finished = complete(tx);
    const n = await done(store.get(noteId));
    if (n && (n.folderMoved || 0) < folder.moved) store.put(Object.assign(n, folderFields(folder.id, folder.moved)));
    await finished;
  });
}

// フォルダを削除する。中のノートは未分類に戻す(ノート自体は消さない)
export async function deleteFolder(id) {
  const now = Date.now();
  return withDB(async (db) => {
    const tx = db.transaction(['folders', 'notes'], 'readwrite');
    const finished = complete(tx);
    const folders = tx.objectStore('folders');
    const f = await done(folders.get(id));
    if (f) folders.put({ ...f, deleted: true, updated: now });
    tx.objectStore('notes').openCursor().onsuccess = (e) => {
      const cur = e.target.result;
      if (!cur) return;
      if (cur.value.folderId === id) cur.update(Object.assign(cur.value, folderFields(null, now)));
      cur.continue();
    };
    await finished;
  });
}
