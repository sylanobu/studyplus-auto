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
  "activity": true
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
  "name": "記述式演習",
  "keys": [
   [
    "記述式演習"
   ]
  ],
  "activity": true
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
  "activity": true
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
  "activity": true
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
function routeCheck(entries) {
  const titles = entries.map((e) => ({ raw: e.material_title ?? '', norm: normTitle(e.material_title) }));
  const present = [], missing = [], ambiguous = [], activity = [];
  const matchesAlt = (t, alt) => alt.every((k) => t.norm.includes(normTitle(k)));
  for (const r of ROUTE_CHECK_20261218) {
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
  for (const r of activity) console.log(`  [${r.subject}] ${r.name}`);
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

function buildShelfBody(entry, folder) {
  const type = entry.material_type === 'original' ? 'original' : 'common';
  const body = {
    material_code: entry.material_code,
    unit: entry.unit ?? '',
    status: entry.status ?? entry._group ?? 'in_progress',
    category_name: folder,
    runtimeType: type,
  };
  if (type === 'original') body.material_title = entry.material_title ?? '';
  return body;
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
  console.log(`organize.mjs version: restructure-20261218d+routecheck / FOLDERS=${FOLDERS.join(',')} / RENAMES=${RENAMES.map(([a, b]) => `${a}->${b}`).join(', ')}`);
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

  if (!apply) {
    console.log('\nDRY RUN — 送信していません。実行は --apply（--limit / --interval / --only で調整）。');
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
  console.log(`\n実行: ${batch.length} 件（上限 ${limit}、間隔 ${intervalMs}ms）`);
  let done = 0;
  for (const m of batch) {
    const body = buildShelfBody(m.entry, m.to);
    try {
      await apiJson('POST', 'bookshelf_entries/shelf', { token, body });
    } catch (err) {
      console.error(`停止: ${m.entry.material_title} の移動でエラー。${err.message}`);
      console.error(`完了 ${done} 件 / 残り計画 ${targetMoves.length - done} 件。制限の可能性もあるため再実行は間隔を空けてください。`);
      process.exit(1);
    }
    done += 1;
    console.log(`  [${done}/${batch.length}] ${m.entry.material_title} -> ${m.to}`);
    if (done < batch.length) await sleep(intervalMs);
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
