# studyplus-auto

自分のStudyplusアカウントへ、自分の学習記録を1日1回まとめて投稿するためのスクリプト。
他人のデータ取得や大量アクセスは対象外。低頻度利用が前提。

公式Web版（app.studyplus.jp）の公開JSバンドルを静的解析して、ブラウザ不要の
直接API投稿にした（2026-12-18）。解析時点では実リクエストは送っていないため、
初回は必ず dry-run → 1件テスト投稿の順で確認すること。

## APIの形（静的解析結果）

- ベースURL: `https://api.studyplus.jp/2/<path>`
- ログイン: `POST /2/client_auth`
  ボディ `{consumer_key, consumer_secret, username（メールアドレス）, password}`
  → `{access_token, username}`
- 認証ヘッダ: `Authorization: OAuth <access_token>`（Bearerではない）
  共通ヘッダ `Client-Service: Studyplus` / `Stpl-Client-SP2: 1`
- 記録投稿: `POST /2/study_records`
  ボディ `{material_code?, record_datetime, comment?, post_token（UUID）,
  study_source_type, duration（秒）, amount?, start_position?, end_position?}`
- 本棚: `GET /2/bookshelf_entries?username=<username>&include_categories=true&include_drill=true`
  各教材に `material_code` / `material_title` が付く

`consumer_key` / `consumer_secret` は公開バンドル内の定数。リポジトリに
書かないため環境変数 `STUDYPLUS_CONSUMER_KEY` / `STUDYPLUS_CONSUMER_SECRET`
から読む（値はバンドルのNetworkConfig、またはcapture.mjsの初回実行で確認）。

未確定（初回テストで確認）:
- `study_source_type` の手動入力時の値（バンドル内の候補は
  `studyplus` / `book` / `drill`。現在は `studyplus` を送信）
- `runtimeType: "default"` を含めて送っている（公式クライアントと同じ形。
  弾かれたら外す）
- 非ブラウザからのログインがそのまま通るか

## 手順

1. 送信せず構造確認: `node post.mjs --dry-run records.json`
   （認証情報なしで動く。records.jsonがなければ例を1件表示）
2. 本棚の教材コードを確認（任意）:
   `STUDYPLUS_EMAIL=... STUDYPLUS_PASSWORD=... STUDYPLUS_CONSUMER_KEY=... STUDYPLUS_CONSUMER_SECRET=... node post.mjs --list-materials`
3. 投稿内容を用意する: `records.json`
   例: `[{"minutes": 30, "memo": "アクセス基本1", "materialCode": "<任意>"}]`
   `datetime`（ISO 8601）省略時は現在時刻。`amount` / `startPosition` /
   `endPosition` も任意。
4. まず1件だけテスト投稿: records.jsonを1件にして
   `STUDYPLUS_EMAIL=... STUDYPLUS_PASSWORD=... STUDYPLUS_CONSUMER_KEY=... STUDYPLUS_CONSUMER_SECRET=... node post.mjs records.json`
   Studyplus側に正しく出るか確認してから本運用へ。
5. 本運用: 同じコマンドでその日の全件を投稿。

うまくいかない場合は `capture.mjs --manual` で実通信の構造を取り直して
突き合わせる（実地確認用に残してある）。

## GitHub Actionsで回す場合

- `workflow.yml` を自分のリポジトリの `.github/workflows/studyplus.yml` に置く。
- リポジトリのSecretsに `STUDYPLUS_EMAIL` / `STUDYPLUS_PASSWORD` /
  `STUDYPLUS_CONSUMER_KEY` / `STUDYPLUS_CONSUMER_SECRET` を登録する。
- `records.json` をリポジトリに置く（または前のステップで生成する）。
- 毎日23:30 JSTに1回だけ実行される。ブラウザは不要。

## 注意

- ログイン情報は環境変数 / Secretsからのみ読む。コードやファイルに書かない。
- アクセストークンは実行時のメモリ内だけに保持し、表示も保存もしない。
- 画面や通信仕様が変わったら、まず `capture.mjs --manual` をやり直す。
