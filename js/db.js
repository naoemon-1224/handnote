// IndexedDB への保存・読み込み
//
// データ構造
//   notes ストア: { id, type: 'blank'|'pdf', title, created, updated, pages: [ページIDの配列(並び順)], thumb: Blob|null }
//   pages ストア: { id, noteId, bg: 'blank'|'lined'|'grid', orient, updated, strokes: [ストローク] }
//     updated はページの更新日時。v1 で作ったページには無いことがある(0 とみなす)
//     PDF のノートでは加えて pdf: 元PDFのページ番号(1始まり。足した白紙には無い), size: { w, h, pt }
//   PDF のノートには pdf: { file: files のID, name, size: バイト数, pages: ページ数 } が付く
//   files ストア: { id, blob }  取り込んだ PDF 本体。競合コピーどうしは同じものを共有する
//   sync ストア:  Drive と最後に同期した時点の記録(アカウント × ノートごと)。中身は drive-sync.js を参照
//   ストローク:   { c: 色, w: 基準の太さ, pts: Float32Array [x, y, 筆圧, 時刻, ...] }
// 座標は画像ではなくベクター(点列)のまま保存する。

const DB_NAME = 'handnote';
const DB_VERSION = 3; // 2: ノートの種類(type)と sync ストアを追加 / 3: files ストア(PDF 本体)を追加
let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('sync')) db.createObjectStore('sync', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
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
        // 別のタブで新しい版が開かれた時に、更新の邪魔をしない
        req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
        resolve(req.result);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
      req.onblocked = () => alert('データの更新のため、このアプリを開いている他のタブを閉じてください。');
    });
  }
  return dbPromise;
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
    tx.onerror = tx.onabort = () => reject(tx.error);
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
  const db = await openDB();
  const notes = await done(db.transaction('notes').objectStore('notes').getAll());
  return notes.sort((a, b) => b.updated - a.updated);
}

export async function getNote(id) {
  const db = await openDB();
  return done(db.transaction('notes').objectStore('notes').get(id));
}

export async function getPage(id) {
  const db = await openDB();
  return done(db.transaction('pages').objectStore('pages').get(id));
}

// ノートを新規作成(最初の1ページも作る)
export async function createNote(title) {
  const db = await openDB();
  const now = Date.now();
  const note = { id: uid(), type: 'blank', title, created: now, updated: now, pages: [], thumb: null };
  const page = newPage(note.id);
  note.pages.push(page.id);
  const tx = db.transaction(['notes', 'pages'], 'readwrite');
  tx.objectStore('notes').put(note);
  tx.objectStore('pages').put(page);
  await complete(tx);
  return note;
}

// ノートとページをまとめて保存(どちらか片方だけでも可)
export async function save({ note, pages = [] }) {
  const db = await openDB();
  const tx = db.transaction(['notes', 'pages'], 'readwrite');
  if (note) tx.objectStore('notes').put(note);
  for (const p of pages) tx.objectStore('pages').put(p);
  await complete(tx);
}

// ノートと、そのノートの全ページを削除。
// Drive に保存済みのノートなら「この端末では削除した」と記録し、読み込みで勝手に戻らないようにする
export async function deleteNote(note) {
  const db = await openDB();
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
    if (cur.value.noteId === note.id) cur.update({ ...cur.value, hidden: true, title: note.title });
    cur.continue();
  };
  await finished;
}

// ===== PDF =====

// 取り込んだ PDF からノートを作る。本体・ノート・全ページをまとめて保存する(途中で失敗したら何も残らない)
// sizes: [{ w, h, pt }](元PDFのページ順)
export async function createPdfNote(title, file, sizes, thumb) {
  const db = await openDB();
  const now = Date.now();
  const note = {
    id: uid(), type: 'pdf', title, created: now, updated: now, pages: [], thumb,
    pdf: { file: uid(), name: file.name, size: file.size, pages: sizes.length },
  };
  const pages = sizes.map((size, i) => ({
    ...newPage(note.id, 'blank', size.w > size.h ? 'landscape' : 'portrait'), pdf: i + 1, size,
  }));
  note.pages = pages.map((p) => p.id);
  const tx = db.transaction(['notes', 'pages', 'files'], 'readwrite');
  const finished = complete(tx);
  tx.objectStore('files').put({ id: note.pdf.file, blob: new Blob([file], { type: 'application/pdf' }) });
  tx.objectStore('notes').put(note);
  for (const p of pages) tx.objectStore('pages').put(p);
  await finished;
  return note;
}

export async function getFileBlob(id) {
  const db = await openDB();
  const f = await done(db.transaction('files').objectStore('files').get(id));
  return f ? f.blob : null;
}

export async function hasFile(id) {
  const db = await openDB();
  return (await done(db.transaction('files').objectStore('files').count(id))) > 0;
}

// 受信途中の PDF の一部。ID は「<PDFのID>/<開始位置>」
const partId = (id, offset) => `${id}/${String(offset).padStart(12, '0')}`;
const partRange = (id) => IDBKeyRange.bound(`${id}/`, `${id}/~`);

export async function putFilePart(id, offset, blob) {
  const db = await openDB();
  const tx = db.transaction('files', 'readwrite');
  tx.objectStore('files').put({ id: partId(id, offset), blob });
  await complete(tx);
}

// 受信済みの部分(位置の順)
export async function getFileParts(id) {
  const db = await openDB();
  return (await done(db.transaction('files').objectStore('files').getAll(partRange(id)))).map((f) => f.blob);
}

export async function clearFileParts(id) {
  const db = await openDB();
  const tx = db.transaction('files', 'readwrite');
  tx.objectStore('files').delete(partRange(id));
  await complete(tx);
}

// 完成した本体を入れて、途中のものを片付ける
function putWhole(store, file) {
  store.put(file);
  store.delete(partRange(file.id));
}
export async function putFile(file) {
  const db = await openDB();
  const tx = db.transaction('files', 'readwrite');
  putWhole(tx.objectStore('files'), file);
  await complete(tx);
}

// ===== 同期用 =====

// ノートと全ページを、同じ瞬間の内容として読む
export async function readSnapshot(id) {
  const db = await openDB();
  const tx = db.transaction(['notes', 'pages']);
  const note = await done(tx.objectStore('notes').get(id));
  if (!note) return null;
  const store = tx.objectStore('pages');
  const pages = await Promise.all(note.pages.map((pid) => done(store.get(pid))));
  return { note, pages };
}

/**
 * ノートを丸ごと入れ替える・追加する(全部成功するか、何も変わらないかのどちらか)
 * @param items   [{ note, pages }]
 * @param rec     一緒に保存する同期の記録(省略可)
 * @param file    一緒に保存する PDF 本体 { id, blob }(省略可)
 * @param expect  { id, updated } 今の更新日時がこれと違えば中止する(比較した後に編集された場合)
 */
export async function putNotes(items, { rec = null, expect = null, file = null } = {}) {
  const db = await openDB();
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
    const keep = new Set(note.pages);
    if (old) for (const pid of old.pages) if (!keep.has(pid)) store.delete(pid);
    for (const p of pages) store.put(p);
    notes.put(note);
  }
  if (rec) tx.objectStore('sync').put(rec);
  if (file) putWhole(tx.objectStore('files'), file);
  await finished;
}

export async function getSyncRecords() {
  const db = await openDB();
  return done(db.transaction('sync').objectStore('sync').getAll());
}

export async function putSyncRecord(rec) {
  const db = await openDB();
  const tx = db.transaction('sync', 'readwrite');
  tx.objectStore('sync').put(rec);
  await complete(tx);
}

// ページを1枚削除し、ノート(ページ順)も更新
export async function deletePage(note, pageId) {
  const db = await openDB();
  const tx = db.transaction(['notes', 'pages'], 'readwrite');
  tx.objectStore('pages').delete(pageId);
  tx.objectStore('notes').put(note);
  await complete(tx);
}
