// PDF 書き出し(ライブラリなし)。
// ストロークは点列(ベクター)なので、画像にせず PDF のパス命令として書き出す。
// → ファイルが小さく、拡大しても線がきれい。
//
// 仕組み: renderer.js の描画関数は canvas の ctx に対して moveTo / quadraticCurveTo / stroke … を呼ぶ。
// ここでは同じ名前のメソッドを持つ「PDF用の ctx もどき」を用意し、それを渡して PDF の命令列を作る。
// こうすると画面表示と PDF の見た目が同じ処理から作られるのでズレない。

import { PAGE_W, drawPage, pageSize } from './renderer.js';

export const PT_PER_UNIT = 595.28 / PAGE_W; // A4 幅 595.28pt をページ幅 1000 に対応させる

// 数値を PDF 用の短い文字列に(小数2桁)
function num(n) {
  return String(Math.round(n * 100) / 100);
}

// '#rrggbb' / '#rgb' → '0.12 0.34 0.56'
function rgb(color) {
  let c = String(color).replace('#', '');
  if (c.length === 3) c = c.replace(/./g, '$&$&');
  const m = /^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c) || [0, '00', '00', '00'];
  return [m[1], m[2], m[3]].map((h) => num(parseInt(h, 16) / 255)).join(' ');
}

// canvas の 2D コンテキストの代わりに PDF の描画命令を溜めるクラス
export class PdfContext {
  constructor() {
    this.ops = [];
    this.pathOpen = false; // 塗り/線を引く前のパスがあるか
    this.cx = 0; this.cy = 0; // 現在の点(二次ベジェ→三次ベジェの変換に使う)
  }
  set strokeStyle(c) { this.ops.push(rgb(c) + ' RG'); }
  set fillStyle(c) { this.ops.push(rgb(c) + ' rg'); }
  set lineWidth(w) { this.ops.push(num(w) + ' w'); }
  set lineCap(v) { this.ops.push((v === 'round' ? 1 : v === 'square' ? 2 : 0) + ' J'); }
  set lineJoin(v) { this.ops.push((v === 'round' ? 1 : v === 'bevel' ? 2 : 0) + ' j'); }
  save() { this.ops.push('q'); }
  restore() { this.ops.push('Q'); }
  beginPath() { if (this.pathOpen) this.ops.push('n'); this.pathOpen = false; }
  moveTo(x, y) { this.ops.push(`${num(x)} ${num(y)} m`); this.cx = x; this.cy = y; this.pathOpen = true; }
  lineTo(x, y) { this.ops.push(`${num(x)} ${num(y)} l`); this.cx = x; this.cy = y; }
  // PDF には二次ベジェが無いので三次ベジェに変換する
  quadraticCurveTo(qx, qy, x, y) {
    const c1x = this.cx + (2 / 3) * (qx - this.cx), c1y = this.cy + (2 / 3) * (qy - this.cy);
    const c2x = x + (2 / 3) * (qx - x), c2y = y + (2 / 3) * (qy - y);
    this.ops.push(`${num(c1x)} ${num(c1y)} ${num(c2x)} ${num(c2y)} ${num(x)} ${num(y)} c`);
    this.cx = x; this.cy = y;
  }
  // 円(点を打った時のみ使用)。4本の三次ベジェで近似
  arc(x, y, r) {
    const k = 0.5523 * r;
    this.ops.push(
      `${num(x + r)} ${num(y)} m`,
      `${num(x + r)} ${num(y + k)} ${num(x + k)} ${num(y + r)} ${num(x)} ${num(y + r)} c`,
      `${num(x - k)} ${num(y + r)} ${num(x - r)} ${num(y + k)} ${num(x - r)} ${num(y)} c`,
      `${num(x - r)} ${num(y - k)} ${num(x - k)} ${num(y - r)} ${num(x)} ${num(y - r)} c`,
      `${num(x + k)} ${num(y - r)} ${num(x + r)} ${num(y - k)} ${num(x + r)} ${num(y)} c`,
    );
    this.pathOpen = true;
  }
  rect(x, y, w, h) { this.ops.push(`${num(x)} ${num(y)} ${num(w)} ${num(h)} re`); this.pathOpen = true; }
  clip() { this.ops.push('W n'); this.pathOpen = false; }
  stroke() { if (this.pathOpen) this.ops.push('S'); this.pathOpen = false; }
  fill() { if (this.pathOpen) this.ops.push('f'); this.pathOpen = false; }
  fillRect(x, y, w, h) { this.beginPath(); this.rect(x, y, w, h); this.fill(); }
  strokeRect(x, y, w, h) { this.beginPath(); this.rect(x, y, w, h); this.stroke(); }
}

// 文字列 → UTF-16BE の16進(日本語のタイトルを PDF に入れるため)
function pdfTextHex(s) {
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0');
  return `<${hex}>`;
}

// deflate 圧縮(対応していないブラウザでは圧縮しない)
export async function deflate(text) {
  const bytes = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'undefined') return { data: bytes, filter: '' };
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  const data = new Uint8Array(await new Response(stream).arrayBuffer());
  return { data, filter: ' /Filter /FlateDecode' };
}

/**
 * ページの配列から PDF を作る
 * @param pages  [{ bg, strokes }, ...]
 * @param title  PDF のタイトル(文書のプロパティに入る)
 * @returns Blob(application/pdf)
 */
export async function makePdf(pages, title = '') {
  const enc = new TextEncoder();
  const parts = [];   // 出力するバイト列
  const offsets = []; // 各オブジェクトの開始位置(xref 用)
  let length = 0;
  const write = (x) => {
    const b = typeof x === 'string' ? enc.encode(x) : x;
    parts.push(b);
    length += b.length;
  };
  const obj = (id, body) => {
    offsets[id] = length;
    write(`${id} 0 obj\n`);
    if (Array.isArray(body)) body.forEach(write); else write(body);
    write('\nendobj\n');
  };

  // オブジェクト番号: 1=Catalog, 2=Pages, 3=Info, 4以降= [Page, Content] × ページ数
  const pageIds = pages.map((_, i) => 4 + i * 2);
  write('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`);
  obj(3, `<< /Title ${pdfTextHex(title)} /Producer (handnote) >>`);

  for (let i = 0; i < pages.length; i++) {
    const ctx = new PdfContext();
    // 用紙サイズはページの向きに合わせる(縦: A4縦 / 横: A4横)
    const size = pageSize(pages[i]);
    const pt = pages[i].size ? pages[i].size.pt : PT_PER_UNIT; // PDF のノートに足した白紙は、元の PDF と同じ大きさ
    const MEDIA_W = size.w * pt, MEDIA_H = size.h * pt;
    // ページ座標(左上原点・下向き)→ PDF 座標(左下原点・上向き)
    // (倍率は小数2桁に丸めるとずれるので、ここだけ桁数を多く書く)
    const k = pt.toFixed(6);
    ctx.ops.push(`${k} 0 0 -${k} 0 ${num(MEDIA_H)} cm`);
    drawPage(ctx, pages[i]);
    const { data, filter } = await deflate(ctx.ops.join('\n'));

    const pid = pageIds[i], cid = pid + 1;
    obj(pid, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(MEDIA_W)} ${num(MEDIA_H)}] /Contents ${cid} 0 R /Resources << >> >>`);
    obj(cid, [`<< /Length ${data.length}${filter} >>\nstream\n`, data, '\nendstream']);
  }

  // 相互参照表(各オブジェクトの位置)
  const count = 4 + pages.length * 2;
  const xref = length;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) table += String(offsets[id]).padStart(10, '0') + ' 00000 n \n';
  write(table);
  write(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  return new Blob(parts, { type: 'application/pdf' });
}
