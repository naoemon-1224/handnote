// IndexedDB への保存・読み込み
//
// データ構造
//   notes ストア: { id, title, created, updated, pages: [ページIDの配列(並び順)], thumb: Blob|null }
//   pages ストア: { id, noteId, bg: 'blank'|'lined'|'grid', strokes: [ストローク] }
//   ストローク:   { c: 色, w: 基準の太さ, pts: Float32Array [x, y, 筆圧, 時刻, ...] }
// 座標は画像ではなくベクター(点列)のまま保存する。

const DB_NAME = 'handnote';
const DB_VERSION = 1;
let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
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
  return { id: uid(), noteId, bg, orient, strokes: [] };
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
  const note = { id: uid(), title, created: now, updated: now, pages: [], thumb: null };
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

// ノートと、そのノートの全ページを削除
export async function deleteNote(note) {
  const db = await openDB();
  const tx = db.transaction(['notes', 'pages'], 'readwrite');
  tx.objectStore('notes').delete(note.id);
  for (const pid of note.pages) tx.objectStore('pages').delete(pid);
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
