// 画面の切り替え・ノート一覧・ツールバー・自動保存
import * as db from './db.js';
import { Editor } from './editor.js';
import { renderPageCanvas } from './renderer.js';

// ペンの色と太さ(太さはページ座標の単位。ページ幅=1000)
const COLORS = [
  { value: '#222222', label: '黒' },
  { value: '#1e56c8', label: '青' },
  { value: '#d0302a', label: '赤' },
];
const WIDTHS = [
  { value: 2, label: '細', dot: 4 },
  { value: 3.5, label: '中', dot: 7 },
  { value: 6, label: '太', dot: 11 },
];
const SAVE_DELAY_MS = 800;   // 最後の変更からこの時間後に自動保存
const THUMB_WIDTH = 240;     // 一覧のサムネイル幅(px)
const LS_SETTINGS = 'handnote.settings';
const LS_LAST = 'handnote.last';

const $ = (id) => document.getElementById(id);

// ===== 状態 =====
let note = null;        // 開いているノート
let page = null;        // 表示中のページ
let pageIndex = 0;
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
});

// ===== 設定(ツール・色・太さ)の保存 =====
function loadSettings() {
  try {
    return { tool: 'pen', color: COLORS[0].value, width: WIDTHS[1].value, ...JSON.parse(localStorage.getItem(LS_SETTINGS)) };
  } catch {
    return { tool: 'pen', color: COLORS[0].value, width: WIDTHS[1].value };
  }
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
  try {
    await db.save({ note, pages: [page] });
  } catch (err) {
    dirty = true;
    console.error(err);
    alert('保存に失敗しました: ' + err.message);
  }
}

// アプリが裏に回る/閉じられる時は即保存(iPad ではそのまま終了されることがある)
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
window.addEventListener('pagehide', flush);

// ===== ノート一覧画面 =====
async function showList() {
  $('editor-screen').hidden = true;
  $('list-screen').hidden = false;
  localStorage.removeItem(LS_LAST);

  const notes = await db.listNotes();
  thumbUrls.forEach((u) => URL.revokeObjectURL(u));
  thumbUrls = [];
  const grid = $('note-grid');
  grid.textContent = '';
  $('empty-msg').hidden = notes.length > 0;

  for (const n of notes) {
    const card = document.createElement('div');
    card.className = 'note-card';

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (n.thumb) {
      const url = URL.createObjectURL(n.thumb);
      thumbUrls.push(url);
      thumb.style.backgroundImage = `url("${url}")`;
    }
    thumb.addEventListener('click', () => openNote(n.id));

    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = n.title;
    const info = document.createElement('div');
    info.className = 'info';
    info.textContent = `${n.pages.length}ページ ・ ${formatDate(n.updated)}`;
    meta.append(name, info);
    meta.addEventListener('click', () => openNote(n.id));

    const actions = document.createElement('div');
    actions.className = 'actions';
    const rename = document.createElement('button');
    rename.textContent = '名前変更';
    rename.addEventListener('click', async () => {
      const t = prompt('ノートの名前', n.title);
      if (t && t.trim()) { n.title = t.trim(); await db.save({ note: n }); showList(); }
    });
    const del = document.createElement('button');
    del.textContent = '削除';
    del.addEventListener('click', async () => {
      if (!confirm(`「${n.title}」を削除しますか?\n元に戻せません。`)) return;
      await db.deleteNote(n);
      showList();
    });
    actions.append(rename, del);

    card.append(thumb, meta, actions);
    grid.append(card);
  }
}

function formatDate(t) {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

$('btn-new-note').addEventListener('click', async () => {
  const d = new Date();
  const n = await db.createNote(`ノート ${d.getMonth() + 1}/${d.getDate()}`);
  openNote(n.id);
});

// ===== 編集画面 =====
async function openNote(id, startPage = 0) {
  const n = await db.getNote(id);
  if (!n) return showList();
  note = n;
  changedSinceOpen = false;
  editor.clearHistories();
  editor.resetView();
  $('note-title').textContent = note.title;
  $('list-screen').hidden = true;
  $('editor-screen').hidden = false;
  await goToPage(Math.min(startPage, note.pages.length - 1));
}

async function goToPage(index) {
  await flush(); // 前のページの変更を保存してから切り替える
  let p = await db.getPage(note.pages[index]);
  if (!p) { // 念のため: ページが見つからない場合は空ページで補う
    p = db.newPage(note.id);
    note.pages[index] = p.id;
    await db.save({ note, pages: [p] });
  }
  page = p;
  pageIndex = index;
  editor.setPage(page);
  updatePageUI();
  localStorage.setItem(LS_LAST, JSON.stringify({ noteId: note.id, page: pageIndex }));
}

function updatePageUI() {
  $('page-label').textContent = `${pageIndex + 1}/${note.pages.length}`;
  $('btn-prev').disabled = pageIndex === 0;
  $('btn-next').disabled = pageIndex >= note.pages.length - 1;
  $('bg-select').value = page.bg || 'blank';
}

// 一覧へ戻る。変更があれば1ページ目のサムネイルを作り直す
async function closeNote() {
  await flush();
  if (changedSinceOpen) {
    try {
      const first = pageIndex === 0 ? page : await db.getPage(note.pages[0]);
      const canvas = renderPageCanvas(first, THUMB_WIDTH);
      note.thumb = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      canvas.width = canvas.height = 0; // メモリ解放
      await db.save({ note });
    } catch (err) {
      console.error(err);
    }
  }
  note = null;
  page = null;
  editor.clearHistories();
  showList();
}

$('btn-back').addEventListener('click', closeNote);

$('note-title').addEventListener('click', async () => {
  const t = prompt('ノートの名前', note.title);
  if (t && t.trim()) {
    note.title = t.trim();
    $('note-title').textContent = note.title;
    await db.save({ note });
  }
});

// ページ操作
$('btn-prev').addEventListener('click', () => { if (pageIndex > 0) goToPage(pageIndex - 1); });
$('btn-next').addEventListener('click', () => { if (pageIndex < note.pages.length - 1) goToPage(pageIndex + 1); });

$('btn-add-page').addEventListener('click', async () => {
  await flush();
  const p = db.newPage(note.id, page.bg); // 背景は今のページを引き継ぐ
  note.pages.splice(pageIndex + 1, 0, p.id);
  note.updated = Date.now();
  await db.save({ note, pages: [p] });
  changedSinceOpen = true;
  goToPage(pageIndex + 1);
});

$('btn-del-page').addEventListener('click', async () => {
  if (note.pages.length <= 1) { alert('最後の1ページは削除できません。'); return; }
  if (!confirm(`${pageIndex + 1}ページ目を削除しますか?\n元に戻せません。`)) return;
  clearTimeout(saveTimer);
  dirty = false;
  const id = note.pages[pageIndex];
  note.pages.splice(pageIndex, 1);
  note.updated = Date.now();
  await db.deletePage(note, id);
  editor.histories.delete(id);
  changedSinceOpen = true;
  page = null;
  goToPage(Math.min(pageIndex, note.pages.length - 1));
});

$('bg-select').addEventListener('change', (e) => editor.setBackground(e.target.value));

// 元に戻す / やり直し
$('btn-undo').addEventListener('click', () => editor.undo());
$('btn-redo').addEventListener('click', () => editor.redo());

// PC での確認用キーボードショートカット
document.addEventListener('keydown', (e) => {
  if ($('editor-screen').hidden || !(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); editor.undo(); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); editor.redo(); }
});

// ===== ツールバー(ペン/消しゴム・色・太さ) =====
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
    const b = document.createElement('button');
    b.className = 'width-btn';
    b.title = w.label;
    b.dataset.value = w.value;
    b.innerHTML = `<i style="width:${w.dot}px;height:${w.dot}px"></i>`;
    b.addEventListener('click', () => { settings.width = w.value; settings.tool = 'pen'; applySettings(); });
    wg.append(b);
  }
  $('tool-pen').addEventListener('click', () => { settings.tool = 'pen'; applySettings(); });
  $('tool-eraser').addEventListener('click', () => { settings.tool = 'eraser'; applySettings(); });
}

// 設定をエディタとボタンの見た目に反映
function applySettings() {
  editor.setTool(settings.tool);
  editor.setColor(settings.color);
  editor.setWidth(settings.width);
  $('tool-pen').classList.toggle('active', settings.tool === 'pen');
  $('tool-eraser').classList.toggle('active', settings.tool === 'eraser');
  for (const b of $('color-group').children) b.classList.toggle('active', b.dataset.value === settings.color);
  for (const b of $('width-group').children) {
    b.classList.toggle('active', Number(b.dataset.value) === settings.width);
    b.style.color = settings.color; // 太さの丸を今の色で表示
  }
  saveSettings();
}

// ===== 起動 =====
async function start() {
  buildToolbar();
  applySettings();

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
