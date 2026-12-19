// Drive に置く JSON の形式と、アプリ内(IndexedDB)の形式の変換
//
// note.json:
//   { format: 'handnote-drive-note', version: 1, id, type: 'blank'|'pdf', title, created, updated,
//     pages: [ { id, updated, fileId } ] }            … ページの並び順どおり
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
const VERSION = 1;

const round = (v, digits) => { const k = 10 ** digits; return Math.round(v * k) / k; };

export function encodePage(page) {
  const { w } = pageSize(page);
  return {
    format: PAGE_FORMAT,
    version: VERSION,
    id: page.id,
    bg: page.bg || 'blank',
    orient: page.orient || 'portrait',
    updated: page.updated || 0,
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
    strokes: [],
  };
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

// pages: [{ id, updated, fileId }]
export function encodeNote(note, pages) {
  return {
    format: NOTE_FORMAT,
    version: VERSION,
    id: note.id,
    type: note.type || 'blank',
    title: note.title,
    created: note.created,
    updated: note.updated,
    pages,
  };
}

export function decodeNote(data) {
  check(data, NOTE_FORMAT);
  const ok = data.id && Number.isFinite(data.updated) && Array.isArray(data.pages) && data.pages.length > 0
    && data.pages.every((p) => p && p.id && p.fileId);
  if (!ok) throw new Error('ノートのデータが壊れています');
  return data;
}

function check(data, format) {
  if (!data || data.format !== format) throw new Error('手書きノートのデータではありません');
  // 新しい版のアプリが書いた形式を、知らないまま読んで壊さない
  if (data.version > VERSION) throw new Error('新しい版のアプリで保存されています。アプリを更新してください');
}
