// バックアップ(JSON)の作成と復元
//
// 1ノート分の形式:
//   { format: 'handnote-note', version: 1,
//     note:  { id, type, title, created, updated, pages: [ページID...], folderId, folderMoved },
//     pages: [ { id, bg, strokes: [ { c, w, pts: [x, y, 筆圧, 時刻, ...] } ] } ] }
// 全ノートをまとめた形式: { format: 'handnote-backup', version: 1, notes: [上の形式の配列], folders: [フォルダ] }

import * as db from './db.js';
import { renderPageCanvas } from './renderer.js';

export const THUMB_WIDTH = 240;

// 数値を丸めてファイルを小さくする(座標は小数2桁、筆圧は3桁、時刻は整数)
function packPts(pts) {
  const out = new Array(pts.length);
  for (let i = 0; i < pts.length; i += 4) {
    out[i] = Math.round(pts[i] * 100) / 100;
    out[i + 1] = Math.round(pts[i + 1] * 100) / 100;
    out[i + 2] = Math.round(pts[i + 2] * 1000) / 1000;
    out[i + 3] = Math.round(pts[i + 3]);
  }
  return out;
}

// ノートの全ページを読み込む
export async function loadPages(note) {
  const pages = await Promise.all(note.pages.map((id) => db.getPage(id)));
  return pages.filter(Boolean);
}

// 1ノートをバックアップ用のオブジェクトにする
export async function noteToBackup(note, pages) {
  pages = pages || (await loadPages(note));
  return {
    format: 'handnote-note',
    version: 1,
    note: { id: note.id, type: note.type || 'blank', title: note.title, created: note.created, updated: note.updated, pages: note.pages,
      ...(note.pdf ? { pdf: note.pdf } : {}), // PDF 本体は含まない(書き込みだけ)
      ...(note.folderId || note.folderMoved ? { folderId: note.folderId || null, folderMoved: note.folderMoved || 0 } : {}) },
    pages: pages.map((p) => ({
      id: p.id,
      bg: p.bg,
      orient: p.orient || 'portrait',
      ...(p.size ? { size: p.size } : {}),
      ...(p.pdf ? { pdf: p.pdf } : {}),
      strokes: p.strokes.map((s) => ({ c: s.c, w: s.w, pts: packPts(s.pts) })),
    })),
  };
}

// 全ノートのバックアップ
export async function allNotesBackup() {
  const notes = await db.listNotes();
  const list = [];
  for (const n of notes) list.push(await noteToBackup(n));
  return { format: 'handnote-backup', version: 1, notes: list, folders: (await db.listFolders()).filter((f) => !f.deleted) };
}

// 1ページ目からサムネイル画像を作る
export async function makeThumb(page, backdrop = null) {
  const canvas = renderPageCanvas(page, THUMB_WIDTH, backdrop);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = canvas.height = 0; // メモリ解放
  return blob;
}

/**
 * バックアップを取り込む。同じノートが既にある場合は「更新日時が新しい方」を残す。
 * @param data  JSON.parse したオブジェクト(1ノート分 or 全ノート分)
 * @returns { added, updated, skipped }
 */
export async function importBackup(data) {
  let items;
  if (data && data.format === 'handnote-note') items = [data];
  else if (data && data.format === 'handnote-backup') items = data.notes || [];
  else throw new Error('手書きノートのバックアップファイルではありません');

  const result = { added: 0, updated: 0, skipped: 0 };
  // フォルダ: この端末に無いもの、バックアップの方が新しいものだけを入れる
  if (Array.isArray(data.folders)) {
    const mine = new Map((await db.listFolders()).map((f) => [f.id, f]));
    await db.putFolders(data.folders.filter((f) => f && f.id && f.name && !((mine.get(f.id) || {}).updated >= f.updated)));
  }
  for (const item of items) {
    const src = item.note;
    const existing = await db.getNote(src.id);
    if (existing && existing.updated >= src.updated) { result.skipped++; continue; }

    const now = Date.now();
    const pages = item.pages.map((p) => ({
      id: p.id,
      noteId: src.id,
      bg: p.bg || 'blank',
      orient: p.orient === 'landscape' ? 'landscape' : 'portrait',
      ...(p.size ? { size: p.size } : {}),
      ...(p.pdf ? { pdf: p.pdf } : {}),
      updated: now, // 中身が入れ替わったので、Drive へ送り直す対象にする
      strokes: p.strokes.map((s) => ({ c: s.c, w: s.w, pts: new Float32Array(s.pts) })),
    }));
    const note = {
      id: src.id,
      type: src.type || 'blank',
      title: src.title,
      created: src.created,
      updated: src.updated,
      pages: pages.map((p) => p.id),
      thumb: existing && src.pdf ? existing.thumb : pages.length ? await makeThumb(pages[0]) : null,
      ...(src.pdf ? { pdf: src.pdf } : {}),
      ...(src.folderId || src.folderMoved ? { folderId: src.folderId || null, folderMoved: src.folderMoved || 0 } : {}),
    };
    await db.putNotes([{ note, pages }]); // 古いページの削除も含めて一度に入れ替える
    if (existing) result.updated++; else result.added++;
  }
  return result;
}
