// フローティング式の道具パレット(iPad 純正メモのツールバー風)
//
// 1つの要素(#palette)の形を切り替えて、次の状態を表す:
//   バー(横) … 上辺・下辺の中央      class="h"
//   バー(縦) … 左辺・右辺の中央      class="v"
//   ドラッグ中 … 直径約80pxの丸       class="ball"
//   たたんだ丸 … 四隅の直径約52pxの丸 class="mini"
// 移動は transform だけで行う(キャンバスは再描画しない)。
// ※ いまはアニメーションなし。実機で動きを確認してから追加する予定。

const MARGIN = 10;        // 画面の端とのすき間(px)
const DRAG_START = 8;     // これ以上動いたらドラッグ開始(未満はタップ)
const BALL = 80;          // ドラッグ中の丸の直径
const MINI = 52;          // たたんだ丸の直径
const FLING_MS = 200;     // はじいた勢いを、この時間ぶん先の位置として吸着先の判定に入れる
const SAMPLE_MS = 100;    // 勢いの計算に使う直近の時間(離す前に止めていたら勢いは0)
const FLING_MIN = 0.3;    // これより遅い動き(px/ms)は「はじいた」とみなさない

const EDGES = ['top', 'bottom', 'left', 'right'];
const CORNERS = ['tl', 'tr', 'bl', 'br'];
export const DOCKS = [...EDGES, ...CORNERS];

export class FloatingPalette {
  /**
   * @param el        パレットの要素(#palette)
   * @param container 動ける範囲(キャンバスの領域。上のバーやセーフエリアは含まない)
   * @param dock      最初の位置(DOCKS のどれか)
   * @param onDock    吸着先が変わった時に呼ばれる(保存用)
   */
  constructor(el, container, { dock = 'bottom', onDock } = {}) {
    this.el = el;
    this.container = container;
    this.scroller = el.querySelector('.pal');
    this.dock = DOCKS.includes(dock) ? dock : 'bottom';
    this.onDock = onDock || (() => {});
    this.press = null;     // 押している指/ペンの情報
    this.dragging = false;

    el.addEventListener('pointerdown', (e) => this.onDown(e));
    el.addEventListener('pointermove', (e) => this.onMove(e));
    el.addEventListener('pointerup', (e) => this.onUp(e, false));
    el.addEventListener('pointercancel', (e) => this.onUp(e, true));
    // 何かの理由でキャプチャが外れても、途中の状態で止まらないようにする
    el.addEventListener('lostpointercapture', (e) => { if (this.press && this.press.id === e.pointerId) this.onUp(e, true); });
    // 画面の回転・サイズ変更のたびに置き直す(画面外に出ないように)
    const relayout = () => { if (!this.dragging) this.layout(); };
    new ResizeObserver(relayout).observe(container);
    // 回転の通知が遅れる環境もあるので、画面のサイズ変更でも置き直す
    window.addEventListener('resize', relayout);
    window.addEventListener('orientationchange', () => setTimeout(relayout, 300));
  }

  get collapsed() { return CORNERS.includes(this.dock); }

  // ===== 配置 =====

  setDock(dock) {
    this.dock = dock;
    this.layout();
    this.onDock(dock);
  }

  // 今の吸着先に合わせて形と位置を決める
  layout() {
    const W = this.container.clientWidth, H = this.container.clientHeight;
    if (!W || !H) return; // 非表示中
    const el = this.el, d = this.dock;
    const s = el.style;
    let x, y;
    if (CORNERS.includes(d)) {
      this.setShape('mini');
      x = d[1] === 'l' ? MARGIN : W - MINI - MARGIN;
      y = d[0] === 't' ? MARGIN : H - MINI - MARGIN;
    } else {
      const horizontal = d === 'top' || d === 'bottom';
      this.setShape(horizontal ? 'h' : 'v');
      // 画面に収まらない時は、バーの中をスクロールできるようにする
      s.maxWidth = horizontal ? (W - MARGIN * 2) + 'px' : '';
      s.maxHeight = horizontal ? '' : (H - MARGIN * 2) + 'px';
      const bw = el.offsetWidth, bh = el.offsetHeight;
      if (horizontal) {
        x = (W - bw) / 2;
        y = d === 'top' ? MARGIN : H - bh - MARGIN;
      } else {
        x = d === 'left' ? MARGIN : W - bw - MARGIN;
        y = (H - bh) / 2;
      }
      const sc = this.scroller;
      const over = horizontal ? sc.scrollWidth > sc.clientWidth + 1 : sc.scrollHeight > sc.clientHeight + 1;
      sc.classList.toggle('scrolls', over); // はみ出す時だけ、指でのスクロールを許す
    }
    this.moveTo(x, y);
  }

  setShape(shape) {
    const cl = this.el.classList;
    for (const c of ['h', 'v', 'ball', 'mini']) cl.toggle(c, c === shape);
    if (shape === 'ball' || shape === 'mini') { this.el.style.maxWidth = ''; this.el.style.maxHeight = ''; }
  }

  moveTo(x, y) {
    this.x = x; this.y = y;
    this.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  // 丸に出す選択中のツール(ペンは今の色で表示)
  setTool(tool, color) {
    this.el.classList.toggle('eraser', tool === 'eraser');
    this.el.querySelector('.pal-ball').style.color = tool === 'eraser' ? '#333' : color;
  }

  // 上のバーのボタン用: たたむ / 広げる
  collapse() {
    if (this.collapsed) return;
    this.setDock({ top: 'tr', bottom: 'br', left: 'bl', right: 'br' }[this.dock]);
  }
  expand() {
    if (!this.collapsed) return;
    this.setDock(this.dock[0] === 't' ? 'top' : 'bottom'); // 近い方の上辺/下辺でバーに広げる
  }

  // ===== ドラッグ =====

  onDown(e) {
    if (this.press) return; // 2本目の指/ペンは無視
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button')) return; // ボタンのタップでは移動を始めない
    // スクロールできるバーの中(ボタン以外)は、ブラウザのスクロールに任せる
    if (this.scroller.classList.contains('scrolls') && this.scroller.contains(e.target)) return;
    e.preventDefault();
    try { this.el.setPointerCapture(e.pointerId); } catch { /* 合成イベント等 */ }
    this.rect = this.container.getBoundingClientRect();
    this.press = { id: e.pointerId, sx: e.clientX, sy: e.clientY, samples: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }] };
  }

  onMove(e) {
    const p = this.press;
    if (!p || p.id !== e.pointerId) return;
    e.preventDefault();
    p.samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    while (p.samples.length > 2 && e.timeStamp - p.samples[0].t > SAMPLE_MS) p.samples.shift();
    if (!this.dragging) {
      if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_START) return;
      this.dragging = true;
      this.setShape('ball'); // バーが丸に縮む
    }
    // 丸の中心を指/ペンの位置に合わせる(画面外には出さない)
    const W = this.rect.width, H = this.rect.height;
    const cx = clamp(e.clientX - this.rect.left, BALL / 2, W - BALL / 2);
    const cy = clamp(e.clientY - this.rect.top, BALL / 2, H - BALL / 2);
    this.moveTo(cx - BALL / 2, cy - BALL / 2);
  }

  onUp(e, cancelled) {
    const p = this.press;
    if (!p || p.id !== e.pointerId) return;
    this.press = null;
    try { this.el.releasePointerCapture(e.pointerId); } catch { /* すでに外れている */ }
    if (!this.dragging) {
      // タップ: たたんだ丸なら広げる
      if (!cancelled && this.collapsed) this.expand();
      return;
    }
    this.dragging = false;
    // 離した位置(丸の中心)+ はじいた勢い → 最も近い吸着先
    let cx = this.x + BALL / 2, cy = this.y + BALL / 2;
    if (!cancelled) {
      const v = velocity(p.samples, e.timeStamp);
      cx += v.x * FLING_MS;
      cy += v.y * FLING_MS;
    }
    this.setDock(nearestDock(cx, cy, this.rect.width, this.rect.height));
  }
}

// ===== 補助関数 =====

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// 離す直前(SAMPLE_MS 以内)の動きから速さ(px/ms)。止めてから離した時・遅い時は 0
function velocity(samples, now) {
  const recent = samples.filter((s) => now - s.t <= SAMPLE_MS);
  if (recent.length < 2) return { x: 0, y: 0 };
  const a = recent[0], b = recent[recent.length - 1];
  const dt = b.t - a.t;
  if (dt <= 0) return { x: 0, y: 0 };
  const v = { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
  return Math.hypot(v.x, v.y) < FLING_MIN ? { x: 0, y: 0 } : v;
}

// 範囲 W×H の中の点(x, y)に最も近い吸着先(4辺の中央と四隅の8か所)
export function nearestDock(x, y, W, H) {
  x = clamp(x, 0, W); y = clamp(y, 0, H);
  const points = {
    top: [W / 2, 0], bottom: [W / 2, H], left: [0, H / 2], right: [W, H / 2],
    tl: [0, 0], tr: [W, 0], bl: [0, H], br: [W, H],
  };
  let best = 'bottom', bestD = Infinity;
  for (const [k, [px, py]] of Object.entries(points)) {
    const d = (px - x) ** 2 + (py - y) ** 2;
    if (d < bestD) { bestD = d; best = k; }
  }
  return best;
}
