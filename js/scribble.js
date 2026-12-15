// 「こすって消す(スクリブル消去)」の判定。
// ペンで書き終えた線が「こすり」の形をしていて、その下にある線を覆っていれば、
// 覆われた線とこすった線の両方を消す(消すのは editor.js が行う)。
//
// 座標はすべてページ座標(ページ幅 = 1000)なので、表示の拡大率に関係なく同じ結果になる。

import { STRIDE } from './renderer.js';

// ===== しきい値(ここだけで調整する) =====
export const SCRIBBLE = {
  MIN_POINTS: 8,          // これより点が少ない線は判定しない(点・短い線)
  MIN_REVERSALS: 4,       // 主な移動方向に沿った往復の折り返しが、この回数以上
  MIN_SWING: 15,          // 折り返しとみなす最小の戻り幅(ページ座標。約3mm)。これ未満の手ブレは無視
  MIN_LENGTH_RATIO: 2.5,  // 線の全長 ÷ 外接矩形の対角線 が、この値以上
  COVER_RADIUS: 4,        // こすった線からこの距離(+ 線の太さの半分)以内の点を「こすった範囲内」とみなす(約0.8mm)
                          // 広げすぎると、隣に接して書いた文字まで消えやすくなる
  MIN_COVERED: 0.5,       // 点のこの割合以上が範囲内に入っている線だけを消す
};

/**
 * 書き終えた線がこすりなら、消す線の配列を返す。こすりでない・消す線が無ければ null。
 * @param stroke   書き終えた線 { c, w, pts }
 * @param strokes  ページ上の既存の線(stroke 自身は含まない)
 */
export function detectScribble(stroke, strokes) {
  if (!isScribbleShape(stroke.pts)) return null;
  const targets = findTargets(stroke, strokes);
  return targets.length ? targets : null;
}

/** こすりの形か(往復の回数と、線の全長 ÷ 外接矩形の対角線)。テスト用に詳細も返せる */
export function scribbleShape(pts) {
  const n = pts.length / STRIDE;
  if (n < SCRIBBLE.MIN_POINTS) return { ok: false, reversals: 0, ratio: 0 };

  let len = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < pts.length; i += STRIDE) {
    const x = pts[i], y = pts[i + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (i > 0) len += Math.hypot(x - pts[i - STRIDE], y - pts[i - STRIDE + 1]);
  }
  const diag = Math.hypot(x1 - x0, y1 - y0);
  const ratio = diag > 0 ? len / diag : 0;
  const reversals = countReversals(pts);
  return {
    ok: reversals >= SCRIBBLE.MIN_REVERSALS && ratio >= SCRIBBLE.MIN_LENGTH_RATIO,
    reversals,
    ratio,
  };
}

export function isScribbleShape(pts) {
  return scribbleShape(pts).ok;
}

/**
 * 主な移動方向に沿った往復の折り返し回数。
 * 主な移動方向 = ペンが動いた向きの平均(向きの正負は区別しない)。
 *   例: 上下にこすりながら横へ進む線 → 主な移動方向は上下
 * その向きに投影した1次元の動きで、反対向きに MIN_SWING 以上戻ったら1回と数える。
 */
export function countReversals(pts) {
  // 各区間の移動ベクトルから「向きのテンソル」を作り、最も強い向きを求める
  // (長さで重み付け。逆向きの移動も同じ向きとして足し合わさる)
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = STRIDE; i < pts.length; i += STRIDE) {
    const dx = pts[i] - pts[i - STRIDE], dy = pts[i + 1] - pts[i - STRIDE + 1];
    const len = Math.hypot(dx, dy);
    if (len === 0) continue;
    sxx += (dx * dx) / len; syy += (dy * dy) / len; sxy += (dx * dy) / len;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ax = Math.cos(angle), ay = Math.sin(angle);

  // 投影した値の増減を、MIN_SWING の遊びを持たせて追う(手ブレでは折り返しにならない)
  const swing = SCRIBBLE.MIN_SWING;
  let dir = 0;        // +1 / -1 / 0(まだ動き出していない)
  let start = pts[0] * ax + pts[1] * ay;
  let ext = start;    // 今の向きで一番進んだ位置
  let count = 0;
  for (let i = STRIDE; i < pts.length; i += STRIDE) {
    const v = pts[i] * ax + pts[i + 1] * ay;
    if (dir === 0) {
      if (v - start >= swing) { dir = 1; ext = v; }
      else if (start - v >= swing) { dir = -1; ext = v; }
    } else if (dir === 1) {
      if (v > ext) ext = v;
      else if (ext - v >= swing) { count++; dir = -1; ext = v; }
    } else {
      if (v < ext) ext = v;
      else if (v - ext >= swing) { count++; dir = 1; ext = v; }
    }
  }
  return count;
}

/** こすった範囲に、点の MIN_COVERED 以上が入っている線を返す */
export function findTargets(scribble, strokes) {
  const sp = scribble.pts;
  const reach = SCRIBBLE.COVER_RADIUS + scribble.w * 0.5;
  const reach2 = reach * reach;
  // こすった線の外接矩形(範囲外の線を素早く除外するため)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < sp.length; i += STRIDE) {
    if (sp[i] < x0) x0 = sp[i]; if (sp[i] > x1) x1 = sp[i];
    if (sp[i + 1] < y0) y0 = sp[i + 1]; if (sp[i + 1] > y1) y1 = sp[i + 1];
  }
  x0 -= reach; y0 -= reach; x1 += reach; y1 += reach;

  const covered = (x, y) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    for (let i = STRIDE; i < sp.length; i += STRIDE) {
      if (segDist2(x, y, sp[i - STRIDE], sp[i - STRIDE + 1], sp[i], sp[i + 1]) <= reach2) return true;
    }
    return false;
  };

  const out = [];
  for (const s of strokes) {
    const p = s.pts;
    const n = p.length / STRIDE;
    if (!n) continue;
    const need = Math.ceil(n * SCRIBBLE.MIN_COVERED);
    let hit = 0, miss = 0;
    for (let i = 0; i < p.length; i += STRIDE) {
      if (covered(p[i], p[i + 1])) { if (++hit >= need) break; }
      else if (++miss > n - need) break; // もう半分に届かないので打ち切り
    }
    if (hit >= need) out.push(s);
  }
  return out;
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
