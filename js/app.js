// 画面の切り替え・ノート一覧・ツールバー・自動保存
import * as db from './db.js';
import { Editor } from './editor.js';
import { renderPageCanvas, pageSize, STRIDE } from './renderer.js';
import { makePdf } from './pdf.js';
import { loadPages, noteToBackup, allNotesBackup, importBackup, makeThumb, THUMB_WIDTH } from './backup.js';
import * as sync from './sync.js';
import { FloatingPalette } from './palette.js';
import { GOOGLE_CLIENT_ID } from './config.js';
import * as auth from './google-auth.js';
import * as drive from './drive-sync.js';
import * as auto from './drive-auto.js';
import { errorText } from './errors.js';
import { annotatePdf, extractPdfPage } from './pdf-annotate.js';
import { PdfSource, PdfBackdrop, inspectPdf, cacheLib } from './pdf-view.js';

// ペンの色と太さ(太さはページ座標の単位。ページ幅=1000)
const COLORS = [
  { value: '#222222', label: '黒' },
  { value: '#8c8c94', label: 'グレー' },
  { value: '#1e56c8', label: '青' },
  { value: '#1a9bd7', label: '水色' },
  { value: '#1f8a4c', label: '緑' },
  { value: '#d0302a', label: '赤' },
  { value: '#ee7a10', label: 'オレンジ' },
  { value: '#7b3fb5', label: '紫' },
];
const WIDTHS = [
  { value: 2, label: '細', dot: 4 },
  { value: 3.5, label: '中', dot: 7 },
  { value: 6, label: '太', dot: 11 },
];
// 消しゴムの大きさ(画面上の半径 CSS px)
const ERASER_SIZES = [
  { value: 6, label: '小', dot: 8 },
  { value: 14, label: '中', dot: 14 },
  { value: 28, label: '大', dot: 22 },
];
const SAVE_DELAY_MS = 800;   // 最後の変更からこの時間後に自動保存
const PDF_WARN_BYTES = 100 * 1024 * 1024; // これより大きい PDF は取り込む前に確認する
const PNG_WIDTH = 2000;      // PNG 書き出しの幅(px)。A4 で約240dpi
const DEFAULT_SETTINGS = {
  tool: 'pen',
  color: COLORS[0].value,
  width: WIDTHS[1].value,
  eraserMode: 'stroke',
  eraserSize: ERASER_SIZES[1].value,
  dock: 'bottom',   // 道具パレットの位置(上下左右の辺 / 四隅 = たたんだ状態)
  scribble: true,   // こすって消す
  newOrient: 'portrait', // 新しいノートの最初のページの向き
  newBg: 'blank',        // 新しいノートの最初のページの背景
  listFolder: 'all',     // 一覧で選んでいるフォルダ('all' = すべて / 'none' = 未分類 / フォルダID)
  listSort: 'updated-desc', // 一覧の並び順(項目-向き)
  listCols: 4,           // 一覧で1行に並べる数(2〜6)
  folderPane: true,      // フォルダの列を出す
  listTools: false,      // 検索・絞り込みのバーを開いておく
  driveAuto: true,  // Drive への自動保存(ログインしている時だけ働く)
};
const LS_SETTINGS = 'handnote.settings';
const LS_LAST = 'handnote.last';

const $ = (id) => document.getElementById(id);

// ===== 状態 =====
let note = null;        // 開いているノート
let page = null;        // 表示中のページ
let pageIndex = 0;
let pdf = null;         // 開いているノートの PDF(PdfSource)。PDF のノート以外では null
let dirty = false;      // 未保存の変更があるか
let changedSinceOpen = false; // ノートを開いてから変更があったか(サムネイル更新の判定)
let saveTimer = 0;
let thumbUrls = [];     // 一覧で使っている画像URL(後で解放する)
let settings = loadSettings();

const editor = new Editor($('canvas-wrap'), {
  onChange: markDirty,
  onHistory: (canUndo, canRedo) => {
    $('btn-undo').disabled = !canUndo;
    $('btn-redo').disabled = !canRedo;
  },
  onSwipe: (dir) => turnPage(dir),
  onSwipeHint: showSwipeHint,
  onScribble: (n) => toast(`こすって ${n} 本の線を消しました(元に戻すで復元)`, 2200),
});

// 道具パレット(フローティング)。位置とたたんだ状態は設定に保存し、次回復元する
const palette = new FloatingPalette($('palette'), $('canvas-wrap'), {
  dock: settings.dock,
  onDock: (dock) => {
    settings.dock = dock;
    $('btn-tools').classList.toggle('active', !palette.collapsed);
    saveSettings();
  },
});

// ===== 設定(ツール・色・太さ・消しゴム・パレット表示)の保存 =====
function loadSettings() {
  let s;
  try {
    s = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(LS_SETTINGS)) };
  } catch {
    s = { ...DEFAULT_SETTINGS };
  }
  // 以前の「パレットを隠す」設定は、右下にたたんだ状態として引き継ぐ
  if (s.palette === false && !localStorage.getItem(LS_SETTINGS).includes('"dock"')) s.dock = 'br';
  delete s.palette;
  return s;
}
function saveSettings() {
  localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
}

// ===== 自動保存 =====
function markDirty() {
  dirty = true;
  changedSinceOpen = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, SAVE_DELAY_MS);
}

// 未保存の変更をすぐ保存する
async function flush() {
  clearTimeout(saveTimer);
  if (!dirty || !note || !page) return;
  dirty = false;
  note.updated = Date.now();
  page.updated = note.updated; // 変わったページだけを Drive へ送るための印
  try {
    await db.save({ note, pages: [page] });
    auto.noteChanged();
  } catch (err) {
    dirty = true;
    console.error(err);
    alert('保存に失敗しました: ' + errorText(err));
  }
}

// アプリが裏に回る/閉じられる時は即保存(iPad ではそのまま終了されることがある)
document.addEventListener('visibilitychange', () => { if (document.hidden) flush().then(auto.saveSoon); });
window.addEventListener('pagehide', flush);

// ===== ノート一覧画面 =====

// サムネイルは、画面に入った(近づいた)ものから読み込む
const thumbJobs = new WeakMap(); // サムネイルの要素 → ノート
const thumbSeen = new Set();     // 一度出したもの。一覧を作り直すたびにフェードして、ちらつくのを防ぐ
const thumbObserver = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbObserver.unobserve(target);
    showThumb(target, thumbJobs.get(target));
  }
}, { root: $('note-grid'), rootMargin: '200px 0px' });

const thumbKey = (n) => `${n.id}:${n.updated}`;

function lazyThumb(el, n) {
  if (!thumbSeen.has(thumbKey(n))) el.classList.add('loading');
  thumbJobs.set(el, n);
  thumbObserver.observe(el);
}

async function showThumb(el, n) {
  const url = URL.createObjectURL(n.thumb);
  thumbUrls.push(url);
  el.style.backgroundImage = `url("${url}")`;
  if (!el.classList.contains('loading')) return;
  const img = new Image();
  img.src = url;
  await img.decode().catch(() => {}); // 読めなくても、隠したままにはしない
  if (!el.isConnected) return;        // 待っている間に一覧が作り直された
  thumbSeen.add(thumbKey(n));
  el.classList.remove('loading');
}

// ===== 小さなメニュー(ボタンの下に出す。新規ノート・同期・カードの「…」で共通) =====
// items: [{ label, sub(小さい説明), id, cls, disabled, run }]。
// run はタップの処理の中でそのまま呼ぶ(ファイル選択やログイン画面は、タップの瞬間にしか開けないため)
const popMenu = $('pop-menu');
const popBackdrop = $('pop-backdrop');
let popAnchor = null;

function openMenu(anchor, items) {
  closeMenu();
  popMenu.replaceChildren(...items.filter(Boolean).map((it) => {
    const b = document.createElement('button');
    b.setAttribute('role', 'menuitem');
    if (it.id) b.id = it.id;
    if (it.cls) b.className = it.cls;
    b.disabled = !!it.disabled;
    const label = document.createElement('span');
    label.textContent = it.label;
    b.append(label);
    if (it.sub) {
      const sub = document.createElement('small');
      sub.textContent = it.sub;
      b.append(sub);
    }
    b.addEventListener('click', () => { closeMenu(); it.run(); });
    return b;
  }));
  popAnchor = anchor;
  anchor.classList.add('open');
  popBackdrop.hidden = popMenu.hidden = false;
  // ボタンの下に、右端をそろえて出す。下に入りきらなければ上に出す
  const r = anchor.getBoundingClientRect();
  const w = popMenu.offsetWidth;
  const h = popMenu.offsetHeight;
  const left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8));
  let top = r.bottom + 6;
  if (top + h > innerHeight - 8) top = Math.max(8, r.top - h - 6);
  popMenu.style.left = left + 'px';
  popMenu.style.top = top + 'px';
}

function closeMenu() {
  if (!popAnchor) return;
  popAnchor.classList.remove('open');
  popAnchor = null;
  popBackdrop.hidden = popMenu.hidden = true;
}
// 外をタップしたら閉じるだけにする(下にあるノートが開いたりしないよう、幕で受け止める)
popBackdrop.addEventListener('click', closeMenu);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('resize', closeMenu);
document.addEventListener('visibilitychange', closeMenu);

// 一覧の状態。検索と日付の絞り込みは端末に保存しない(アプリを開き直すと解除)
const filter = { text: '', field: 'updated', from: '', to: '' };
let listNotes = [];          // 端末のノート
let listFolders = [];        // 削除していないフォルダ(作った順)
const cards = new Map();     // ノートID → カードの要素

const FIXED = { all: 'すべて', none: '未分類' };
// ノートが入っているフォルダ。フォルダが無い・消えたフォルダなら 'none'(未分類)
const folderKeyOf = (n) => (n.folderId && listFolders.some((f) => f.id === n.folderId) ? n.folderId : 'none');
const folderName = (key) => FIXED[key] || (listFolders.find((f) => f.id === key) || {}).name || FIXED.none;
// 新しく作る・取り込むノートは、今見ているフォルダに入れる
const folderForNew = () => (listFolders.some((f) => f.id === settings.listFolder) ? settings.listFolder : null);

async function showList() {
  $('editor-screen').hidden = true;
  $('list-screen').hidden = false;
  localStorage.removeItem(LS_LAST);

  const [notes, folders] = await Promise.all([db.listNotes(), db.listFolders()]);
  listNotes = notes;
  listFolders = folders.filter((f) => !f.deleted).sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
  if (!FIXED[settings.listFolder] && !listFolders.some((f) => f.id === settings.listFolder)) settings.listFolder = 'all';
  thumbObserver.disconnect();
  thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  thumbUrls = [];
  if (popAnchor && popAnchor.closest('.note-card')) closeMenu(); // 作り直すカードのメニューは閉じる
  cards.clear();
  for (const n of notes) cards.set(n.id, makeCard(n));
  renderFolders();
  renderNotes();
}

function makeCard(n) {
  const card = document.createElement('div');
  card.className = 'note-card';
  card.dataset.id = n.id;

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (n.thumb) lazyThumb(thumb, n);
  thumb.addEventListener('click', () => openNote(n.id));

  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = n.title;
  const info = document.createElement('div');
  info.className = 'info';
  info.textContent = `${n.type === 'pdf' ? 'PDF ・ ' : ''}${n.pages.length}ページ ・ ${formatDate(n.updated)}`;
  meta.append(name, info);
  meta.addEventListener('click', () => openNote(n.id));

  // 右上の「…」: 名前変更・移動・削除のメニュー
  const more = document.createElement('button');
  more.className = 'card-more';
  more.textContent = '…';
  more.title = '名前変更・移動・削除';
  more.addEventListener('click', () => openMenu(more, [
    { label: '名前を変更', cls: 'rename-note', run: () => renameNote(n) },
    { label: '移動', cls: 'move-note', run: () => openMove(n) },
    { label: '削除', cls: 'del-note danger', run: () => askDelete(n) },
  ]));

  card.append(thumb, meta, more);
  return card;
}

async function renameNote(n) {
  const t = prompt('ノートの名前', n.title);
  if (t && t.trim()) { n.title = t.trim(); n.updated = Date.now(); await db.save({ note: n }); auto.noteChanged(); showList(); }
}

// 左のフォルダの列
function renderFolders() {
  const count = { all: listNotes.length, none: 0 };
  for (const n of listNotes) { const k = folderKeyOf(n); count[k] = (count[k] || 0) + 1; }
  const item = (key, name, folder = null) => {
    const el = document.createElement('div');
    el.className = 'folder-item' + (folder ? '' : ' fixed') + (settings.listFolder === key ? ' active' : '');
    el.dataset.folder = key;
    el.setAttribute('role', 'button');
    const label = document.createElement('span');
    label.className = 'fname';
    label.textContent = name;
    const num = document.createElement('span');
    num.className = 'count';
    num.textContent = count[key] || 0;
    el.append(label, num);
    if (folder) {
      const more = document.createElement('button');
      more.className = 'more';
      more.textContent = '…';
      more.title = 'フォルダの名前変更・削除';
      more.addEventListener('click', (e) => { e.stopPropagation(); openFolderMenu(folder); });
      el.append(more);
    }
    el.addEventListener('click', () => selectFolder(key));
    return el;
  };
  const sep = document.createElement('div');
  sep.className = 'folder-sep';
  $('folder-list').replaceChildren(item('all', FIXED.all), item('none', FIXED.none), sep,
    ...listFolders.map((f) => item(f.id, f.name, f)));
  $('folder-pane').hidden = !settings.folderPane;
  $('btn-folders').classList.toggle('active', settings.folderPane);
}

function selectFolder(key) {
  settings.listFolder = key;
  saveSettings();
  renderFolders();
  renderNotes();
  $('note-grid').scrollTop = 0;
}

// 検索用に、全角・半角、大文字・小文字、カタカナ・ひらがなの違いをそろえる
const normalize = (s) => s.normalize('NFKC').toLowerCase().replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

// 選んでいるフォルダ・検索・日付・並び順で、カードを並べ直す
function renderNotes() {
  const key = settings.listFolder;
  const words = normalize(filter.text).split(/\s+/).filter(Boolean);
  const day = (v, next) => { const [y, m, d] = v.split('-').map(Number); return new Date(y, m - 1, d + (next ? 1 : 0)).getTime(); };
  let from = filter.from ? day(filter.from) : -Infinity;
  let to = filter.to ? day(filter.to, true) : Infinity; // その日の終わりまで
  if (from >= to) [from, to] = [day(filter.to), day(filter.from, true)]; // 逆に入れた時は入れ替える
  const shown = listNotes.filter((n) => {
    if (key !== 'all' && folderKeyOf(n) !== key) return false;
    const t = n[filter.field] || 0;
    if (t < from || t >= to) return false;
    const title = normalize(n.title || '');
    return words.every((w) => title.includes(w));
  });
  const [field, dir] = settings.listSort.split('-');
  const sign = dir === 'asc' ? 1 : -1;
  const byTitle = new Intl.Collator('ja', { numeric: true }).compare;
  shown.sort((a, b) => sign * (field === 'title' ? byTitle(a.title || '', b.title || '') : (a[field] || 0) - (b[field] || 0))
    || (b.updated || 0) - (a.updated || 0));

  const grid = $('note-grid');
  grid.style.setProperty('--cols', settings.listCols);
  grid.classList.toggle('dense', settings.listCols >= 5);
  grid.replaceChildren(...shown.map((n) => cards.get(n.id)));
  const filtered = !!(words.length || filter.from || filter.to);
  const empty = $('empty-msg');
  empty.hidden = shown.length > 0;
  empty.textContent = !listNotes.length ? 'ノートがありません。「＋ 新規ノート」で作成してください。'
    : filtered ? (settings.listTools ? '条件に合うノートがありません。' : '条件に合うノートがありません。右上の虫めがねから、検索・絞り込みの条件を変えられます。')
      : 'このフォルダにはノートがありません。ノートを長押しして、ここへドラッグすると移せます。';
  $('btn-clear-filter').hidden = !filtered;
  // バーを閉じていても、条件が効いていることが分かるよう、虫めがねに印を付ける
  $('btn-search').querySelector('.mark').hidden = !filtered;
  $('btn-search').title = filtered ? '検索・絞り込み・並び替え(条件が効いています)' : '検索・絞り込み・並び替え';
}

// 検索・絞り込みのバーの開け閉め
function renderTools() {
  $('list-tools').hidden = !settings.listTools;
  $('btn-search').classList.toggle('active', settings.listTools);
}
renderTools();
$('btn-search').addEventListener('click', () => {
  settings.listTools = !settings.listTools;
  saveSettings();
  renderTools();
  renderNotes();
});

// 検索・絞り込み・並び替え・列数
$('sort').value = settings.listSort;
$('cols').value = String(settings.listCols);
$('search').addEventListener('input', () => { filter.text = $('search').value; renderNotes(); });
$('search').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('search').blur(); });
$('date-field').addEventListener('change', () => { filter.field = $('date-field').value; renderNotes(); });
for (const id of ['date-from', 'date-to']) {
  const onDate = () => { filter.from = $('date-from').value; filter.to = $('date-to').value; renderNotes(); };
  $(id).addEventListener('input', onDate);
  $(id).addEventListener('change', onDate);
}
$('btn-clear-filter').addEventListener('click', () => {
  filter.text = filter.from = filter.to = '';
  $('search').value = $('date-from').value = $('date-to').value = '';
  renderNotes();
});
$('sort').addEventListener('change', () => { settings.listSort = $('sort').value; saveSettings(); renderNotes(); });
$('cols').addEventListener('change', () => {
  settings.listCols = Math.min(6, Math.max(2, Number($('cols').value) || 4));
  saveSettings();
  renderNotes();
});
$('btn-folders').addEventListener('click', () => {
  settings.folderPane = !settings.folderPane;
  saveSettings();
  renderFolders();
});

// ===== フォルダの作成・名前変更・削除 =====
const FOLDER_NAME_MAX = 40;
const folderDialog = $('folder-dialog');
let menuFolder = null;

function askFolderName(message, current = '') {
  const t = prompt(message, current);
  return t && t.trim() ? t.trim().slice(0, FOLDER_NAME_MAX) : null;
}

$('btn-new-folder').addEventListener('click', async () => {
  const name = askFolderName('新しいフォルダの名前');
  if (!name) return;
  const now = Date.now();
  await db.putFolders([{ id: db.uid(), name, created: now, updated: now }]);
  auto.noteChanged();
  await showList();
  $('folder-list').lastElementChild.scrollIntoView({ block: 'nearest' });
});

function openFolderMenu(f) {
  menuFolder = f;
  $('folder-dialog-title').textContent = `「${f.name}」`;
  folderDialog.showModal();
}
$('folder-close').addEventListener('click', () => folderDialog.close());

$('folder-rename').addEventListener('click', async () => {
  const f = menuFolder;
  const name = askFolderName('フォルダの名前', f.name);
  if (!name || name === f.name) return;
  folderDialog.close();
  await db.putFolders([{ ...f, name, updated: Date.now() }]);
  auto.noteChanged();
  await showList();
});

$('folder-delete').addEventListener('click', async () => {
  const f = menuFolder;
  const n = listNotes.filter((x) => folderKeyOf(x) === f.id).length;
  if (!confirm(`フォルダ「${f.name}」を削除しますか?` + (n ? `\n中のノート(${n}冊)は「未分類」に戻ります。ノートは消えません。` : ''))) return;
  folderDialog.close();
  await db.deleteFolder(f.id);
  if (settings.listFolder === f.id) { settings.listFolder = 'none'; saveSettings(); }
  auto.noteChanged();
  await showList();
  toast(`フォルダ「${f.name}」を削除しました`);
});

// ===== ノートを別のフォルダへ移す =====
const moveDialog = $('move-dialog');

function openMove(n) {
  const here = folderKeyOf(n);
  $('move-title').textContent = `「${n.title}」の移動先`;
  const list = [['none', FIXED.none], ...listFolders.map((f) => [f.id, f.name])].map(([key, name]) => {
    const b = document.createElement('button');
    b.textContent = key === here ? `${name}(今ここ)` : name;
    b.disabled = key === here;
    b.addEventListener('click', () => { moveDialog.close(); moveNotesTo(n.id, key); });
    return b;
  });
  if (!listFolders.length) {
    const p = document.createElement('p');
    p.className = 'menu-note';
    p.textContent = 'フォルダがありません。左の「＋ フォルダ」で作れます。';
    list.push(p);
  }
  $('move-list').replaceChildren(...list);
  moveDialog.showModal();
}
$('move-close').addEventListener('click', () => moveDialog.close());

async function moveNotesTo(id, key) {
  const moved = await db.moveNotes([id], key === 'none' ? null : key);
  if (!moved.length) return;
  // カードの操作が古い内容を使わないよう、一覧のノートも書き換える
  for (const m of moved) Object.assign(listNotes.find((x) => x.id === m.id) || {}, m);
  renderFolders();
  renderNotes();
  auto.noteChanged();
  toast(`「${moved[0].title}」を「${folderName(key)}」へ移しました`);
}

// ===== ノートのドラッグ(長押しで掴んで、左のフォルダへ落とす) =====
// 指でも Apple Pencil でも、マウスでも動くよう Pointer Events で作る。
// 長押しが決まる前に動かしたら、普通のスクロールとして扱う。
const LONG_PRESS_MS = 400;
const PRESS_SLOP = 8;          // 長押しの間に、これ以上動いたらやめる(CSS px)
const GHOST_WIDTH = 110;       // 掴んだカードの影の、最大の幅
const GHOST_GAP = 18;          // 影は指の右上に出す(落とす先のフォルダ名を隠さないように)
let press = null;              // 長押しを待っている { id, card, x, y, pointerId, timer }
let drag = null;               // 掴んでいる { id, card, ghost, pointerId, dx, dy, target, paneWasHidden }
let swallowUntil = 0;          // 掴んで離した直後のタップ(ノートが開く)を無視する

$('note-grid').addEventListener('pointerdown', (e) => {
  if (press || drag || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const card = e.target.closest('.note-card');
  if (!card || e.target.closest('button')) return;
  press = { id: card.dataset.id, card, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  press.timer = setTimeout(startDrag, LONG_PRESS_MS);
});

function cancelPress() {
  if (!press) return;
  clearTimeout(press.timer);
  press = null;
}

function startDrag() {
  const { id, card, x, y, pointerId } = press;
  press = null;
  if (!card.isConnected) return;
  const r = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.querySelectorAll('.loading').forEach((el) => el.classList.remove('loading'));
  ghost.style.width = r.width + 'px';
  const scale = Math.min(1, GHOST_WIDTH / r.width);
  const dx = -GHOST_GAP;
  const dy = r.height * scale + GHOST_GAP; // 指の右上(下は手で隠れるので)
  document.body.append(ghost);
  card.classList.add('dragging');
  drag = { id, card, ghost, pointerId, dx, dy, scale, target: null, paneWasHidden: !settings.folderPane };
  if (drag.paneWasHidden) $('folder-pane').hidden = false; // 落とす先が見えるよう、掴んでいる間だけ出す
  moveDrag(x, y);
}

function moveDrag(x, y) {
  const { ghost, dx, dy, scale } = drag;
  ghost.style.transform = `translate(${x - dx}px, ${y - dy}px) scale(${scale})`;
  // 落とす先: 「すべて」と、今入っているフォルダは選べない
  const n = listNotes.find((m) => m.id === drag.id);
  const el = document.elementFromPoint(x, y);
  const item = el && el.closest('.folder-item');
  const key = item && item.dataset.folder;
  const target = key && key !== 'all' && n && key !== folderKeyOf(n) ? key : null;
  if (target !== drag.target) {
    document.querySelectorAll('.folder-item.drop').forEach((x) => x.classList.remove('drop'));
    if (target) item.classList.add('drop');
    drag.target = target;
  }
  // フォルダが多くて隠れている時は、列の上端・下端に近づけるとスクロールする
  const list = $('folder-list');
  const lr = list.getBoundingClientRect();
  if (x >= lr.left && x <= lr.right) {
    if (y < lr.top + 40) list.scrollTop -= 10;
    else if (y > lr.bottom - 40) list.scrollTop += 10;
  }
}

function endDrag(drop) {
  const { id, card, ghost, target, paneWasHidden } = drag;
  drag = null;
  ghost.remove();
  card.classList.remove('dragging');
  document.querySelectorAll('.folder-item.drop').forEach((x) => x.classList.remove('drop'));
  if (paneWasHidden) $('folder-pane').hidden = !settings.folderPane;
  swallowUntil = Date.now() + 500;
  if (drop && target) moveNotesTo(id, target);
}

window.addEventListener('pointermove', (e) => {
  if (press && e.pointerId === press.pointerId) {
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > PRESS_SLOP) cancelPress();
  } else if (drag && e.pointerId === drag.pointerId) {
    moveDrag(e.clientX, e.clientY);
  }
});
window.addEventListener('pointerup', (e) => {
  if (press && e.pointerId === press.pointerId) cancelPress();
  if (drag && e.pointerId === drag.pointerId) endDrag(true);
});
window.addEventListener('pointercancel', (e) => {
  if (press && e.pointerId === press.pointerId) cancelPress();
  if (drag && e.pointerId === drag.pointerId) endDrag(false);
});
document.addEventListener('visibilitychange', () => { cancelPress(); if (drag) endDrag(false); });
// 掴んでいる間は、一覧をスクロールさせない(iPad: touchmove を止めると、指を動かしてもスクロールしない)
document.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
// 掴んで離した時のタップで、ノートが開いたり、再接続が始まったりしないようにする(再接続の処理より先に登録する)
window.addEventListener('click', (e) => {
  if (Date.now() < swallowUntil && e.target.closest && e.target.closest('#list-screen')) {
    swallowUntil = 0;
    e.stopImmediatePropagation();
    e.preventDefault();
  }
}, true);
window.addEventListener('contextmenu', (e) => { if (drag || press) e.preventDefault(); });

// ===== ノートの削除ダイアログ(一覧画面) =====
const deleteDialog = $('delete-dialog');
let deleting = null; // { note, saved, changed, busy: false | 'wait'(自動保存の終わり待ち) | 'run'(削除中) }

async function askDelete(n) {
  const job = deleting = { note: n, saved: false, changed: true, busy: false };
  $('delete-title').textContent = `「${n.title}」を削除`;
  await refreshDelete();
  if (deleting === job) deleteDialog.showModal();
}

// Drive との関係を調べ直して表示する(開いている間に、ログインや自動保存が終わることもある)
async function refreshDelete() {
  const job = deleting;
  if (!job) return;
  try {
    Object.assign(job, await drive.noteStatus(job.note));
  } catch (err) { // 分からなければ「端末から削除」だけを選べるようにする
    console.warn(err);
  }
  if (deleting === job) renderDelete();
}

function renderDelete() {
  const { note: n, saved, changed, busy } = deleting;
  const { status, account } = auth.getAuthState();
  // 「Driveからも削除」を選べない理由(選べる時は空)
  let reason = '';
  if (!account) reason = 'Googleにログインしていないため、Driveからは削除できません。';
  else if (!saved) reason = 'このノートは、まだDriveに保存していません。';
  else if (status === 'waiting') reason = 'Googleに再接続しています…';
  else if (status !== 'signedIn') reason = 'Googleとの接続が切れています。「同期」→「Googleドライブ」から再接続すると、Driveからも削除できます。';

  $('delete-local').textContent = saved ? 'この端末から削除(Driveには残す)' : 'この端末から削除';
  $('delete-local').disabled = !!busy;
  $('delete-both').disabled = !!busy || !!reason;
  $('delete-reason').textContent = reason
    || 'Driveからも削除すると、Driveのゴミ箱に入ります。30日以内なら、Driveのゴミ箱から元に戻せます。他の端末にあるノートは消えません。';
  $('delete-note').textContent = [
    n.type === 'pdf' && '取り込んだPDFも一緒に消えます。',
    !saved ? '削除すると元に戻せません。' : changed && 'まだDriveに保存していない変更は、元に戻せません。',
  ].filter(Boolean).join('\n');
  $('delete-status').textContent = { wait: 'Driveへの保存が終わるのを待っています…', run: '削除しています…' }[busy] || '';
  $('delete-cancel').disabled = busy === 'run';
}
auth.onAuthChange(refreshDelete);

function closeDelete() {
  deleting = null;
  deleteDialog.close();
}
$('delete-cancel').addEventListener('click', closeDelete);
deleteDialog.addEventListener('cancel', (e) => {
  if (deleting && deleting.busy === 'run') e.preventDefault(); else deleting = null;
});

// 削除の共通処理。失敗したら何も消さずに知らせる
async function runDelete(fn, done) {
  const job = deleting;
  if (!job || job.busy) return;
  const step = (busy) => { job.busy = busy; renderDelete(); };
  let error = null;
  try {
    if (!(await fn(job, step))) return; // 待っている間にキャンセルされた
  } catch (err) {
    console.error(err);
    error = err;
  }
  closeDelete();
  toast(error ? `削除できませんでした。ノートはこの端末に残っています。\n${errorText(error)}` : done, error ? 6000 : 2500);
  auto.refresh();
  showList();
}
$('delete-local').addEventListener('click', () => runDelete(async (job, step) => {
  step('run');
  await db.deleteNote(job.note);
  return true;
}, 'この端末から削除しました'));
$('delete-both').addEventListener('click', () => runDelete(async (job, step) => {
  step('wait');
  await drive.whenIdle();
  if (deleting !== job) return false;
  step('run');
  await drive.deleteEverywhere(job.note);
  return true;
}, '削除して、Driveのゴミ箱に入れました'));

function formatDate(t) {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function newBlankNote() {
  const d = new Date();
  const n = await db.createNote(`ノート ${d.getMonth() + 1}/${d.getDate()}`, { bg: settings.newBg, orient: settings.newOrient, folderId: folderForNew() });
  auto.noteChanged();
  openNote(n.id);
}
// 「＋ 新規ノート」: 白紙・PDF 取り込み・JSON の読み込みをまとめたメニュー
$('btn-new-note').addEventListener('click', (e) => openMenu(e.currentTarget, [
  { label: '白紙のノート', id: 'menu-blank', run: newBlankNote },
  { label: 'PDFを取り込む', sub: 'PDF 1つが新しいノートになります', id: 'menu-pdf', run: () => $('pdf-file').click() },
  { label: 'バックアップから読み込む', sub: '書き出したJSONファイルからノートを戻します', id: 'menu-import', run: () => pickImportFile((msg) => toast(msg, 4000)) },
]));

// ===== 編集画面 =====
async function openNote(id, startPage = 0) {
  const n = await db.getNote(id);
  if (!n) return showList();
  closePdf();
  note = n;
  if (note.type === 'pdf') { const id = note.pdf.file; pdf = new PdfSource(() => db.getFileBlob(id)); cachePdfLib(); }
  renderCloud();
  changedSinceOpen = false;
  editor.clearHistories();
  editor.resetView();
  $('note-title-text').textContent = note.title;
  $('list-screen').hidden = true;
  $('editor-screen').hidden = false;
  await goToPage(Math.min(startPage, note.pages.length - 1));
}

// PDF の表示・書き出しに使うファイルを、裏で端末に置いておく(起動ごとに1回確かめる)
let libCached = false;
function cachePdfLib() {
  if (libCached) return;
  libCached = true;
  cacheLib().catch((err) => { libCached = false; console.warn('PDF用ファイルのキャッシュに失敗', err); });
}

function closePdf() {
  editor.setBackdrop(null);
  if (pdf) pdf.close();
  pdf = null;
}

// ページの下に敷く PDF の表示。PDF のページでなければ null
function backdropFor(p) {
  if (!pdf || !p.pdf) return null;
  return new PdfBackdrop(pdf, p.pdf, pageSize(p), { onUpdate: () => editor.redraw(), isBusy: () => editor.isBusy() });
}

// ページ1枚を画像にする(サムネイル・PNG 用)。PDF のページは PDF も描く
async function renderPage(p, widthPx, render) {
  if (!pdf || !p.pdf) return render(null);
  const c = await pdf.renderWidth(p.pdf, (widthPx * pageSize(p).w) / 1000);
  try {
    return await render({ draw: (ctx, size) => ctx.drawImage(c, 0, 0, size.w, size.h) });
  } finally {
    c.width = c.height = 0;
  }
}

async function goToPage(index) {
  await flush(); // 前のページの変更を保存してから切り替える
  let p = await db.getPage(note.pages[index]);
  if (!p) { // 念のため: ページが見つからない場合は空ページで補う
    p = db.newPage(note.id);
    note.pages[index] = p.id;
    await db.save({ note, pages: [p] });
  }
  if (pdf) await pdf.trim();
  page = p;
  pageIndex = index;
  editor.setPage(page, backdropFor(page));
  updatePageUI();
  localStorage.setItem(LS_LAST, JSON.stringify({ noteId: note.id, page: pageIndex }));
}

function updatePageUI() {
  const last = pageIndex >= note.pages.length - 1;
  $('page-label').textContent = `${pageIndex + 1}/${note.pages.length}`;
  $('btn-prev').disabled = pageIndex === 0;
  // 最後のページでは「›」がページ追加になる
  $('btn-next').title = last ? '後ろにページを追加' : '次のページ';
  $('btn-next').classList.toggle('add', last);
  $('page-dialog-title').textContent = `${pageIndex + 1} / ${note.pages.length} ページ`;
  $('pdf-page-note').hidden = !page.pdf;
  $('pdf-page-note').textContent = page.pdf ? `元のPDFの ${page.pdf} ページ目` : '';
  for (const b of $('bg-group').children) b.classList.toggle('active', b.dataset.bg === (page.bg || 'blank'));
  for (const b of $('orient-group').children) b.classList.toggle('active', b.dataset.orient === (page.orient || 'portrait'));
}

// 一覧へ戻る。変更があれば1ページ目のサムネイルを作り直す
async function closeNote() {
  await flush();
  if (changedSinceOpen) {
    try {
      const first = pageIndex === 0 ? page : await db.getPage(note.pages[0]);
      note.thumb = await renderPage(first, THUMB_WIDTH, (bd) => makeThumb(first, bd));
      await db.save({ note });
    } catch (err) {
      console.error(err);
    }
    // 設定されていれば、裏で PC へ送信(一覧画面はすぐ表示する)
    const s = sync.getSyncSettings();
    if (s.auto && sync.isConfigured()) {
      const n = note;
      sync.uploadNote(n)
        .then(() => toast(`「${n.title}」をPCへ送信しました`))
        .catch((err) => toast('PCへの送信に失敗: ' + errorText(err), 5000));
    }
  }
  closePdf();
  note = null;
  page = null;
  editor.clearHistories();
  renderCloud();
  showList();
  auto.saveSoon(); // 閉じたので、競合していた場合の整理もここでできる
}

$('btn-back').addEventListener('click', closeNote);

// ノート名の変更(上のバーのノート名をタップ)
$('note-title').addEventListener('click', async () => {
  const t = prompt('ノートの名前', note.title);
  if (t && t.trim()) {
    note.title = t.trim();
    $('note-title-text').textContent = note.title;
    note.updated = Date.now();
    await db.save({ note });
    auto.noteChanged();
  }
});

// ===== ページ操作 =====

// 指定した位置(0始まり)に新しいページを入れて、そのページを開く
let pageBusy = false;
async function addPage(at) {
  if (pageBusy) return;
  pageBusy = true;
  try {
    await flush();
    const p = db.newPage(note.id, page.bg, page.orient || 'portrait'); // 背景と向きは今のページを引き継ぐ
    if (page.size) p.size = { ...page.size }; // PDF のノートでは、今のページと同じ大きさの白紙にする
    note.pages.splice(at, 0, p.id);
    note.updated = Date.now();
    await db.save({ note, pages: [p] });
    auto.noteChanged();
    changedSinceOpen = true;
    await goToPage(at);
    toast(`${at + 1}ページ目に新しいページを追加しました`, 1800);
  } finally {
    pageBusy = false;
  }
}

// ページ送り(dir: +1=次 / -1=前)。端のページでは新しいページを追加する
async function turnPage(dir) {
  if (!note || pageBusy) return;
  const next = pageIndex + dir;
  if (next < 0) return addPage(0);
  if (next >= note.pages.length) return addPage(note.pages.length);
  pageBusy = true;
  try { await goToPage(next); } finally { pageBusy = false; }
}

// 2本指スワイプ中の案内(どちらへ・何が起きるか)
function showSwipeHint(dir, ready) {
  const el = $('swipe-hint');
  if (!dir || !note) { el.hidden = true; return; }
  const next = pageIndex + dir;
  const adds = next < 0 || next >= note.pages.length;
  const label = adds ? '＋ ページを追加' : (dir > 0 ? `次のページ(${next + 1})` : `前のページ(${next + 1})`);
  el.textContent = (dir > 0 ? '' : '‹ ') + label + (dir > 0 ? ' ›' : '');
  el.className = 'swipe-hint ' + (dir > 0 ? 'right' : 'left') + (ready ? ' ready' : '');
  el.hidden = false;
}

$('btn-prev').addEventListener('click', () => { if (pageIndex > 0) turnPage(-1); });
$('btn-next').addEventListener('click', () => turnPage(1));

// 設定(歯車)。編集画面と一覧画面の両方から開く
const settingsDialog = $('settings-dialog');
function openSettings() {
  // 「このページ」は編集中だけ。PDF のページは、向きも背景も PDF のものなので出さない
  $('page-settings').hidden = !note || !page || !!page.pdf;
  if (note && page) updatePageUI();
  renderNewNoteUI();
  $('set-scribble').checked = settings.scribble;
  renderStorageInfo();
  settingsDialog.showModal();
  settingsDialog.scrollTop = 0;
}
$('btn-settings').addEventListener('click', openSettings);
$('btn-list-settings').addEventListener('click', openSettings);

// 新しいノートの初期設定(作成済みのノートには影響しない)
function renderNewNoteUI() {
  for (const b of $('new-orient-group').children) b.classList.toggle('active', b.dataset.orient === settings.newOrient);
  for (const b of $('new-bg-group').children) b.classList.toggle('active', b.dataset.bg === settings.newBg);
}
for (const b of $('new-orient-group').children) {
  b.addEventListener('click', () => { settings.newOrient = b.dataset.orient; saveSettings(); renderNewNoteUI(); });
}
for (const b of $('new-bg-group').children) {
  b.addEventListener('click', () => { settings.newBg = b.dataset.bg; saveSettings(); renderNewNoteUI(); });
}

$('settings-close').addEventListener('click', () => settingsDialog.close());
$('set-scribble').addEventListener('change', (e) => { settings.scribble = e.target.checked; applySettings(); });

// 端末の保存領域の状態
async function renderStorageInfo() {
  const el = $('storage-info');
  el.textContent = '確認中…';
  try {
    const st = navigator.storage;
    const kept = st.persisted ? await st.persisted() : null;
    const { usage, quota } = st.estimate ? await st.estimate() : {};
    el.textContent = [
      kept === null ? '保護: 確認できません'
        : kept ? '保護: されています(空き容量が減っても、自動では消されません)'
          : '保護: されていません(空き容量が少ない時などに、消される可能性があります)',
      usage === undefined ? '' : `使用量: ${formatSize(usage)} / 上限の目安 ${formatSize(quota)}`,
      'アプリを削除したり、Safariのデータを消去したりすると、保護されていても消えます。',
    ].filter(Boolean).join('\n');
  } catch {
    el.textContent = '確認できませんでした。';
  }
}

// ページメニュー(ページ番号をタップ): 移動・追加・削除
const pageDialog = $('page-dialog');
$('page-label').addEventListener('click', () => { updatePageUI(); pageDialog.showModal(); });
$('page-close').addEventListener('click', () => pageDialog.close());

// このページの向き・背景(設定ダイアログの中)
for (const b of $('bg-group').children) {
  b.addEventListener('click', () => { editor.setBackground(b.dataset.bg); updatePageUI(); });
}
for (const b of $('orient-group').children) {
  b.addEventListener('click', () => {
    const orient = b.dataset.orient;
    if ((page.orient || 'portrait') === orient) return;
    // 新しい向きでページからはみ出る線があれば確認する(データは消さないので、向きを戻せばまた見える)
    const size = pageSize({ orient });
    if (strokesOutside(page, size.w, size.h)) {
      const ok = confirm('ページからはみ出す部分の線は表示されなくなります。\n(線は消えないので、向きを戻せばまた表示されます)\n向きを変えますか?');
      if (!ok) return;
    }
    editor.setOrientation(orient);
    changedSinceOpen = true; // 1ページ目ならサムネイルも作り直す
    updatePageUI();
  });
}

// ページの範囲(幅 w × 高さ h)の外に点がある線があるか
function strokesOutside(p, w, h) {
  for (const s of p.strokes) {
    const pts = s.pts;
    for (let i = 0; i < pts.length; i += STRIDE) {
      if (pts[i] > w || pts[i + 1] > h) return true;
    }
  }
  return false;
}

$('btn-jump').addEventListener('click', () => {
  const t = prompt(`移動するページ(1〜${note.pages.length})`, pageIndex + 1);
  const n = parseInt((t || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)), 10);
  if (!n) return;
  pageDialog.close();
  goToPage(Math.min(note.pages.length, Math.max(1, n)) - 1);
});
$('btn-add-page').addEventListener('click', () => { pageDialog.close(); addPage(pageIndex + 1); });
$('btn-add-page-before').addEventListener('click', () => { pageDialog.close(); addPage(pageIndex); });

$('btn-del-page').addEventListener('click', async () => {
  if (note.pages.length <= 1) { alert('最後の1ページは削除できません。'); return; }
  const about = page.pdf ? 'このノートから外します。元のPDFは変わりません。' : '';
  if (!confirm(`${pageIndex + 1}ページ目を削除しますか?\n${about}元に戻せません。`)) return;
  pageDialog.close();
  clearTimeout(saveTimer);
  dirty = false;
  const id = note.pages[pageIndex];
  note.pages.splice(pageIndex, 1);
  note.updated = Date.now();
  await db.deletePage(note, id);
  auto.noteChanged();
  editor.histories.delete(id);
  changedSinceOpen = true;
  page = null;
  goToPage(Math.min(pageIndex, note.pages.length - 1));
});


// 元に戻す / やり直し
$('btn-undo').addEventListener('click', () => editor.undo());
$('btn-redo').addEventListener('click', () => editor.redo());

// PC での確認用キーボードショートカット
document.addEventListener('keydown', (e) => {
  if ($('editor-screen').hidden || document.querySelector('dialog[open]')) return;
  // 矢印キーでページ送り(外付けキーボード・PC用)
  if (!e.ctrlKey && !e.metaKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault();
    if (e.key === 'ArrowRight') turnPage(1); else if (pageIndex > 0) turnPage(-1);
    return;
  }
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); editor.undo(); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); editor.redo(); }
});

// ===== 道具パレット(ペン/消しゴム・色・太さ・消しゴムの種類と大きさ) =====
function sizeButton(dot, title, ring) {
  const b = document.createElement('button');
  b.className = 'width-btn' + (ring ? ' ring' : '');
  b.title = title;
  b.innerHTML = `<i style="width:${dot}px;height:${dot}px"></i>`;
  return b;
}

function buildToolbar() {
  const cg = $('color-group');
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.className = 'color-btn';
    b.title = c.label;
    b.dataset.value = c.value;
    b.innerHTML = `<i style="background:${c.value}"></i>`;
    b.addEventListener('click', () => { settings.color = c.value; settings.tool = 'pen'; applySettings(); });
    cg.append(b);
  }
  const wg = $('width-group');
  for (const w of WIDTHS) {
    const b = sizeButton(w.dot, '太さ: ' + w.label, false);
    b.dataset.value = w.value;
    b.addEventListener('click', () => { settings.width = w.value; settings.tool = 'pen'; applySettings(); });
    wg.append(b);
  }
  const eg = $('eraser-size-group');
  for (const z of ERASER_SIZES) {
    const b = sizeButton(z.dot, '消しゴムの大きさ: ' + z.label, true);
    b.dataset.value = z.value;
    b.addEventListener('click', () => { settings.eraserSize = z.value; applySettings(); });
    eg.append(b);
  }
  for (const b of $('eraser-mode-group').children) {
    b.addEventListener('click', () => { settings.eraserMode = b.dataset.mode; applySettings(); });
  }
  $('tool-pen').addEventListener('click', () => { settings.tool = 'pen'; applySettings(); });
  $('tool-eraser').addEventListener('click', () => { settings.tool = 'eraser'; applySettings(); });
  // 上のバーのボタン: パレットをたたむ(近い隅の丸に)/ 広げる
  $('btn-tools').addEventListener('click', () => { if (palette.collapsed) palette.expand(); else palette.collapse(); });
}

// 設定をエディタとボタンの見た目に反映
function applySettings() {
  const pen = settings.tool === 'pen';
  editor.setTool(settings.tool);
  editor.setColor(settings.color);
  editor.setWidth(settings.width);
  editor.setEraser(settings.eraserMode, settings.eraserSize);
  editor.setScribbleErase(settings.scribble);
  $('tool-pen').classList.toggle('active', pen);
  $('tool-eraser').classList.toggle('active', !pen);
  // ペンの時は色・太さ、消しゴムの時は消し方・大きさを出す
  for (const el of document.querySelectorAll('.pen-only')) el.hidden = !pen;
  for (const el of document.querySelectorAll('.eraser-only')) el.hidden = pen;
  for (const b of $('color-group').children) b.classList.toggle('active', b.dataset.value === settings.color);
  for (const b of $('width-group').children) {
    b.classList.toggle('active', Number(b.dataset.value) === settings.width);
    b.style.color = settings.color; // 太さの丸を今の色で表示
  }
  for (const b of $('eraser-size-group').children) b.classList.toggle('active', Number(b.dataset.value) === settings.eraserSize);
  for (const b of $('eraser-mode-group').children) b.classList.toggle('active', b.dataset.mode === settings.eraserMode);
  palette.setTool(settings.tool, settings.color);
  palette.layout(); // ペン⇔消しゴムでバーの長さが変わるので、置き直す
  $('btn-tools').classList.toggle('active', !palette.collapsed);
  saveSettings();
}

// ===== 共有・保存の共通処理 =====

// 画面下に短いメッセージを出す
let toastTimer = 0;
function toast(msg, ms = 2500) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show'); // 出し入れの動きは CSS
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ファイル名に使えない文字を置き換える
function safeName(s) {
  return (s || 'note').replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim() || 'note';
}

function setStatus(el, msg, isError = false) {
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

/**
 * ファイルを共有シートで渡す(iPad: 「ファイルに保存」やGoogleドライブ等を選べる)。
 * 共有シートを使えない環境(PC のブラウザ等)ではダウンロードする。
 * ※ Safari は「ボタンを押した直後」でないと共有シートを開けないため、
 *    ファイルを作ってから「共有・保存する」ボタンを押してもらう2段階にしている。
 */
async function shareFiles(files) {
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
    } catch (err) {
      if (err.name !== 'AbortError') throw err; // キャンセルは問題なし
    }
    return;
  }
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

// 共有ボタンと、それで渡すファイルを準備する
function prepareShare(button, statusEl, files) {
  button.hidden = false;
  button.onclick = async () => {
    try {
      await shareFiles(files);
    } catch (err) {
      setStatus(statusEl, '共有できませんでした: ' + errorText(err), true);
    }
  };
}

// ===== 書き出しダイアログ(編集画面) =====
const exportDialog = $('export-dialog');

$('btn-export').addEventListener('click', () => {
  $('export-share').hidden = true;
  setStatus($('export-status'), '');
  // PDF のノートはページ数が多く、全ページの画像を作るとメモリが足りなくなるので選べないようにする
  exportDialog.querySelector('[data-export="png-all"]').disabled = !!pdf;
  $('export-pdf-note').hidden = !pdf;
  exportDialog.showModal();
});
$('export-close').addEventListener('click', () => exportDialog.close());

for (const btn of exportDialog.querySelectorAll('[data-export]')) {
  btn.addEventListener('click', () => runExport(btn.dataset.export));
}

let exporting = false;
async function runExport(kind) {
  if (exporting) return;
  exporting = true;
  const status = $('export-status');
  const shareBtn = $('export-share');
  shareBtn.hidden = true;
  setStatus(status, '作成中…');
  try {
    await flush(); // 最新の内容で書き出す
    const base = safeName(note.title);
    let files;
    if (kind === 'pdf') {
      const pages = await loadPages(note);
      if (pdf) await pdf.trim(); // 表示用に読み込んだ分を手放してから作る
      const data = pdf ? await annotatePdf(await db.getFileBlob(note.pdf.file), pages, note.pdf.pages) : await makePdf(pages, note.title);
      files = [new File([data], base + '.pdf', { type: 'application/pdf' })];
    } else if (kind === 'pdf-page') {
      const data = page.pdf ? await extractPdfPage(await db.getFileBlob(note.pdf.file), page, note.title) : await makePdf([page], note.title);
      files = [new File([data], `${base}_p${pageIndex + 1}.pdf`, { type: 'application/pdf' })];
    } else if (kind === 'png-page') {
      const c = await renderPage(page, PNG_WIDTH, (bd) => renderPageCanvas(page, PNG_WIDTH, bd));
      files = [new File([await canvasToBlob(c)], `${base}_p${pageIndex + 1}.png`, { type: 'image/png' })];
      c.width = c.height = 0;
    } else if (kind === 'png-all') {
      files = [];
      for (let i = 0; i < note.pages.length; i++) {
        setStatus(status, `作成中… ${i + 1}/${note.pages.length}`);
        const p = i === pageIndex ? page : await db.getPage(note.pages[i]);
        const c = renderPageCanvas(p, PNG_WIDTH);
        files.push(new File([await canvasToBlob(c)], `${base}_p${i + 1}.png`, { type: 'image/png' }));
        c.width = c.height = 0; // 1枚ずつメモリを解放
      }
    } else if (kind === 'json') {
      const data = JSON.stringify(await noteToBackup(note));
      files = [new File([data], base + '.json', { type: 'application/json' })];
    } else if (kind === 'pc') {
      setStatus(status, 'PCへ送信中…');
      const skipped = await sync.uploadNote(note);
      setStatus(status, skipped ? `書き込みのデータだけをPCへ送信しました(${skipped})` : 'PCへ送信しました(PDF + バックアップ)');
      return;
    }
    const size = files.reduce((n, f) => n + f.size, 0);
    setStatus(status, `準備できました(${files.length}ファイル・${formatSize(size)})。\n「共有・保存する」から保存先を選んでください。`);
    prepareShare(shareBtn, status, files);
  } catch (err) {
    console.error(err);
    setStatus(status, 'エラー: ' + errorText(err), true);
  } finally {
    exporting = false;
  }
}

function formatSize(n) {
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + 'GB';
  return n < 1024 * 1024 ? Math.ceil(n / 1024) + 'KB' : (n / 1024 / 1024).toFixed(1) + 'MB';
}

// ===== PDF の取り込み(一覧画面) =====
const pdfDialog = $('pdf-dialog');
let pdfImport = null; // 取り込み中の { cancelled }

$('pdf-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) importPdf(file);
});
$('pdf-cancel').addEventListener('click', () => {
  if (pdfImport) pdfImport.cancelled = true;
  pdfDialog.close();
});
pdfDialog.addEventListener('cancel', () => { if (pdfImport) pdfImport.cancelled = true; });

async function importPdf(file) {
  if (file.size > PDF_WARN_BYTES
    && !confirm(`${formatSize(file.size)}の大きいPDFです。動作が重くなったり、アプリが落ちたりすることがあります。取り込みますか?`)) return;
  const job = pdfImport = { cancelled: false };
  const status = $('pdf-status');
  $('pdf-cancel').textContent = '中止';
  setStatus(status, `「${file.name}」を調べています…`);
  pdfDialog.showModal();
  try {
    // 途中で容量が足りなくならないよう、先に確かめる
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (est && est.quota - est.usage < file.size * 1.1 + 5 * 1024 * 1024) {
      throw new Error(`端末の保存領域が足りません(PDFは${formatSize(file.size)}、空きは約${formatSize(Math.max(0, est.quota - est.usage))})`);
    }
    const info = await inspectPdf(file, THUMB_WIDTH, {
      onProgress: (i, n) => setStatus(status, `「${file.name}」を調べています… ${i}/${n}ページ`),
      isCancelled: () => job.cancelled,
    });
    if (!info || job.cancelled) return;
    setStatus(status, '端末に保存しています…');
    $('pdf-cancel').disabled = true; // ここから先は途中で止められない
    const thumb = await canvasToBlob(info.thumb);
    const title = file.name.replace(/\.pdf$/i, '').trim() || 'PDF';
    const n = await db.createPdfNote(title, file, info.pages, thumb, folderForNew());
    cachePdfLib();
    pdfDialog.close();
    await openNote(n.id);
    auto.noteChanged();
    toast('PDFを取り込みました');
  } catch (err) {
    console.error(err);
    if (job.cancelled) return;
    setStatus(status, '取り込めませんでした: ' + errorText(err), true);
    $('pdf-cancel').textContent = '閉じる';
  } finally {
    $('pdf-cancel').disabled = false;
    if (pdfImport === job) pdfImport = null;
  }
}

// ===== Googleドライブ(一覧画面) =====
const driveDialog = $('drive-dialog');
let driveBusy = false; // 手動の保存・読み込みの最中か

function renderDrive() {
  const s = auth.getAuthState();
  const who = s.account ? `${s.account.name || ''}\n${s.account.email || ''}`.trim() : '';
  $('drive-state').textContent = {
    unconfigured: '設定がまだです。js/config.js の GOOGLE_CLIENT_ID に値を入れてください。',
    loading: 'Googleの準備をしています…',
    unavailable: 'Googleにつながりません(オフラインの可能性があります)。ノートは今まで通り使えます。',
    waiting: 'ログイン画面の完了を待っています…',
    signedIn: `✓ 接続中(${formatDate(s.expires)} まで)\n${who}`,
    expired: `接続が切れています。ボタンをタップすると再接続します。\n${who}`,
    signedOut: 'ログインしていません。',
  }[s.status];
  $('drive-message').textContent = s.message;
  const login = $('drive-login');
  login.textContent = s.status === 'expired' ? '再接続' : 'Googleでログイン';
  login.hidden = s.status === 'signedIn';
  login.disabled = ['unconfigured', 'loading', 'waiting'].includes(s.status);
  $('drive-logout').hidden = !s.account;
  $('drive-actions').hidden = s.status !== 'signedIn' && !driveBusy && !$('drive-status').textContent;
  $('drive-save').disabled = $('drive-load').disabled = s.status !== 'signedIn' || driveBusy;
  // うまくいかない時の切り分け用
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  $('drive-env').textContent = `開き方: ${standalone ? 'ホーム画面のアプリ' : 'ブラウザ'} / 状態: ${s.status}`;
}
auth.onAuthChange(() => { renderDrive(); renderDriveData(); });
// 「同期」: Googleドライブ・PC同期のメニュー。Drive の状態は下に小さく出す
let lastAutoState = { kind: 'off', unsaved: 0 };
const DRIVE_SUB = { expired: '接続が切れています', error: '保存できませんでした', conflict: '競合があります' };
$('btn-sync-menu').addEventListener('click', (e) => {
  const s = lastAutoState;
  const sub = s.kind === 'off' ? '' : DRIVE_SUB[s.kind] || (s.unsaved ? `未保存 ${s.unsaved}冊` : '保存済み');
  openMenu(e.currentTarget, [
    { label: 'Googleドライブ', sub, id: 'menu-drive', cls: DRIVE_SUB[s.kind] ? 'warn' : '', run: openDriveDialog },
    { label: 'PC同期', sub: 'PCの同期サーバーへ送る・戻す', id: 'menu-sync', run: openSyncDialog },
  ]);
});
function openDriveDialog() {
  auth.prepare();
  $('drive-auto').checked = settings.driveAuto;
  setStatus($('drive-status'), '');
  renderDrive();
  renderDriveData();
  driveDialog.showModal();
}
$('drive-close').addEventListener('click', () => driveDialog.close());
// 同期中はダイアログを閉じさせない(同期中のノートを編集できてしまうのを防ぐ)
driveDialog.addEventListener('cancel', (e) => { if (driveBusy) e.preventDefault(); });

// 未保存の数と、この端末で削除したノートの一覧
async function renderDriveData() {
  let unsaved, hidden;
  try {
    [unsaved, hidden] = await Promise.all([drive.countUnsaved(), drive.listHidden()]);
  } catch (err) { // 数えられなくても、保存などの操作はできるようにしておく
    console.warn(err);
    return;
  }
  $('drive-save').textContent = unsaved ? `Driveに保存(${unsaved}冊)` : 'Driveに保存';
  $('drive-hidden').hidden = !hidden.length;
  $('drive-hidden-list').replaceChildren(...hidden.map((r) => {
    const row = document.createElement('div');
    row.className = 'hidden-note';
    const name = document.createElement('span');
    name.textContent = r.title || '(名前なし)';
    const btn = document.createElement('button');
    btn.textContent = '戻す';
    btn.addEventListener('click', () => driveRun(async (status) => {
      setStatus(status, `「${r.title}」を戻しています…`);
      await drive.restore(r.noteId, (i, n, t, bytes) => { if (bytes) setStatus(status, `「${r.title}」を戻しています…${bytesText(bytes)}`); });
      setStatus(status, `「${r.title}」を戻しました。`);
    }));
    row.append(name, btn);
    return row;
  }));
}

// 保存・読み込みの共通処理
async function driveRun(job) {
  if (driveBusy) return;
  driveBusy = true;
  const status = $('drive-status');
  const lock = (on) => {
    for (const b of driveDialog.querySelectorAll('button')) if (b.id !== 'drive-login') b.disabled = on;
  };
  lock(true);
  try {
    if (drive.isRunning()) setStatus(status, '自動保存が終わるのを待っています…');
    await drive.whenIdle();
    await job(status);
  } catch (err) {
    console.error(err);
    const done = err.total && driveSummary(err.total);
    setStatus(status, (done ? `途中まで: ${done}\n` : '') + errorText(err), true);
  }
  try {
    await showList();
    await renderDriveData();
  } catch (err) {
    console.error(err);
    // 保存・読み込みと同じ理由で失敗した時は、同じ文を2回出さない
    const msg = errorText(err);
    if (!status.textContent.includes(msg)) setStatus(status, `${status.textContent}\n一覧を表示し直せませんでした: ${msg}`, true);
  } finally { // 何が起きても、ボタンは必ず押せる状態に戻す
    driveBusy = false;
    lock(false);
    renderDrive();
    auto.refresh();
  }
}

// PDF 本体の送受信の進み具合
function bytesText(b) {
  return b ? `\nPDF ${formatSize(b.n)} / ${formatSize(b.size)}` : '';
}

function driveSummary(t) {
  return [
    t.saved && `保存 ${t.saved}冊`,
    t.loaded && `読み込み ${t.loaded}冊`,
    t.conflicts && `競合コピー ${t.conflicts}冊`,
    t.same && `変更なし ${t.same}冊`,
  ].filter(Boolean).join('・');
}

function driveResult(status, t) {
  const lines = [driveSummary(t) || '対象のノートはありません。'];
  if (t.newer) lines.push(`${t.newer}冊はDriveの方が新しいため、保存していません。「Driveから読み込み」を押してください。`);
  if (t.waiting) lines.push(`${t.waiting}冊はこの端末の方が新しいままです。「Driveに保存」を押してください。`);
  lines.push(...t.errors);
  setStatus(status, lines.join('\n'), t.errors.length > 0);
}

$('drive-save').addEventListener('click', () => driveRun(async (status) => {
  setStatus(status, '確認中…');
  driveResult(status, await drive.saveAll((i, n, title, bytes) => setStatus(status, `保存中… ${i}/${n}「${title}」${bytesText(bytes)}`)));
}));
$('drive-load').addEventListener('click', () => driveRun(async (status) => {
  setStatus(status, '確認中…');
  driveResult(status, await drive.loadAll((i, n, title, bytes) => setStatus(status, `読み込み中… ${i}/${n}「${title}」${bytesText(bytes)}`)));
}));
// ポップアップを止められないよう、タップ処理の中で直接呼ぶ(前に await を入れない)
$('drive-login').addEventListener('click', () => auth.requestLogin());
$('drive-logout').addEventListener('click', () => auth.logout());

// ===== Drive への自動保存 =====
const CLOUD_TEXT = {
  saved: () => 'Driveに保存済みです',
  pending: (s) => `Driveに未保存 ${s.unsaved}冊(まもなく自動で保存します)`,
  saving: (s) => 'Driveに保存しています…' + s.message,
  expired: (s) => `Driveに未保存 ${s.unsaved}冊。タップすると再接続して保存します`,
  conflict: () => 'このノートはDrive側でも変更されています。一覧に戻ると、新しい方を残して、古い方を競合コピーにします',
  error: (s) => `Driveに保存できませんでした(自動でやり直します)\n${s.message}`,
};
auto.initAutoSave({
  bytesText,
  // 開いているノートは、裏で中身を入れ替えない
  canReplace: (id) => !note || note.id !== id,
  onState: (s) => {
    const btn = $('btn-cloud');
    const still = s.kind === 'saving' && btn.classList.contains('still'); // 同じ保存の間は、点滅を止めたままにする
    btn.className = 'cloud ' + s.kind + (still ? ' still' : '');
    btn.title = s.kind === 'off' ? '' : CLOUD_TEXT[s.kind](s);
    renderCloud();
    // 一覧の「同期」ボタン: 未保存の数を小さな丸で出し、接続切れ・失敗の時はオレンジにする
    lastAutoState = s;
    const badge = $('sync-badge');
    badge.hidden = s.kind === 'off' || !s.unsaved;
    badge.textContent = s.unsaved;
    $('btn-sync-menu').classList.toggle('warn', s.kind === 'expired' || s.kind === 'error');
    $('btn-sync-menu').title = s.kind === 'off' ? 'Googleドライブ・PC同期' : CLOUD_TEXT[s.kind](s);
  },
  onDone: async (t) => {
    if (t.conflicts) toast('両方で変更されていたので、古い方を「競合コピー」として残しました', 5000);
    // 入れ替わった直後に開かれていた場合は、新しい内容で開き直す
    if (note && t.replaced.includes(note.id)) { dirty = false; await openNote(note.id, pageIndex); }
    else if (!note && (t.conflicts || t.loaded || t.folders)) await showList();
    if (driveDialog.open && !driveBusy) await renderDriveData();
    await refreshDelete();
  },
});
// 書き始めたら、保存中の点滅を止める(書いている最中に何かが動かないように)
$('canvas-wrap').addEventListener('pointerdown', () => {
  const cl = $('btn-cloud').classList;
  if (cl.contains('saving')) cl.add('still');
}, { capture: true, passive: true });
// iPad の Safari は、touchstart を受け取る要素の中でないと :active(押し込みの見た目)が効かないことがある。
// キャンバスの入力には関わらないよう、ボタンのある場所にだけ付ける
for (const el of document.querySelectorAll('.list-header, .list-tools, .note-grid, .topbar, #palette, #pop-menu, dialog')) {
  el.addEventListener('touchstart', () => {}, { passive: true });
}
function renderCloud() {
  $('btn-cloud').hidden = auto.getAutoState().kind === 'off';
}
// 雲のボタン: 接続が切れている時は再接続(タップ処理の中で直接呼ぶ)、それ以外は状態を表示
$('btn-cloud').addEventListener('click', () => {
  const s = auto.getAutoState();
  if (s.kind === 'expired') auth.requestLogin();
  if (s.kind !== 'off') toast(s.kind === 'expired' ? '再接続しています…' : CLOUD_TEXT[s.kind](s), 3500);
});
// 接続が切れていたら、次に画面を移る・開け閉めするタップで自動的に再接続する。
// ログイン画面はタップの瞬間にしか開けない(Safari が止める)ので、そのタップに相乗りする。
//   - 書いている途中に割り込まないよう、キャンバス・道具パレット・元に戻す では行わない。
//   - 確認画面・ファイル選択・共有を開くボタンも除く(同時に開くと、元の操作の方が止められることがある)。
const RECONNECT_TAPS = [
  '#menu-blank', '#btn-list-settings', '.del-note', '.move-note', '.folder-item', '#btn-new-folder', '#folder-close', '#move-close', '#menu-drive', '#menu-sync', '.note-card .thumb', '.note-card .meta',
  '#btn-back', '#btn-prev', '#btn-next', '#page-label', '#btn-export', '#btn-settings',
  '#btn-add-page', '#btn-add-page-before', '#settings-close', '#page-close', '#export-close', '#sync-close',
].join(',');
const RECONNECT_PAUSE_MS = 10 * 60 * 1000; // 失敗したり閉じられたりした時、次に自動で試すまでの時間
let nextReconnect = 0;
window.addEventListener('click', (e) => {
  if (!e.isTrusted || !settings.driveAuto || !navigator.onLine || Date.now() < nextReconnect) return;
  if (auth.getAuthState().status !== 'expired' || !e.target.closest(RECONNECT_TAPS)) return;
  nextReconnect = Date.now() + RECONNECT_PAUSE_MS;
  auth.requestLogin(); // 前に await を入れない
  toast('Googleドライブに再接続しています…', 2000);
}, true);
// ダイアログの外で再接続に失敗した時は、理由を知らせる
let lastAuthMessage = '';
auth.onAuthChange((s) => {
  if (s.status === 'signedIn') nextReconnect = 0; // つながったので、次に切れた時はまたすぐ試す
  if (s.message && s.message !== lastAuthMessage && !driveDialog.open) toast(s.message, 5000);
  lastAuthMessage = s.message;
});
$('drive-auto').addEventListener('change', (e) => {
  settings.driveAuto = e.target.checked;
  saveSettings();
  auto.setAutoSave(settings.driveAuto);
});

// ===== PC同期ダイアログ(一覧画面) =====
const syncDialog = $('sync-dialog');

function openSyncDialog() {
  const s = sync.getSyncSettings();
  $('sync-url').value = s.url;
  $('sync-token').value = s.token;
  $('sync-auto').checked = s.auto;
  $('sync-share').hidden = true;
  setStatus($('sync-status'), '');
  syncDialog.showModal();
}
$('sync-close').addEventListener('click', () => { saveSyncForm(); syncDialog.close(); });

function saveSyncForm() {
  const s = sync.setSyncSettings({ url: $('sync-url').value, token: $('sync-token').value, auto: $('sync-auto').checked });
  $('sync-url').value = s.url;
}
$('sync-auto').addEventListener('change', saveSyncForm);

// 同期ダイアログのボタン処理を共通化(二重実行防止・エラー表示)
let syncing = false;
function syncAction(id, fn) {
  $(id).addEventListener('click', async () => {
    if (syncing) return;
    syncing = true;
    const status = $('sync-status');
    $('sync-share').hidden = true;
    try {
      await fn(status);
    } catch (err) {
      console.error(err);
      setStatus(status, 'エラー: ' + errorText(err), true);
    } finally {
      syncing = false;
    }
  });
}

syncAction('sync-test', async (status) => {
  saveSyncForm();
  setStatus(status, '接続中…');
  const out = await sync.ping();
  setStatus(status, `接続できました。\nPCの保存先: ${out}`);
});

syncAction('sync-upload', async (status) => {
  saveSyncForm();
  setStatus(status, '送信中…');
  const n = await sync.uploadChanged((i, total, nt) => setStatus(status, `送信中… ${i + 1}/${total}「${nt.title}」`));
  setStatus(status, n ? `${n}冊のノートをPCへ送信しました。` : '送信が必要なノートはありません(すべて送信済み)。');
});

syncAction('sync-restore', async (status) => {
  saveSyncForm();
  if (!confirm('PCに保存されているノートを取り込みます。\n同じノートがある場合は、更新日時が新しい方を残します。')) return;
  setStatus(status, '復元中…');
  const r = await sync.restoreFromPC((i, total, it) => setStatus(status, `復元中… ${i + 1}/${total}「${it.title}」`));
  setStatus(status, `復元しました: 追加 ${r.added}・更新 ${r.updated}・変更なし ${r.skipped}`);
  showList();
});

// ===== JSON の読み込み(一覧・書き出しダイアログ・PC同期ダイアログ共通) =====
// 結果の表示先は、どこから開いたかで切り替える
let importReport = null;
function pickImportFile(report) {
  importReport = report;
  $('restore-file').click();
}
$('restore-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const report = importReport || ((msg) => toast(msg, 4000));
  try {
    report('読み込み中…');
    await flush();
    const r = await importBackup(JSON.parse(await file.text()));
    auto.noteChanged();
    report(`読み込みました: 追加 ${r.added}・更新 ${r.updated}・変更なし ${r.skipped}`);
    if (note) await openNote(note.id, pageIndex); // 開いているノートが更新された場合に備えて開き直す
    else showList();
  } catch (err) {
    console.error(err);
    report('読み込めませんでした: ' + errorText(err), true);
  }
});

$('sync-file').addEventListener('click', () => pickImportFile((msg, err) => setStatus($('sync-status'), msg, err)));
$('export-import').addEventListener('click', () => {
  $('export-share').hidden = true;
  pickImportFile((msg, err) => setStatus($('export-status'), msg, err));
});

syncAction('sync-backup-all', async (status) => {
  setStatus(status, '作成中…');
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const file = new File([JSON.stringify(await allNotesBackup())], `handnote-backup-${stamp}.json`, { type: 'application/json' });
  setStatus(status, `準備できました(${formatSize(file.size)})。\n「共有・保存する」から保存先を選んでください。`);
  prepareShare($('sync-share'), status, [file]);
});

// ===== 起動 =====
async function start() {
  buildToolbar();
  applySettings();
  auth.initAuth(GOOGLE_CLIENT_ID);
  auto.setAutoSave(settings.driveAuto);

  // ストレージを「永続」扱いにしてもらう(ブラウザによる自動削除を避ける)
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // オフライン動作用の Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('SW登録失敗', err));
  }

  // 前回開いていたノートを開き直す(iPad はアプリを裏に回すと終了されることがあるため)
  try {
    const last = JSON.parse(localStorage.getItem(LS_LAST));
    if (last && last.noteId) { await openNote(last.noteId, last.page || 0); return; }
  } catch { /* 無視して一覧へ */ }
  showList();
}

start();
