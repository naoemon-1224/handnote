# 手書きノート(PWA)

iPad(第9世代)+ Apple Pencil 第1世代 向けの、自分専用の手書きノートアプリです。
フレームワーク・ビルドなしの素の HTML/CSS/JavaScript で動きます。

## できること(フェーズ1)

| 機能 | 操作 |
|---|---|
| 描く(筆圧で太さが変わる) | Apple Pencil。PC ではマウスでも描ける |
| 手のひら・指は描画しない | 指で触れても線は出ない。ペンが触れると直前の指操作は取り消される |
| スクロール / ズーム | 指1本でスクロール、指2本でピンチズーム(PC: ホイール / Ctrl+ホイール) |
| 元に戻す / やり直し | ツールバーのボタン、または **指2本でトン**(=元に戻す)。PC: Ctrl+Z / Ctrl+Y |
| 消しゴム | 消しゴムツールでなぞったストロークを丸ごと消す |
| 色・太さ | 黒・青・赤 / 細・中・太 |
| 背景 | ページごとに 無地・横罫・方眼(新規ノートは無地。追加ページは今のページの背景を引き継ぐ) |
| ノート・ページ | 一覧で作成・名前変更・削除。編集画面で ‹ › 移動、「＋頁」追加、「削除」でページ削除 |
| 自動保存 | 書いて0.8秒後、ページ切替時、アプリを裏に回した時に IndexedDB へ保存 |

前回開いていたノート・ページは、次回起動時に自動で開き直します(iPad はアプリを裏に回すと終了されることがあるため)。

## ファイル構成

```
index.html              画面(一覧画面と編集画面)
css/style.css           見た目。touch-action・長押し無効化など iPad 対策もここ
js/app.js               画面切替・ノート一覧・ツールバー・自動保存
js/editor.js            エディタ本体: Pointer Events 入力、スクロール/ズーム、消しゴム、元に戻す
js/renderer.js          ストローク・背景の描画(サムネイル・今後のPNG/PDF書き出しでも共用)
js/db.js                IndexedDB への保存・読込
sw.js                   Service Worker(オフライン用キャッシュ)
manifest.webmanifest    PWA の設定(ホーム画面アイコン・全画面起動)
icons/                  アプリアイコン(tools/make_icons.py で生成)
.nojekyll               GitHub Pages で余計な変換をさせないための空ファイル
.claude/launch.json     ローカル確認用サーバー設定(アプリ本体には不要)
```

### データ形式

- ページ座標は A4 縦比率の **1000 × 1414**(表示倍率に関係なく一定)
- ストローク = `{ c: 色, w: 基準の太さ, pts: Float32Array[x, y, 筆圧, 時刻ms, ...] }`
- 画像ではなく点列(ベクター)で保存しているので、書き出し時に任意の解像度で描き直せます

### 軽さのための工夫

- キャンバスは「確定済みの線(base)」と「描画中の線(live)」の2枚。描画中は live に**増えた区間だけ**を毎フレーム描く
- キャンバスは画面サイズ × devicePixelRatio(上限2)。ズームしても大きくならないのでメモリは一定(約14MB × 2枚)
- `getCoalescedEvents` があれば使用(iPad Safari は未対応のことが多いので自動で切替)、描画は `requestAnimationFrame` でまとめる
- 同じ線幅が続く区間は1つのパスにまとめて描画回数を減らす
- ズーム/スクロール中、ページの描き直しが重い場合は CSS transform で仮表示し、指を離した時に描き直す

## PC で動作確認する

Python が入っていれば、このフォルダで:

```powershell
python -m http.server 8765
```

ブラウザで http://localhost:8765 を開きます(マウスで描けます)。
※ `localhost` は Service Worker の HTTPS 要件の例外なので、PC ではそのまま PWA 機能も試せます。
iPad から PC の IP アドレスで開くと HTTP になり Service Worker が動かないので、iPad では下の GitHub Pages を使ってください。

## GitHub Pages に公開する

### 1. リポジトリを作る
1. GitHub にログインし、右上「＋」→「New repository」
2. 名前(例: `handnote`)を入力。**Public** を選ぶ(無料プランの GitHub Pages は Public リポジトリのみ)
   - ※ 公開されるのはアプリのプログラムだけです。**書いたノートは iPad の中(IndexedDB)にしか保存されない**ので外部には出ません
3. 「Create repository」

### 2. ファイルをアップロードする

**方法A: ブラウザだけで(簡単)**
1. 作ったリポジトリのページで「uploading an existing file」をクリック
2. このフォルダの中身(`index.html`, `css`, `js`, `icons`, `sw.js`, `manifest.webmanifest`, `.nojekyll`)をドラッグ&ドロップ
   - `.nojekyll` はエクスプローラーで「隠しファイル」扱いではありませんが、見えない場合はなくても動きます
3. 「Commit changes」

**方法B: git コマンドで**(このフォルダで実行。`<ユーザー名>` は自分のものに)

```powershell
git init
```
```powershell
git add .
```
```powershell
git commit -m "手書きノート フェーズ1"
```
```powershell
git branch -M main
```
```powershell
git remote add origin https://github.com/<ユーザー名>/handnote.git
```
```powershell
git push -u origin main
```

### 3. Pages を有効にする
1. リポジトリの「Settings」→ 左メニュー「Pages」
2. 「Build and deployment」の Source を **Deploy from a branch**、Branch を **main** / **/(root)** にして「Save」
3. 1〜2分待つと `https://<ユーザー名>.github.io/handnote/` で公開されます

## iPad で動作確認する

1. iPad の **Safari** で `https://<ユーザー名>.github.io/handnote/` を開く
2. 共有ボタン(□↑)→「**ホーム画面に追加**」→「追加」
3. ホーム画面のアイコンから起動(アドレスバーなしの全画面で開きます)
4. 確認ポイント
   - [ ] Apple Pencil で書ける。強く押すと太く、弱いと細くなる
   - [ ] 手のひらを画面に置いたまま書いても、手のひらで線が出ない・ページが動かない
   - [ ] 指1本でスクロール、指2本でズームできる。指で線は出ない
   - [ ] 長押ししても文字選択や拡大鏡が出ない
   - [ ] 消しゴム、元に戻す/やり直し、指2本タップで元に戻す
   - [ ] ページ追加・移動・削除、背景の切替
   - [ ] アプリを完全に終了(ホームバーを上にスワイプして閉じる)→ 再起動して内容が残っている
   - [ ] 機内モードにしても起動・編集できる(オフライン動作)

### 注意: データの保存場所について
- ノートは **ホーム画面に追加したアプリの中** に保存されます。Safari のタブで開いた場合とは**別の保存場所**です。普段はホーム画面のアイコンから使ってください
- Safari のタブで使うだけだと、しばらく開かないとデータが自動削除されることがあります(ホーム画面のアプリは対象外)
- アプリを削除するとノートも消えます。フェーズ2の書き出し機能でバックアップできるようにする予定です

## アプリを更新したとき

ファイルを GitHub に上げ直すと、iPad はオンライン時に次回起動で自動的に新しい版を読み込みます
(Service Worker はネットワーク優先、取れない時だけキャッシュを使う方式)。
**ファイルを追加したとき**は `sw.js` の `ASSETS` に追加し、`CACHE_NAME` の番号(`handnote-v1` → `v2`)を上げてください。
反映されないときは、アプリを一度完全に終了してから起動し直してください。

## 今後(フェーズ2)

- PNG / PDF 書き出し(共有シートから Google ドライブ等へ)
- PC 側の同期サーバー(同じ Wi-Fi 内でアップロード → PC のフォルダに保存)
