// Drive に置く JSON の形式と、アプリ内(IndexedDB)の形式の変換
//
// note.json:
//   { format: 'handnote-drive-note', version: 1, id, type: 'blank'|'pdf', title, created, updated,
//     folderId, folderMoved,                           … 入っているフォルダと、移した日時(未分類で移したことが無ければ無い)
//     pages: [ { id, updated, fileId } ] }            … ページの並び順どおり
//   PDF のノート(version: 2)ではさらに
//     pdf: { file, name, size, pages, fileId }         … fileId = Drive の original.pdf
//     pages の各項目に pdf: 元PDFのページ番号, size: { w, h, pt }, orient が付く。
//     何も書いていない PDF のページは fileId が null(ページのファイルを作らない)
// page-<ページID>-<版>.json:
//   { format: 'handnote-drive-page', version: 1, id, bg, orient, updated,
//     strokes: [ { c, w, pts: [x, y, 筆圧, 時刻, ...] } ] }
//
// Drive 側の座標と線の太さは「ページの幅を1とした比率」。縦方向も幅で割る(縦長のページでは y が1を超える)。
// PDF のページなど、大きさの違うページでも同じ形式で扱えるようにするため。
// アプリ内は今まで通り「縦向きの幅 = 1000」の単位のまま。

import { pageSize, STRIDE } from './renderer.js';

const NOTE_FORMAT = 'handnote-drive-note';
const PAGE_FORMAT = 'handnote-drive-page';
const VERSION = 2; // 読める版の上限。2 = PDF のノート。PDF を知らない古いアプリが開いて壊さないよう、版を分ける
const versionOf = (hasPdf) => (hasPdf ? 2 : 1);

// 元PDFのページのうち、何も書いていないもの
export const isUntouched = (page) => !!page.pdf && !page.strokes.length;

const round = (v, digits) => { const k = 10 ** digits; return Math.round(v * k) / k; };

export function encodePage(page) {
  const { w } = pageSize(page);
  return {
    format: PAGE_FORMAT,
    version: versionOf(page.size),
    id: page.id,
    bg: page.bg || 'blank',
    orient: page.orient || 'portrait',
    updated: page.updated || 0,
    ...(page.size ? { size: page.size } : {}),
    ...(page.pdf ? { pdf: page.pdf } : {}),
    strokes: page.strokes.map((s) => {
      const pts = new Array(s.pts.length);
      for (let i = 0; i < s.pts.length; i += STRIDE) {
        pts[i] = round(s.pts[i] / w, 5); // 1/100000 = ページ座標で約0.01
        pts[i + 1] = round(s.pts[i + 1] / w, 5);
        pts[i + 2] = round(s.pts[i + 2], 3);
        pts[i + 3] = Math.round(s.pts[i + 3]);
      }
      return { c: s.c, w: round(s.w / w, 7), pts };
    }),
  };
}

export function decodePage(data, noteId) {
  check(data, PAGE_FORMAT);
  if (!Array.isArray(data.strokes)) throw new Error('ページのデータが壊れています');
  const page = {
    id: data.id,
    noteId,
    bg: data.bg || 'blank',
    orient: data.orient === 'landscape' ? 'landscape' : 'portrait',
    updated: data.updated || 0,
    ...(data.size ? { size: data.size } : {}),
    ...(data.pdf ? { pdf: data.pdf } : {}),
    strokes: [],
  };
  if (page.size && !isSize(page.size)) throw new Error('ページのデータが壊れています');
  const { w } = pageSize(page);
  page.strokes = data.strokes.map((s) => {
    if (!Array.isArray(s.pts) || s.pts.length % STRIDE || !s.pts.every(Number.isFinite) || !Number.isFinite(s.w)) {
      throw new Error('ページのデータが壊れています');
    }
    const pts = new Float32Array(s.pts);
    for (let i = 0; i < pts.length; i += STRIDE) {
      pts[i] = s.pts[i] * w;
      pts[i + 1] = s.pts[i + 1] * w;
    }
    return { c: s.c, w: round(s.w * w, 2), pts };
  });
  return page;
}

const isSize = (z) => !!z && z.w > 0 && z.h > 0 && z.pt > 0;

// note.json のページの項目から、何も書いていない PDF のページを作る
export function untouchedPage(entry, noteId) {
  return {
    id: entry.id, noteId, bg: 'blank', orient: entry.orient === 'landscape' ? 'landscape' : 'portrait',
    updated: entry.updated || 0, pdf: entry.pdf, size: entry.size, strokes: [],
  };
}

// pages: アプリ内のページ, sent: { ページID: { updated, fileId } }, pdfFileId: Drive の original.pdf
// folder: Drive に書くフォルダ { id, moved }
export function encodeNote(note, pages, sent, pdfFileId, folder) {
  return {
    format: NOTE_FORMAT,
    version: versionOf(note.pdf),
    id: note.id,
    type: note.type || 'blank',
    title: note.title,
    created: note.created,
    updated: note.updated,
    ...(folder.id || folder.moved ? { folderId: folder.id, folderMoved: folder.moved } : {}),
    ...(note.pdf ? { pdf: { ...note.pdf, fileId: pdfFileId } } : {}),
    pages: pages.map((p) => ({
      id: p.id, ...sent[p.id],
      ...(p.pdf ? { pdf: p.pdf, size: p.size, orient: p.orient } : {}),
    })),
  };
}

export function decodeNote(data) {
  check(data, NOTE_FORMAT);
  const ok = data.id && Number.isFinite(data.updated) && Array.isArray(data.pages) && data.pages.length > 0
    && data.pages.every((p) => p && p.id && (p.fileId || (data.pdf && p.pdf && isSize(p.size))))
    && (data.type !== 'pdf' || (data.pdf && data.pdf.file && data.pdf.fileId && data.pdf.size > 0));
  if (!ok) throw new Error('ノートのデータが壊れています');
  return data;
}

function check(data, format) {
  if (!data || data.format !== format) throw new Error('手書きノートのデータではありません');
  // 新しい版のアプリが書いた形式を、知らないまま読んで壊さない
  if (data.version > VERSION) throw new Error('新しい版のアプリで保存されています。アプリを更新してください');
}

// ノート(アプリ内・note.json のどちらでも)のフォルダ { id, moved }
export function folderOf(n) {
  return { id: (n && typeof n.folderId === 'string' && n.folderId) || null, moved: (n && Number(n.folderMoved)) || 0 };
}
