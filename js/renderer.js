// ストロークとページ背景の描画処理(編集画面・サムネイル・今後の書き出しで共通利用)

// ページの論理サイズ(A4縦の比率)。ストローク座標はすべてこの「ページ座標」で保存する。
export const PAGE_W = 1000;
export const PAGE_H = 1414;

// ページの大きさ(向きを反映)。page.orient === 'landscape' なら横向き(1414 × 1000)。
// 古いデータには orient が無いので、無ければ縦向きとして扱う。
// 単位は縦でも横でも同じなので、向きを変えても線の大きさ・位置は変わらない。
// PDF のノートのページは大きさがまちまちなので、page.size = { w, h, pt } に持つ(pt = 1あたりのポイント数)。
export function pageSize(page) {
  if (page && page.size) return { w: page.size.w, h: page.size.h };
  return page && page.orient === 'landscape' ? { w: PAGE_H, h: PAGE_W } : { w: PAGE_W, h: PAGE_H };
}

// 点データは Float32Array / 配列に [x, y, 筆圧, 時刻(ms, ストローク開始から)] の4つずつ並べる
export const STRIDE = 4;

// 筆圧 → 線幅。筆圧0.5で基準の太さ、弱いと細く、強いと太くなる
export function widthFor(base, pressure) {
  return base * (0.45 + 1.1 * pressure);
}

// 線幅を 1/4 単位に丸める。同じ幅が続く区間を1つのパスにまとめて描画回数を減らすため
function quantize(w) {
  return Math.max(0.5, Math.round(w * 4) / 4);
}

/**
 * ストロークを描く。
 * 点と点の中点を結ぶ二次ベジェ曲線でなめらかにし、区間ごとに筆圧で線幅を変える。
 * @param ctx      描画先(ページ座標に変換済みであること)
 * @param s        { c: 色, w: 基準の太さ, pts: 点データ }
 * @param from     描画を始める点番号(描画中の線を差分だけ描くときに使う)
 * @param withTail 最後の中点から終点までを描くか(確定時のみ true)
 */
export function drawStroke(ctx, s, from = 1, withTail = true) {
  const p = s.pts;
  const n = (p.length / STRIDE) | 0;
  if (n === 0) return;
  ctx.strokeStyle = s.c;
  ctx.fillStyle = s.c;

  // 点が1つだけ(タップ)の場合は丸を描く
  if (n === 1) {
    ctx.beginPath();
    ctx.arc(p[0], p[1], widthFor(s.w, p[2]) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  let curW = -1;
  let open = false;
  for (let i = Math.max(1, from); i < n; i++) {
    const a = (i - 1) * STRIDE; // 制御点(1つ前の点)
    const b = i * STRIDE;       // 今の点
    const w = quantize(widthFor(s.w, (p[a + 2] + p[b + 2]) / 2));
    // 区間の始点 = 2つ前と1つ前の点の中点(最初の区間だけは始点そのもの)
    let sx, sy;
    if (i === 1) { sx = p[0]; sy = p[1]; }
    else { sx = (p[a - STRIDE] + p[a]) / 2; sy = (p[a - STRIDE + 1] + p[a + 1]) / 2; }
    if (w !== curW) {
      if (open) ctx.stroke();
      ctx.lineWidth = w;
      curW = w;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      open = true;
    }
    ctx.quadraticCurveTo(p[a], p[a + 1], (p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2);
  }

  // 最後の中点 → 終点
  if (withTail) {
    const a = (n - 2) * STRIDE, b = (n - 1) * STRIDE;
    const mx = (p[a] + p[b]) / 2, my = (p[a + 1] + p[b + 1]) / 2;
    if (!open) {
      ctx.lineWidth = quantize(widthFor(s.w, p[b + 2]));
      ctx.beginPath();
      ctx.moveTo(mx, my);
      open = true;
    }
    ctx.lineTo(p[b], p[b + 1]);
  }
  if (open) ctx.stroke();
}

// ページの背景(白地 + 罫線/方眼)を描く。ctx はページ座標に変換済みであること
export function drawBackground(ctx, bg, size = { w: PAGE_W, h: PAGE_H }) {
  const PAGE_W = size.w, PAGE_H = size.h; // このページの幅・高さ
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  if (bg === 'lined' || bg === 'grid') {
    const step = 40;
    ctx.beginPath();
    if (bg === 'lined') {
      for (let y = 120; y < PAGE_H - 40; y += step) { ctx.moveTo(40, y); ctx.lineTo(PAGE_W - 40, y); }
      ctx.strokeStyle = '#bccbe0';
    } else {
      for (let y = step; y < PAGE_H; y += step) { ctx.moveTo(0, y); ctx.lineTo(PAGE_W, y); }
      for (let x = step; x < PAGE_W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, PAGE_H); }
      ctx.strokeStyle = '#d9e0ea';
    }
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

// ページ全体(背景 + 全ストローク)を描く。ctx はページ座標に変換済みであること
// backdrop: 線の下に敷く PDF(draw(ctx, size) を持つもの)。無ければ白紙・罫線を描く
export function drawPage(ctx, page, backdrop = null) {
  const size = pageSize(page);
  if (backdrop) backdrop.draw(ctx, size); else drawBackground(ctx, page.bg, size);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, size.w, size.h);
  ctx.clip(); // ページ外にはみ出た線は表示しない
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of page.strokes) drawStroke(ctx, s);
  ctx.restore();
}

// ページを指定幅の画像(canvas)にする。サムネイルや書き出しに使う
// widthPx は「縦向きの時の幅」。横向きのページは長い辺が同じくらいになるよう、同じ倍率で描く
export function renderPageCanvas(page, widthPx, backdrop = null) {
  const size = pageSize(page);
  const scale = Math.min(widthPx / PAGE_W, Math.sqrt(16e6 / (size.w * size.h))); // 極端に長いページで巨大な画像にしない
  const c = document.createElement('canvas');
  c.width = Math.round(size.w * scale);
  c.height = Math.round(size.h * scale);
  const ctx = c.getContext('2d');
  ctx.scale(scale, scale);
  drawPage(ctx, page, backdrop);
  return c;
}
