# kumu-hosting

[kumu](https://github.com/mats16/kumu) の `slides/v1` を、MCP からデプロイして URL で共有する Cloudflare Workers アプリです。アルファ版として Hono、Better Auth、D1、R2 を使用しています。

制作と品質確認はローカルの kumu CLI、ホスティングは本サービスが担当します。MCP は短期トークンとコマンドを発行し、サーバーから配布する CLI が必要なファイルだけを HTTP 送信します。コンパイルはデプロイ時に 1 回行い、閲覧時は SceneDeck JSON と Viewer を配信します。

## ローカル起動

Node.js 24 以上、Bun **1.4.5**、Git が必要です。Bun は固定 SHA の kumu を npm パッケージへビルドするために使います。

```sh
node scripts/prepare-kumu.mjs
npm ci
cp .dev.vars.example .dev.vars
# .dev.vars の BETTER_AUTH_SECRET をランダムな 32 文字以上の値に変更
npm run db:migrate
npm run dev
```

`http://localhost:8787` を開きます。`.dev.vars` の `ALLOW_EMAIL_SIGNUP=true` は localhost / 127.0.0.1 でのみ登録を許可します。本番のログインは GitHub OAuth を使用します。

`npm run dev` は起動前にアセットをビルドします。Worker の変更は自動反映されます。`src/web/`、CLI、kumu を変更した場合は `npm run build` を再実行してください。

## スライドの公開

1. kumu CLI でスライドを作り、`lint` と `html` / `serve` で確認します。動作サンプルは `examples/hello/deck.json` にあります。
2. エージェントに Streamable HTTP MCP の `https://<domain>/mcp` を登録します。OAuth、または管理画面で発行する API Key の Bearer 認証を使えます。API Key は 30 日で失効します。
3. `kumu_prepare_deploy` を呼び、返ったコマンドの `deck.json` を実際のパスに置き換えて実行します。新規デッキは既定で非公開です。
4. 返された `/s/<slug>` を開きます。公開範囲の変更と削除は MCP または `/app` の管理画面から行えます。

提供ツールは `kumu_prepare_deploy`、`kumu_list_decks`、`kumu_get_deck`、`kumu_update_deck`、`kumu_delete_deck` の 5 種です。一覧は 50 件ずつ、続きがある場合は `nextOffset` を返します。

CLI はローカルファイルの本文を LLM に渡さず、`trackingFs` で収集します。認証情報は `KUMU_DEPLOY_TOKEN`、または `KUMU_API_KEY` の環境変数で渡します。デプロイトークンは 10 分・本番 1 回限りで、`--dry-run` では消費しません。環境変数を使っても、MCP 応答や代入を含むコマンドがエージェントの記録・シェル履歴に残る点は変わりません。

テーマなどがデッキの親フォルダにある場合は、共通の親を `--root <folder>` で指定してください。範囲外へ出る参照・シンボリックリンクは拒否します。`--url`、`--root`、`--composer`、`--copyright`、`--company`、`--expected-rev` は、それぞれ `KUMU_DEPLOY_URL`、`KUMU_ROOT`、`KUMU_COMPOSER`、`KUMU_COPYRIGHT`、`KUMU_COMPANY`、`KUMU_EXPECTED_REV` でも設定できます。API Key で直接更新するときは `--expected-rev` が必要です。この経路では短期デプロイトークンを作りません。新規作成には先に prepare が必要です。

コンパイル結果の `buildHash` が現在の版と同じなら、HTTP 200 と `unchanged: true` を返し、R2 への書き込み・リビジョン追加・容量加算を省きます。短期トークンを使った本番リクエストは、この場合も 1 回として消費します。

REST は同じ機能を `/api/deployments/prepare`、`/api/decks`、`/api/decks/:id` に提供します。デプロイは `POST /api/decks/:id/deploy` です。Cookie での更新は同一 Origin に限定します。API Key 管理は Web セッションだけが利用できます。

## 制約と配信

- ローカル画像・バイナリのアップロードは未対応です。画像は `https://`、アイコンは Iconify 名で指定できます。
- 組み込みテーマ `blue` / `navy` / `white`、`theme_file`、インラインテーマに対応します。カスタム composer と `--theme-dir` は使えません。
- 1 ファイル 512 KiB、HTTP の JSON 本体 4 MiB、500 ファイル、100 ページまでです。デッキの入れ子は 32 段までです。
- 既定は 1 ユーザー 100 デッキ、保持する全リビジョンの合計 100 MiB。変更のあるデプロイが成功すると、各デッキの D1 履歴を最新版を含む直近 10 件に制限します。削除と容量解放は更新と同じトランザクションで行い、失敗時は巻き戻します。デプロイは 20 回 / 分、管理 API と MCP は各 120 回 / 分です。容量はリビジョンごとのソース・成果物の合計を保守的に計上します。
- public と unlisted の内容はどちらも URL を知る全員が閲覧できます。unlisted は検索除外メタタグを付けます。現時点では public の検索一覧はありません。
- 公開成果物の本文は Cache API に保存します。毎回 D1 で現在の公開範囲と配信中のビルドを確認してからキャッシュを読み、ブラウザには `private, no-store` を返します。再デプロイ後、旧ビルドを取得できるのは所有者だけです。非公開化・削除後の新規取得は拒否します。閲覧者がすでに保存した内容の回収はできません。
- ソース、診断、SceneDeck は R2 の非公開バケットに保存し、ソースを公開配信しません。競合・履歴整理・削除・失敗で R2 に残る未参照オブジェクトの GC は Phase 2 です。その分は論理容量クォータに含まれません。

## Cloudflare への配置

以下は手動の初回設定です。ローカルのテストだけで Cloudflare リソースを作成したり、本番に公開したりはしません。

```sh
npx wrangler d1 create kumu-hosting
npx wrangler r2 bucket create kumu-hosting
```

`wrangler.jsonc` の `database_id` を作成された ID に差し替え、`BETTER_AUTH_URL` を本番の HTTPS Origin に変更します。カスタムドメインを設定し、必要ならトップレベルに次を追加します。

```json
"routes": [{ "pattern": "slides.example.com", "custom_domain": true }]
```

GitHub OAuth App の callback は `https://<domain>/api/auth/callback/github` です。次の secrets を設定してください。

```sh
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler d1 migrations apply kumu-hosting --remote
npm run deploy
```

R2 の公開バケット・カスタムドメインは有効にしません。アプリのカスタムドメインで `/health`、OAuth、デプロイ、`X-Kumu-Cache: HIT` を確認してください。実際の Cloudflare D1 と複数 PoP、Claude Code / Desktop からの OAuth 接続は、本番設定後の検証が必要です。

過去のリビジョンは当時の Viewer パスを保持します。デッキのデプロイ時に Viewer も R2 に保存し、次の Worker 配置に当時の Static Asset がなくても同じ URL から配信します。配布 CLI と Viewer の URL は kumu SHA とバンドルハッシュを含み、同じ kumu のままホスティング側を修正しても不変 URL の内容が変わりません。

## 検証と構成

```sh
npm run types
npm run check        # ビルド、サーバー/ブラウザの型検査、Node/Workers テスト、deploy --dry-run
npm run test:smoke   # 独立したローカル D1/R2 + 実際の npx URL CLI で公開まで検証
```

`npm test` は Chrome がある環境で、Viewer の表示領域と新規登録後の OAuth 継続を headless 実行でも確認します。macOS の Google Chrome と Linux の `/usr/bin/google-chrome` / `/usr/bin/chromium` を検出し、別の場所にある場合は `KUMU_CHROME` に実行ファイルを指定できます。見つからない環境では、この 2 件だけをスキップします。

`test:smoke` は一時領域に専用設定と DB を作り、終了時に削除します。通常の `.wrangler/state` と本番環境には触れません。

`kumu.lock.json` が upstream SHA と Bun の版を固定します。認証スキーマは `src/db/auth-schema.ts` と `migrations/0001_auth.sql`、ホスティング用スキーマは `migrations/0002_decks.sql` にあります。`scripts/generate-auth-schema.mjs` は初回生成用です。稼働後は既存の SQL を書き換えず、新しいマイグレーションを追加してください。

設計と Phase 2 以降の予定は [実装プラン](docs/slide-hosting-plan.md) を参照してください。画像、pull、ロールバック、R2 GC、再コンパイル、OGP 生成は後続フェーズです。
