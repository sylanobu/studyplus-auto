// organize.mjs — Studyplus本棚整理をAPI経由で一括実行する。
// ブラウザで1件ずつ「編集→カテゴリ」をやる代わりに、
// 公式Web版と同じJSON APIでカテゴリ移動する。
//
// APIの形（2026-12-18、公式Web版公開バンドル main.dart.js 静的解析）:
//   ログイン : POST /2/client_auth {consumer_key, consumer_secret, username, password}
//   本棚取得 : GET  /2/bookshelf_entries?username=...&include_categories=true&include_drill=true
//              -> { bookshelf_entries: {in_progress:[], open:[], closed:[]},
//                   categories: [{user_category_id, category_name, category_color}] }
//              各教材: material_code / material_title / unit / status /
//                      user_category_id / category_name / material_type
//   カテゴリ移動: POST /2/bookshelf_entries/shelf
//              body { material_code, unit, status, category_name,
//                     runtimeType: "common" }
//              original教材は { material_code, material_title, unit, status,
//                     category_name, runtimeType: "original" }
//              unit / status は本棚取得時の現在値をそのまま送る（変えない）。
//   カテゴリ作成: POST /2/user_categories
//              body {category_color, category_name}
//              （SaveCategoryFromBookshelfRequest、バンドル再確認 2026-12-18）
//   カテゴリ改名: PUT /2/user_categories/{user_category_id} 同body
//   カテゴリ削除: DELETE /2/user_categories/{user_category_id}
//   教材検索  : GET  /2/learning_materials?keyword=...&index=general_books
//                    &page=1&per_page=20&order=popularity
//              -> {total_item,total_page,page,learning_materials:[
//                   {material_code,material_title,material_type,studying,...}]}
//              アプリ教材は index=itunes_app（バンドル確認 2026-12-19）。
//   既存教材追加: 検索で一意に一致した material_code を
//              POST /2/bookshelf_entries/shelf
//              {material_code, unit:"", status:"in_progress",
//               category_name:"受験", runtimeType:"common"}
//              status は open=standby / in_progress=studying / closed=complete。
//              追加は学習中（in_progress）で入れる（2026-12-19 本人指示「通常にしよ」）。
//   スタンバイ切り替え: 本棚の status=open（スタンバイ）全部を学習中へ。
//              POST /2/bookshelf_entries/shelf に status:"in_progress"、
//              unit / category_name は現在値を維持（改名対象カテゴリは改名後の名前）。
//              original教材は material_title + runtimeType:"original"（移動と同じ形）。
//              カテゴリ移動する教材は移動リクエストで同時に切り替える。
//   オリジナル教材: POST /2/learning_materials
//              {material_title, without_shelving:true}
//              -> {material_code, material_title, studying, ...}
//              続けて shelf に runtimeType:"original" + material_title で追加。
//              検索で候補が1件も無い時だけ使う（曖昧な候補がある時は追加しない）。
//   表紙画像設定: POST /2/learning_materials/{material_code}/update_image
//              multipart/form-data、フィールド名 "image"（JPEGファイル1つだけ）。
//              URL指定・base64ではない。Web版は長辺400px・JPEG品質85に縮小して送る。
//              プリセットは同エンドポイントへ JSON {preset_image_name}。
//              本棚教材の画像フィールド: material_image_url /
//              material_image_preset_name / cover_image_url。
//              （バンドル再解析 2026-12-19。オリジナル教材の表紙はこれで設定）
//   本棚から外す: POST /2/bookshelf_entries/unshelf {material_code}
//              通常・オリジナル共通。教材自体の削除APIはWeb版に無い。
//              学習記録は残り教材表示だけできなくなる可能性（バンドル文言より推測）。
//   参考（未使用）:
//     PUT /2/bookshelf_sequences {sequence, update_id, moved_material}
//     PUT /2/bookshelf_sequences/category {category_ids}
//
// 認証情報は環境変数のみ（STUDYPLUS_EMAIL / STUDYPLUS_PASSWORD）。
// consumer key/secret は環境変数があればそれを使い、無ければ
// 同じリポジトリの post.mjs に既にある公開バンドル定数を実行時に読み取る
// （値をこのファイルに新たに書かない。Secrets登録は不要）。
// トークンはメモリ内のみ、表示も保存もしない。
//
// 使い方:
//   node organize.mjs                     # dry-run（ログインして計画表示のみ）
//   node organize.mjs --dry-run --fixture sample.json   # オフラインで計画表示
//   node organize.mjs --apply             # 実行（既定: 最大20件、間隔1.5秒）
//   node organize.mjs --apply --limit 1 --only "LEAP"   # 1件だけテスト移動
//   node organize.mjs --apply --limit 95 --interval 2000
//   教材追加（追加リスト42件: 既存13件＋教材ISBN表紙Excel統合の新規26件
//   ＋難関英作ハイ＋英記述＋PASSLABO古文常識動画 -> 受験）も同じ dry-run/apply で回る。
//     dry-run: 検索だけ行い追加計画を表示（書き込みなし）
//     apply  : 移動の後に追加を実行（--limit は移動+切り替え+追加の合計上限）
//   スタンバイ（status=open）全部の学習中（in_progress）切り替えも同じ
//   dry-run/apply で回る（dry-run は対象表示のみ、apply で実行）。
//     注意: test1（--limit 1）でも構成変更（改名・作成）は全部実行されるため
//           追加のテストには使わない。dry-run で計画を確認してから apply する。
//
// フォルダー構成（2026-12-18 本人指示で変更）:
//   受験 / 学校教材 / 模試 / スタサプ / 読書・その他 / 資格試験
//   旧「一橋・今やってる」「一橋・これから」は「受験」に統合
//   （学校由来でも受験向け教材は「受験」。例: LEAP）。
//   旧「学校」は「学校教材」に改名。英検等の資格試験は「資格試験」。
//   構成変更は dry-run では計画表示のみ、apply 時に
//   改名（PUT）→作成（POST）→教材移動→空の旧カテゴリ削除（DELETE）
//   の順で実行する。改名で済む分は教材を動かさない。
//
// 安全策:
//   - 既定はdry-run。--apply を付けた時だけ書き込む。
//   - 既に6フォルダーのどれかに入っている教材は動かさない
//     （例外: Heartening は 模試→学校教材。旧フォルダー内の教材は
//       統合・改名のため移動対象になる）。
//   - 判定できない教材・動かさない指定の教材は報告のみ。
//   - リクエスト間隔と件数上限あり。エラー（429含む）で即停止。
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = 'https://api.studyplus.jp/2';

// consumer key/secret: env優先。無ければ post.mjs の既存定数を読み取る。
async function loadConsumer() {
  let key = process.env.STUDYPLUS_CONSUMER_KEY;
  let secret = process.env.STUDYPLUS_CONSUMER_SECRET;
  if (key && secret) return { key, secret };
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = await readFile(join(here, 'post.mjs'), 'utf8');
    key = key || src.match(/const CONSUMER_KEY\s*=\s*process\.env\.STUDYPLUS_CONSUMER_KEY\s*\|\|\s*'([^']+)'/)?.[1];
    secret = secret || src.match(/const CONSUMER_SECRET\s*=\s*process\.env\.STUDYPLUS_CONSUMER_SECRET\s*\|\|\s*'([^']+)'/)?.[1];
  } catch { /* fall through to missing check */ }
  return { key, secret };
}


// 教材ルート照合（2026-12-18 本人「全教材スタプラ入ってる？」）
// Notionルート66教材（教材ルート_20261218.xlsx、親タスク無し+開始日あり、
// AI用ビューで再取得し66件一致を確認済み）が本棚にあるかを、
// ログ末尾の全教材一覧を目視転記せずに判定するためのもの。
// keys: 代替案の配列。各代替案の部分文字列が全て含まれる本棚教材名があれば「あり」。
// activity: 書籍名でない総称・活動名。本棚に無くても「不足」とは数えない。
const ROUTE_CHECK_20261218 = [
 {
  "subject": "英語",
  "name": "必携英単語 LEAP",
  "keys": [
   [
    "leap"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "ぐんぐん伸びる英語長文 BASIC",
  "keys": [
   [
    "ぐんぐん",
    "basic"
   ],
  ],
  "ambiguousKeys": [
   [
    "ぐんぐん読める"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "関正生の英文解釈ポラリス1 標準編",
  "keys": [
   [
    "解釈ポラリス1"
   ],
   [
    "英文解釈ポラリス"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "関正生の英文法ポラリス1 標準編",
  "keys": [
   [
    "文法ポラリス1"
   ],
   [
    "英文法ポラリス1"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "ぐんぐん伸びる英語長文 STANDARD",
  "keys": [
   [
    "ぐんぐん",
    "standard"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "共通テスト 英語\\[リスニング\\]の点数が面白いほど取れる本",
  "keys": [
   [
    "リスニング",
    "面白いほど"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "基礎英作文問題精講",
  "keys": [
   [
    "基礎英作文"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "解釈音読",
  "keys": [
   [
    "解釈音読"
   ]
  ],
  "activity": true,
  "linkedMaterial": "関正生の英文解釈ポラリス1 標準編"
 },
 {
  "subject": "英語",
  "name": "飛翔のための英文読解講義(応用)",
  "keys": [
   [
    "飛翔"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "関正生の英文法ポラリス2 応用編",
  "keys": [
   [
    "文法ポラリス2"
   ],
   [
    "英文法ポラリス2"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "ぐんぐん伸びる英語長文 ADVANCED",
  "keys": [
   [
    "ぐんぐん",
    "advanced"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "まる暗記ゼロのイディオムマスター",
  "keys": [
   [
    "イディオムマスター"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "アプリ『リスパス』",
  "keys": [
   [
    "リスパス"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "大学入試英作文ハイパートレーニング 和文英訳編",
  "keys": [
   [
    "英作文ハイパートレーニング",
    "和文英訳"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "英文法ファイナル演習ポラリス1 標準編（黒ポラリス）",
  "keys": [
   [
    "ファイナル演習ポラリス"
   ],
   [
    "黒ポラリス"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "大学入試 英語長文プラス 記述式トレーニング問題集",
  "keys": [
   [
    "記述式トレーニング"
   ],
   [
    "英語長文プラス",
    "記述式"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "難関大選抜 英作文ハイパートレーニング",
  "keys": [
   [
    "難関大選抜",
    "英作文"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "模試等々",
  "keys": [
   [
    "模試等々"
   ]
  ],
  "activity": true
 },
 {
  "subject": "英語",
  "name": "英語長文講義の実況中継2",
  "keys": [
   [
    "英語長文講義の実況中継2"
   ],
   [
    "長文講義の実況中継",
    "2"
   ]
  ],
  "activity": false
 },
 {
  "subject": "英語",
  "name": "志望校過去問演習",
  "keys": [
   [
    "志望校過去問"
   ]
  ],
  "activity": true
 },
 {
  "subject": "英語",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "数学",
  "name": "チャート式 基礎からの数学I+A（青チャート）",
  "keys": [
   [
    "チャート式基礎からの数学i+a"
   ],
   [
    "青チャート",
    "ia"
   ]
  ],
  "activity": false
 },
 {
  "subject": "数学",
  "name": "チャート式 基礎からの数学II+B（青チャート）",
  "keys": [
   [
    "チャート式基礎からの数学2+b"
   ],
   [
    "チャート式基礎からの数学ii+b"
   ],
   [
    "青チャート",
    "iib"
   ]
  ],
  "activity": false
 },
 {
  "subject": "数学",
  "name": "1対1対応の演習／数学シリーズ",
  "keys": [
   [
    "1対1対応の演習"
   ],
   [
    "一対一対応の演習"
   ]
  ],
  "activity": false
 },
 {
  "subject": "数学",
  "name": "数学の真髄 基本原理追究編",
  "keys": [
   [
    "数学の真髄"
   ]
  ],
  "activity": false
 },
 {
  "subject": "数学",
  "name": "志望校過去問演習",
  "keys": [
   [
    "志望校過去問"
   ]
  ],
  "activity": true
 },
 {
  "subject": "数学",
  "name": "文系数学のプラチカ（またはスタンダード演習）",
  "keys": [
   [
    "文系数学のプラチカ"
   ],
   [
    "プラチカ"
   ]
  ],
  "activity": false
 },
 {
  "subject": "数学",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "国語",
  "name": "入試現代文へのアクセス 基本編",
  "keys": [
   [
    "アクセス",
    "基本編"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "八澤の古文ベーシック",
  "keys": [
   [
    "古文ベーシック"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "助動詞",
  "keys": [
   [
    "助動詞"
   ]
  ],
  "activity": true,
  "linkedMaterial": "古文レベル別問題集1 文法編"
 },
 {
  "subject": "国語",
  "name": "現代文読解をはじめからていねいに",
  "keys": [
   [
    "はじめからていねいに"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "古文単語330",
  "keys": [
   [
    "古文単語330"
   ],
   [
    "古文単語315"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "八澤の古文スタンダード",
  "keys": [
   [
    "古文スタンダード"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "古文常識動画",
  "keys": [
   [
    "古文常識"
   ]
  ],
  "activity": true,
  "linkedMaterial": "PASSLABO 古文常識動画"
 },
 {
  "subject": "国語",
  "name": "現代文読解力の開発講座",
  "keys": [
   [
    "読解力の開発講座"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "入試現代文へのアクセス 応用編",
  "keys": [
   [
    "アクセス",
    "応用編"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "大学受験ムビスタ 岡本のたった3時間で漢文句法",
  "keys": [
   [
    "漢文句法"
   ],
   [
    "ムビスタ",
    "漢文"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "ステップアップノート30 古文文法基礎ドリル",
  "keys": [
   [
    "ステップアップノート30"
   ],
   [
    "古文文法基礎ドリル"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "ステップアップノート10 漢文句形ドリルと演習",
  "keys": [
   [
    "ステップアップノート10"
   ],
   [
    "漢文句形ドリル"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "大学入試全レベル問題集 古文4",
  "keys": [
   [
    "全レベル問題集古文4"
   ],
   [
    "全レベル問題集",
    "古文",
    "4"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "現代文 読解の基礎講義",
  "keys": [
   [
    "読解の基礎講義"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "入試現代文へのアクセス 完成編",
  "keys": [
   [
    "アクセス",
    "完成編"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "志望校過去問演習",
  "keys": [
   [
    "志望校過去問"
   ]
  ],
  "activity": true
 },
 {
  "subject": "国語",
  "name": "近代文語文演習",
  "keys": [
   [
    "近代文語文"
   ]
  ],
  "activity": false
 },
 {
  "subject": "国語",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "日本史",
  "name": "河野塾ism 徹底基礎講座【日本史：通史】",
  "keys": [
   [
    "徹底基礎講座",
    "日本史",
    "通史"
   ],
   [
    "河野塾",
    "通史"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "日本史探求一問一答【完全版】",
  "keys": [
   [
    "日本史",
    "一問一答"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "実戦日本史100題",
  "keys": [
   [
    "日本史100題"
   ],
   [
    "実戦日本史"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "日本史標準問題精講",
  "keys": [
   [
    "日本史標準問題精講"
   ],
   [
    "日本史B標準問題精講"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "日本史の論点",
  "keys": [
   [
    "日本史の論点"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "志望校過去問演習",
  "keys": [
   [
    "志望校過去問"
   ]
  ],
  "activity": true
 },
 {
  "subject": "日本史",
  "name": "河野塾ism 徹底基礎講座【日本史：演習】",
  "keys": [
   [
    "徹底基礎講座",
    "日本史",
    "演習"
   ],
   [
    "河野塾",
    "演習"
   ]
  ],
  "activity": false
 },
 {
  "subject": "日本史",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "政治・経済",
  "name": "蔭山の共通テスト 政治・経済",
  "keys": [
   [
    "蔭山",
    "政治"
   ]
  ],
  "activity": false
 },
 {
  "subject": "政治・経済",
  "name": "共通テスト 政治・経済 集中講義",
  "keys": [
   [
    "政治経済集中講義"
   ],
   [
    "政治・経済",
    "集中講義"
   ]
  ],
  "activity": false
 },
 {
  "subject": "政治・経済",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "情報",
  "name": "藤原進之介の ゼロから始める情報I",
  "keys": [
   [
    "ゼロから始める情報"
   ]
  ],
  "activity": false
 },
 {
  "subject": "情報",
  "name": "マーク式基礎問題集 情報I",
  "keys": [
   [
    "マーク式基礎問題集",
    "情報"
   ]
  ],
  "activity": false
 },
 {
  "subject": "情報",
  "name": "小船幹生の共通テスト情報Ⅰ プログラミング集中攻略",
  "keys": [
   [
    "プログラミング集中攻略"
   ]
  ],
  "activity": false
 },
 {
  "subject": "情報",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 },
 {
  "subject": "副教科",
  "name": "きめる！共通テスト 化学基礎",
  "keys": [
   [
    "きめる",
    "化学基礎"
   ]
  ],
  "activity": false
 },
 {
  "subject": "副教科",
  "name": "きめる！共通テスト 物理基礎",
  "keys": [
   [
    "きめる",
    "物理基礎"
   ]
  ],
  "activity": false
 },
 {
  "subject": "副教科",
  "name": "短期攻略 大学入学共通テスト 化学基礎",
  "keys": [
   [
    "短期攻略",
    "化学基礎"
   ]
  ],
  "activity": false
 },
 {
  "subject": "副教科",
  "name": "短期攻略 大学入学共通テスト 物理基礎",
  "keys": [
   [
    "短期攻略",
    "物理基礎"
   ]
  ],
  "activity": false
 },
 {
  "subject": "副教科",
  "name": "共通テスト対策",
  "keys": [
   [
    "共通テスト対策"
   ]
  ],
  "activity": true
 }
];
function normTitle(s) {
  return (s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\s・、。:：;；!！?？\[\]【】()（）「」『』/／\\|｜\-ー―_~〜+＋=＝*＊#＃@＠]/g, '');
}
// オリジナル教材の material_type は本棚レスポンスでは "private" の可能性が高い
// （バンドル解析 2026-12-19。"original" は shelf の runtimeType 側の値）。
function isOriginal(e) {
  return e.material_type === 'original' || e.material_type === 'private';
}
function routeCheck(entries) {
  const titles = entries.map((e) => ({ raw: e.material_title ?? '', norm: normTitle(e.material_title) }));
  const present = [], missing = [], ambiguous = [], activity = [];
  const matchesAlt = (t, alt) => alt.every((k) => t.norm.includes(normTitle(k)));
  for (const r of ROUTE_CHECK_20261218) {
    // 活動名（共通テスト対策等）は本棚に同名があっても対象外として数える
    if (r.activity) { activity.push(r); continue; }
    const hits = [...new Map(
      titles.filter((t) => r.keys.some((alt) => matchesAlt(t, alt)))
        .map((t) => [t.raw, t]),
    ).values()];
    const exact = hits.find((t) => t.norm.includes(normTitle(r.name)));
    if (exact) { present.push([r, exact.raw]); continue; }
    if (hits.length === 1) { present.push([r, hits[0].raw]); continue; }
    if (hits.length > 1) {
      ambiguous.push([r, hits.map((t) => t.raw), '候補が複数']);
      continue;
    }
    // 全キー一致なし: 曖昧キー一致、または複数キーの一部だけ一致する候補は
    // 「なし」と断定せず曖昧として候補を提示する。
    const ambHits = titles.filter((t) => (r.ambiguousKeys ?? []).some((alt) => matchesAlt(t, alt)));
    const partial = titles.filter((t) => r.keys.some((alt) =>
      alt.length > 1 && alt.some((k) => { const nk = normTitle(k); return nk.length >= 3 && !/^\d+$/.test(nk) && t.norm.includes(nk); })));
    const candidates = [...new Set([...ambHits, ...partial].map((t) => t.raw))];
    if (candidates.length && !r.activity) {
      ambiguous.push([r, candidates, ambHits.length ? '似た教材あり（別書の可能性）' : '部分一致のみ']);
    } else if (r.activity) activity.push(r);
    else missing.push(r);
  }
  console.log(`\nルート教材の本棚有無: ある ${present.length}/66、ない ${missing.length}、曖昧 ${ambiguous.length}、活動名で本棚対象外 ${activity.length}`);
  console.log('--- ある ---');
  for (const [r, raw] of present) console.log(`  [${r.subject}] ${r.name} <= ${raw}`);
  console.log('--- ない教材（本棚に追加が要る候補） ---');
  for (const r of missing) console.log(`  [${r.subject}] ${r.name}`);
  console.log('--- 曖昧（候補提示のみ、あるとは断定しない） ---');
  for (const [r, candidates, reason] of ambiguous) {
    console.log(`  [${r.subject}] ${r.name}（${reason}）候補: ${candidates.join(' / ')}`);
  }
  console.log('--- 活動名（本棚に無くてよい） ---');
  for (const r of activity) console.log(`  [${r.subject}] ${r.name}${r.linkedMaterial ? ` -> 教材: ${r.linkedMaterial}` : ''}`);
}


// ---- ルート教材の追加（2026-12-19 本人「追加しよう」） ----
// 2026-12-19 本人指摘「追加してる教材変だよ？」を受け、Notion AI用ビューで
// 親タスク無し+開始日ありを再取得して照合し直した結果の10件だけ。
// Notionルートは68件（教材66件＋課題・後期中間②）。旧追加リスト26件のうち
// ルートに無い16件（基礎英文法/ターゲット1900/合格る計算2冊/基本事項完全習得/
// 文系の数学重要事項/プラチカIII/共テ現代文・古文漢文面白いほど/古文上達56/
// 漢文早覚え/時代と流れ2冊/世界史標問/倫理政経標問/情報I標問）は追加対象から外し、
// 既に本棚にある分は下の WRONG_MATERIALS で削除対象にする。
// 「共通テスト対策【実践】〜」は期間表示のため追加対象外（削除対象）。
// 既に本棚にあるものは追加しない。
// required: 検索候補が全て含むべき判別トークン（正規化後）。
// forbidden: 含んでいたら別教材として除外するトークン（巻・編の取り違え防止）。
// 候補が一意に決まる時だけ既存教材として追加し、複数残れば曖昧として追加しない。
// 候補が0件の時だけオリジナル教材として作成する。
const ADD_ROUTE_MATERIALS = [
  // 英語（Notion短縮名: 解釈ポラ①/面白いL/基礎英作文/飛翔/文法ポラ②/
  // イディマス/リスパス/英作ハイ和文/黒ポラ①）
  { subject:'英語', name:'関正生の英文解釈ポラリス1 標準編', isbn:'9784046062390', keyword:'関正生の英文解釈ポラリス1', required:['解釈ポラリス1'], forbidden:['ポラリス2','応用'], coverUrl:"https://tshop.r10s.jp/book/cabinet/2390/9784046062390_1_2.jpg" },
  { subject:'英語', name:'共通テスト 英語[リスニング]の点数が面白いほど取れる本', isbn:'9784046062444', keyword:'共通テスト 英語 リスニング 面白いほど', required:['リスニング','面白いほど'], forbidden:['リーディング'], coverUrl:"https://tshop.r10s.jp/book/cabinet/2444/9784046062444_1_2.jpg" },
  { subject:'英語', name:'基礎英作文問題精講', isbn:'9784010349656', keyword:'基礎英作文問題精講', required:['基礎英作文問題精講'], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/9656/9784010349656_1_2.jpg" },
  { subject:'英語', name:'飛翔のための英文読解講義(応用)', forceOriginal:true, keyword:'飛翔のための英文読解', required:['飛翔','英文読解'], forbidden:[] },
  { subject:'英語', name:'関正生の英文法ポラリス2 応用編', isbn:'9784046019271', keyword:'関正生の英文法ポラリス2', required:['文法ポラリス2'], forbidden:['ポラリス1','ポラリス3'], coverUrl:"https://tshop.r10s.jp/book/cabinet/9271/9784046019271_1_23.jpg" },
  { subject:'英語', name:'まる暗記ゼロのイディオムマスター', isbn:'9784777220793', keyword:'まる暗記ゼロのイディオムマスター', required:['イディオムマスター'], forbidden:[], coverUrl:"https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw27739cd7/281513/1107039503.jpg?sw=1150" },
  { subject:'英語', name:'アプリ『リスパス』', keyword:'リスパス', index:'itunes_app', required:['リスパス'], forbidden:[] },
  { subject:'英語', name:'大学入試英作文ハイパートレーニング 和文英訳編', isbn:'9784342207785', keyword:'英作文ハイパートレーニング 和文英訳', required:['ハイパートレーニング','和文英訳'], forbidden:['自由英作文'], coverUrl:"https://tshop.r10s.jp/book/cabinet/7785/9784342207785_1_3.jpg" },
  { subject:'英語', name:'英文法ファイナル演習ポラリス1 標準編（黒ポラリス）', isbn:'9784046043726', keyword:'英文法ファイナル演習ポラリス1', required:['ファイナル演習ポラリス1'], forbidden:['ポラリス2','ポラリス3'], coverUrl:"https://tshop.r10s.jp/book/cabinet/3726/9784046043726_1_23.jpg" },
  // 日本史（Notion短縮名: 日本史標問。正式名称は「日本史標準問題精講 五訂版」、
  // ISBN 9784010345832。旧追加名「日本史B標準問題精講」はBが余分な誤り）
  // 数学（東進講座。飛翔と同じくオリジナル教材として作成、2026-12-19 本人指示）
  { subject:'数学', name:'数学の真髄', forceOriginal:true, keyword:'数学の真髄', required:['数学の真髄'], forbidden:[] },
  { subject:'日本史', name:'日本史標準問題精講', aliases:['日本史B標準問題精講'], isbn:'9784010345832', keyword:'日本史標準問題精講', required:['日本史','標準問題精講'], forbidden:['世界史'], coverUrl:"https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw55cfc5b5/281205/1102699629.JPG?sw=1150" },
  // 河野塾講座（2026-12-19 本人「東進と河野塾の講座は必要」）。
  // 通史は本棚に「徹底基礎講座 日本史 通史」として既存のはず（既に本棚と判定）。
  // 演習は未追加のためオリジナル教材として作成する。
  { subject:'日本史', name:'河野塾ism 徹底基礎講座【日本史：通史】', forceOriginal:true, keyword:'徹底基礎講座 日本史 通史', required:['徹底基礎講座','通史'], forbidden:['演習'] },
  { subject:'日本史', name:'河野塾ism 徹底基礎講座【日本史：演習】', forceOriginal:true, keyword:'徹底基礎講座 日本史 演習', required:['徹底基礎講座','演習'], forbidden:['通史'] },
  // ---- 教材ISBN表紙Excel 33件の統合（2026-12-19） ----
  // 出典: 教材ISBN表紙_20261219.xlsx（正式名称・ISBN・表紙URL）。
  // 33件中、既存リストと重複する6件（面白いL/基礎英作文/文法ポラ2/
  // 英作ハイ和文/黒ポラ1/日本史標問）は上の既存項目のまま（表紙URLだけ補完）。
  // 残り27件を正式名称でここに追加（難関英作ハイ含む）。ISBN検索で既存教材、見つからなければ
  // オリジナル作成＋表紙設定（coverUrl）。フォルダーは受験・学習中。
  { subject:"英語", name:"大学入試 ぐんぐん読める英語長文〔STANDARD〕", isbn:"9784325248026", keyword:"ぐんぐん読める英語長文 STANDARD", requiredSets:[["ぐんぐん読める", "standard"], ["ぐんぐん読める", "スタンダード"]], forbidden:["basic", "advanced", "ぐんぐん伸びる"], coverUrl:"https://tshop.r10s.jp/book/cabinet/8026/9784325248026_1_2.jpg" },
  { subject:"英語", name:"大学入試 ぐんぐん読める英語長文〔ADVANCED〕", isbn:"9784325248033", keyword:"ぐんぐん読める英語長文 ADVANCED", requiredSets:[["ぐんぐん読める", "advanced"], ["ぐんぐん読める", "アドバンスト"]], forbidden:["basic", "standard", "ぐんぐん伸びる"], coverUrl:"https://tshop.r10s.jp/book/cabinet/8033/9784325248033_1_3.jpg" },
  { subject:"英語", name:"難関大英語長文講義の実況中継（2）国公立大学編", isbn:"9784875688051", keyword:"英語長文講義の実況中継 2", required:["長文講義の実況中継", "2"], forbidden:["実況中継1", "実況中継3"], coverUrl:"https://tshop.r10s.jp/book/cabinet/8051/9784875688051.jpg" },
  { subject:"数学", name:"1対1対応の演習 数学I 三訂版", isbn:"9784887422636", keyword:"1対1対応の演習 数学I", required:["1対1対応の演習"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/2636/9784887422636.jpg" },
  { subject:"数学", name:"入試精選問題集 文系数学の良問プラチカ 数学I・A・II・B〈数列〉・C〈ベクトル〉 四訂版", isbn:"9784777227204", keyword:"文系数学の良問プラチカ", required:["文系数学の良問プラチカ"], forbidden:["理系"], coverUrl:"https://tshop.r10s.jp/book/cabinet/7204/9784777227204.jpg" },
  { subject:"国語", name:"大学受験ムビスタ 八澤の良問特訓【1】 ベーシック古文", isbn:"9784053061720", keyword:"八澤の良問特訓 ベーシック古文", required:["ベーシック古文"], forbidden:["スタンダード"], aliases:["八澤の古文ベーシック", "古文ベーシック"], coverUrl:"https://tshop.r10s.jp/book/cabinet/1720/9784053061720.jpg" },
  { subject:"国語", name:"大学受験ムビスタ 八澤の良問特訓【2】 スタンダード古文", isbn:"9784053061737", keyword:"八澤の良問特訓 スタンダード古文", required:["スタンダード古文"], forbidden:["ベーシック"], aliases:["八澤の古文スタンダード", "古文スタンダード"], coverUrl:"https://tshop.r10s.jp/book/cabinet/1737/9784053061737.jpg" },
  { subject:"国語", name:"現代文読解力の開発講座〈新装版〉", isbn:"9784796114325", keyword:"現代文読解力の開発講座", required:["読解力の開発講座"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/4325/9784796114325.jpg" },
  { subject:"国語", name:"入試現代文へのアクセス 発展編 改訂版", isbn:"9784777213597", keyword:"入試現代文へのアクセス 発展編", requiredSets:[["アクセス", "発展編"], ["アクセス", "応用編"]], forbidden:["基本編", "完成編"], aliases:["入試現代文へのアクセス 応用編"], coverUrl:"https://tshop.r10s.jp/book/cabinet/3597/9784777213597.jpg" },
  { subject:"国語", name:"大学受験ムビスタ 岡本のたった3時間で漢文句法", isbn:"9784053057105", keyword:"岡本のたった3時間で漢文句法", required:["漢文句法"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/7105/9784053057105.jpg" },
  { subject:"国語", name:"ステップアップノート30 古典文法基礎ドリル 四訂版", isbn:"9784777228720", keyword:"ステップアップノート30 古典文法基礎ドリル", requiredSets:[["ステップアップノート30"], ["古文文法基礎ドリル"], ["古典文法基礎ドリル"]], forbidden:["ステップアップノート10", "漢文"], coverUrl:"https://tshop.r10s.jp/book/cabinet/8720/9784777228720.jpg" },
  { subject:"国語", name:"ステップアップノート10 漢文句形ドリルと演習", isbn:"9784877255770", keyword:"ステップアップノート10 漢文句形ドリル", requiredSets:[["ステップアップノート10"], ["漢文句形ドリル"]], forbidden:["ステップアップノート30"], coverUrl:"https://tshop.r10s.jp/book/cabinet/5770/9784877255770.jpg" },
  { subject:"国語", name:"大学入試 全レベル問題集 古文4 私大上位・私大最難関・国公立大レベル 改訂版", isbn:"9784010353592", keyword:"全レベル問題集 古文4", required:["全レベル問題集", "古文4"], forbidden:["古文1", "古文2", "古文3", "古文5", "古文6"], coverUrl:"https://tshop.r10s.jp/book/cabinet/3592/9784010353592.jpg" },
  { subject:"国語", name:"入試現代文へのアクセス 完成編", isbn:"9784777213603", keyword:"入試現代文へのアクセス 完成編", required:["アクセス", "完成編"], forbidden:["基本編", "発展編", "応用編"], coverUrl:"https://tshop.r10s.jp/book/cabinet/3603/9784777213603.jpg" },
  { subject:"国語", name:"近代文語文問題演習", isbn:"9784796114264", keyword:"近代文語文問題演習", required:["近代文語文"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/4264/9784796114264.jpg" },
  { subject:"日本史", name:"実力をつける日本史100題 改訂第3版", isbn:"9784860669249", keyword:"実力をつける日本史100題", required:["日本史100題"], forbidden:[], aliases:["実戦日本史100題"], coverUrl:"https://tshop.r10s.jp/book/cabinet/9249/9784860669249.jpg" },
  { subject:"日本史", name:"日本史の論点 論述力を鍛えるトピック60（駿台文庫）", isbn:"9784796118286", keyword:"日本史の論点", required:["日本史の論点"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/8286/9784796118286.jpg" },
  { subject:"政治・経済", name:"蔭山の共通テスト政治・経済 改訂版", isbn:"9784053059772", keyword:"蔭山の共通テスト 政治・経済", required:["蔭山", "政治"], forbidden:["倫理"], coverUrl:"https://tshop.r10s.jp/book/cabinet/9772/9784053059772_1_5.jpg" },
  { subject:"政治・経済", name:"共通テスト 公共、政治・経済 集中講義 五訂版", isbn:"9784010352861", keyword:"共通テスト 政治・経済 集中講義", requiredSets:[["政治経済集中講義"], ["政治", "集中講義"]], forbidden:["倫理"], coverUrl:"https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw4dd8adb9/281524/1107495498.jpg?sw=1150" },
  { subject:"情報", name:"藤原進之介の ゼロから始める情報I", isbn:"9784046055637", keyword:"ゼロから始める情報I", required:["ゼロから始める情報"], forbidden:[], coverUrl:"https://tshop.r10s.jp/book/cabinet/5637/9784046055637_1_27.jpg" },
  { subject:"情報", name:"マーク式基礎問題集 情報I", isbn:"9784777227358", keyword:"マーク式基礎問題集 情報I", required:["マーク式基礎問題集", "情報"], forbidden:[], coverUrl:"https://image.yodobashi.com/product/100/000/009/003/818/590/100000009003818590_10204_002.jpg" },
  { subject:"情報", name:"小船幹生の共通テスト情報Ⅰ プログラミング集中攻略", isbn:"9784010355176", keyword:"プログラミング集中攻略", required:["プログラミング集中攻略"], forbidden:[], coverUrl:"https://shop.r10s.jp/book/cabinet/5176/9784010355176_1_2.jpg" },
  { subject:"副教科", name:"きめる！共通テスト 化学基礎 改訂版", isbn:"9784053057525", keyword:"きめる 共通テスト 化学基礎", required:["きめる", "化学基礎"], forbidden:["物理基礎"], coverUrl:"https://tshop.r10s.jp/book/cabinet/7525/9784053057525_1_5.jpg" },
  { subject:"副教科", name:"きめる！共通テスト 物理基礎 改訂版", isbn:"9784053058133", keyword:"きめる 共通テスト 物理基礎", required:["きめる", "物理基礎"], forbidden:["化学基礎"], coverUrl:"https://tshop.r10s.jp/book/cabinet/8133/9784053058133_1_5.jpg" },
  { subject:"副教科", name:"短期攻略 大学入学共通テスト 化学基礎〈改訂版〉", isbn:"9784796123976", keyword:"短期攻略 共通テスト 化学基礎", required:["短期攻略", "化学基礎"], forbidden:["物理基礎"], coverUrl:"https://image.yodobashi.com/product/100/000/009/003/988/419/100000009003988419_10204.jpg" },
  { subject:"副教科", name:"短期攻略 大学入学共通テスト 物理基礎", isbn:"9784796123426", keyword:"短期攻略 共通テスト 物理基礎", required:["短期攻略", "物理基礎"], forbidden:["化学基礎"], coverUrl:"https://tshop.r10s.jp/book/cabinet/3426/9784796123426.jpg" },
  // 難関英作ハイ: Notion教材欄「難関大選抜 英作文ハイパートレーニング」。
  // 実書名は「大学入試 最難関大への英作文 ハイパートレーニング 新装版」
  // （桐原書店、大矢復、ISBN 9784342207792、NDL/版元目録で確認）。
  { subject:"英語", name:"大学入試 最難関大への英作文 ハイパートレーニング 新装版", isbn:"9784342207792", keyword:"最難関大への英作文 ハイパートレーニング", required:["最難関大", "英作文ハイパートレーニング"], forbidden:["和文英訳編", "自由英作文編"], aliases:["難関大選抜 英作文ハイパートレーニング"], coverUrl:"https://tshop.r10s.jp/book/cabinet/7792/9784342207792.jpg" },
  // 英記述: Notion教材欄は「記述式演習」だったが実書名は
  // 「大学入試 英語長文プラス 記述式トレーニング問題集」
  // （旺文社・宮下卓也、ISBN 9784010349700、旺文社公式で確認）。
  // Notion教材欄も正式名称に修正済み（2026-12-19）。
  // 2026-12-19 誤追加: ISBN検索の候補1件「大学入試 英語記述問題の
  // 最難関レベルを攻略する！」を無条件採用してしまったため、
  // 判別トークンを強め（英語長文プラス＋記述式トレーニング）、
  // 誤教材名を forbidden に明示。誤教材は WRONG_MATERIALS で削除対象。
  { subject:"英語", name:"大学入試 英語長文プラス 記述式トレーニング問題集", isbn:"9784010349700", keyword:"英語長文プラス 記述式トレーニング問題集", requiredSets:[["英語長文プラス", "記述式トレーニング"], ["記述式トレーニング問題集"]], forbidden:["速読トレーニング", "頻出テーマ", "英語記述問題", "最難関レベルを攻略"], aliases:["記述式演習"], originalIfNoExact:true, coverUrl:"https://tshop.r10s.jp/book/cabinet/9700/9784010349700_1_62.jpg" },
  // PASSLABO古文常識動画（YouTube、2026-12-19 本人「教材は必要じゃない？パスラボだよね」）。
  // 書籍ではないため forceOriginal でオリジナル教材として作成、受験・学習中。
  // 活動名「古文常識動画」の記録はこの教材の material_code に紐付ける。
  { subject:"国語", name:"PASSLABO 古文常識動画", forceOriginal:true, keyword:"PASSLABO 古文常識", required:["passlabo"], forbidden:[], aliases:["古文常識動画"], coverUrl:"https://i.ytimg.com/vi/NSJbOTR84WU/hqdefault.jpg" },
];

// 活動名 -> 紐付け教材（2026-12-19 本人確認）。記録投稿・Studyplusコード入力では
// 活動名自体の教材を作らず、紐付け先教材の material_code を使う。
// 解釈音読 -> 関正生の英文解釈ポラリス1 標準編（本棚既存）
// 助動詞 -> 古文レベル別問題集1 文法編（本棚既存）
// 古文常識動画 -> PASSLABO 古文常識動画（YouTube。オリジナル教材として追加対象）
const ACTIVITY_MATERIAL_LINKS = {
  "解釈音読": "関正生の英文解釈ポラリス1 標準編",
  "助動詞": "古文レベル別問題集1 文法編",
  "古文常識動画": "PASSLABO 古文常識動画",
};

// 追加対象から外す教材（計画表示で明示する）
const EXCLUDED_ADD_MATERIALS = [];

// 判別トークン照合。required（全て含む）か requiredSets（いずれか1組を全て含む）。
function matchesRequired(item, norm) {
  const sets = item.requiredSets ?? [item.required ?? []];
  return sets.some((set) => set.every((k) => norm.includes(normTitle(k))));
}
function requiredHitCount(item, norm) {
  const sets = item.requiredSets ?? [item.required ?? []];
  return Math.max(...sets.map((set) =>
    set.filter((k) => norm.includes(normTitle(k))).length));
}

function alreadyOnShelf(item, entries) {
  // 削除対象の間違い教材は「既に本棚」に数えない（2026-12-19 dry-run #26で
  // 英記述の誤教材が本棚にあるため正しい教材の追加計画が出なかった対策）。
  const shelfNorms = entries.filter((e) => !wrongMaterialReason(e))
    .map((e) => normTitle(e.material_title));
  const nameNorm = normTitle(item.name);
  if (shelfNorms.some((n) => n === nameNorm)) return true;
  // 別名（旧名・短縮名）は完全一致の時だけ既存とみなす
  // （短い別名の部分一致で別教材を既存扱いしないため）。
  if ((item.aliases ?? []).some((a) =>
    shelfNorms.some((n) => n === normTitle(a)))) return true;
  // 判別トークンを全て含み、除外トークンを含まない本棚教材があれば既存とみなす
  return shelfNorms.some((n) =>
    matchesRequired(item, n) &&
    !item.forbidden.some((k) => n.includes(normTitle(k))));
}

function judgeCandidates(item, candidates, shelfCodes, { isbnSearch = false } = {}) {
  // ISBN検索で候補が1件だけでも、判別トークンが1つも当たらなければ
  // 採用しない（2026-12-19 英記述でISBN検索が別教材1件だけを返し、
  // 無条件採用して誤追加したため。ISBN検索は曖昧一致で別教材を返す）。
  // 除外トークンに当たる場合も除く。採用しなければ通常判定へ落ち、
  // 候補0件扱いになって書名検索フォールバック／オリジナル作成に回る。
  if (isbnSearch && candidates.length === 1) {
    const n = normTitle(candidates[0].material_title);
    if (!WRONG_MATERIAL_CODES.has(candidates[0].material_code) &&
        !item.forbidden.some((k) => n.includes(normTitle(k))) &&
        requiredHitCount(item, n) > 0) {
      return shelfCodes.has(candidates[0].material_code)
        ? { kind: 'already', candidates }
        : { kind: 'common', candidate: candidates[0] };
    }
  }
  const pass = [], plausible = [];
  for (const c of candidates) {
    if (WRONG_MATERIAL_CODES.has(c.material_code)) continue;
    const n = normTitle(c.material_title);
    if (item.forbidden.some((k) => n.includes(normTitle(k)))) continue;
    if (matchesRequired(item, n)) pass.push(c);
    else if (requiredHitCount(item, n) > 0) plausible.push(c);
  }
  const fresh = pass.filter((c) => !shelfCodes.has(c.material_code));
  if (pass.length > 0 && fresh.length === 0) return { kind: 'already', candidates: pass };
  if (fresh.length === 1) return { kind: 'common', candidate: fresh[0] };
  if (fresh.length > 1) {
    // 正規化タイトルが完全一致するものが1件だけならそれを採る
    const exact = fresh.filter((c) => normTitle(c.material_title) === normTitle(item.name));
    if (exact.length === 1) return { kind: 'common', candidate: exact[0] };
    return { kind: 'ambiguous', candidates: fresh };
  }
  // originalIfNoExact: 判別トークンを全て満たす候補が無ければ、
  // 部分一致候補で曖昧止まりにせずオリジナル作成に回す（英記述。
  // ISBN/書名検索が別教材しか返さないことが確認済みのため）。
  if (plausible.length > 0 && !item.originalIfNoExact) return { kind: 'ambiguous', candidates: plausible };
  return { kind: 'original', candidates: [] };
}

async function searchMaterials(item, keyword, { token, fixture }) {
  if (fixture) {
    return fixture.search_results?.[keyword] ?? fixture.search_results?.[item.name] ?? [];
  }
  const query = new URLSearchParams({
    keyword,
    index: item.index ?? 'general_books',
    page: '1', per_page: '20', order: 'popularity',
  });
  const res = await apiJson('GET', `learning_materials?${query}`, { token });
  await sleep(intervalMs);
  return res?.learning_materials ?? [];
}

// 参考書はISBNで入れる（2026-12-19 本人指示、レビュー等が付くため）。
// ISBNがある教材はまずISBNで検索し、一意に決まればそれを採る。
// ISBN検索で候補0件の時だけ書名検索に落とす（その旨を計画に表示）。
async function planAdditions(entries, { token, fixture }) {
  const shelfCodes = new Set(entries.map((e) => e.material_code));
  const plan = [];
  for (const item of ADD_ROUTE_MATERIALS) {
    if (only && !item.name.includes(only)) continue;
    if (alreadyOnShelf(item, entries)) { plan.push({ item, kind: 'already' }); continue; }
    if (item.forceOriginal) { plan.push({ item, via:'original-course', kind:'original', candidates:[] }); continue; }
    let judged = null;
    let via = 'title';
    if (item.isbn) {
      const candidates = await searchMaterials(item, item.isbn, { token, fixture });
      judged = judgeCandidates(item, candidates, shelfCodes, { isbnSearch: true });
      via = 'isbn';
      if (judged.kind === 'original') judged = null; // ISBNで見つからなければ書名検索へ
    }
    if (!judged) {
      const candidates = await searchMaterials(item, item.keyword, { token, fixture });
      judged = judgeCandidates(item, candidates, shelfCodes);
      via = item.isbn ? 'title-fallback' : 'title';
    }
    plan.push({ item, via, ...judged });
  }
  return plan;
}

// オリジナル作成済み教材のISBN置き換え計画（dry-run表示のみが既定）。
// ISBNで既存教材が一意に見つかれば「既存教材を追加＋オリジナルを外す」候補。
// 学習記録は material_code に紐づくため、オリジナルを外すと
// その教材の記録が本棚表示から消える可能性がある（記録自体の削除可否は未確認）。
// そのため置き換え実行は --replace-originals 明示時のみ（workflowのmodeでは実行しない）。
async function planReplacements(entries, { token, fixture }) {
  const shelfCodes = new Set(entries.map((e) => e.material_code));
  const plan = [];
  for (const item of ADD_ROUTE_MATERIALS) {
    if (!item.isbn) continue;
    if (only && !item.name.includes(only)) continue;
    const original = entries.find((e) =>
      isOriginal(e) && [item.name, ...(item.aliases ?? [])]
        .some((n) => normTitle(e.material_title) === normTitle(n)));
    if (!original) continue;
    const candidates = await searchMaterials(item, item.isbn, { token, fixture });
    const judged = judgeCandidates(item, candidates, shelfCodes, { isbnSearch: true });
    plan.push({ item, original, ...judged });
  }
  return plan;
}

function printReplacementPlan(plan) {
  if (plan.length === 0) return;
  const count = (k) => plan.filter((x) => x.kind === k).length;
  console.log(`\nオリジナル教材のISBN置き換え計画: 置き換え可能 ${count('common')} 件 / ` +
    `曖昧 ${count('ambiguous')} 件 / ISBNで見つからない ${count('original') + count('already')} 件`);
  for (const x of plan) {
    if (x.kind === 'common') {
      console.log(`  [置き換え候補] [${x.item.subject}] ${x.item.name}（ISBN ${x.item.isbn}）<= ${x.candidate.material_title}`);
    } else if (x.kind === 'ambiguous') {
      console.log(`  [置き換えしない:曖昧] [${x.item.subject}] ${x.item.name} 候補: ${x.candidates.map((c) => c.material_title).join(' / ')}`);
    } else {
      console.log(`  [置き換え不可] [${x.item.subject}] ${x.item.name}（ISBN ${x.item.isbn} で既存教材が見つからない）`);
    }
  }
  console.log('注意: 置き換えでオリジナル教材を本棚から外すと、その教材に紐づく学習記録が');
  console.log('本棚表示から消える可能性があります（記録自体が消えるかは未確認）。');
  console.log('置き換えは --replace-originals 明示時のみ実行し、通常の apply では実行しません。');
}

function printAdditionPlan(plan) {
  const count = (k) => plan.filter((x) => x.kind === k).length;
  console.log(`\n教材追加計画（-> 受験）: 既存教材として追加 ${count('common')} 件 / ` +
    `オリジナル作成 ${count('original')} 件 / 曖昧で追加しない ${count('ambiguous')} 件 / 既に本棚 ${count('already')} 件`);
  for (const x of plan) {
    if (x.kind === 'common') console.log(`  [追加:既存${x.via === 'isbn' ? `:ISBN ${x.item.isbn}` : x.via === 'title-fallback' ? ':ISBNで見つからず書名検索' : ''}] [${x.item.subject}] ${x.item.name} <= ${x.candidate.material_title}`);
    else if (x.kind === 'original') console.log(`  [追加:オリジナル${coverUrlForItem(x.item) ? '+表紙設定' : ''}] [${x.item.subject}] ${x.item.name}（検索候補なし）`);
    else if (x.kind === 'ambiguous') console.log(`  [追加しない:曖昧] [${x.item.subject}] ${x.item.name} 候補: ${x.candidates.map((c) => c.material_title).join(' / ')}`);
    else console.log(`  [既に本棚] [${x.item.subject}] ${x.item.name}`);
  }
  for (const x of EXCLUDED_ADD_MATERIALS) {
    console.log(`  [追加対象外] [${x.subject}] ${x.name}（ISBN ${x.isbn}）: ${x.reason}`);
  }
}

// ---- 表紙画像（2026-12-19 本人「画像設定してくれ」） ----
// ルート内オリジナルのうち、表紙画像を確実に特定できた6件だけURLを持つ。
// 講座（飛翔・真髄・河野塾通史/演習）は提供元ロゴ、リスパスは
// App Storeアイコン（実行時にiTunes lookupで解決）を設定する
// （2026-12-19 本人「東進と河野塾の講座は必要」「リスパスは画像だけ追加」）。
// ルート外の間違い教材（削除対象）には表紙を設定しない（planCoversで除外）。
// 既存教材（common）は表紙付きのはずなので対象外（有無の確認表示のみ）。
const COVER_IMAGE_URLS = {
  'まる暗記ゼロのイディオムマスター':
    'https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw27739cd7/281513/1107039503.jpg?sw=1150',
  '関正生の英文解釈ポラリス1 標準編':
    'https://tshop.r10s.jp/book/cabinet/2390/9784046062390_1_2.jpg', // KADOKAWA CDNは403のため楽天ブックス画像
  '大学入試英作文ハイパートレーニング 和文英訳編':
    'https://tshop.r10s.jp/book/cabinet/7785/9784342207785_1_3.jpg',
  '基礎英作文問題精講':
    'https://tshop.r10s.jp/book/cabinet/9656/9784010349656_1_2.jpg',
  '共通テスト 英語[リスニング]の点数が面白いほど取れる本':
    'https://tshop.r10s.jp/book/cabinet/2444/9784046062444_1_2.jpg', // 同上
  '日本史標準問題精講':
    'https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw55cfc5b5/281205/1102699629.JPG?sw=1150',
  // 旧追加名（Bが余分）で作られたオリジナルにも同じ表紙を当てる
  '日本史B標準問題精講':
    'https://7net.omni7.jp/dw/image/v2/BLHS_PRD/on/demandware.static/-/Sites-book-m-catalog/ja_JP/dw55cfc5b5/281205/1102699629.JPG?sw=1150',
};

// 講座・アプリの画像（タイトル部分一致で判定）
// imo2023.jp は fetch timeout のため Wikimedia の東進ロゴに変更（2026-12-19確認200）
const TOSHIN_LOGO_URL = 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/68/Toshin%E3%83%AD%E3%82%B4.jpg/250px-Toshin%E3%83%AD%E3%82%B4.jpg';
const KONO_LOGO_URL = 'https://konojyuku.com/media/img/common/logo2.png';
// リスパス（App Store id6467176169）のアイコンは実行時に解決する
const RISUPASU_ICON = 'itunes-icon:6467176169';

// 追加項目の表紙URL（coverUrl、無ければ講座ロゴ）
function coverUrlForItem(item) {
  if (item.coverUrl) return item.coverUrl;
  const n = normTitle(item.name);
  if (n.includes(normTitle('飛翔')) || n.includes(normTitle('数学の真髄'))) return TOSHIN_LOGO_URL;
  if (n.includes(normTitle('河野塾')) || n.includes(normTitle('徹底基礎講座'))) return KONO_LOGO_URL;
  return null;
}

function coverUrlFor(entry) {
  const byNorm = new Map(Object.entries(COVER_IMAGE_URLS).map(([t, u]) => [normTitle(t), u]));
  const exact = byNorm.get(normTitle(entry.material_title));
  if (exact) return exact;
  const n = normTitle(entry.material_title);
  // 追加リストの正式名称・別名と一致するオリジナルには、その表紙URLを当てる
  const byName = ADD_ROUTE_MATERIALS.find((item) => coverUrlForItem(item) &&
    [item.name, ...(item.aliases ?? [])].some((t) => normTitle(t) === n));
  if (byName) return coverUrlForItem(byName);
  // 判別トークンで一意に決まる場合だけ当てる（巻・編の取り違え防止）
  const byTokens = ADD_ROUTE_MATERIALS.filter((item) => coverUrlForItem(item) &&
    matchesRequired(item, n) &&
    !item.forbidden.some((k) => n.includes(normTitle(k))));
  if (byTokens.length === 1) return coverUrlForItem(byTokens[0]);
  if (n.includes(normTitle('飛翔')) || n.includes(normTitle('数学の真髄'))) return TOSHIN_LOGO_URL;
  if (n.includes(normTitle('河野塾')) || n.includes(normTitle('徹底基礎講座'))) return KONO_LOGO_URL;
  return null;
}

async function resolveCoverUrl(url) {
  if (!url.startsWith('itunes-icon:')) return url;
  const id = url.slice('itunes-icon:'.length);
  const res = await fetch(`https://itunes.apple.com/lookup?id=${id}&country=JP`);
  if (!res.ok) throw new Error(`iTunes lookup HTTP ${res.status}`);
  const json = await res.json();
  const art = json?.results?.[0]?.artworkUrl512 ?? json?.results?.[0]?.artworkUrl100;
  if (!art) throw new Error('iTunes lookup にアイコンURLがありません');
  return art;
}

function planCovers(entries) {
  // オリジナル教材のみ。既存教材（common、リスパス含む）は
  // update_image が403で画像変更不可のため対象外（2026-12-19実測）。
  // 真髄・河野塾演習は追加された次回実行でここに入り、ロゴが設定される。
  const targets = entries.filter((e) =>
    !wrongMaterialReason(e) && isOriginal(e));
  const plan = targets.map((e) => {
    const hasImage = Boolean(e.material_image_url || e.material_image_preset_name || e.cover_image_url);
    const url = coverUrlFor(e);
    const kind = hasImage ? 'already' : url ? 'set' : 'no-url';
    return { entry: e, url, kind };
  });
  const planned = new Set(plan.map((x) => x.entry.material_code));
  const commonNoImage = entries.filter((e) =>
    !isOriginal(e) && !planned.has(e.material_code) &&
    !e.material_image_url && !e.material_image_preset_name && !e.cover_image_url);
  return { plan, commonNoImage };
}

function printCoverPlan({ plan, commonNoImage }) {
  const count = (k) => plan.filter((x) => x.kind === k).length;
  console.log(`\n表紙画像計画（対象 ${plan.length} 件）: 設定 ${count('set')} 件 / ` +
    `設定済み ${count('already')} 件 / 画像URLなしで設定しない ${count('no-url')} 件`);
  for (const x of plan) {
    if (x.kind === 'set') console.log(`  [表紙設定] ${x.entry.material_title} <= ${x.url}`);
    else if (x.kind === 'already') console.log(`  [表紙設定済み] ${x.entry.material_title}`);
    else console.log(`  [表紙なし:URL未特定] ${x.entry.material_title}`);
  }
  console.log(`既存教材（common）で画像フィールドが空のもの: ${commonNoImage.length} 件（対象外・確認のみ）`);
}

// ---- 本棚削除計画（2026-12-19 本人指示・指摘） ----
// (a) 「共通テスト対策【実践】〜」は教材ではなく期間表示のため外す。
// (b) Notionルート（親タスク無し+開始日あり、教材66件）に無いのに
//     旧追加リストで入れてしまった教材は「間違い」として外す。
//     根拠は2026-12-19のNotion再取得（68件=教材66+課題・後期中間②）で、
//     下記16種はいずれもルートに存在しない。似た名前のルート教材は残す:
//     文系プラチカ（プラチカIIIとは別）、日本史標準問題精講、
//     共テリスニング面白いほど（面白いL）、基礎英作文（基礎英文法とは別）。
// tokens: 正規化タイトルが全て含む場合に一致。forbidden: 含んだら除外。
// 間違い16件＋期間表示4件を1件ずつ明示列挙する（2026-12-19 dry-run #15で
// 削除計画が共テ対策4件だけになったため、表記ゆれの代替トークンも持つ）。
// tokenSets: いずれか1組の全トークンを正規化タイトルが含めば一致。
// forbidden: 含んだら除外（似たルート教材を守る）。
// 実本棚で確認済みの誤教材 material_code（タイトル表記が変わっても削除対象にする。
// 2026-12-19 dry-run #27で追加0・削除0だったため、タイトル照合だけに頼らない）
const WRONG_MATERIAL_CODES = new Set([
  '1b58e3a1-cd8d-4495-9fb0-7a1f48fbfb7f', // 大学入試 英語記述問題の最難関レベルを攻略する！
]);
const WRONG_MATERIALS = [
  // 期間表示4件
  { label:'共通テスト対策【実践】英語長文（期間表示）', tokenSets:[['共通テスト対策実践','英語長文']] },
  { label:'共通テスト対策【実践】歴史総合、日本史探究（期間表示）', tokenSets:[['共通テスト対策実践','日本史']] },
  { label:'共通テスト対策【実践】倫理、政治・経済（期間表示）', tokenSets:[['共通テスト対策実践','倫理']] },
  { label:'共通テスト対策【実践】情報I（期間表示）', tokenSets:[['共通テスト対策実践','情報']] },
  { label:'共通テスト対策【実践】系（期間表示）', tokenSets:[['共通テスト対策実践']] },
  // ルート外16件
  { label:'基礎英文法問題精講（ルート外）', tokenSets:[['基礎英文法']], forbidden:['基礎英作文'] },
  { label:'英単語ターゲット1900（ルート外）', tokenSets:[['ターゲット1900']] },
  { label:'合格る計算 数学I・A・II・B（ルート外）', tokenSets:[['合格る計算','ia'],['うかる計算','ia'],['合格','計算','数学ia']] },
  { label:'合格る計算 数学III（ルート外）', tokenSets:[['合格る計算','iii'],['うかる計算','iii'],['合格','計算','iii'],['合格る計算'],['うかる計算']] },
  { label:'大学入試数学の基本事項完全習得編（ルート外）', tokenSets:[['基本事項完全習得']] },
  { label:'文系の数学 重要事項完全習得編（ルート外）', tokenSets:[['文系の数学','重要事項'],['重要事項完全習得']] },
  { label:'理系数学の良問プラチカ 数学III（ルート外）', tokenSets:[['プラチカ数学iii'],['プラチカ','数学3'],['理系数学の良問プラチカ']], forbidden:['文系'] },
  { label:'共通テスト 国語[現代文]の点数が面白いほど取れる本（ルート外）', tokenSets:[['現代文','面白いほど'],['現代文','面白い']] },
  { label:'共通テスト 古文・漢文の点数が面白いほど取れる本（ルート外）', tokenSets:[['古文','漢文','面白い']] },
  { label:'古文上達 読解と演習56（ルート外）', tokenSets:[['古文上達']] },
  { label:'漢文早覚え速答法（ルート外）', tokenSets:[['漢文早覚え']] },
  { label:'時代と流れで覚える！日本史B用語（ルート外）', tokenSets:[['時代と流れ','日本史']] },
  { label:'時代と流れで覚える！世界史B用語（ルート外）', tokenSets:[['時代と流れ','世界史'],['時代と流れ']] },
  { label:'世界史標準問題精講（ルート外）', tokenSets:[['世界史','標準問題精講']] },
  { label:'倫理、政治・経済標準問題精講（ルート外）', tokenSets:[['倫理','政治','経済','標準問題精講'],['倫理政経','標準問題精講']] },
  { label:'情報I 標準問題精講（ルート外）', tokenSets:[['情報i','標準問題精講'],['情報','標準問題精講']] },
  // 英記述の誤追加（2026-12-19 apply #25）。正しい教材は
  // 「大学入試 英語長文プラス 記述式トレーニング問題集」で別物。
  { label:'大学入試 英語記述問題の最難関レベルを攻略する！（英記述の誤追加）', tokenSets:[['英語記述問題','最難関レベルを攻略'],['英語記述問題'],['最難関レベルを攻略']], forbidden:['記述式トレーニング','英語長文プラス'] },
];

function wrongMaterialReason(entry) {
  if (WRONG_MATERIAL_CODES.has(entry.material_code)) {
    return '大学入試 英語記述問題の最難関レベルを攻略する！（英記述の誤追加・material_code一致）';
  }
  const n = normTitle(entry.material_title);
  const hit = WRONG_MATERIALS.find((w) =>
    !(w.forbidden ?? []).some((t) => n.includes(normTitle(t))) &&
    (w.tokenSets ?? [w.tokens]).some((set) =>
      set.every((t) => n.includes(normTitle(t)))));
  return hit ? hit.label : null;
}

function planRemovals(entries) {
  return entries
    .map((e) => ({ entry: e, reason: wrongMaterialReason(e) }))
    .filter((x) => x.reason)
    .map((x) => ({ ...x.entry, _removalReason: x.reason }));
}

function printRemovalPlan(removals) {
  console.log(`\n本棚削除計画（期間表示＋Notionルート外の間違い教材）: ${removals.length} 件`);
  for (const e of removals) {
    console.log(`  [削除対象] ${e.material_title}（現在: ${e.category_name || 'なし'} / ${isOriginal(e) ? 'オリジナル' : '既存教材'} / 理由: ${e._removalReason}）`);
  }
}

const FOLDERS = ['受験', '学校教材', '模試', 'スタサプ', '読書・その他', '資格試験'];

// 旧フォルダー -> 新フォルダー（統合・改名の対象）
// 本人指示（2026-12-18）: 今やってる/これからは分けず「受験」に統合、
// 「学校」は「学校教材」、「読書・その他」「模試」「スタサプ」はそのまま、
// 「資格試験」を作って英検を入れる。
// 「今やる」「一橋」「読書」は、もし実在した場合だけの旧名エイリアス
// （存在しなければ計画に出ない）。
const LEGACY_FOLDERS = {
  '一橋・今やってる': '受験',
  '一橋・これから': '受験',
  '学校': '学校教材',
  '今やる': '受験',
  '一橋': '受験',
  '読書': '読書・その他',
};
// 改名（PUT）で移せる組み合わせ: 旧名 -> 新名。
// 改名対象フォルダーの中身は移動として数えない（そのまま新名になる）。
// 「一橋・これから」は統合先「受験」が改名で出来た後、
// 明確な分だけ教材移動し、空になれば削除候補
// （本人判断待ちが残れば削除しない）。
const RENAMES = [
  ['一橋・今やってる', '受験'],
  ['今やる', '受験'],
  ['一橋', '受験'],
  ['学校', '学校教材'],
  ['読書', '読書・その他'],
];
// 無ければ作成（POST）するフォルダー（移動先が必ず存在するように全構成分）
const CREATE_FOLDERS = FOLDERS;

// 動かさない教材（判定より優先）
const SKIP_PATTERNS = [
  /^(英語|数学|国語|理科|社会|情報)$/, // 汎用名
  /anki\s*日本史/i,
  /共通テスト赤本|過去問/,
  /モノグサ/,
  /CNN/i,
  /^TED$/i,
  /mikan/i,
  /DMM英会話/,
  /チャート式基礎/, // 青チャートかどうか不明なため
];

// 既にフォルダー内でも動かす例外: [タイトルパターン, 移動先]
const OVERRIDES = [
  [/Heartening English Communication/i, '学校教材'],
];

// 振り分け基準（上から順に判定）
const RULES = [
  ['スタサプ', [/スタディサプリ/]],
  ['模試', [/進研模試/, /東進模試/, /共通テスト.*模試/, /模試/]],
  ['受験', [
    /LEAP/i,
    /ポラリス\s*1|ポラリス1/,
    /アクセス基本/,
    /古文レベル別問題集\s*1|古文レベル別問題集1/,
    /英語長文レベル別/,
    /大学入試レベル別英語長文/,
    /ぐんぐん/,
    /飛翔/,
    /基礎英作文/,
    /はじめからていねいに/,
    /古文ベーシック/,
    /青チャート/,
    /日本史一問一答/,
    /河野塾|徹底基礎講座\s*日本史|日本史\s*通史/,
    /入試現代文へのアクセス|アクセス.*基本編/,
    /ゼロから覚醒はじめよう現代文/,
    /上級現代文/,
    /八澤のたった6時間で古典文法/,
    /ポラリス\s*2|ポラリス2/,
    /英作ハイ和文/,
    /現代文読解力の開発講座/,
    /ステップ古文/,
    /古文レベル別(④|4)/,
    /漢文.*ステップアップ|ステップアップノート/,
    /数学の真髄/,
    /1対1対応/,
    /日本史標準問題精講|日本史標問/,
    /ゼロから始める情報/,
    /プログラミング集中攻略/,
  ]],
  ['学校教材', [
    /EARTHRISE/i,
    /Follow Up/i,
    /Focus on Listening/i,
    /(^|\s)(EC|現国|言文|論表)\s*MM|MM$/,
    /サクシード/,
    /ニューグローバル/,
    /テスト直し/,
    /Aim High/i,
    /詳説日本史/,
    /エクセル化学/,
    /保健体育/,
    /体育スライド/,
    /Heartening/i,
    /Approach to SDGs/i,
    /Reading\s*Fla/i, // Reading Flash / FlaStage 表記ゆれ
    /WORDBOX/i,
    /Active Listening/i,
    /英語の発音ノート/,
    /ライティングメソッド/,
    /構文IV/,
    /ニューアチーブ/,
    /生物レポート/,
    /物理基礎ワークシート/,
    /セミナー物理基礎/,
    /歴史総合/,
    /^公共$/,
    /^生物基礎$/,
  ]],
  ['読書・その他', [
    /宿わたる教室|366日|告白撃|白鷺立つ|灰原くんの強くて青春ニューゲーム|ブレイクショットの軌跡|近畿地方のある場所について/,
    /^(つぶやき|作業|進路学習|遊び|睡眠学)$/,
  ]],
];

// 表記ゆれ正規化: 全角英数字→半角など（NFKC）。判定は正規化後タイトルで行う。
const normalize = (t) => (t ?? '').normalize('NFKC');
// カテゴリ名の照合用正規化。APIのカテゴリ一覧と教材側 category_name で
// 空白・全半角がずれても同一フォルダーとして扱う
// （ずれていると改名対象の中身まで移動計画に数えてしまうため）。
const normCat = (t) => normalize(t).trim().replace(/\s+/g, '');

// 振り分け先が曖昧な教材（2026-12-18 本人指示「勝手に判断せんといてね」）。
// 勝手に決めず、候補と理由を一覧にして本人判断待ちにする。
// [パターン, 候補, 理由]
const AMBIGUOUS = [
  [/現代文読解の基礎講義/, '受験 / 学校教材', '受験用基礎教材だが現在の学習計画に明記なし（霜栄系か未確認）'],
  [/八澤のたった3時間で古文読解/, '受験 / 学校教材', '古文読解の基礎教材だが計画に明記なし'],
  [/大学入試全レベル問題集古文/, '受験 / 学校教材', '受験用問題集だが計画に明記なし'],
  [/品詞分解と逐語訳/, '受験 / 学校教材', '古文基礎教材だが計画に明記なし'],
  [/古文単語330/, '受験 / 学校教材', 'Anki化済み古文単語。受験向けだが計画教材か不明'],
  [/現代文100字要約/, '受験 / 学校教材', '要約ドリル。計画に明記なし'],
  [/入門問題精講/, '受験 / 学校教材', '数学II・B入門。青チャートと役割が重なるか不明'],
  [/入試頻出漢字/, '受験 / 学校教材', '漢字・語彙教材。計画に明記なし'],
  [/体系古典文法/, '受験 / 学校教材', '古典文法教材。計画に明記なし'],
  [/古典文法必修ノート/, '受験 / 学校教材', '古典文法教材。計画に明記なし'],
  [/論理エンジン/, '受験 / 学校教材', '現代文教材。計画に明記なし'],
  [/高校対応数学/, '受験 / 学校教材', '数学IA上級。計画に明記なし'],
];

function classify(rawTitle, currentCategory = '') {
  const title = normalize(rawTitle);
  // テスト直しカテゴリは全件 学校教材
  if (normCat(currentCategory) === 'テスト直し') return { action: 'move', folder: '学校教材' };
  // 資格試験（英検等）は「過去問」skip より優先して 資格試験 へ
  if (/英検/.test(title)) return { action: 'move', folder: '資格試験' };
  for (const p of SKIP_PATTERNS) if (p.test(title)) return { action: 'skip', reason: '動かさない指定' };
  for (const [p, candidates, reason] of AMBIGUOUS) {
    if (p.test(title)) return { action: 'ambiguous', candidates, reason };
  }
  for (const [folder, patterns] of RULES) {
    for (const p of patterns) if (p.test(title)) return { action: 'move', folder };
  }
  return { action: 'unknown', reason: '判定基準なし' };
}

// categories: [{user_category_id, category_name, category_color}]
// 構成変更計画: 改名できる旧フォルダーは改名し、その中の教材は動かさない。
// 改名できない（統合先が既にある等）旧フォルダーの教材は移動する。
function planStructure(categories) {
  const byName = new Map(categories.map((c) => [normCat(c.category_name), c]));
  const renames = [], creates = [], renamedFrom = new Set();
  const willExist = new Set(byName.keys());
  for (const [from, to] of RENAMES) {
    if (byName.has(normCat(from)) && !willExist.has(normCat(to))) {
      const cat = byName.get(normCat(from));
      renames.push({ from: cat.category_name, to, id: cat.user_category_id, color: cat.category_color });
      renamedFrom.add(normCat(from));
      willExist.add(normCat(to));
    }
  }
  const fallbackColor = categories.find((c) => c.category_color)?.category_color ?? '';
  for (const name of CREATE_FOLDERS) {
    if (!willExist.has(normCat(name))) {
      creates.push({ name, color: fallbackColor });
      willExist.add(normCat(name));
    }
  }
  // 実行後に空になる旧カテゴリ（削除候補。実削除は再取得で空確認後）
  const deleteCandidates = Object.keys(LEGACY_FOLDERS)
    .filter((name) => byName.has(normCat(name)) && !renamedFrom.has(normCat(name)))
    .map((name) => ({ name: byName.get(normCat(name)).category_name, id: byName.get(normCat(name)).user_category_id }));
  return { renames, creates, deleteCandidates, renamedFrom };
}

function planMoves(entries, renamedFrom = new Set()) {
  const moves = [], already = [], skipped = [], unknown = [], ambiguous = [];
  const folderSet = new Set(FOLDERS.map(normCat));
  for (const e of entries) {
    if (wrongMaterialReason(e)) { skipped.push(e); continue; }
    const title = e.material_title ?? '';
    const current = e.category_name ?? '';
    const currentNorm = normCat(current);
    const override = OVERRIDES.find(([p]) => p.test(normalize(title)));
    if (override && currentNorm !== normCat(override[1])) {
      moves.push({ entry: e, from: current || '(なし)', to: override[1] });
      continue;
    }
    // 本人の明示指示は既存フォルダー内でも優先:
    // 英検は「資格試験」へ、LEAP等の受験向けは学校教材ではなく「受験」へ。
    if (/英検/.test(normalize(title)) && currentNorm !== '資格試験') {
      moves.push({ entry: e, from: current || '(なし)', to: '資格試験' });
      continue;
    }
    if (/LEAP/i.test(normalize(title)) && currentNorm === '学校教材') {
      moves.push({ entry: e, from: current, to: '受験' });
      continue;
    }
    // 旧フォルダー内:
    // - 改名対象フォルダーの中身は移動に数えない（改名でそのまま新名になる）。
    // - ただし判定が明確で統合先と違う教材（学校内のLEAP等）は判定先へ移動。
    // - 改名できない旧フォルダー（一橋・これから等）は、明確な分だけ統合先へ移動。
    // - 曖昧教材は統合でも勝手に決めず本人判断待ち（旧フォルダーに残るため
    //   そのフォルダーは空にならず削除されない）。
    if (currentNorm in LEGACY_FOLDERS) {
      const target = LEGACY_FOLDERS[currentNorm];
      const amb = AMBIGUOUS.find(([pat]) => pat.test(normalize(title)));
      if (amb && !renamedFrom.has(currentNorm)) {
        ambiguous.push({ entry: e, candidates: amb[1], reason: amb[2] });
        continue;
      }
      const c = classify(title, current);
      if (c.action === 'move' && normCat(c.folder) !== normCat(target)) {
        moves.push({ entry: e, from: current, to: c.folder });
      } else if (renamedFrom.has(currentNorm)) {
        already.push(e);
      } else {
        moves.push({ entry: e, from: current, to: target });
      }
      continue;
    }
    if (folderSet.has(currentNorm)) { already.push(e); continue; }
    const c = classify(title, current);
    if (c.action === 'move') moves.push({ entry: e, from: current || '(なし)', to: c.folder });
    else if (c.action === 'skip') skipped.push(e);
    else if (c.action === 'ambiguous') ambiguous.push({ entry: e, candidates: c.candidates, reason: c.reason });
    else unknown.push(e);
  }
  return { moves, already, skipped, unknown, ambiguous };
}

function flattenBookshelf(json) {
  const groups = json?.bookshelf_entries ?? {};
  const entries = [];
  for (const key of ['in_progress', 'open', 'closed']) {
    for (const e of groups[key] ?? []) entries.push({ ...e, _group: key });
  }
  // 形が想定と違う場合の保険: material_code を持つオブジェクトを全部拾う
  if (entries.length === 0) {
    const seen = new Set();
    const walk = (node) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        if (node.material_code && !seen.has(node.material_code)) {
          seen.add(node.material_code);
          entries.push(node);
        }
        Object.values(node).forEach(walk);
      }
    };
    walk(json);
  }
  return entries;
}

function entryStatus(entry) {
  return entry._group ?? entry.status ?? 'in_progress';
}

function buildShelfBody(entry, folder, statusOverride = null) {
  const type = isOriginal(entry) ? 'original' : 'common';
  const body = {
    material_code: entry.material_code,
    unit: entry.unit ?? '',
    status: statusOverride ?? entry.status ?? entry._group ?? 'in_progress',
    category_name: folder,
    runtimeType: type,
  };
  if (type === 'original') body.material_title = entry.material_title ?? '';
  return body;
}

// スタンバイ（status=open）全部を学習中（in_progress）へ切り替える計画。
// カテゴリ移動する教材は移動リクエストで同時に切り替えるので、
// ここでは移動しない分だけを個別切り替え対象として返す。
// 改名対象カテゴリ内の教材は、改名後のカテゴリ名で送る
// （旧名で送ると旧カテゴリが復活しかねないため）。
function planStandby(entries, targetMoves, renames) {
  const renameTo = new Map(renames.map((r) => [normCat(r.from), r.to]));
  const movingCodes = new Set(targetMoves.map((m) => m.entry.material_code));
  const standby = entries.filter((e) =>
    entryStatus(e) === 'open' && !wrongMaterialReason(e));
  const withMove = standby.filter((e) => movingCodes.has(e.material_code));
  const alone = standby
    .filter((e) => !movingCodes.has(e.material_code))
    .map((e) => ({
      entry: e,
      category: renameTo.get(normCat(e.category_name ?? '')) ?? e.category_name ?? '',
    }));
  return { standby, withMove, alone };
}

// ---- CLI ----
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const apply = args.includes('--apply');
const fixturePath = opt('--fixture', null);
const limit = Number(opt('--limit', '20'));
const intervalMs = Number(opt('--interval', '1500'));
const only = opt('--only', null);
const report = args.includes('--report');

function baseHeaders(token) {
  const h = {
    'Content-Type': 'application/json; charset=utf-8',
    'Client-Service': 'Studyplus',
    'Stpl-Client-SP2': '1',
  };
  if (token) h.Authorization = `OAuth ${token}`;
  return h;
}

async function apiJson(method, path, { token, body } = {}) {
  const res = await fetch(`${API_BASE}/${path}`, {
    method,
    headers: baseHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`${method} /2/${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// 表紙画像アップロード（multipart、フィールド名 image、JPEG）
async function apiUploadImage(path, { token, imageUrl }) {
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) {
    const err = new Error(`表紙画像の取得失敗 HTTP ${imgRes.status}: ${imageUrl}`);
    err.status = imgRes.status;
    throw err;
  }
  const buf = await imgRes.arrayBuffer();
  const form = new FormData();
  const ct = imgRes.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  const ext = ct === 'image/png' ? 'png' : 'jpg';
  form.append('image', new Blob([buf], { type: ct }), `cover.${ext}`);
  const headers = baseHeaders(token);
  delete headers['Content-Type']; // multipart の boundary は fetch が付ける
  const res = await fetch(`${API_BASE}/${path}`, { method: 'POST', headers, body: form });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`POST /2/${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return text;
}

async function login() {
  const missing = ['STUDYPLUS_EMAIL', 'STUDYPLUS_PASSWORD'].filter((n) => !process.env[n]);
  const consumer = await loadConsumer();
  if (!consumer.key) missing.push('STUDYPLUS_CONSUMER_KEY');
  if (!consumer.secret) missing.push('STUDYPLUS_CONSUMER_SECRET');
  if (missing.length > 0) {
    console.error(`Missing environment variable(s): ${missing.join(', ')}`);
    console.error('Set them in the shell or as GitHub Actions secrets.');
    console.error('Offline check: node organize.mjs --dry-run --fixture sample.json');
    process.exit(2);
  }
  const json = await apiJson('POST', 'client_auth', {
    body: {
      consumer_key: consumer.key,
      consumer_secret: consumer.secret,
      username: process.env.STUDYPLUS_EMAIL,
      password: process.env.STUDYPLUS_PASSWORD,
    },
  });
  if (!json?.access_token) throw new Error('login response had no access_token');
  return { token: json.access_token, username: json.username };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 実行コード特定用バナー（ログで版を確認できるように）
  console.log(`organize.mjs version: restructure-20261218d+routecheck+addmaterials+studying+cover+isbn+unshelf+routefix20261219+wrongfix20261219+shinzui20261219+courses20261219+coverfix20261219+isbn33-20261219+nankan20261219+eikijutsu20261219+passlabo20261219+eikijutsufix20261219+eikijutsufix2-20261219+eikijutsufix3-20261219 / FOLDERS=${FOLDERS.join(',')} / RENAMES=${RENAMES.map(([a, b]) => `${a}->${b}`).join(', ')}`);
  let json, token = null, username = null;
  if (fixturePath) {
    json = JSON.parse(await readFile(fixturePath, 'utf8'));
    console.log(`Fixture: ${fixturePath}（オフライン、送信なし）`);
  } else {
    ({ token, username } = await login());
    console.log(`Logged in as ${username ?? '(username not returned)'}.`);
    const query = new URLSearchParams({
      username: username ?? '',
      include_categories: 'true',
      include_drill: 'true',
    });
    json = await apiJson('GET', `bookshelf_entries?${query}`, { token });
  }

  const categoryObjs = json?.categories ?? [];
  const categories = categoryObjs.map((c) => c.category_name);
  const entries = flattenBookshelf(json);
  console.log(`本棚 ${entries.length} 件 / カテゴリ: ${categories.join('、') || '(取得できず)'}`);

  const structure = planStructure(categoryObjs);
  console.log('\nフォルダー構成変更の計画:');
  for (const r of structure.renames) console.log(`  改名: ${r.from} -> ${r.to}（中の教材はそのまま）`);
  for (const c of structure.creates) console.log(`  作成: ${c.name}`);
  for (const d of structure.deleteCandidates) console.log(`  削除候補（空確認後）: ${d.name}`);
  if (structure.renames.length + structure.creates.length + structure.deleteCandidates.length === 0) {
    console.log('  なし（既に新構成）');
  }

  const { moves, already, skipped, unknown, ambiguous } = planMoves(entries, structure.renamedFrom);
  const targetMoves = only ? moves.filter((m) => (m.entry.material_title ?? '').includes(only)) : moves;
  const standbyEntries = only
    ? entries.filter((e) => (e.material_title ?? '').includes(only))
    : entries;
  const standbyPlan = planStandby(standbyEntries, targetMoves, structure.renames);

  console.log(`\n移動計画 ${targetMoves.length} 件（全体では ${moves.length} 件）:`);
  const byFolder = {};
  for (const m of targetMoves) {
    byFolder[m.to] = (byFolder[m.to] ?? 0) + 1;
    console.log(`  ${m.entry.material_title} : ${m.from} -> ${m.to}`);
  }
  console.log('移動先別:', Object.entries(byFolder).map(([k, v]) => `${k} ${v}`).join(' / ') || 'なし');
  const renamedCount = entries.filter((e) => structure.renamedFrom.has(normCat(e.category_name ?? ''))).length;
  if (renamedCount > 0) console.log(`改名でそのまま移る分（移動計画には含めない）: ${renamedCount} 件`);
  console.log(`既にフォルダー内 ${already.length} 件 / 動かさない ${skipped.length} 件 / 本人判断待ち ${ambiguous.length} 件 / 判定なし ${unknown.length} 件`);
  const folderCounts = {};
  for (const e of entries) folderCounts[e.category_name || '(なし)'] = (folderCounts[e.category_name || '(なし)'] ?? 0) + 1;
  console.log('現在のフォルダー別件数:', Object.entries(folderCounts).map(([k, v]) => `${k} ${v}`).join(' / '));
  if (skipped.length > 0) {
    console.log('動かさない指定:');
    for (const e of skipped) console.log(`  ${e.material_title}（現在: ${e.category_name || 'なし'}）`);
  }
  if (report) routeCheck(entries);
  if (report) {
    console.log('\n全教材一覧（教材名\tmaterial_code\tカテゴリ）:');
    for (const e of entries) console.log(`  ${e.material_title}\t${e.material_code}\t${e.category_name || ''}`);
  }
  if (ambiguous.length > 0) {
    console.log('本人判断待ち（曖昧なため動かさない）:');
    for (const a of ambiguous) {
      console.log(`  ${a.entry.material_title}（現在: ${a.entry.category_name || 'なし'}）候補: ${a.candidates} / 理由: ${a.reason}`);
    }
  }
  if (unknown.length > 0) {
    console.log('判定なし（動かさない）:');
    for (const e of unknown) console.log(`  ${e.material_title}（現在: ${e.category_name || 'なし'}）`);
  }

  console.log(`\nスタンバイ→学習中 計画 ${standbyPlan.standby.length} 件` +
    `（うち移動と同時 ${standbyPlan.withMove.length} 件 / 切り替えのみ ${standbyPlan.alone.length} 件）:`);
  for (const e of standbyPlan.standby) {
    console.log(`  ${e.material_title}（現在: ${e.category_name || 'なし'}）`);
  }

  const additionPlan = await planAdditions(entries, { token, fixture: fixturePath ? json : null });
  printAdditionPlan(additionPlan);

  const replacementPlan = await planReplacements(entries, { token, fixture: fixturePath ? json : null });
  printReplacementPlan(replacementPlan);

  const coverPlan = planCovers(entries);
  printCoverPlan(coverPlan);

  const removals = planRemovals(entries);
  printRemovalPlan(removals);

  if (!apply) {
    console.log('\nDRY RUN — 送信していません。実行は --apply（--limit / --interval / --only で調整）。');
    console.log('注意: test1（--limit 1）でも構成変更は全部実行されるため、追加のテストには使わない。');
    return;
  }
  if (fixturePath) {
    console.error('--fixture と --apply は併用できません。');
    process.exit(2);
  }

  // 構成変更を先に実行: 改名（PUT）-> 作成（POST）
  for (const r of structure.renames) {
    try {
      await apiJson('PUT', `user_categories/${r.id}`, {
        token, body: { category_color: r.color ?? '', category_name: r.to },
      });
      console.log(`改名完了: ${r.from} -> ${r.to}`);
    } catch (err) {
      console.error(`停止: カテゴリ改名 ${r.from} -> ${r.to} でエラー。${err.message}`);
      process.exit(1);
    }
    await sleep(intervalMs);
  }
  for (const c of structure.creates) {
    try {
      await apiJson('POST', 'user_categories', {
        token, body: { category_color: c.color ?? '', category_name: c.name },
      });
      console.log(`作成完了: ${c.name}`);
    } catch (err) {
      console.error(`停止: カテゴリ作成 ${c.name} でエラー。${err.message}`);
      process.exit(1);
    }
    await sleep(intervalMs);
  }

  const batch = targetMoves.slice(0, limit);
  const standbyBatch = standbyPlan.alone.slice(0, Math.max(0, limit - batch.length));
  const addBatch = additionPlan
    .filter((x) => x.kind === 'common' || x.kind === 'original')
    .slice(0, Math.max(0, limit - batch.length - standbyBatch.length));
  const coverBatch = coverPlan.plan
    .filter((x) => x.kind === 'set')
    .slice(0, Math.max(0, limit - batch.length - standbyBatch.length - addBatch.length));
  const removalBatch = removals
    .slice(0, Math.max(0, limit - batch.length - standbyBatch.length - addBatch.length - coverBatch.length));
  console.log(`\n実行: 移動 ${batch.length} 件 / スタンバイ切り替えのみ ${standbyBatch.length} 件` +
    ` / 追加 ${addBatch.length} 件 / 表紙設定 ${coverBatch.length} 件 / 本棚削除 ${removalBatch.length} 件` +
    `（上限 ${limit}、間隔 ${intervalMs}ms）`);
  let done = 0;
  let flippedWithMove = 0;
  for (const m of batch) {
    const flip = entryStatus(m.entry) === 'open';
    const body = buildShelfBody(m.entry, m.to, flip ? 'in_progress' : null);
    try {
      await apiJson('POST', 'bookshelf_entries/shelf', { token, body });
    } catch (err) {
      console.error(`停止: ${m.entry.material_title} の移動でエラー。${err.message}`);
      console.error(`完了 ${done} 件 / 残り計画 ${targetMoves.length - done} 件。制限の可能性もあるため再実行は間隔を空けてください。`);
      process.exit(1);
    }
    done += 1;
    if (flip) flippedWithMove += 1;
    console.log(`  [${done}/${batch.length}] ${m.entry.material_title} -> ${m.to}${flip ? '（学習中へ切り替え）' : ''}`);
    if (done < batch.length) await sleep(intervalMs);
  }

  // スタンバイ切り替えのみ（カテゴリ・unitは現在値維持）
  let flipped = 0;
  for (const s of standbyBatch) {
    const body = buildShelfBody(s.entry, s.category, 'in_progress');
    try {
      await apiJson('POST', 'bookshelf_entries/shelf', { token, body });
    } catch (err) {
      console.error(`停止: ${s.entry.material_title} のスタンバイ切り替えでエラー。${err.message}`);
      console.error(`切り替え完了 ${flipped} 件 / 残り切り替え計画 ${standbyBatch.length - flipped} 件。再実行時は学習中になった分は自動で飛ばします。`);
      process.exit(1);
    }
    flipped += 1;
    console.log(`  [学習中 ${flipped}/${standbyBatch.length}] ${s.entry.material_title}（${s.category || 'カテゴリなし'}）`);
    if (flipped < standbyBatch.length) await sleep(intervalMs);
  }
  const flippedTotal = flippedWithMove + flipped;
  if (standbyPlan.standby.length > 0) {
    console.log(`スタンバイ切り替え完了 ${flippedTotal} 件（移動と同時 ${flippedWithMove} 件 / 切り替えのみ ${flipped} 件）。` +
      `残り計画 ${standbyPlan.standby.length - flippedTotal} 件。`);
  }

  // 教材追加（移動の後、--limit の残り枠で）
  let added = 0;
  for (const x of addBatch) {
    try {
      let code, title, runtimeType;
      if (x.kind === 'common') {
        code = x.candidate.material_code;
        title = x.candidate.material_title;
        runtimeType = 'common';
      } else {
        const created = await apiJson('POST', 'learning_materials', {
          token, body: { material_title: x.item.name, without_shelving: true },
        });
        code = created?.material_code;
        title = created?.material_title ?? x.item.name;
        runtimeType = 'original';
        if (!code) throw new Error('オリジナル教材作成の応答に material_code がありません');
        await sleep(intervalMs);
      }
      const body = {
        material_code: code, unit: '', status: 'in_progress',
        category_name: '受験', runtimeType,
      };
      if (runtimeType === 'original') body.material_title = title;
      await apiJson('POST', 'bookshelf_entries/shelf', { token, body });
      // オリジナル作成分は表紙もその場で設定する（次回実行待ちにしない）。
      // 失敗しても追加自体は完了として次へ進む（429だけ停止）。
      // 失敗分は次回実行の表紙計画で再試行される。
      const coverUrl = x.kind === 'original' ? coverUrlForItem(x.item) : null;
      if (coverUrl) {
        await sleep(intervalMs);
        try {
          await apiUploadImage(`learning_materials/${code}/update_image`,
            { token, imageUrl: await resolveCoverUrl(coverUrl) });
          console.log(`  [表紙設定] ${x.item.name}`);
        } catch (err) {
          if (err.status === 429) throw err;
          console.error(`警告: ${x.item.name} の表紙設定に失敗（追加は完了、次回再試行）。${err.message}`);
        }
      }
    } catch (err) {
      console.error(`停止: ${x.item.name} の追加でエラー。${err.message}`);
      console.error(`追加完了 ${added} 件 / 残り追加計画 ${addBatch.length - added} 件。再実行時は既に本棚にある分は自動で飛ばします。`);
      process.exit(1);
    }
    added += 1;
    console.log(`  [追加 ${added}/${addBatch.length}] [${x.item.subject}] ${x.item.name} -> 受験（${x.kind === 'common' ? '既存教材' : 'オリジナル'}）`);
    if (added < addBatch.length) await sleep(intervalMs);
  }
  if (addBatch.length > 0) console.log(`教材追加完了 ${added} 件。`);

  // 表紙画像設定（オリジナル教材、URLから取得して multipart アップロード）
  let coversDone = 0;
  const coverFailed = [];
  for (const x of coverBatch) {
    try {
      await apiUploadImage(`learning_materials/${x.entry.material_code}/update_image`,
        { token, imageUrl: await resolveCoverUrl(x.url) });
      coversDone += 1;
      console.log(`  [表紙 ${coversDone}/${coverBatch.length}] ${x.entry.material_title}`);
    } catch (err) {
      if (err.status === 429) {
        console.error(`停止: 表紙設定で通信制限（429）。${err.message}`);
        process.exit(1);
      }
      coverFailed.push(x.entry.material_title);
      console.error(`警告: ${x.entry.material_title} の表紙設定に失敗（次へ進みます）。${err.message}`);
    }
    await sleep(intervalMs);
  }
  if (coverBatch.length > 0) {
    console.log(`表紙設定完了 ${coversDone} 件 / 失敗 ${coverFailed.length} 件${coverFailed.length ? `（${coverFailed.join('、')}）` : ''}。`);
  }

  // 期間表示＋ルート外の間違い教材を本棚から外す（unshelf）
  let removed = 0;
  for (const e of removalBatch) {
    try {
      await apiJson('POST', 'bookshelf_entries/unshelf', {
        token, body: { material_code: e.material_code },
      });
    } catch (err) {
      console.error(`停止: ${e.material_title} の本棚削除でエラー。${err.message}`);
      console.error(`削除完了 ${removed} 件 / 残り削除計画 ${removalBatch.length - removed} 件。`);
      process.exit(1);
    }
    removed += 1;
    console.log(`  [削除 ${removed}/${removalBatch.length}] ${e.material_title}`);
    if (removed < removalBatch.length) await sleep(intervalMs);
  }
  if (removalBatch.length > 0) console.log(`本棚削除完了 ${removed} 件。`);

  // オリジナル教材のISBN置き換え（--replace-originals 明示時のみ）
  if (args.includes('--replace-originals')) {
    const replaceBatch = replacementPlan.filter((x) => x.kind === 'common');
    let replaced = 0;
    for (const x of replaceBatch) {
      try {
        await apiJson('POST', 'bookshelf_entries/shelf', {
          token,
          body: {
            material_code: x.candidate.material_code, unit: '', status: 'in_progress',
            category_name: x.original.category_name || '受験', runtimeType: 'common',
          },
        });
        await sleep(intervalMs);
        await apiJson('POST', 'bookshelf_entries/unshelf', {
          token, body: { material_code: x.original.material_code },
        });
      } catch (err) {
        console.error(`停止: ${x.item.name} の置き換えでエラー。${err.message}`);
        console.error(`置き換え完了 ${replaced} 件 / 残り ${replaceBatch.length - replaced} 件。`);
        process.exit(1);
      }
      replaced += 1;
      console.log(`  [置き換え ${replaced}/${replaceBatch.length}] ${x.item.name} <= ${x.candidate.material_title}`);
      if (replaced < replaceBatch.length) await sleep(intervalMs);
    }
    if (replaceBatch.length > 0) console.log(`置き換え完了 ${replaced} 件。`);
  }

  // 終了後に1回だけ取り直して反映を確認
  await sleep(intervalMs);
  const query = new URLSearchParams({
    username: username ?? '',
    include_categories: 'true',
    include_drill: 'true',
  });
  const afterJson = await apiJson('GET', `bookshelf_entries?${query}`, { token });
  const after = flattenBookshelf(afterJson);
  const afterByCode = new Map(after.map((e) => [e.material_code, e.category_name ?? '']));
  const confirmed = batch.filter((m) => afterByCode.get(m.entry.material_code) === m.to).length;
  console.log(`完了 ${done} 件、再取得で反映確認 ${confirmed} 件。残り計画 ${targetMoves.length - done} 件。`);
  if (standbyPlan.standby.length > 0) {
    const afterStatusByCode = new Map(after.map((e) => [e.material_code, entryStatus(e)]));
    const flippedCodes = [
      ...batch.filter((m) => entryStatus(m.entry) === 'open').map((m) => m.entry.material_code),
      ...standbyBatch.map((s) => s.entry.material_code),
    ];
    const flipConfirmed = flippedCodes.filter((c) => afterStatusByCode.get(c) === 'in_progress').length;
    const stillStandby = after.filter((e) => entryStatus(e) === 'open').length;
    console.log(`スタンバイ切り替えの反映確認 ${flipConfirmed}/${flippedCodes.length} 件。実行後のスタンバイ残り ${stillStandby} 件。`);
  }
  if (addBatch.length > 0) {
    const afterTitles = after.map((e) => normTitle(e.material_title));
    const addConfirmed = addBatch.filter((x) =>
      afterTitles.some((n) => matchesRequired(x.item, n))).length;
    console.log(`教材追加の反映確認 ${addConfirmed}/${addBatch.length} 件。`);
  }
  if (coverBatch.length > 0) {
    const afterByCodeFull = new Map(after.map((e) => [e.material_code, e]));
    const coverConfirmed = coverBatch.filter((x) => {
      const e = afterByCodeFull.get(x.entry.material_code);
      return e && (e.material_image_url || e.material_image_preset_name || e.cover_image_url);
    }).length;
    console.log(`表紙設定の反映確認 ${coverConfirmed}/${coverBatch.length} 件。`);
  }
  if (removalBatch.length > 0) {
    const afterCodes = new Set(after.map((e) => e.material_code));
    const removalConfirmed = removalBatch.filter((e) => !afterCodes.has(e.material_code)).length;
    console.log(`本棚削除の反映確認 ${removalConfirmed}/${removalBatch.length} 件。`);
  }
  const afterCounts = {};
  for (const e of after) afterCounts[e.category_name || '(なし)'] = (afterCounts[e.category_name || '(なし)'] ?? 0) + 1;
  console.log('実行後のフォルダー別件数:', Object.entries(afterCounts).map(([k, v]) => `${k} ${v}`).join(' / '));

  // 空になった旧カテゴリだけ削除（中身が残っていれば残して報告）
  for (const d of structure.deleteCandidates) {
    const remaining = after.filter((e) => normCat(e.category_name ?? '') === normCat(d.name)).length;
    if (remaining > 0) {
      console.log(`旧カテゴリ ${d.name} は ${remaining} 件残っているため削除しません。`);
      continue;
    }
    try {
      await apiJson('DELETE', `user_categories/${d.id}`, { token });
      console.log(`旧カテゴリ削除完了: ${d.name}`);
    } catch (err) {
      console.error(`警告: 旧カテゴリ ${d.name} の削除に失敗（空のまま残ります）。${err.message}`);
    }
    await sleep(intervalMs);
  }
  if (report) {
    console.log('\n全教材一覧（教材名\tmaterial_code\tカテゴリ）:');
    for (const e of after) console.log(`  ${e.material_title}\t${e.material_code}\t${e.category_name || ''}`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
