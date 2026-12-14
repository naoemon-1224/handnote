// 手書きエディタ本体: 入力(Pointer Events)・表示位置(スクロール/ズーム)・描画・消しゴム・元に戻す
//
// キャンバスは2枚重ね:
//   base … 背景 + 確定済みストロークのキャッシュ。変更があった時だけ描き直す
//   live … 描画中の線(と消しゴムのカーソル)。毎フレーム差分だけ描く
// どちらも「画面サイズ × devicePixelRatio」の大きさ。ズームしてもキャンバスは大きくならないので
// メモリ使用量は一定(iPad 第9世代の縦向きで 1枚 約14MB)。

import { PAGE_W, PAGE_H, STRIDE, drawStroke, drawPage } from './renderer.js';

const MAX_DPR = 2;              // 高解像度化の上限(3倍以上の端末でもメモリを使いすぎない)
const MARGIN = 16;              // ページの周りの余白(CSS px)
const ERASER_RADIUS = 12;       // 消しゴムの半径(画面上の CSS px)
const HISTORY_LIMIT = 200;      // 元に戻せる回数
const PALM_GUARD_MS = 400;      // ペンを離した直後の指タッチを無視する時間(手のひら対策)
const TWO_FINGER_TAP_MS = 250;  // 2本指タップ(=元に戻す)と判定する最大時間
const BG_COLOR = '#e9e9ee';

export class Editor {
  /**
   * @param wrap      キャンバスを入れる要素
   * @param onChange  ページ内容が変わった時に呼ばれる(自動保存用)
   * @param onHistory 元に戻す/やり直しの可否が変わった時に呼ばれる(ボタン表示用)
   */
  constructor(wrap, { onChange, onHistory }) {
    this.wrap = wrap;
    this.onChange = onChange || (() => {});
    this.onHistory = onHistory || (() => {});

    this.base = document.createElement('canvas');
    this.live = document.createElement('canvas');
    wrap.append(this.base, this.live);
    this.bctx = this.base.getContext('2d', { alpha: false });
    this.lctx = this.live.getContext('2d');

    // ツール設定
    this.tool = 'pen';
    this.color = '#222222';
    this.width = 3;

    // 表示中のページ
    this.page = null;
    this.histories = new Map(); // ページID → { undo: [], redo: [] }

    // 表示位置: 画面座標 = ページ座標 × s + (x, y)
    this.view = { s: 1, x: 0, y: 0 };
    this.renderedView = { s: 1, x: 0, y: 0 }; // base に最後に描いた時の view
    this.lastRenderMs = 0;
    this.needsFit = true;

    // 入力状態
    this.pen = null;               // 描画中/消去中のペン
    this.touches = new Map();      // 指: pointerId → {x, y}
    this.ignored = new Set();      // 無視している指(手のひら等)
    this.gesture = null;           // 指によるスクロール/ズーム中の情報
    this.gestureOrigin = null;     // ジェスチャー開始時の view(ペンが来たら戻す)
    this.lastPenUp = 0;
    this.eraserPos = null;

    this.raf = 0;
    this.needsBase = false;

    this.bindEvents();
    new ResizeObserver(() => this.resize()).observe(wrap);
  }

  // ===== ページ・ツール =====

  setPage(page) {
    this.endPen();
    this.page = page;
    if (!this.histories.has(page.id)) this.histories.set(page.id, { undo: [], redo: [] });
    this.clampView();
    this.render();
    this.emitHistory();
  }

  // ノートを閉じた時など、元に戻す履歴を捨てる
  clearHistories() {
    this.histories.clear();
  }

  setTool(tool) { this.tool = tool; this.eraserPos = null; this.clearLive(); }
  setColor(c) { this.color = c; }
  setWidth(w) { this.width = w; }

  setBackground(bg) {
    this.page.bg = bg;
    this.render();
    this.onChange();
  }

  get history() { return this.histories.get(this.page.id); }

  // ===== サイズ・表示位置 =====

  resize() {
    const w = this.wrap.clientWidth, h = this.wrap.clientHeight;
    if (!w || !h) return; // 非表示中
    this.dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    this.w = w; this.h = h;
    for (const c of [this.base, this.live]) {
      c.width = Math.round(w * this.dpr);
      c.height = Math.round(h * this.dpr);
      c.style.width = w + 'px';
      c.style.height = h + 'px';
    }
    this.rect = this.wrap.getBoundingClientRect();
    if (this.needsFit) { this.fitWidth(); this.needsFit = false; }
    else this.clampView();
    if (this.page) this.render();
  }

  // 表示位置を初期状態(ページ幅に合わせる)に戻す。ノートを開いた時に使う
  resetView() {
    if (this.w) { this.fitWidth(); this.clampView(); }
    else this.needsFit = true;
  }

  // ページ幅を画面幅に合わせる
  fitWidth() {
    const s = (this.w - MARGIN * 2) / PAGE_W;
    this.view = { s, x: (this.w - PAGE_W * s) / 2, y: MARGIN };
  }

  minScale() { return Math.min((this.w - MARGIN * 2) / PAGE_W, (this.h - MARGIN * 2) / PAGE_H); }
  maxScale() { return ((this.w - MARGIN * 2) / PAGE_W) * 5; }

  // ページが画面外に行きすぎないように位置を制限する
  clampView() {
    if (!this.w) return;
    const v = this.view;
    v.s = Math.min(this.maxScale(), Math.max(this.minScale(), v.s));
    const pw = PAGE_W * v.s, ph = PAGE_H * v.s;
    if (pw + MARGIN * 2 <= this.w) v.x = (this.w - pw) / 2;
    else v.x = Math.min(MARGIN, Math.max(this.w - pw - MARGIN, v.x));
    if (ph + MARGIN * 2 <= this.h) v.y = (this.h - ph) / 2;
    else v.y = Math.min(MARGIN, Math.max(this.h - ph - MARGIN, v.y));
  }

  // 画面座標(CSS px)→ ページ座標
  toPage(clientX, clientY) {
    return {
      x: (clientX - this.rect.left - this.view.x) / this.view.s,
      y: (clientY - this.rect.top - this.view.y) / this.view.s,
    };
  }

  // ctx をページ座標で描ける状態にする
  applyView(ctx) {
    const d = this.dpr, v = this.view;
    ctx.setTransform(d * v.s, 0, 0, d * v.s, d * v.x, d * v.y);
  }

  // ===== 描画 =====

  // base キャンバス(背景 + 確定済みストローク)を描き直す
  render() {
    if (!this.page || !this.w) return;
    const t0 = performance.now();
    const ctx = this.bctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = BG_COLOR;
    ctx.fillRect(0, 0, this.base.width, this.base.height);
    this.applyView(ctx);
    drawPage(ctx, this.page);
    // ページの縁取り
    ctx.lineWidth = 1 / this.view.s;
    ctx.strokeStyle = '#c4c4cc';
    ctx.strokeRect(0, 0, PAGE_W, PAGE_H);

    this.base.style.transform = '';
    this.renderedView = { ...this.view };
    this.needsBase = false;
    this.lastRenderMs = performance.now() - t0;
  }

  // 確定したストロークを base に追記(全体を描き直さない)
  appendToBase(stroke) {
    const ctx = this.bctx;
    this.applyView(ctx);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, PAGE_W, PAGE_H);
    ctx.clip();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    drawStroke(ctx, stroke);
    ctx.restore();
  }

  clearLive() {
    this.lctx.setTransform(1, 0, 0, 1, 0, 0);
    this.lctx.clearRect(0, 0, this.live.width, this.live.height);
  }

  // 次のフレームで描画する(同じフレーム内の複数イベントは1回の描画にまとめる)
  schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  }

  frame() {
    this.raf = 0;
    if (this.needsBase) this.render();

    const pen = this.pen;
    if (pen && pen.mode === 'draw') {
      // 描画中の線: 前のフレーム以降に増えた区間だけ描く
      const ctx = this.lctx;
      this.applyView(ctx);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const n = pen.stroke.pts.length / STRIDE;
      if (pen.drawn === 0 && n === 1) drawStroke(ctx, pen.stroke); // 最初の点
      else if (n > pen.drawn) drawStroke(ctx, pen.stroke, Math.max(1, pen.drawn), false);
      pen.drawn = n;
    } else if (this.tool === 'eraser') {
      // 消しゴムのカーソル
      this.clearLive();
      if (this.eraserPos) {
        const ctx = this.lctx;
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.beginPath();
        ctx.arc(this.eraserPos.x, this.eraserPos.y, ERASER_RADIUS, 0, Math.PI * 2);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(40,70,140,.8)';
        ctx.stroke();
      }
    }
  }

  // ジェスチャー中の表示更新。
  // 描き直しが速いページは毎フレーム描き直し、重いページは CSS の transform で
  // 前回の画像を拡大・移動して見せる(指を離した時に描き直す)
  updateGestureView() {
    if (this.lastRenderMs < 12) { this.needsBase = true; this.schedule(); return; }
    const r = this.renderedView, v = this.view;
    const k = v.s / r.s;
    const tx = v.x - r.x * k, ty = v.y - r.y * k;
    this.base.style.transform = `translate(${tx}px, ${ty}px) scale(${k})`;
  }

  // ===== 入力イベント =====

  bindEvents() {
    const el = this.live;
    el.addEventListener('pointerdown', (e) => this.onDown(e));
    el.addEventListener('pointermove', (e) => this.onMove(e));
    el.addEventListener('pointerup', (e) => this.onUp(e));
    el.addEventListener('pointercancel', (e) => this.onUp(e));
    el.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'touch' && !this.pen) { this.eraserPos = null; this.schedule(); }
    });
    // iPad Safari: Apple Pencil の長押しで選択・拡大鏡が出るのを防ぐ
    const stop = (e) => e.preventDefault();
    el.addEventListener('touchstart', stop, { passive: false });
    el.addEventListener('touchmove', stop, { passive: false });
    el.addEventListener('contextmenu', stop);
    // PC での確認用: ホイールでスクロール、Ctrl+ホイールでズーム
    el.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
  }

  onDown(e) {
    if (!this.page || !this.w) return;
    this.rect = this.wrap.getBoundingClientRect(); // 画面回転などで位置が変わっても正しく座標変換する
    if (e.pointerType === 'touch') return this.touchDown(e);
    // ここから先はペン(Apple Pencil)またはマウス
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.pen) return; // 2本目のペンは無視
    e.preventDefault();
    try { this.live.setPointerCapture(e.pointerId); } catch { /* 取得できなくても描画は続ける */ }
    this.cancelGestureForPen();

    const pos = this.toPage(e.clientX, e.clientY);
    if (this.tool === 'eraser') {
      this.pen = { id: e.pointerId, mode: 'erase', removed: [], last: pos };
      this.eraseAt(pos);
      this.trackEraserCursor(e);
    } else {
      this.pen = {
        id: e.pointerId,
        mode: 'draw',
        t0: e.timeStamp,
        drawn: 0,
        stroke: { c: this.color, w: this.width, pts: [] },
      };
      this.addPoint(e);
    }
    this.schedule();
  }

  onMove(e) {
    if (e.pointerType === 'touch') return this.touchMove(e);
    const pen = this.pen;
    if (!pen || pen.id !== e.pointerId) {
      // ペンを浮かせて動かしている時も消しゴムのカーソルを出す(マウス用)
      if (this.tool === 'eraser' && e.pointerType === 'mouse') this.trackEraserCursor(e);
      return;
    }
    // getCoalescedEvents があれば、フレーム間に間引かれた点も拾う(線がなめらかになる)
    let events = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
    if (!events || events.length === 0) events = [e];
    if (pen.mode === 'draw') {
      for (const ev of events) this.addPoint(ev);
    } else {
      for (const ev of events) this.eraseAt(this.toPage(ev.clientX, ev.clientY));
      this.trackEraserCursor(e);
    }
    this.schedule();
  }

  onUp(e) {
    if (e.pointerType === 'touch') return this.touchUp(e);
    if (!this.pen || this.pen.id !== e.pointerId) return;
    this.endPen();
    this.lastPenUp = performance.now();
  }

  // 点を追加する。近すぎる点は捨ててデータ量を抑える
  addPoint(e) {
    const pen = this.pen;
    const pts = pen.stroke.pts;
    const { x, y } = this.toPage(e.clientX, e.clientY);
    // Apple Pencil は筆圧 0〜1。マウス等は押下中 0.5 が返る(筆圧なし扱い)
    const p = e.pointerType === 'pen' ? Math.max(0.05, e.pressure) : 0.5;
    const n = pts.length;
    if (n >= STRIDE) {
      const dx = x - pts[n - 4], dy = y - pts[n - 3];
      const minDist = 0.6 / this.view.s; // 画面上で約0.6px未満の移動は無視
      if (dx * dx + dy * dy < minDist * minDist) {
        pts[n - 2] = Math.max(pts[n - 2], p); // 筆圧だけは反映
        return;
      }
    }
    pts.push(x, y, p, Math.max(0, e.timeStamp - pen.t0));
  }

  // ペンを離した(または中断された)時の処理
  endPen() {
    const pen = this.pen;
    if (!pen) return;
    this.pen = null;
    if (pen.mode === 'draw') {
      if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      const stroke = { c: pen.stroke.c, w: pen.stroke.w, pts: new Float32Array(pen.stroke.pts) };
      if (stroke.pts.length > 0) {
        this.page.strokes.push(stroke);
        if (this.needsBase) this.render(); else this.appendToBase(stroke);
        this.pushHistory({ type: 'add', stroke });
      }
      this.clearLive();
    } else if (pen.mode === 'erase') {
      if (pen.removed.length) this.pushHistory({ type: 'erase', items: pen.removed });
      this.schedule();
    }
  }

  // ===== 消しゴム(ストローク単位) =====

  trackEraserCursor(e) {
    this.eraserPos = { x: e.clientX - this.rect.left, y: e.clientY - this.rect.top };
    this.schedule();
  }

  // 前回位置から今回位置まで、消しゴムの円が通った範囲にかかるストロークを消す
  eraseAt(pos) {
    const pen = this.pen;
    const r = ERASER_RADIUS / this.view.s;
    const last = pen.last;
    const dist = Math.hypot(pos.x - last.x, pos.y - last.y);
    const steps = Math.max(1, Math.ceil(dist / r));
    const strokes = this.page.strokes;
    let hit = false;
    for (let k = 1; k <= steps; k++) {
      const px = last.x + ((pos.x - last.x) * k) / steps;
      const py = last.y + ((pos.y - last.y) * k) / steps;
      for (let i = strokes.length - 1; i >= 0; i--) {
        if (hitStroke(strokes[i], px, py, r)) {
          // 元の位置(index)も記録しておき、元に戻す時に同じ位置へ戻す
          pen.removed.push({ index: i, stroke: strokes[i] });
          strokes.splice(i, 1);
          hit = true;
        }
      }
    }
    pen.last = pos;
    if (hit) { this.needsBase = true; this.onChange(); }
  }

  // ===== 元に戻す / やり直し =====

  pushHistory(action) {
    const h = this.history;
    h.undo.push(action);
    if (h.undo.length > HISTORY_LIMIT) h.undo.shift();
    h.redo.length = 0;
    this.emitHistory();
    this.onChange();
  }

  undo() {
    if (!this.page || this.pen) return;
    const h = this.history;
    const a = h.undo.pop();
    if (!a) return;
    const strokes = this.page.strokes;
    if (a.type === 'add') {
      const i = strokes.lastIndexOf(a.stroke);
      if (i >= 0) strokes.splice(i, 1);
    } else if (a.type === 'erase') {
      // 消した順と逆順に元の位置へ戻すと、消す前と同じ並びになる
      for (let j = a.items.length - 1; j >= 0; j--) strokes.splice(a.items[j].index, 0, a.items[j].stroke);
    }
    h.redo.push(a);
    this.afterHistoryChange();
  }

  redo() {
    if (!this.page || this.pen) return;
    const h = this.history;
    const a = h.redo.pop();
    if (!a) return;
    const strokes = this.page.strokes;
    if (a.type === 'add') {
      strokes.push(a.stroke);
    } else if (a.type === 'erase') {
      for (const item of a.items) {
        const i = strokes.indexOf(item.stroke);
        if (i >= 0) strokes.splice(i, 1);
      }
    }
    h.undo.push(a);
    this.afterHistoryChange();
  }

  afterHistoryChange() {
    this.render();
    this.emitHistory();
    this.onChange();
  }

  emitHistory() {
    const h = this.page && this.history;
    this.onHistory(!!(h && h.undo.length), !!(h && h.redo.length));
  }

  // ===== 指: スクロール(1本)/ ピンチズーム(2本)/ 2本指タップで元に戻す =====

  touchDown(e) {
    // ペンで書いている最中・直後に触れた指は手のひらとみなして無視
    if (this.pen || performance.now() - this.lastPenUp < PALM_GUARD_MS) {
      this.ignored.add(e.pointerId);
      return;
    }
    if (this.touches.size === 0) {
      this.gestureOrigin = { ...this.view };
      this.tapInfo = { start: performance.now(), maxTouches: 0, moved: false };
    }
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.tapInfo.maxTouches = Math.max(this.tapInfo.maxTouches, this.touches.size);
    this.startGesture();
  }

  touchMove(e) {
    if (this.ignored.has(e.pointerId) || !this.touches.has(e.pointerId)) return;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = this.gesture;
    if (!g) return;
    const pts = [...this.touches.values()];
    const v0 = g.view0;
    if (pts.length === 1 || g.pts.length === 1) {
      const dx = pts[0].x - g.pts[0].x, dy = pts[0].y - g.pts[0].y;
      if (Math.abs(dx) + Math.abs(dy) > 6) this.tapInfo.moved = true;
      this.view = { s: v0.s, x: v0.x + dx, y: v0.y + dy };
    } else {
      // 2本指: 2点間の距離の比で拡大率、中点の移動でスクロール
      const c0 = mid(g.pts[0], g.pts[1]), c = mid(pts[0], pts[1]);
      const d0 = dist(g.pts[0], g.pts[1]), d = dist(pts[0], pts[1]);
      if (Math.abs(d - d0) > 10 || dist(c, c0) > 10) this.tapInfo.moved = true;
      const s = Math.min(this.maxScale(), Math.max(this.minScale(), v0.s * (d / Math.max(d0, 1))));
      const k = s / v0.s;
      const ox = c0.x - this.rect.left, oy = c0.y - this.rect.top;
      const nx = c.x - this.rect.left, ny = c.y - this.rect.top;
      this.view = { s, x: nx - (ox - v0.x) * k, y: ny - (oy - v0.y) * k };
    }
    this.clampView();
    this.updateGestureView();
  }

  touchUp(e) {
    if (this.ignored.delete(e.pointerId)) return;
    if (!this.touches.delete(e.pointerId)) return;
    if (this.touches.size > 0) {
      this.startGesture(); // 残った指で続きができるよう基準を取り直す
      return;
    }
    // すべての指が離れた
    this.gesture = null;
    const t = this.tapInfo;
    if (t && t.maxTouches === 2 && !t.moved && performance.now() - t.start < TWO_FINGER_TAP_MS) {
      this.undo();
    }
    this.render();
  }

  // 現在の指の位置と view を基準にしてジェスチャーを(再)開始
  startGesture() {
    const pts = [...this.touches.values()].slice(0, 2).map((p) => ({ ...p }));
    this.gesture = { view0: { ...this.view }, pts };
  }

  // ペンが触れたら、直前に始まった指の操作(=手のひら)を取り消して表示位置を戻す
  cancelGestureForPen() {
    if (this.touches.size === 0) return;
    for (const id of this.touches.keys()) this.ignored.add(id);
    this.touches.clear();
    this.gesture = null;
    if (this.gestureOrigin) this.view = { ...this.gestureOrigin };
    this.render();
  }

  onWheel(e) {
    e.preventDefault();
    if (this.pen) return;
    if (e.ctrlKey) {
      const k = Math.exp(-e.deltaY * 0.01);
      const v = this.view;
      const s = Math.min(this.maxScale(), Math.max(this.minScale(), v.s * k));
      const ox = e.clientX - this.rect.left, oy = e.clientY - this.rect.top;
      this.view = { s, x: ox - (ox - v.x) * (s / v.s), y: oy - (oy - v.y) * (s / v.s) };
    } else {
      this.view = { ...this.view, x: this.view.x - e.deltaX, y: this.view.y - e.deltaY };
    }
    this.clampView();
    this.needsBase = true;
    this.schedule();
  }
}

// ===== 補助関数 =====

function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

// ストロークの外接矩形(当たり判定の高速化用。計算結果はキャッシュ)
const bboxCache = new WeakMap();
function bbox(s) {
  let b = bboxCache.get(s);
  if (!b) {
    const p = s.pts;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += STRIDE) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
    b = { x0, y0, x1, y1 };
    bboxCache.set(s, b);
  }
  return b;
}

// 点(px,py)を中心とする半径 r の円がストロークに触れているか
function hitStroke(s, px, py, r) {
  const rr = r + s.w; // 線の太さぶん少し広めに判定
  const b = bbox(s);
  if (px < b.x0 - rr || px > b.x1 + rr || py < b.y0 - rr || py > b.y1 + rr) return false;
  const p = s.pts;
  const n = p.length / STRIDE;
  if (n === 1) return Math.hypot(px - p[0], py - p[1]) <= rr;
  for (let i = STRIDE; i < p.length; i += STRIDE) {
    if (segDist2(px, py, p[i - STRIDE], p[i - STRIDE + 1], p[i], p[i + 1]) <= rr * rr) return true;
  }
  return false;
}

// 点と線分の距離の2乗
function segDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = ax + t * dx - px, ey = ay + t * dy - py;
  return ex * ex + ey * ey;
}
