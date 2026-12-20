// 元の PDF に書き込みを重ねたファイルを作る
//
// 元の PDF は1バイトも変えず、後ろに「変わった分」だけを追記する(PDF の増分更新)。
// 出力は Blob([元のPDF, 追記分]) なので、出来上がり全体をメモリに並べることはない。
// ただし追記分を作るには元の構造を知る必要があり、元の PDF は一度メモリに載せる。

import { PdfContext, deflate } from './pdf.js';
import { drawPage } from './renderer.js';

const LIB = new URL('../lib/pdf-lib/pdf-lib.esm.min.js', import.meta.url).href;

// pdf-lib は画像などの中身を slice で複製しながら読む。そのままだと PDF の2倍のメモリが要るので、
// 複製せずに元の場所を指すだけの配列を渡す(読むだけなので、共有しても問題ない)
class SharedBytes extends Uint8Array {
  slice(start, end) { return this.subarray(start, end); }
}

// ページ座標(左上原点・下向き)→ PDF のページ内の座標。PDF.js の表示と同じ決め方にする
function pageMatrix(pdfPage, size, PDFName) {
  const m = pdfPage.getMediaBox(), c = pdfPage.getCropBox();
  let x0 = Math.max(m.x, c.x), y0 = Math.max(m.y, c.y);
  let x1 = Math.min(m.x + m.width, c.x + c.width), y1 = Math.min(m.y + m.height, c.y + c.height);
  if (!(x1 > x0 && y1 > y0)) { x0 = m.x; y0 = m.y; x1 = m.x + m.width; y1 = m.y + m.height; }
  const unit = pdfPage.node.lookup(PDFName.of('UserUnit'));
  const k = size.pt / (unit ? unit.asNumber() : 1);
  switch (((pdfPage.getRotation().angle % 360) + 360) % 360) {
    case 90: return [0, k, k, 0, x0, y0];
    case 180: return [-k, 0, 0, k, x1, y0];
    case 270: return [0, -k, -k, 0, x1, y1];
    default: return [k, 0, 0, -k, x0, y1];
  }
}

const noBackdrop = { draw() {} }; // 背景(白地)を描かず、線だけを重ねる

/**
 * @param blob    元の PDF
 * @param pages   アプリ内のページ({ pdf: 元PDFのページ番号, size, strokes })
 * @param onStage 処理の段階が変わった時(画面の表示・測定用)
 * @returns { blob, added } added = 追記したバイト数
 */
export async function annotatePdf(blob, pages, onStage = () => {}) {
  onStage('部品の読み込み');
  const { PDFDocument, PDFName, PDFArray, ParseSpeeds } = await import(LIB);
  onStage('PDFをメモリに読む');
  const bytes = new SharedBytes(await blob.arrayBuffer());
  onStage('PDFの構造を調べる');
  const doc = await PDFDocument.load(bytes, {
    forIncrementalUpdate: true, updateMetadata: false, parseSpeed: ParseSpeeds.Fast,
  }).catch((err) => {
    // 開くのにパスワードは要らないが、編集や印刷を制限している PDF
    if (/is encrypted/.test(err.message)) throw new Error('編集が制限(暗号化)されたPDFのため、書き出せません');
    throw err;
  });
  const { context } = doc;

  onStage('書き込みを重ねる');
  const pdfPages = doc.getPages();
  const open = context.register(context.stream('q\n'));
  for (const page of pages) {
    if (!page.pdf || !page.strokes.length) continue;
    const target = pdfPages[page.pdf - 1];
    const ctx = new PdfContext();
    const m = pageMatrix(target, page.size, PDFName).map((v) => v.toFixed(6)).join(' ');
    ctx.ops.push('Q', 'q', `${m} cm`); // 元の内容が変えた座標や色の設定を、先頭の q まで戻してから描く
    drawPage(ctx, page, noBackdrop);
    ctx.ops.push('Q');
    const { data, filter } = await deflate('\n' + ctx.ops.join('\n') + '\n');
    const mine = context.register(context.stream(data, filter ? { Filter: 'FlateDecode' } : {}));
    const name = PDFName.of('Contents');
    const raw = target.node.get(name);
    const old = context.lookup(raw);
    const list = old instanceof PDFArray ? old.asArray() : old ? [raw] : [];
    target.node.set(name, context.obj([open, ...list, mine]));
    context.snapshot.markRefForSave(target.ref);
  }

  onStage('追記分を作る');
  // 目次(xref)の形式は元の PDF に合わせる。混ざっていると開けないアプリがある
  const at = context.pdfFileDetails.prevStartXRef;
  const table = String.fromCharCode(...bytes.subarray(at, at + 12)).trim().startsWith('xref');
  const added = await doc.saveIncremental(context.snapshot, { useObjectStreams: !table, objectsPerTick: 1000 });
  return { blob: new Blob([blob, added], { type: 'application/pdf' }), added: added.length };
}
