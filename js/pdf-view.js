// PDF の読み込みと表示(PDF.js を使う)
//
// - PDF.js(lib/pdfjs)は、PDF を初めて使う時にだけ読み込む。
// - PDF 本体は IndexedDB の Blob のまま持ち、PDF.js が求めた範囲だけを切り出して渡す(全体をメモリに載せない)。
// - 画面用の画像は「ページ全体(画面幅に合わせた解像度)」と「拡大中に見えている範囲」の2枚だけ。
//   どちらも指・ペンが止まっている時に作り、書いている間は作業を止める。

const LIB = new URL('../lib/pdfjs/', import.meta.url).href;
const LIB_CACHE = 'handnote-lib-1';       // sw.js と同じ名前にすること
const CHUNK = 256 * 1024;                 // 一度に切り出す大きさ
const MAX_READ = 60 * 1024 * 1024;        // 読み込んだ量がこれを超えたら、次のページで開き直してメモリを空ける
const MAX_FULL_PIXELS = 4 * 1000 * 1000;  // ページ全体の画像の上限(約16MB)
const SHARPEN = 1.15;                     // 必要な解像度がこの倍率を超えたら、見えている範囲を描き直す

let libPromise = null;
function loadLib() {
  if (!libPromise) {
    libPromise = import(LIB + 'pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = LIB + 'pdf.worker.min.mjs';
      return lib;
    }).catch(() => {
      libPromise = null;
      throw new Error('PDFの表示に必要なファイルを読み込めません。通信を確認してください');
    });
  }
  return libPromise;
}

// オフラインでも全部の PDF を開けるよう、文字データなども端末に置いておく(1回だけ)
export async function cacheLib() {
  if (!('caches' in window)) return;
  const cache = await caches.open(LIB_CACHE);
  const list = await (await fetch(LIB + 'files.json')).json();
  for (const f of [...list, '../pdf-lib/pdf-lib.esm.min.js']) { // 書き出し用の部品も一緒に
    const url = new URL(f, LIB).href;
    if (!(await cache.match(url))) await cache.add(url);
  }
}

// Blob を開く。返り値の task.destroy() で閉じる
async function openBlob(blob) {
  const lib = await loadLib();
  const range = new lib.PDFDataRangeTransport(blob.size, null);
  range.bytesRead = 0;
  range.requestDataRange = (begin, end) => {
    range.bytesRead += end - begin;
    blob.slice(begin, end).arrayBuffer().then(
      (buf) => range.onDataRange(begin, new Uint8Array(buf)),
      () => range.onDataRange(begin, null),
    );
  };
  const task = lib.getDocument({
    range,
    rangeChunkSize: CHUNK,
    disableAutoFetch: true, // 求められていない残りの部分を裏で読まない
    disableStream: true,
    cMapUrl: LIB + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: LIB + 'standard_fonts/',
    wasmUrl: LIB + 'wasm/',
    iccUrl: null,
    verbosity: 0,
  });
  try {
    return { task, range, doc: await task.promise };
  } catch (err) {
    task.destroy();
    if (err.name === 'PasswordException') throw new Error('パスワード付きのPDFは取り込めません。パスワードを外したPDFを使ってください');
    if (err.name === 'InvalidPDFException') throw new Error('PDFとして読み込めません(壊れているか、PDFではないファイルです)');
    throw err;
  }
}

// 開いている PDF。最初に必要になった時に開く
export class PdfSource {
  // getBlob: () => Promise<Blob|null>
  constructor(getBlob) {
    this.getBlob = getBlob;
    this.opened = null;
    this.closed = false;
  }

  async open() {
    if (this.closed) throw new Error('閉じられています');
    if (!this.opened) {
      this.opened = this.getBlob().then((blob) => {
        if (!blob) throw new Error('PDF本体がこの端末にありません');
        return openBlob(blob);
      });
      this.opened.catch(() => { this.opened = null; }); // 次に表示する時にやり直す
    }
    return this.opened;
  }

  async getPage(n) {
    return (await this.open()).doc.getPage(n);
  }

  // 多くのページを見てメモリが増えていたら、閉じて次の表示で開き直す
  async trim() {
    const cur = this.opened;
    if (!cur) return;
    const o = await cur.catch(() => null);
    if (o && o.range.bytesRead > MAX_READ && this.opened === cur) { this.opened = null; o.task.destroy(); }
  }

  // ページ全体を、指定した幅の画像にする(サムネイル・PNG 用)
  async renderWidth(n, widthPx) {
    const page = await this.getPage(n);
    const scale = widthPx / page.getViewport({ scale: 1 }).width;
    const viewport = page.getViewport({ scale });
    const canvas = newCanvas(viewport.width, viewport.height);
    await page.render({ canvas, viewport }).promise;
    page.cleanup();
    return canvas;
  }

  async close() {
    this.closed = true;
    const o = this.opened && await this.opened.catch(() => null);
    this.opened = null;
    if (o) await o.task.destroy();
  }
}

function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
function freeCanvas(c) { if (c) c.width = c.height = 0; } // iPad ではこうしないとメモリがすぐ空かない

// 編集画面で、線の下に敷く PDF のページ
export class PdfBackdrop {
  /**
   * @param size     ページの大きさ(ページ座標)
   * @param onUpdate 画像ができて、描き直しが必要な時
   * @param isBusy   ペンや指で操作中か(操作中は描画作業を止める)
   */
  constructor(source, pageNumber, size, { onUpdate, isBusy }) {
    this.source = source;
    this.n = pageNumber;
    this.size = size;
    this.onUpdate = onUpdate;
    this.isBusy = isBusy;
    this.full = null;    // { canvas, scale }
    this.detail = null;  // { canvas, key, x, y, w, h }(x〜h はページ座標)
    this.want = null;
    this.current = null; // 実行中の描画 { key, task }
    this.error = '';
    this.disposed = false;
  }

  // ctx はページ座標に変換済みであること
  draw(ctx, size) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.w, size.h);
    if (this.full) ctx.drawImage(this.full.canvas, 0, 0, size.w, size.h);
    const d = this.detail;
    if (d) ctx.drawImage(d.canvas, d.x, d.y, d.w, d.h);
    if (!this.full) {
      ctx.fillStyle = this.error ? '#c0261f' : '#888';
      ctx.font = '26px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(this.error || 'PDFを表示しています…', size.w / 2, Math.min(size.h / 2, 400), size.w - 40);
    }
  }

  // 今の表示位置に必要な画像を用意する。view: { s, x, y }, w/h: 画面の大きさ(CSS px)
  request(view, w, h, dpr) {
    const { size } = this;
    const fit = (w * dpr) / size.w;
    const fullScale = Math.min(fit, Math.sqrt(MAX_FULL_PIXELS / (size.w * size.h)));
    const jobs = [];
    if (!this.full || Math.abs(this.full.scale / fullScale - 1) > 0.1) {
      jobs.push({ key: 'full' + fullScale.toFixed(3), scale: fullScale, x: 0, y: 0, w: size.w, h: size.h, full: true });
    }
    const scale = view.s * dpr;
    if (scale > fullScale * SHARPEN) {
      // 画面に見えている範囲だけを、画面と同じ解像度で描く
      const x0 = Math.max(0, -view.x / view.s), y0 = Math.max(0, -view.y / view.s);
      const x1 = Math.min(size.w, (w - view.x) / view.s), y1 = Math.min(size.h, (h - view.y) / view.s);
      const key = [scale, x0, y0, x1, y1].map((v) => v.toFixed(2)).join();
      if (x1 > x0 && y1 > y0 && !(this.detail && this.detail.key === key)) {
        jobs.push({ key, scale, x: x0, y: y0, w: x1 - x0, h: y1 - y0, full: false });
      }
    } else if (this.detail) {
      freeCanvas(this.detail.canvas); // 拡大をやめたら不要
      this.detail = null;
    }
    this.want = jobs.filter((j) => !this.current || j.key !== this.current.key); // 実行中のものは二重に頼まない
    if (this.current) {
      if (!jobs.some((j) => j.key === this.current.key) && this.current.task) this.current.task.cancel();
    } else this.pump();
  }

  async pump() {
    if (this.current) return;
    while (this.want && this.want.length && !this.disposed) {
      const job = this.want.shift();
      this.current = { key: job.key, task: null };
      let canvas = null;
      try {
        const page = await this.source.getPage(this.n);
        if (this.disposed) break;
        const k = (job.scale * this.size.w) / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale: k, offsetX: -job.x * job.scale, offsetY: -job.y * job.scale });
        canvas = newCanvas(job.w * job.scale, job.h * job.scale);
        const task = page.render({ canvas, viewport });
        this.current.task = task;
        // 描画は少しずつ進む。書いている間は続きを待たせて、線の遅れを防ぐ
        task.onContinue = (go) => {
          const step = () => (this.isBusy() && !this.disposed ? setTimeout(step, 80) : go());
          step();
        };
        await task.promise;
        if (this.disposed) { freeCanvas(canvas); break; }
        if (job.full) {
          freeCanvas(this.full && this.full.canvas);
          this.full = { canvas, scale: job.scale };
        } else {
          freeCanvas(this.detail && this.detail.canvas);
          this.detail = { canvas, key: job.key, x: job.x, y: job.y, w: job.w, h: job.h };
        }
        this.error = '';
        this.onUpdate();
      } catch (err) {
        freeCanvas(canvas);
        if (err.name !== 'RenderingCancelledException' && !this.disposed) {
          console.error(err);
          this.error = 'PDFを表示できません: ' + err.message;
          this.want = null;
          this.onUpdate();
        }
      } finally {
        this.current = null;
      }
    }
    if (this.disposed) this.free();
  }

  free() {
    freeCanvas(this.full && this.full.canvas);
    freeCanvas(this.detail && this.detail.canvas);
    this.full = this.detail = null;
  }

  dispose() {
    this.disposed = true;
    this.want = null;
    if (this.current && this.current.task) this.current.task.cancel();
    if (!this.current) this.free();
    this.source.opened?.then((o) => o.doc.cleanup()).catch(() => {}); // 使い終わったページの画像などを捨てる
  }
}

/**
 * 取り込み用: 全ページの大きさと、1ページ目のサムネイルを調べる
 * @returns { pages: [{ w, h, pt }], thumb: canvas }  pt = ページ座標1あたりのポイント数
 */
export async function inspectPdf(blob, thumbWidth, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const source = new PdfSource(async () => blob);
  try {
    const { doc } = await source.open();
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      if (isCancelled()) return null;
      const p = await doc.getPage(i);
      const v = p.getViewport({ scale: 1 }); // 回転を反映した、見えている向きの大きさ
      p.cleanup();
      const pt = Math.min(v.width, v.height) / 1000; // 短い辺を1000とする(A4 の手書きページと同じ感覚)
      if (!(pt > 0)) throw new Error(`${i}ページ目の大きさを読み取れません`);
      const r = (x) => Math.round((x / pt) * 100) / 100;
      pages.push({ w: r(v.width), h: r(v.height), pt });
      if (i % 10 === 0 || i === doc.numPages) onProgress(i, doc.numPages);
    }
    return { pages, thumb: await source.renderWidth(1, thumbWidth) };
  } finally {
    await source.close();
  }
}
