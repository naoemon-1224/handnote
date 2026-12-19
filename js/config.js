// Google 連携の設定。Google Cloud で発行した値を ' ' の中に入れる。
//
// ここに書いた値はブラウザに渡るため、公開される(それで問題ない種類の値だけを書く)。
// 他のサイトから使われないよう、Google Cloud 側の「承認済みの JavaScript 生成元」と
// 「リファラー制限」で守っている。
// ※ クライアントシークレットは使わない。絶対にここへ書かないこと。

export const GOOGLE_CLIENT_ID = '537963097496-nmklnb380957crs9pa30jv0s5mshg972.apps.googleusercontent.com'; // 例: 1234567890-abc.apps.googleusercontent.com
export const GOOGLE_API_KEY = 'YOUR_GOOGLE_API_KEY';     // Picker 用(将来の PDF 取り込みで使う)
export const GOOGLE_APP_ID = 'YOUR_GOOGLE_APP_ID';       // プロジェクト番号(将来の PDF 取り込みで使う)
