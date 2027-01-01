# MyFontCraft

[![CI](https://github.com/kako-jun/my-font-craft/actions/workflows/ci.yml/badge.svg)](https://github.com/kako-jun/my-font-craft/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

<p>
  <a href="https://nostalgic.llll-ll.com"><img src="https://api.nostalgic.llll-ll.com/visit?action=increment&id=github-cc677d8a&format=image&theme=github" alt="Visitors" align="middle"></a>
  <a href="https://nostalgic.llll-ll.com/yokoso"><img src="https://api.nostalgic.llll-ll.com/yokoso?action=get&id=github-cc677d8a&format=image" alt="Welcome" align="middle"></a>
</p>

<p>
  <a href="https://idle-agent-hub.llll-ll.com/"><img src="https://idle-agent-hub.llll-ll.com/badge/silver.webp" width="160" alt="PRs welcome! (idle-agent-hub)"></a>
</p>

自分だけのオリジナルフォントを作れるWebサービス。

公開サイト: https://my-font-craft.pages.dev/

## 特徴

- **かんたん**: テンプレートを印刷して手書き → スキャンするだけ
- **プライバシー安心**: すべての処理がブラウザ内で完結。画像がサーバーに送られません
- **無料**: ユーザー登録不要、完全無料

## 使い方

### 1. テンプレートを印刷する

「1. テンプレート」からPDFをダウンロードして印刷します（約51ページ）。

### 2. 手書きで記入

各マスに文字を書きます。

- 1文字につき2マスあります（書き直し用。両方書いた場合はデフォルトで右側のマスが採用されます）
- 最低1つ書けばOK
- 黒枠いっぱいに書きます（枠の内側がそのままフォントの字になります）
- 使わない字は、マス下の「使わない」欄に何か書いてください（形は自由・任意）。その字はフォントに入れず、読み込み後の一覧から戻せます

### 3. スキャン or 撮影

- スキャナーでスキャン、または
- スマホで撮影

斜めに撮っても自動補正されます。事前の画像加工は不要です。

### 4. フォントを作成する

「2. フォント作成」からスキャンした画像をフォルダごと、またはZIPにまとめてアップロードします。

- ファイル名やフォルダ階層は自由です
- ページの識別はQRコードで自動的に行います

処理が完了すると、フォントファイル（.ttf）をダウンロードできます。

## 対応文字

- ひらがな（83文字）
- カタカナ（87文字）
- 英数字・記号（102文字）
- 常用漢字（2,136文字）

## 動作環境

モダンブラウザ（Chrome, Firefox, Safari, Edge）

## 作成したフォントの利用

作成したフォントはあなたのものです。個人利用・商用利用ともに自由にお使いいただけます。

## ドキュメント

- [技術ドキュメント](docs/README.md)
- [デザイン方針](DESIGN.md)

## コントリビュート

Issue と Pull Request を歓迎します。投稿された内容は MIT License で提供されるものとします。

### 不具合の報告

うまく動かない場合は [GitHub Issues](https://github.com/kako-jun/my-font-craft/issues) から報告してください。ページ最下部のフッターに表示されている `build xxxxxxx (YYYY-MM-DD)` を添えていただけると版が特定でき、調査がスムーズになります。エラー発生時のトーストメッセージにも `[build: xxxxxxx]` が付きます。

## 作者

kako-jun — https://llll-ll.com / https://github.com/kako-jun

## ライセンス

[MIT License](LICENSE)

テスト用フィクスチャの `tests/fixtures/fonts/` に同梱している Noto Sans CJK JP のサブセットフォントは SIL Open Font License 1.1 です（同ディレクトリの `OFL.txt` 参照）。

サードパーティの素材（コード、フォント、画像、データ）は、それぞれのライセンスに従います。
