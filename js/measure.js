// 書き出しの測定(一時的なページ measure.html 用。測り終わったら消す)
//
// 段階が変わるたびに記録を localStorage に書く。メモリ不足で落ちても、次に開いた時にどこで落ちたか分かる。

import { annotatePdf } from './pdf-annotate.js';
import { PdfSource, inspectPdf } from './pdf-view.js';

const $ = (id) => document.getElementById(id);
const KEY = 'handnote.measure';
const DB = 'handnote-measure'; // アプリのノートとは別の置き場所
const MB = 1024 * 1024;
const mb = (n) => (n / MB).toFixed(1) + 'MB';
const sec = (ms) => (ms / 1000).toFixed(1) + '秒';

let log = [];
try { log = JSON.parse(localStorage.getItem(KEY)) || []; } catch { /* 記録なし */ }
const store = () => localStorage.setItem(KEY, JSON.stringify(log));

function show() {
  $('log').replaceChildren(...log.map((r) => {
    const tr = document.createElement('tr');
    const cell = (text, ng) => { const td = document.createElement('td'); td.textContent = text; if (ng) td.className = 'ng'; tr.append(td); };
    cell(r.name);
    cell(r.result || `「${r.stage}」の途中`, r.ng);
    cell(r.times.map(([name, ms]) => `${name} ${sec(ms)}`).join(' / '));
    return tr;
  }));
}

// 前回、終わらないまま読み込み直された測定
for (const r of log) if (!r.result) { r.result = `✕「${r.stage}」の途中で落ちた(または閉じた)`; r.ng = true; }
store();
show();

// ===== 測定用の PDF =====

const req = (r) => new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
async function withStore(fn) {
  const open = indexedDB.open(DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore('f');
  const db = await req(open);
  try { return await req(fn(db.transaction('f', 'readwrite').objectStore('f'))); } finally { db.close(); }
}

// スキャンした教科書に似せて、1ページに約300KBの画像が1枚ずつ入った PDF を作る
async function makeTestPdf(size) {
  const W = 320, PX = W * W * 3;
  const n = Math.max(1, Math.round(size / PX));
  const enc = new TextEncoder();
  const offsets = [];
  let parts = [], blobs = [], length = 0, held = 0;
  const write = (x) => {
    const b = typeof x === 'string' ? enc.encode(x) : x;
    parts.push(b); length += b.length; held += b.length;
    if (held > 4 * MB) { blobs.push(new Blob(parts)); parts = []; held = 0; } // 溜めずに手放す
  };
  const obj = (id, ...body) => { offsets[id] = length; write(`${id} 0 obj\n`); body.forEach(write); write('\nendobj\n'); };
  write('%PDF-1.4\n');
  obj(1, '<</Type/Catalog/Pages 2 0 R>>');
  obj(2, `<</Type/Pages/Count ${n}/Kids[${Array.from({ length: n }, (_, i) => `${3 + i * 3} 0 R`).join(' ')}]>>`);
  for (let i = 0; i < n; i++) {
    const id = 3 + i * 3;
    const img = new Uint8Array(PX);
    for (let p = 0; p < PX; p += 65536) crypto.getRandomValues(img.subarray(p, Math.min(PX, p + 65536)));
    const text = 'q 400 0 0 400 97 220 cm /I Do Q';
    obj(id, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595.28 841.89]/Contents ${id + 1} 0 R/Resources<</XObject<</I ${id + 2} 0 R>>>>>>`);
    obj(id + 1, `<</Length ${text.length}>>\nstream\n${text}\nendstream`);
    obj(id + 2, `<</Type/XObject/Subtype/Image/Width ${W}/Height ${W}/ColorSpace/DeviceRGB/BitsPerComponent 8/Length ${PX}>>\nstream\n`, img, '\nendstream');
    if (i % 20 === 0) { $('now').textContent = `測定用のPDFを作っています… ${i + 1}/${n}ページ`; await new Promise((r) => setTimeout(r)); }
  }
  const count = 3 + n * 3, at = length;
  write(`xref\n0 ${count}\n0000000000 65535 f \n` + offsets.slice(1).map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join(''));
  write(`trailer\n<</Size ${count}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF\n`);
  return new Blob([...blobs, ...parts], { type: 'application/pdf' });
}

// 1ページ分の書き込み(40本の波線 + 左上から右下への赤い線)
function makeStrokes(size) {
  const list = [{ c: '#d0302a', w: 8, pts: new Float32Array([40, 40, .5, 0, size.w / 2, size.h / 2, .5, 100, size.w - 40, size.h - 40, .5, 200]) }];
  for (let i = 0; i < 40; i++) {
    const pts = [];
    for (let j = 0; j < 80; j++) pts.push(60 + j * 10, (size.h - 160) * (i / 40) + 80 + Math.sin(j / 3 + i) * 12, 0.4 + 0.2 * Math.sin(j / 5), j * 8);
    list.push({ c: '#1c4fc4', w: 3, pts: new Float32Array(pts) });
  }
  return list;
}

// ===== 測定 =====

let busy = false;
async function measure(name, getPdf) {
  if (busy) return;
  busy = true;
  $('buttons').className = 'off';
  $('share').hidden = true;
  $('view').replaceChildren();
  const r = { name, stage: '', times: [], result: '', ng: false };
  log.push(r);
  let from = 0;
  const stage = async (s) => {
    const now = performance.now();
    if (r.stage) r.times.push([r.stage, now - from]);
    from = now;
    r.stage = s;
    store();
    show();
    $('now').textContent = `${name}: ${s}…`;
  };
  try {
    await stage('準備');
    // アプリと同じく、端末に保存した Blob を読み直して使う
    await withStore((s) => s.clear());
    const made = await getPdf();
    await withStore((s) => s.put(made, 'pdf'));
    const pdf = await withStore((s) => s.get('pdf'));
    await stage('ページの大きさを調べる');
    const info = await inspectPdf(pdf, 100);
    const total = info.pages.length;
    const pages = info.pages.map((size, i) => ({ pdf: i + 1, size, strokes: i < 30 ? makeStrokes(size) : [] }));
    r.name = `${name}(${mb(pdf.size)}・${total}ページ)`;
    const out = await annotatePdf(pdf, pages, stage);
    await stage('できたPDFを開く');
    const source = new PdfSource(async () => out.blob);
    for (const n of [1, total]) {
      const c = await source.renderWidth(n, 320);
      $('view').append(c);
    }
    await source.close();
    await stage('完了');
    r.result = `○ 成功(追記 ${mb(out.added)})`;
    prepareShare(out.blob);
  } catch (err) {
    console.error(err);
    r.result = `✕「${r.stage}」で失敗: ${err.message}`;
    r.ng = true;
  }
  store();
  show();
  $('now').textContent = r.result;
  $('buttons').className = '';
  busy = false;
}

// 共有シートは、ボタンを押した時にしか開けない
function prepareShare(blob) {
  const file = new File([blob], '測定.pdf', { type: 'application/pdf' });
  const b = $('share');
  b.hidden = false;
  b.onclick = async () => {
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (err) {
      if (err.name !== 'AbortError') $('now').textContent = '共有に失敗: ' + err.message;
    }
  };
}

for (const b of document.querySelectorAll('[data-mb]')) {
  b.onclick = () => measure(b.dataset.mb + 'MB', () => makeTestPdf(b.dataset.mb * MB));
}
$('file').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) measure('手持ちのPDF', async () => f); // ファイル名は記録しない
};
$('clear').onclick = async () => {
  if (busy) return;
  log = [];
  localStorage.removeItem(KEY);
  $('share').hidden = true;
  $('view').replaceChildren();
  $('now').textContent = '';
  show();
  await withStore((s) => s.clear());
};
