import { createSignal, createMemo, Show, For } from 'solid-js';
import ProgressBar from '../components/ProgressBar';
import ScanResultGrid from '../components/ScanResultGrid';
import {
  processImages,
  type ProcessResult,
  type ProcessMessage,
  type GlyphStatus,
  type UnusedExcludedGlyph,
} from '../lib/scanner/processor';
import { buildFont, importFont } from '../lib/font/builder';
import {
  mergeScanIntoExisting,
  mergeImportIntoExisting,
  restoreUnusedExcluded,
  mergeUnusedExcluded,
  computeMissingChars,
} from '../lib/merge';
import type { VectorGlyph } from '../lib/font/builder';
import { generateRetryTemplatePDF } from '../lib/template/generator';

interface Props {
  fontName: string;
}

type Phase = 'idle' | 'scanning' | 'review' | 'building' | 'done';

export default function Upload(props: Props) {
  const [phase, setPhase] = createSignal<Phase>('idle');
  const [currentPage, setCurrentPage] = createSignal(0);
  const [totalPages, setTotalPages] = createSignal(0);
  const [messages, setMessages] = createSignal<ProcessMessage[]>([]);
  const [fontBlob, setFontBlob] = createSignal<Blob | null>(null);
  const [glyphStatuses, setGlyphStatuses] = createSignal<GlyphStatus[]>([]);
  const [correctedPages, setCorrectedPages] = createSignal<
    { pageIndex: number; dataUrl: string }[]
  >([]);
  const [scanResult, setScanResult] = createSignal<{ glyphs: VectorGlyph[] } | null>(null);
  // 「使わない」印で除外した字（黙って欠字にしない。一覧して戻せる）
  const [unusedExcluded, setUnusedExcluded] = createSignal<UnusedExcludedGlyph[]>([]);
  // 仕分け（#114）: 書き直し = リトライ対象（フォントから除外）/ 採用 = 灯り
  const [excludedChars, setExcludedChars] = createSignal<Set<string>>(new Set());
  const [adoptedChars, setAdoptedChars] = createSignal<Set<string>>(new Set());

  // 未検出文字のリスト（imported は取得済み扱い、書き直しは未検出扱い = リトライ対象）
  // 「使わない」で除外した字は、使わないと決めた字なので含めない
  const missingChars = createMemo(() =>
    computeMissingChars(glyphStatuses(), excludedChars(), unusedExcluded()),
  );

  /** その字を戻すと、フォントにすでにある字を置き換えるか */
  function replacesExistingGlyph(item: UnusedExcludedGlyph): boolean {
    return glyphStatuses().some((g) => g.unicode === item.unicode && g.status !== 'empty');
  }

  /** 「使わない」印で除外した字を戻す: その字のグリフとしてフォントに入れる */
  function restoreUnused(item: UnusedExcludedGlyph) {
    const prevResult = scanResult();
    const replacesExisting = replacesExistingGlyph(item);
    const restored = restoreUnusedExcluded(
      glyphStatuses(),
      prevResult ? prevResult.glyphs : [],
      item,
    );
    setGlyphStatuses(restored.statuses);
    setScanResult({ glyphs: restored.glyphs });
    setUnusedExcluded((prev) => prev.filter((p) => p.unicode !== item.unicode));
    // 戻した字は書き直し（リトライ対象）の指定を外す
    setExcludedChars((prev) => {
      if (!prev.has(item.char)) return prev;
      const next = new Set(prev);
      next.delete(item.char);
      return next;
    });
    addMessage({
      type: 'info',
      text: replacesExisting
        ? `「${item.char}」を戻しました。フォントにあった字は、この字に置き換わります。`
        : `「${item.char}」を戻しました。`,
    });
  }

  /** 採用: 書き直しを取り消して灯す */
  function adoptChar(char: string) {
    setExcludedChars((prev) => {
      if (!prev.has(char)) return prev;
      const next = new Set(prev);
      next.delete(char);
      return next;
    });
    setAdoptedChars((prev) => {
      if (prev.has(char)) return prev;
      const next = new Set(prev);
      next.add(char);
      return next;
    });
  }

  /** 書き直し: リトライ対象へ（フォントからは除外） */
  function rewriteChar(char: string) {
    setAdoptedChars((prev) => {
      if (!prev.has(char)) return prev;
      const next = new Set(prev);
      next.delete(char);
      return next;
    });
    setExcludedChars((prev) => {
      if (prev.has(char)) return prev;
      const next = new Set(prev);
      next.add(char);
      return next;
    });
  }

  // 取得済み文字（書き直しを除く）が1件以上あるか
  const hasAcquiredChars = createMemo(() =>
    glyphStatuses().some(
      (g) => (g.status === 'found' || g.status === 'imported') && !excludedChars().has(g.char),
    ),
  );

  // 生成対象の文字数（空・書き直し以外）
  const buildCount = createMemo(
    () =>
      glyphStatuses().filter((g) => g.status !== 'empty' && !excludedChars().has(g.char)).length,
  );

  // 除外一覧のうち、戻すとフォントにある字（読み込んだ既存フォント等）を置き換える字があるか
  const unusedReplacesExisting = createMemo(() => unusedExcluded().some(replacesExistingGlyph));

  function addMessage(msg: ProcessMessage) {
    setMessages((prev) => [...prev, msg]);
  }

  // Phase 1: スキャン（画像処理のみ。フォント生成はしない）
  // 既存結果がある場合は常にマージ（追加）。リセットしたい場合は handleReset を明示的に呼ぶ
  async function handleFiles(files: FileList | File[]) {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    const existingResult = scanResult();
    const existingStatuses = glyphStatuses();
    const merge = existingResult !== null && existingStatuses.length > 0;
    const prevResult = merge ? existingResult : null;
    const prevStatuses = merge ? existingStatuses : [];

    setPhase('scanning');
    setMessages([]);
    setFontBlob(null);

    try {
      const newGlyphStatuses: GlyphStatus[] = [];
      const result: ProcessResult = await processImages(fileArray, {
        onPageStart: (page, total) => {
          setCurrentPage(page);
          setTotalPages(total);
        },
        onMessage: addMessage,
        onPageCorrected: (pageIndex, canvas) => {
          try {
            // 拡大表示に耐えるよう800px幅で保存
            const thumb = document.createElement('canvas');
            const scale = 800 / canvas.width;
            thumb.width = 800;
            thumb.height = Math.round(canvas.height * scale);
            thumb.getContext('2d')!.drawImage(canvas, 0, 0, thumb.width, thumb.height);
            setCorrectedPages((prev) => [
              ...prev,
              { pageIndex, dataUrl: thumb.toDataURL('image/jpeg', 0.85) },
            ]);
          } catch {
            /* ignore */
          }
        },
        onGlyphStatus: (status) => {
          newGlyphStatuses.push(status);
          // リアルタイムにグリッドを更新
          if (!merge) {
            setGlyphStatuses((prev) => [...prev, status]);
          }
        },
      });

      if (merge && prevResult) {
        // マージ: 新しく取得できた文字で既存の empty / imported を上書き（スキャンが優先）
        const merged = mergeScanIntoExisting(
          prevStatuses,
          prevResult.glyphs,
          newGlyphStatuses,
          result.glyphs,
        );
        setGlyphStatuses(merged.statuses);
        setScanResult({ glyphs: merged.glyphs });
        setUnusedExcluded((prev) =>
          mergeUnusedExcluded(prev, newGlyphStatuses, result.unusedExcluded),
        );

        const total = merged.statuses.length;
        const found = merged.statuses.filter((g) => g.status === 'found').length;
        const imported = merged.statuses.filter((g) => g.status === 'imported').length;
        const acquired = found + imported;
        addMessage({
          type: 'info',
          text: `追加スキャン完了 — 合計 ${acquired}/${total} 字`,
        });
      } else {
        // 新規スキャン
        setGlyphStatuses(newGlyphStatuses);
        setScanResult({ glyphs: result.glyphs });
        setUnusedExcluded(result.unusedExcluded);
        const found = result.glyphs.length;
        const total = newGlyphStatuses.length;
        addMessage({
          type: 'info',
          text: `スキャン完了 ${found}/${total} 字`,
        });
      }
      setPhase('review');
    } catch (err) {
      addMessage({
        type: 'error',
        text: `処理に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      });
      setPhase(prevResult ? 'review' : 'idle');
    }
  }

  // Phase 2: フォント生成（ユーザーがボタンを押してから）
  async function handleBuildFont() {
    const result = scanResult();
    if (!result) return;

    setPhase('building');

    try {
      // 書き直し文字のグリフを除く
      const excluded = excludedChars();
      const glyphs =
        excluded.size > 0
          ? result.glyphs.filter((g) => {
              if (g.unicode === undefined) return true;
              const char = String.fromCodePoint(g.unicode);
              return !excluded.has(char);
            })
          : result.glyphs;

      const fontBytes = await buildFont({
        familyName: props.fontName || 'MyFontCraft',
        glyphs,
      });

      const blob = new Blob([fontBytes], { type: 'font/ttf' });
      setFontBlob(blob);
      setPhase('done');
    } catch (err) {
      addMessage({
        type: 'error',
        text: `フォント生成に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      });
      setPhase('review');
    }
  }

  function handleDownloadFont() {
    const blob = fontBlob();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${props.fontName || 'MyFontCraft'}.ttf`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // 書き直し・未検出文字のリトライ用テンプレートPDFをダウンロード
  async function handleDownloadRetryTemplate() {
    const chars = missingChars();
    if (chars.length === 0) return;

    try {
      const pdfBytes = await generateRetryTemplatePDF(chars, props.fontName);
      const blob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `MyFontCraft-retry-${chars.length}chars.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      addMessage({
        type: 'error',
        text: `テンプレート生成に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 既存TTF/OTFインポート
  async function handleImportFont(file: File) {
    try {
      const buffer = await file.arrayBuffer();
      const result = importFont(buffer);

      if (result.glyphs.length === 0) {
        addMessage({ type: 'warning', text: 'フォントにグリフが含まれていませんでした。' });
        return;
      }

      const prevStatuses = glyphStatuses();
      const prevResult = scanResult();

      if (prevStatuses.length > 0 && prevResult) {
        // マージ: empty のみを imported で埋める（found は上書きしない）
        const merged = mergeImportIntoExisting(
          prevStatuses,
          prevResult.glyphs,
          result.statuses,
          result.glyphs,
        );
        setGlyphStatuses(merged.statuses);
        setScanResult({ glyphs: merged.glyphs });

        const imported = merged.statuses.filter((g) => g.status === 'imported').length;
        addMessage({
          type: 'success',
          text: `インポート完了 — ${imported} 字を追加`,
        });
      } else {
        // 新規: インポート結果をそのままセット
        setGlyphStatuses(result.statuses);
        setScanResult({ glyphs: result.glyphs });

        addMessage({
          type: 'success',
          text: `インポート完了 ${result.glyphs.length} 字`,
        });
      }

      setPhase('review');
    } catch (err) {
      addMessage({
        type: 'error',
        text: `フォントの読み込みに失敗しました: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  function handleFontFileInput(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      handleImportFont(input.files[0]);
      input.value = ''; // 同じファイルを再選択可能にする
    }
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    if (e.dataTransfer?.files) {
      handleFiles(e.dataTransfer.files);
    }
  }

  function handleFileInput(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files) {
      handleFiles(input.files);
      input.value = ''; // 同じファイルを再選択可能にする
    }
  }

  function handleReset() {
    setPhase('idle');
    setMessages([]);
    setFontBlob(null);
    setGlyphStatuses([]);
    setCorrectedPages([]);
    setScanResult(null);
    setUnusedExcluded([]);
    setExcludedChars(new Set<string>());
    setAdoptedChars(new Set<string>());
  }

  function handleResetWithConfirm() {
    if (
      typeof window !== 'undefined' &&
      !window.confirm('読み込んだすべての文字を破棄して 0 文字に戻します。よろしいですか？')
    ) {
      return;
    }
    handleReset();
  }

  return (
    <div classList={{ 'page--review': phase() === 'review' }}>
      <h1>撮影画像からフォントを作成する</h1>

      {/* ドロップゾーン（idle / review 時に表示） */}
      <Show when={phase() === 'idle' || phase() === 'review'}>
        <div
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={handleDrop}
        >
          <section class="page-section">
            <h2>
              {phase() === 'review'
                ? '追加する撮影画像を選択してください'
                : '撮影したテンプレート画像を選択してください'}
            </h2>
            <div class="section__body">
              <p>用紙全体が写った JPEG / PNG / WebP を読み込みます。</p>
              <button
                class="act"
                onClick={(e) => {
                  e.stopPropagation();
                  document.getElementById('image-input')?.click();
                }}
              >
                撮影画像を選択
              </button>
            </div>
          </section>

          <section class="page-section">
            <h2>既存フォントに文字を足す</h2>
            <div class="section__body">
              <p>以前作成した TTF を読み込みます。</p>
              <p>今回の撮影画像から文字を追加できます。</p>
              <button
                class="act"
                onClick={(e) => {
                  e.stopPropagation();
                  document.getElementById('font-input')?.click();
                }}
              >
                既存フォントを選択
              </button>
            </div>
          </section>

          <section class="page-section">
            <h2>複数ページをまとめて読み込む</h2>
            <div class="section__body">
              <p>ページ数が多いときは、撮影画像のフォルダまたはZIPを選びます。</p>
              <div class="action-row">
                <button
                  class="act"
                  onClick={(e) => {
                    e.stopPropagation();
                    document.getElementById('folder-input')?.click();
                  }}
                >
                  フォルダを選択
                </button>
                <button
                  class="act"
                  onClick={(e) => {
                    e.stopPropagation();
                    document.getElementById('zip-input')?.click();
                  }}
                >
                  ZIPを選択
                </button>
              </div>
            </div>
          </section>
          <input
            id="image-input"
            type="file"
            multiple
            accept="image/*"
            style="display:none"
            onChange={handleFileInput}
          />
          <input
            id="zip-input"
            type="file"
            accept=".zip"
            style="display:none"
            onChange={handleFileInput}
          />
          <input
            id="folder-input"
            type="file"
            // @ts-expect-error webkitdirectory is a non-standard attribute
            webkitdirectory
            style="display:none"
            onChange={handleFileInput}
          />
          <input
            id="font-input"
            type="file"
            accept=".ttf,.otf"
            style="display:none"
            onChange={handleFontFileInput}
          />
          <Show when={phase() === 'review'}>
            <section class="page-section">
              <h2>読み込みをリセットする</h2>
              <div class="section__body">
                <button
                  class="act"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleResetWithConfirm();
                  }}
                >
                  リセット（0 文字に戻す）
                </button>
              </div>
            </section>
          </Show>
        </div>
      </Show>

      <Show when={phase() === 'idle'}>
        <section class="page-section">
          <h2>読み込み後の扱い</h2>
          <div class="section__body">
            <ul>
              <li>ページ番号はQRコードから自動で読み取ります。</li>
              <li>同じ文字を2マス書いたときは、右のマス（後に書いた方）を優先します。</li>
              <li>
                下の「使わない」欄に何か書いたマスは、フォントに入れません。除外した字は一覧に出るので、あとから戻せます。
              </li>
              <li>読み込んだ文字を消すときは「リセット」を使います。</li>
            </ul>
          </div>
        </section>
      </Show>

      {/* 撮影ガイド: idle時と、エラー発生時（review/idle問わず）に表示 */}
      <Show when={phase() === 'idle' || messages().some((m) => m.type === 'error')}>
        <section class="page-section">
          <h2>撮影時に確認すること</h2>
          <div class="section__body">
            <section>
              <h3>よい撮り方</h3>
              <div class="section__body section__body--nested">
                <p>正面から、紙全体を収めます。</p>
              </div>
            </section>
            <section>
              <h3>避ける撮り方</h3>
              <div class="section__body section__body--nested">
                <ul>
                  <li>斜めすぎる写真は読み取れません。</li>
                  <li>近すぎる写真、遠すぎる写真、ぼやけた写真も避けてください。</li>
                </ul>
              </div>
            </section>
          </div>
        </section>
      </Show>

      {/* スキャン中のプログレスバー */}
      <Show when={phase() === 'scanning'}>
        <ProgressBar current={currentPage()} total={totalPages()} label="スキャン中" />
      </Show>

      {/* メッセージ */}
      <Show when={messages().length > 0}>
        <div class="message-list">
          <For each={messages()}>
            {(msg) => <div class={`message message--${msg.type}`}>{msg.text}</div>}
          </For>
        </div>
      </Show>

      {/* 俯瞰: 抽出した紙片の一覧（検分・仕分けは ScanResultGrid 内） */}
      <Show when={glyphStatuses().length > 0}>
        <ScanResultGrid
          glyphStatuses={glyphStatuses()}
          correctedPages={correctedPages()}
          excludedChars={excludedChars()}
          adoptedChars={adoptedChars()}
          onAdopt={adoptChar}
          onRewrite={rewriteChar}
        />
      </Show>

      {/* 「使わない」印で除外した字: 黙って欠字にせず、一覧して戻せるようにする */}
      <Show when={unusedExcluded().length > 0}>
        <section class="page-section">
          <h2>「使わない」印で除外した字を確認してください</h2>
          <div class="section__body">
            <p>
              「使わない」欄に書き込みがあったため、フォントに入れていない字です。戻す字を選んでください。
              <Show when={unusedReplacesExisting()}>
                {' '}
                <span class="unused-note">
                  すでにフォントにある字は、戻すとこの字に
                  <span class="unused-note__nowrap">置き換わります。</span>
                </span>
              </Show>
            </p>
            <ul class="unused-list">
              <For each={unusedExcluded()}>
                {(item) => (
                  <li class="unused-list__item">
                    <Show when={item.cellImageDataUrl}>
                      <img class="unused-list__thumb" src={item.cellImageDataUrl} alt={item.char} />
                    </Show>
                    <button class="act" onClick={() => restoreUnused(item)}>
                      戻す
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </section>
      </Show>

      {/* 出口バー: 仕分けの出口が常に見える（review 中固定表示） */}
      <Show when={phase() === 'review'}>
        <div class="exit-bar">
          <div class="exit-bar__inner">
            <Show when={missingChars().length > 0}>
              <span>
                {/* リトライPDFは v:3 QR の `s` フラグに未対応のため無効化中（Issue #96） */}
                <button
                  class="act act--ember"
                  onClick={handleDownloadRetryTemplate}
                  disabled
                  title="調整中（Issue #96）"
                >
                  書き直し {missingChars().length} 字 → リトライPDF
                </button>{' '}
                <span class="exit-bar__note">調整中（#96）</span>
              </span>
            </Show>
            <button class="act" onClick={handleBuildFont} disabled={!hasAcquiredChars()}>
              {!hasAcquiredChars()
                ? 'フォントを生成できません'
                : missingChars().length > 0
                  ? `このまま生成する（${buildCount()} 文字）`
                  : 'フォントを生成する'}
            </button>
          </div>
        </div>
      </Show>

      {/* ビルド中 */}
      <Show when={phase() === 'building'}>
        <p class="upload-status">フォントを生成中</p>
      </Show>

      {/* 完了 */}
      <Show when={phase() === 'done'}>
        <section class="page-section">
          <h2>フォントが完成しました</h2>
          <div class="section__body action-row">
            <button class="act" onClick={handleDownloadFont}>
              フォントをダウンロード (.ttf)
            </button>
            <button class="act" onClick={handleResetWithConfirm}>
              最初からやり直す
            </button>
          </div>
        </section>
      </Show>
    </div>
  );
}
