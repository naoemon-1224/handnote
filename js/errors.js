// エラーを、画面に出せる日本語の文にする
//
// アプリが自分で出すエラーは最初から日本語なので、そのまま使う。
// ブラウザが出す英語のエラーは、画面には種類だけを [ ] で添える(詳しい内容はコンソールに残す)。

const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/;

export function errorText(err) {
  if (err && JAPANESE.test(err.message)) return err.message;
  const name = (err && err.name) || 'unknown';
  if (name === 'QuotaExceededError') return '端末の保存領域が足りません';
  return `予期しないエラーが起きました。もう一度お試しください。[${name}]`;
}
