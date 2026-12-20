// 元の PDF に書き込みを重ねたファイルを作る
//
// 元の PDF は1バイトも変えず、後ろに「変わった分」だけを追記する(PDF の増分更新)。
// 出力は Blob([元のPDF, 追記分]) なので、出来上がり全体をメモリに並べることはない。
// 削除したページや元の内容も、見えないだけでファイルの中には残る。
// ただし追記分を作るには元の構造を知る必要があり、元の PDF は一度メモリに載せる。

import { PdfContext, deflate, PT_PER_UNIT } from './pdf.js';
import { drawPage, pageSize } from './renderer.js';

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

// この PDF では書き出せない(やり直しても同じ)ことを表すエラー
function unsupported(message) {
  return Object.assign(new Error(message), { unsupported: true });
}

async function load(blob, options) {
  if (!blob) throw unsupported('PDF本体がこの端末にありません');
  const lib = await import(LIB).catch(() => {
    throw new Error('書き出しに必要なファイルを読み込めません。通信を確認してください');
  });
  const bytes = new SharedBytes(await blob.arrayBuffer());
  const doc = await lib.PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: lib.ParseSpeeds.Fast, ...options }).catch((err) => {
    // 開くのにパスワードは要らないが、編集や印刷を制限している PDF
    if (/is encrypted/.test(err.message)) throw unsupported('編集が制限(暗号化)されたPDFのため、書き出せません');
    throw err;
  });
  return { lib, bytes, doc };
}

// 描画命令を PDF の中身(ストリーム)として登録する
async function addStream(context, ops) {
  const { data, filter } = await deflate('\n' + ops.join('\n') + '\n');
  return context.register(context.stream(data, filter ? { Filter: 'FlateDecode' } : {}));
}

// 元のページ target に、page の書き込みを重ねる。open は 'q' だけのストリーム
async function overlay(lib, context, target, page, open) {
  const { PDFName, PDFArray } = lib;
  const ctx = new PdfContext();
  const m = pageMatrix(target, page.size, PDFName).map((v) => v.toFixed(6)).join(' ');
  ctx.ops.push('Q', 'q', `${m} cm`); // 元の内容が変えた座標や色の設定を、先頭の q まで戻してから描く
  drawPage(ctx, page, noBackdrop);
  ctx.ops.push('Q');
  const mine = await addStream(context, ctx.ops);
  const name = PDFName.of('Contents');
  const raw = target.node.get(name);
  const old = context.lookup(raw);
  const list = old instanceof PDFArray ? old.asArray() : old ? [raw] : [];
  target.node.set(name, context.obj([open, ...list, mine]));
}

// 途中に足した白紙・罫線のページ
async function addBlankPage(context, page, parent) {
  const { w, h } = pageSize(page);
  const pt = page.size ? page.size.pt : PT_PER_UNIT;
  const ctx = new PdfContext();
  ctx.ops.push(`${pt.toFixed(6)} 0 0 ${(-pt).toFixed(6)} 0 ${(h * pt).toFixed(4)} cm`);
  drawPage(ctx, page);
  const box = [0, 0, w * pt, h * pt];
  // 親から受け継ぐ設定(回転など)の影響を受けないよう、全部ここに書く
  return context.register(context.obj({
    Type: 'Page', Parent: parent, MediaBox: box, CropBox: box, Rotate: 0, Resources: {},
    Contents: await addStream(context, ctx.ops),
  }));
}

/**
 * ノート全体を、書き込み入りの PDF にする
 * @param blob  元の PDF
 * @param pages アプリ内のページ(ノートの順)。pdf: 元PDFのページ番号(足した白紙には無い)
 * @param total 元の PDF のページ数
 * @returns Blob
 */
export async function annotatePdf(blob, pages, total) {
  if (!blob) throw unsupported('PDF本体がこの端末にありません');
  // 足したり消したりしていなければ、ページの並びは元のまま使える
  const sameOrder = pages.length === total && pages.every((p, i) => p.pdf === i + 1);
  if (sameOrder && !pages.some((p) => p.strokes.length)) return blob;

  const { lib, bytes, doc } = await load(blob, { forIncrementalUpdate: true });
  const { PDFName } = lib;
  const { context } = doc;
  const { snapshot } = context;
  const pdfPages = doc.getPages();
  const open = context.register(context.stream('q\n'));
  for (const page of pages) {
    if (!page.pdf || !page.strokes.length) continue;
    const target = pdfPages[page.pdf - 1];
    await overlay(lib, context, target, page, open);
    snapshot.markRefForSave(target.ref);
  }

  if (!sameOrder) {
    // ページの一覧を、ノートの並びで作り直す。元の一覧は枝分かれしていることがあるので、1段にまとめる
    const rootRef = doc.catalog.get(PDFName.of('Pages'));
    const kids = [];
    for (const page of pages) {
      if (!page.pdf) { kids.push(await addBlankPage(context, page, rootRef)); continue; }
      const { node, ref } = pdfPages[page.pdf - 1];
      // 途中の枝から受け継いでいた設定を、ページ自身に書き写す
      for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
        const name = PDFName.of(key);
        const value = node.getInheritableAttribute(name);
        if (value && !node.has(name)) node.set(name, value);
      }
      node.set(PDFName.of('Parent'), rootRef);
      snapshot.markRefForSave(ref);
      kids.push(ref);
    }
    const root = context.lookup(rootRef);
    root.set(PDFName.of('Kids'), context.obj(kids));
    root.set(PDFName.of('Count'), context.obj(kids.length));
    snapshot.markRefForSave(rootRef);
  }

  // 目次(xref)の形式は元の PDF に合わせる。混ざっていると開けないアプリがある
  const at = context.pdfFileDetails.prevStartXRef;
  const table = String.fromCharCode(...bytes.subarray(at, at + 12)).trim().startsWith('xref');
  const added = await doc.saveIncremental(snapshot, { useObjectStreams: !table, objectsPerTick: 1000 });
  return new Blob([blob, added], { type: 'application/pdf' });
}

/**
 * 1ページだけの PDF を作る(そのページに必要な部分だけを取り出すので、小さい)
 */
export async function extractPdfPage(blob, page, title = '') {
  const { lib, doc } = await load(blob, {});
  const { PDFDocument, PDFName, PDFDict, PDFArray } = lib;
  const { node } = doc.getPage(page.pdf - 1);
  // 他のページへのリンクなどをたどって、PDF 全体が付いてこないようにする
  node.delete(PDFName.of('B'));
  const annots = node.lookup(PDFName.of('Annots'));
  if (annots instanceof PDFArray) {
    node.set(PDFName.of('Annots'), doc.context.obj(annots.asArray().filter((ref) => {
      const a = doc.context.lookup(ref);
      return a instanceof PDFDict && a.lookup(PDFName.of('Subtype')) !== PDFName.of('Link');
    })));
  }
  const out = await PDFDocument.create({ updateMetadata: false });
  if (title) out.setTitle(title);
  const [target] = await out.copyPages(doc, [page.pdf - 1]);
  out.addPage(target);
  if (page.strokes.length) {
    await overlay(lib, out.context, target, page, out.context.register(out.context.stream('q\n')));
  }
  return new Blob([await out.save()], { type: 'application/pdf' });
}
