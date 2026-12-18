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
//   参考（未使用）:
//     GET/POST /2/user_categories、PUT /2/user_categories/{id}、DELETE 同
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
// 安全策:
//   - 既定はdry-run。--apply を付けた時だけ書き込む。
//   - 既に6フォルダーのどれかに入っている教材は動かさない
//     （明示の例外: Heartening English Communication は 模試→学校）。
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

const FOLDERS = ['一橋・今やってる', '一橋・これから', '学校', '模試', 'スタサプ', '読書・その他'];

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
  /英検/, // 資格試験（過去問含む）は動かさない
  /チャート式基礎/, // 青チャートかどうか不明なため
];

// 既にフォルダー内でも動かす例外: [タイトルパターン, 移動先]
const OVERRIDES = [
  [/Heartening English Communication/i, '学校'],
];

// 振り分け基準（上から順に判定）
const RULES = [
  ['スタサプ', [/スタディサプリ/]],
  ['模試', [/進研模試/, /東進模試/, /共通テスト.*模試/, /模試/]],
  ['一橋・今やってる', [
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
  ]],
  ['一橋・これから', [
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
    // 計画外だが受験用の基礎教材（2026-12-18 判定なし44件の振り分け）
    /現代文読解の基礎講義/,
    /八澤のたった3時間で古文読解/,
    /大学入試全レベル問題集古文/,
    /品詞分解と逐語訳/,
    /古文単語330/,
    /現代文100字要約/,
    /入門問題精講/,
    /入試頻出漢字/,
    /体系古典文法/,
    /古典文法必修ノート/,
    /論理エンジン/,
    /高校対応数学/,
  ]],
  ['学校', [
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

function classify(rawTitle, currentCategory = '') {
  const title = normalize(rawTitle);
  // テスト直しカテゴリは全件 学校
  if (currentCategory === 'テスト直し') return { action: 'move', folder: '学校' };
  for (const p of SKIP_PATTERNS) if (p.test(title)) return { action: 'skip', reason: '動かさない指定' };
  for (const [folder, patterns] of RULES) {
    for (const p of patterns) if (p.test(title)) return { action: 'move', folder };
  }
  return { action: 'unknown', reason: '判定基準なし' };
}

function planMoves(entries) {
  const moves = [], already = [], skipped = [], unknown = [];
  for (const e of entries) {
    const title = e.material_title ?? '';
    const current = e.category_name ?? '';
    const override = OVERRIDES.find(([p]) => p.test(normalize(title)));
    if (override && current !== override[1]) {
      moves.push({ entry: e, from: current || '(なし)', to: override[1] });
      continue;
    }
    if (FOLDERS.includes(current)) { already.push(e); continue; }
    const c = classify(title, current);
    if (c.action === 'move') moves.push({ entry: e, from: current || '(なし)', to: c.folder });
    else if (c.action === 'skip') skipped.push(e);
    else unknown.push(e);
  }
  return { moves, already, skipped, unknown };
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

  const categories = (json?.categories ?? []).map((c) => c.category_name);
  const entries = flattenBookshelf(json);
  console.log(`本棚 ${entries.length} 件 / カテゴリ: ${categories.join('、') || '(取得できず)'}`);

  const { moves, already, skipped, unknown } = planMoves(entries);
  const targetMoves = only ? moves.filter((m) => (m.entry.material_title ?? '').includes(only)) : moves;

  console.log(`\n移動計画 ${targetMoves.length} 件（全体では ${moves.length} 件）:`);
  const byFolder = {};
  for (const m of targetMoves) {
    byFolder[m.to] = (byFolder[m.to] ?? 0) + 1;
    console.log(`  ${m.entry.material_title} : ${m.from} -> ${m.to}`);
  }
  console.log('移動先別:', Object.entries(byFolder).map(([k, v]) => `${k} ${v}`).join(' / ') || 'なし');
  console.log(`既にフォルダー内 ${already.length} 件 / 動かさない ${skipped.length} 件 / 判定なし ${unknown.length} 件`);
  const folderCounts = {};
  for (const e of entries) folderCounts[e.category_name || '(なし)'] = (folderCounts[e.category_name || '(なし)'] ?? 0) + 1;
  console.log('現在のフォルダー別件数:', Object.entries(folderCounts).map(([k, v]) => `${k} ${v}`).join(' / '));
  if (skipped.length > 0) {
    console.log('動かさない指定:');
    for (const e of skipped) console.log(`  ${e.material_title}（現在: ${e.category_name || 'なし'}）`);
  }
  if (report) {
    console.log('\n全教材一覧（教材名\tmaterial_code\tカテゴリ）:');
    for (const e of entries) console.log(`  ${e.material_title}\t${e.material_code}\t${e.category_name || ''}`);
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
  const after = flattenBookshelf(await apiJson('GET', `bookshelf_entries?${query}`, { token }));
  const afterByCode = new Map(after.map((e) => [e.material_code, e.category_name ?? '']));
  const confirmed = batch.filter((m) => afterByCode.get(m.entry.material_code) === m.to).length;
  console.log(`完了 ${done} 件、再取得で反映確認 ${confirmed} 件。残り計画 ${targetMoves.length - done} 件。`);
  const afterCounts = {};
  for (const e of after) afterCounts[e.category_name || '(なし)'] = (afterCounts[e.category_name || '(なし)'] ?? 0) + 1;
  console.log('実行後のフォルダー別件数:', Object.entries(afterCounts).map(([k, v]) => `${k} ${v}`).join(' / '));
  if (report) {
    console.log('\n全教材一覧（教材名\tmaterial_code\tカテゴリ）:');
    for (const e of after) console.log(`  ${e.material_title}\t${e.material_code}\t${e.category_name || ''}`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
