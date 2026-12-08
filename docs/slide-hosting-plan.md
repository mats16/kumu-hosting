# kumu-hosting 全体構成・実装プラン

[`mats16/kumu`](https://github.com/mats16/kumu)（`slides/v1`）を前提とした、**MCP + JSON ベースのスライドホスティングサービス**の全体構成および実装案。

## 実装状況（2026-12-09）

Phase 1 のアルファ版を実装済み。起動・配置手順は [README](../README.md)、実際のスキーマは `migrations/` を正とする。以下の案からの確定・変更点は次のとおり。

- `kumu.lock.json` で `d82ce2f6ca76850a2dc0166ee8fc8f588f8fd1cd` と Bun 1.4.5 を固定し、`scripts/prepare-kumu.mjs` が `vendor/kumu` を取得・ビルドする。submodule の手動操作は不要。ID は標準 API の UUID を使用する。
- Hono + esbuild + Static Assets、Better Auth **1.7.29** + OAuth Provider + API Key + Drizzle/D1 を採用した。OAuth は DCR、S256 PKCE、Resource Indicator、同意、更新トークンに対応する。`/mcp` は stateless で GET は 405 を返す。
- Worker、CLI、Viewer は同じ kumu SHA を使う。配布パスは **SHA + バンドル内容ハッシュ** とし、ホスティング側だけを変更しても不変 URL が衝突しない。各リビジョンに `viewer_path` を保存し、デプロイ時に Viewer も R2 に保存する。新しい Worker に古い Static Asset がなくても同じ URL から配信する。
- Cache API を読む**前に** D1 で公開範囲とリビジョンの存在を毎回確認する。非所有者へ配信するのは現在の `active_build_hash` だけとし、旧版は所有者だけが取得できる。本文だけを内部キャッシュに長期保存し、ブラウザへのレスポンスは `private, no-store` とする。即時の非公開化・削除・内容差し替えを優先し、公開時も D1 読み取り 1 回を追加する。
- 短期トークンは D1 batch の最初に一意の `claim_id` で獲得し、その claim がある場合にだけ新規デッキ・リビジョンを作成する。同じ新規トークンの同時実行も 1 回に限定する。API Key の直接更新はトークン行を作らず、所有権と必須の `expectedRevId` で CAS を行う。
- `--root` でフォルダ外テーマの収集範囲を明示できる。UTF-8、パス・シンボリックリンク境界、画像、ページ数、循環参照を検証する。`code.src` のバイト読み込みにも対応する。
- デッキ数・保持リビジョンの論理容量を D1 トリガーで制限し、ユーザー単位のレート制限を設けた。同一 `buildHash` は HTTP 200 / `unchanged: true` で容量加算を省き、変更のある更新時は D1 履歴を最新版を含む直近 10 件に整理する。未参照 R2 オブジェクトの物理容量は GC 実装まで別管理となる。
- Node/Workers の 31 テスト（headless Chrome による Viewer の表示領域と新規登録後の遷移を含む）、OAuth 全経路、`wrangler dev` と `npx <配布 URL>` を使った dry-run→公開→Viewer アセット→SceneDeck→Cache API のローカル smoke を確認した。実 Cloudflare の D1・カスタムドメイン・複数 PoP、Claude Code/Desktop の実クライアント接続と UI の目視検証は未実施。

Phase 2 以降（ローカル画像・pull・ロールバック・R2 GC・再コンパイル・OGP）は未実装。

> **前提 1 — 制作とデプロイの責務分離（ローカル制作 + HTTP バンドルデプロイ）**:
> ローカルでは既存の `kumu` CLI でスライドを作成・検証し、本サービスは **Google Slides の代わりになるホスティング先** を担う。
> リモート MCP サーバーはローカルのファイルシステムを直接読めないため、**全ページ JSON やアセットを MCP ツールの引数で渡す設計は採らない**（トークン浪費・LLM 書き直しによる内容変質・画像 base64 肥大化を防ぐため）。MCP ツールは **制御・認可・短期アップロードトークンと実行コマンドの発行** を担い、実ファイルの収集と送信は **サーバー配信の小さなプッシュ CLI → HTTP エンドポイント (`POST /api/decks/:id/deploy`)** で行う。
>
> **前提 2 — アルファリリースのスコープ（ローカル画像埋め込みはサポート外）**:
> アルファリリース（Phase 1）では **ローカル画像の埋め込み・アップロードをサポート対象外** とする（JSON・`code.src` テキストファイル・入れ子デッキ・`theme_file` のみ対応。組み込みテーマ `blue`・`navy`・`white` は画像を参照しないためそのまま動作する）。これにより Workers の 128 MB メモリ制約下でも `compileDeck` を安全に動かせ、アップロード形式も UTF-8 テキストバンドルのみで最小限に始められる。ローカル画像埋め込み・pull・ロールバック UI は **Phase 2** で対応する。
>
> **前提 3 — 対象とする `kumu` の版**:
> 大規模リファクタリング（#120〜#124）が入った **未リリースの `main`** を前提とする。`package.json` のバージョン番号は `0.3.2` のままだが中身は公開済み `v0.3.2` と別物であり、`@mats16/kumu/compile`・`@mats16/kumu/viewer` などのサブパスは `tools/build_npm.ts`（`bun run build:npm`）を通して生成される（npm 未公開）。
> したがって本リポジトリでは `mats16/kumu` を **git submodule または commit SHA 固定の git 依存** で取り込み、`bun run build:npm` で生成した `dist/npm` を `file:` 参照する。キャッシュ鍵・版照合には `0.3.2` ではなく **`kumu` の Git commit SHA** を使う。

---

## 1. 設計の核心（なぜこの構成にするか）

1. **制作・品質確認（ローカル `kumu` CLI）**:
   - `kumu lint`（`json` 層 + TTF 字幅に基づく `layout` 層）と `kumu render` に加え、**公開後と同じブラウザ描画の最終確認には `kumu html` または `kumu serve` を使う**（`kumu` の README に記載の通り、ブラウザの Web フォント計測は CLI の `render` と行末が 1 語分ずれることがあるため）。
   - Node API（`node:fs` / `node:crypto`）・TTF フォント・WASM ラスタライザーを必須とする重い処理をホスティング側のクリティカルパスから外せる。
2. **デプロイ時のファイル収集とコンパイル（`trackingFs` + HTTP Upload + Write-time Compile）**:
   - サーバーと同じ `kumu` commit SHA でビルド・配信するプッシュ CLI（`kumu-host`）が、`@mats16/kumu/compile` の **`trackingFs`** でローカルのドライランコンパイルを実行し、**実際に存在するファイルだけ**（`deck.json`, ページ JSON, `code.src` の `.py`/`.ts` 等, 入れ子デッキ, `theme_file`）を過不足なく収集して `POST /api/decks/:id/deploy` へ送信する。
   - サーバー（Workers）は受け取ったソースバンドルを R2 へ保存し、`@mats16/kumu/compile` で `SceneDeck` JSON（`format: "kumu-scene/1"`）へ 1 回だけコンパイルして不変成果物として R2 に保存する。
   - コンパイル済み `SceneDeck` ではなく **ソースバンドル** を受け取る理由は、① サーバー側を信頼境界としてスキーマ検証するため、② 将来 `kumu` commit 更新時にサーバー側バッチで再コンパイル可能にするため、③ Phase 2 の引き継ぎ・ロールバックを成立させるため。
3. **閲覧時クライアント描画 + エッジキャッシュ**:
   - 閲覧者へは軽量 HTML シェルと、Cache API でキャッシュされた不変の `SceneDeck` JSON、および対応 commit SHA の `@mats16/kumu/viewer`（約 54 KB、strict CSP 対応）を返すだけ。サーバー側レンダリングは行わない。

---

## 2. 全体アーキテクチャ

```text
  [Local Dev / AI Agent]                               [Browser (Viewer / Admin)]
  1. kumu CLI で制作・lint・render・html/serve 確認     (閲覧者・作成者)
  2. MCP で短期アップロードトークン＆コマンド取得
  3. Bash でサーバー配信 CLI を実行 (trackingFs で収集 → HTTP POST)
         │                           │                             │
         │ Streamable HTTP (/mcp)    │ HTTPS POST                  │ HTTPS GET
         │ OAuth 2.1 or API Key      │ /api/decks/:id/deploy       │ /s/:slug, /r/..., /cli/*
         ▼                           ▼                             ▼
  ┌─────────────────────────────────────────────────────────────────────────────────┐
  │                       Cloudflare Edge (カスタムドメイン必須)                     │
  │   ・/r/:deckId/:buildHash/scene.json   (Cache API または R2 カスタムドメイン)     │
  │   ・/assets/kumu-viewer-:kumuSha.js    (Static Assets / CDN 長期キャッシュ)      │
  │   ・/cli/kumu-host-:kumuSha.tgz        (Static Assets / CDN 長期キャッシュ)      │
  └───────────────────────────────────────┬─────────────────────────────────────────┘
                                          │
                                          ▼
  ┌─────────────────────────────────────────────────────────────────────────────────┐
  │                      Cloudflare Worker (Hono Application)                       │
  │  ┌────────────────┐  ┌──────────────────────────┐  ┌─────────────────────────┐ │
  │  │ Auth Layer     │  │ MCP & Deploy API         │  │ Web / Viewer / Artifacts│ │
  │  │ Better Auth    │  │ ・/mcp (制御・トークン発行)│  │ ・/s/:slug (D1 1クエリ) │ │
  │  │ (+ OAuth 2.1   │  │ ・POST /api/decks/:id/   │  │ ・/r/... (Cache API +   │ │
  │  │  選定は§6.1)   │  │   deploy (compileDeck +  │  │   R2 / 認可制御)        │ │
  │  │                │  │   D1 db.batch CAS 更新)  │  │ ・/api/* (管理 API)     │ │
  │  └───────┬────────┘  └────────────┬─────────────┘  └────────────┬────────────┘ │
  └──────────┼────────────────────────┼─────────────────────────────┼──────────────┘
             │                        │                             │
             ▼                        ▼                             ▼
     ┌───────────────┐       ┌──────────────────┐       ┌─────────────────────────┐
     │ Cloudflare D1 │       │  Cloudflare R2   │       │ [Phase 3 任意拡張]       │
     │ (SQLite)      │       │  (Immutable KVS) │       │ Cloudflare Containers   │
     │ ・Auth tables │       │ ・src/ (束 JSON)  │       │ (kumu 単体バイナリ + TTF)│
     │ ・decks meta  │       │ ・builds/ (Scene)│       │ ・OGP WebP 生成          │
     │   (CAS 制御)  │       │ ・[P2] assets/   │       │ ・大容量 compile         │
     │ ・revisions   │       │ ・[P3] renders/  │       │ ・リモート lint / render │
     │ ・deploy_tok  │       │                  │       │                         │
     └───────────────┘       └──────────────────┘       └─────────────────────────┘
```

---

## 3. 技術スタック選定

| 領域 | 推奨選定 | 選定理由・他案との比較 |
|---|---|---|
| **Runtime** | **Cloudflare Workers** (+ Static Assets) | 前提条件。D1 / R2 バインディングがネイティブで、アルファ版を単一 Worker で完結できる。 |
| **Web / API** | **Hono** (+ Vite で静的アセットビルド) | **OpenNext ではなく Hono を推奨**。<br>・OpenNext (Next.js) はバンドルが大きく Workers のサイズ制限（Free 3 MB / Paid 10 MB）やコールドスタートを圧迫しやすい。<br>・本サービスの主役は MCP・デプロイ HTTP API・軽量 Viewer シェルであり、Hono の方が薄く保守しやすい。<br>・管理 UI（デッキ一覧・共有設定・削除・API Key 管理）は `hono/jsx` または Workers Static Assets 上の軽量 SPA で十分。 |
| **認証** | **Better Auth + D1** (Drizzle ORM) | 前提条件。Web ログインと API Key は Better Auth + D1。Remote MCP 向け OAuth 2.1 は Better Auth プラグインと `@cloudflare/workers-oauth-provider` を比較検証のうえ選定（§6.1）。 |
| **メタデータ DB** | **Cloudflare D1** | Auth テーブル、デッキ一覧、スラッグ解決、公開範囲、リビジョン履歴、短期デプロイトークン、楽観ロック（`db.batch` CAS）を SQL で管理。 |
| **スライド定義・成果物 KVS** | **Cloudflare R2** | **KV ではなく R2 をプライマリ KVS に推奨**（強い整合性、低コスト、転送量無料、Phase 2 以降の画像アセットも 1 バケットで統一管理可）。すべてコンテンツハッシュ付きの不変オブジェクトとして保存。 |
| **スライドエンジン** | **`mats16/kumu`（commit SHA 固定）** | `bun run build:npm` の `dist/npm` を `file:` 参照。デプロイ時は `@mats16/kumu/compile`、閲覧時は SHA 付きバンドルの `@mats16/kumu/viewer`、ローカル収集時は同 SHA のプッシュ CLI 内の `trackingFs` を使用。 |

### なぜスライド定義 JSON の保存先に Workers KV ではなく R2 を選ぶか

| 観点 | Cloudflare Workers KV | Cloudflare R2（推奨） |
|---|---|---|
| **整合性** | **結果整合性**（反映に最大 60 秒遅延） | **強い整合性（Read-after-Write 保証）** |
| **デプロイ直後の確認** | デプロイ直後に URL を開くと古い内容・404 になる事故が起きる | デプロイ直後に必ず最新の `scene.json` が読める |
| **単価** | $5.00 / 100 万 write（無料枠 1,000/日） | $4.50 / 100 万 Class A、読み取り $0.36 / 100 万、**転送量無料** |
| **将来の画像統合** | バイナリアセット保存には不向き | Phase 2 の画像アセットや Phase 3 の OGP キャッシュも **1 バケットで統一管理** できる |

---

## 4. データモデル設計

### 4.1 D1 スキーマ（SQLite）

Better Auth の標準テーブルに加え、サービス固有テーブルを最小構成で持つ。版照合・キャッシュ鍵には `0.3.2` ではなく **`kumu_commit`（Git commit SHA）** を使う。

**下書き行を残さない設計**: 新規作成時に `kumu_prepare_deploy` で `decks` テーブルに下書き行を作らず、`deploy_tokens` に予定の `deck_id`・`slug`・`visibility` を保持する。**最初の本番デプロイが成功したタイミングで初めて `decks` 行を作成する**ため、push が実行されなくてもゴミ行や `slug` の塩漬けが発生しない。なお、防御的に `active_rev_id IS NULL` の行が存在した場合でも `GET /s/:slug` は **404 Not Found** を返す。

```sql
-- デッキのメタデータと現在の公開状態（初回デプロイ成功時に作成）
CREATE TABLE decks (
  id                TEXT PRIMARY KEY,          -- ULID (内部不変 ID)
  owner_id          TEXT NOT NULL,             -- Better Auth user.id
  slug              TEXT NOT NULL UNIQUE,      -- 公開 URL 用 (/s/:slug)
  title             TEXT NOT NULL,             -- deck.json の name と同期
  visibility        TEXT NOT NULL DEFAULT 'private', -- 'private' | 'unlisted' | 'public'
  composer          TEXT NOT NULL DEFAULT 'default', -- 'default' | 'sharp' のみ許可
  copyright         TEXT NOT NULL DEFAULT '',
  company           TEXT NOT NULL DEFAULT '',
  active_rev_id     TEXT NOT NULL,             -- 現在配信中の deck_revisions.id (CAS 対象)
  active_src_hash   TEXT NOT NULL,             -- 現在のソースバンドル SHA-256
  active_build_hash TEXT NOT NULL,             -- 現在の SceneDeck ビルド SHA-256
  kumu_commit       TEXT NOT NULL,             -- コンパイルに使った kumu Git commit SHA
  page_count        INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_decks_owner ON decks(owner_id, updated_at DESC);

-- リビジョン履歴（ソース・ビルド・kumu commit を紐付け、Phase 2 のロールバック・pull に対応）
CREATE TABLE deck_revisions (
  id                TEXT PRIMARY KEY,          -- ULID
  deck_id           TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  parent_rev_id     TEXT,                      -- 直前のリビジョン ID（初回は NULL）
  src_hash          TEXT NOT NULL,             -- src/{deckId}/{srcHash}.json のハッシュ
  build_hash        TEXT NOT NULL,             -- builds/{deckId}/{buildHash}/scene.json のハッシュ
  kumu_commit       TEXT NOT NULL,             -- kumu Git commit SHA
  page_count        INTEGER NOT NULL,
  error_count       INTEGER NOT NULL DEFAULT 0,
  warn_count        INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);
CREATE INDEX idx_revisions_deck ON deck_revisions(deck_id, created_at DESC);

-- MCP ツールから発行する短期デプロイトークン (有効期限 5〜10 分)
-- 期限切れレコードは Cron または次回トークン発行時に削除して掃除する
CREATE TABLE deploy_tokens (
  token_hash        TEXT PRIMARY KEY,          -- SHA-256(rawToken)
  deck_id           TEXT NOT NULL,             -- 新規時は採番した予定 ULID、更新時は既存 decks.id
  owner_id          TEXT NOT NULL,
  mode              TEXT NOT NULL,             -- 'create' | 'update'
  expected_rev_id   TEXT,                      -- mode='update' 時の期待リビジョン
  initial_slug      TEXT,                      -- mode='create' 時の希望 slug
  initial_visibility TEXT,                     -- mode='create' 時の初期 visibility
  expires_at        INTEGER NOT NULL,
  used_at           INTEGER                    -- 本番デプロイ実行時に刻印（dryRun では刻印しない）
);
CREATE INDEX idx_deploy_tokens_exp ON deploy_tokens(expires_at);
```

### 4.2 R2 キー設計（すべて不変・コンテンツアドレッサブル）

R2 は複数キーをまとめてアトミックに書き込めないため、ファイルごとの個別上書きは採用しない。**`trackingFs` で収集した全テキストファイル（`deck.json`, ページ JSON, `code.src`, 入れ子デッキ, `theme_file`）を 1 つのスナップショット JSON にまとめて 1 回の `put` で保存する**。

```text
src/{deckId}/{srcHash}.json                     # 全テキストファイル束 (+ Phase 2 で assets マップ) (immutable)
builds/{deckId}/{buildHash}/scene.json          # compileDeck 済み SceneDeck JSON (immutable)
builds/{deckId}/{buildHash}/diagnostics.json    # compileDeck の診断結果 (immutable)
builds/{deckId}/{buildHash}/manifest.json       # [Phase 2] resolveImage 用 assetMap (path → /r/.../assets/{hash}) (immutable)

assets/{deckId}/{assetHash}                     # [Phase 2] ローカル画像バイナリ (immutable)
renders/{pageRenderHash}.webp                   # [Phase 3] OGP / ページ単位の WebP キャッシュ (immutable)
```

`src/{deckId}/{srcHash}.json` の構造（アルファ版は `files` のみ、Phase 2 で `assets` を追加）:

```json
{
  "entry": "deck.json",
  "files": {
    "deck.json": "{\"apiVersion\":\"slides/v1\",...}",
    "01-cover.json": "{\"apiVersion\":\"slides/v1\",...}",
    "snippets/query.sql": "SELECT ...\n",
    "theme.json": "{...}"
  },
  "assets": {}
}
```

> `files` の値を生文字列（UTF-8）で持つことで、JSON 以外の `code.src` ファイル（`.py`, `.ts`, `.sql`, `.sh` 等）もそのまま統一的に保持でき、`memoryFs` へ直接渡せる。

### 4.3 原子的なデプロイ（`db.batch` トランザクション CAS）と孤立オブジェクトの掃除

1. `POST /api/decks/:id/deploy` は本文を読む前に `Authorization: Bearer <token>`（短期 `deploy_tokens` または API Key）を検証し、`deck_id`・有効期限・未使用（`used_at IS NULL`）を確認する。API Key は所有権を確認し、認証成功後に本文のサイズ制限・JSON 解析を行う。
2. アルファ版では、ローカル画像参照やバイナリアセットが含まれていたら明確なエラー（「アルファリリースではローカル画像埋め込みはサポート外です」）を返す。
3. 受け取った `files` を `memoryFs` に載せて `@mats16/kumu/compile` の `compileDeck` を実行する。
   - `scene === null`（スキーマエラー等）または `dryRun: true` の場合は **R2 とデッキ・リビジョンを変更せず、`deploy_tokens.used_at` も消費せずに** `diagnostics` と差分情報のみ返す（レート制限のカウンターは更新する。`dryRun` で確認したあと、同じトークンで本番デプロイを実行可能）。
   - `buildHash === active_build_hash` の本番リクエストは、CAS と短期トークンの獲得だけを確認して HTTP 200 / `unchanged: true` を返す。R2 書き込み・リビジョン追加・容量加算は行わず、短期トークンは消費する。
4. 本番デプロイ時は `srcHash` と `buildHash`（`srcHash` + `copyright` + `company` + `composer` + `kumu_commit`）を算出し、R2 へ `src/{deckId}/{srcHash}.json` と `builds/{deckId}/{buildHash}/` を書き込む。
5. **D1 の更新を単一の `env.DB.batch([...])` トランザクション内で実行する**:
   - **短期トークン**: 最初に `UPDATE deploy_tokens SET used_at = ?, claim_id = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?` を実行する。以後の SQL は同じ一意の `claim_id` を条件に含める。獲得できなければ変更しない。
   - **API Key の直接更新**: `deploy_tokens` への INSERT は行わず、所有権と必須の `expectedRevId` による CAS を行う。dryRun もトークン行を作らない。
   - **新規作成 (`mode = 'create'`)**: claim 獲得後に `INSERT INTO decks ... SELECT ... WHERE claim` + `INSERT INTO deck_revisions ... WHERE claim`。`slug` 重複時は UNIQUE 制約エラーでトークン獲得もロールバックし HTTP 409 を返す。
   - **既存更新 (`mode = 'update'`)**: 挿入前に、現行版を含む直近 9 件を残して古い D1 リビジョンを削除し、新版を含めて 10 件とする。削除にも CAS・claim 条件を付ける。既存トリガーで容量を解放してから新版のクォータを検査し、失敗時は削除・容量・トークン消費も巻き戻す。競合時に孤立リビジョンを残さないため、`INSERT ... SELECT ... WHERE active_rev_id = ? AND claim` と `UPDATE ... WHERE active_rev_id = ? AND claim` を組にして実行する。以下は CAS 条件の概念図であり、短期トークン経路では全 statement に claim 条件を付け、トークンを最初に獲得する:

```sql
-- Statement 1: 期待リビジョンと一致するときのみ revision を挿入（不一致なら 0 行）
INSERT INTO deck_revisions (id, deck_id, parent_rev_id, src_hash, build_hash, kumu_commit, page_count, error_count, warn_count, created_at)
SELECT ?, id, active_rev_id, ?, ?, ?, ?, ?, ?, ?
FROM decks
WHERE id = ? AND active_rev_id = ?;

-- Statement 2: 同一条件で active ポインタを CAS 更新（不一致なら 0 行）
UPDATE decks
SET active_rev_id     = ?,
    active_src_hash   = ?,
    active_build_hash = ?,
    kumu_commit       = ?,
    title             = ?,
    page_count        = ?,
    copyright         = ?,
    company           = ?,
    composer          = ?,
    updated_at        = ?
WHERE id = ? AND active_rev_id = ?;

-- Statement 3: 短期トークンを使用済みにする（競合した古い expected_rev_id のトークンも使い切りにする）
UPDATE deploy_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL;
```

- Statement 2 の `meta.changes === 0` なら競合（HTTP 409、孤立リビジョンなし）として最新の `active_rev_id` を返す。
- **R2 の孤立オブジェクト掃除**: CAS 競合（HTTP 409）・履歴整理・デッキ削除のタイミングで、すでに R2 に書き込まれた `src/`・`builds/` が D1 から未参照のまま残ることがある。不変オブジェクトのため機能上の害はないが、ストレージ肥大化を防ぐため Phase 2 以降で未参照オブジェクトを削除する定期 GC（Cron Trigger）を設ける。

---

## 5. キャッシュ戦略（Compute コスト最小化）

> **重要（Cloudflare Workers の仕様）**:
> Worker が返した `Response` に `Cache-Control` ヘッダを付けただけでは、**Cloudflare CDN には自動キャッシュされない**（そのままでは毎回 Worker が起動して R2 を読んでしまう）。閲覧時の Compute・R2 読み取りコストを確実に削るには、**カスタムドメイン上で Cache API を明示的に使う**か、**R2 のカスタムドメインから直接配信する**必要がある。

### 5.1 アーティファクト配信の 2 方式（比較と選定）

`public` / `unlisted` デッキの不変成果物（`scene.json` および Phase 2 の画像アセット）のキャッシュ方式:

| 方式 | 仕組み | メリット | デメリット / 注意点 |
|---|---|---|---|
| **方式 A: Worker ルートで `caches.default`（Cache API）を明示利用（アルファ採用）** | `GET /r/:deckId/:buildHash/scene.json` で D1 の公開範囲・リビジョンを確認してから `caches.default.match(req)` を見る。ヒット時は R2 を読まず、ミス時は R2 の本文を内部キャッシュへ `public, max-age=31536000, immutable` で保存する。ブラウザへは `private, no-store` を返す。 | ・認可を毎回確認するので、非公開化・削除時の **パージ不要**。<br>・R2 のキー構造が 1 系統で済み、公開設定切替時に R2 コピー不要。<br>・`private` は所有者の認可後、Cache API を通さず R2 から取得。 | ・**カスタムドメイン必須**（`workers.dev` では Cache API が効かない）。<br>・ヒット時も Worker と D1 の読み取りは必要（R2 Class B 読み取りは 0）。 |
| **方式 B: R2 カスタムドメインから直接配信（高トラフィック時）** | `public` / `unlisted` の不変成果物を R2 の公開バケット（`cdn.<domain>`）へ置き、Cloudflare CDN が R2 から直接配信。`private` のみ Worker 経由。 | ・CDN キャッシュヒット時は **Worker 起動自体がゼロ**。 | ・公開 ↔ 非公開の切替時に R2 オブジェクトの配置・削除管理が増える。 |

アルファリリースでは実装が最もシンプルな **方式 A（カスタムドメイン + `caches.default`）** を採用し、閲覧数が大規模化したタイミングで方式 B へ切り替えられる URL 設計にしておく。

### 5.2 各エンドポイントのキャッシュ・認可方針

| パス | キャッシュ戦略 | 理由・トレードオフ |
|---|---|---|
| `GET /s/:slug`（HTML シェル） | **エッジキャッシュしない**（`Cache-Control: no-store` または `no-cache`） | `caches.default.delete()` は実行 PoP のみ削除でグローバル即時パージにならず、`workers.dev` でも効かない。HTML シェルは 1〜2 KB で D1 への PK/UNIQUE 引き 1 回のみのため、キャッシュなしでも高速かつデプロイ・公開停止が全リージョンへ即時反映される。未デプロイ（`active_rev_id IS NULL`）や未存在は **404**。<br>※高トラフィック化した場合のみカスタムドメイン CDN キャッシュ + **Cloudflare Zone Purge API** を検討。 |
| `GET /r/:deckId/:buildHash/scene.json`<br>（`public` / `unlisted`） | **D1 認可 → Cache API → R2**。内部キャッシュは `public, max-age=31536000, immutable`、ブラウザへは `private, no-store` | 本文を長期保存しながら、非公開化・削除を次の取得から反映する。 |
| `GET /r/:deckId/:buildHash/scene.json`<br>（`private`） | **Cache API 不使用**。既定: `Cache-Control: private, no-store`（または `private, max-age=0, must-revalidate` + `ETag`） | `private, max-age=31536000, immutable` にすると共有解除・非公開化後も閲覧済み端末のブラウザキャッシュに 1 年残留する。権限剥奪の即時反映を優先するため `no-store`（転送量も抑えるなら `must-revalidate` + `ETag` で毎回認可確認しつつ 304）を既定とする。 |
| `GET /assets/kumu-viewer-:kumuSha-:bundleHash.js`<br>`GET /cli/kumu-host-:kumuSha-:bundleHash.tgz` | Static Assets + `Cache-Control: public, max-age=31536000, immutable`。過去の Viewer は R2 からも配信 | kumu SHA と内容ハッシュで長期キャッシュ。同じ kumu SHA のままサービスを修正しても URL が衝突しない。 |

### 5.3 公開範囲を下げたときのキャッシュと認可（実装で確定）

アルファ実装では公開時も `/r/...` のリクエストごとに **D1 認可 → Cache API → R2** の順で処理する。Cache API 内の本文は `public, max-age=31536000, immutable`、ブラウザへはすべて `private, no-store` を返す。`private` へ変更、または削除されたデッキは、以前のキャッシュが残っていても非所有者へ **404** を返す。
- 非所有者には現在の `active_build_hash` だけを配信する。再デプロイ後の旧ビルドはキャッシュ済みでも 404 とし、保持する D1 リビジョンがある場合に限り所有者へ Cache API を使わず配信する。
- R2 読み取りと再コンパイルを省きつつ、公開範囲の変更を毎回確認する。公開成果物にも D1 1 クエリが必要となる。
- すでに閲覧者が保存した内容の回収はできない。将来 R2 から直接配信する方式 B へ移す際は、公開範囲引き下げ時の別の失効方式が必要となる。

### 5.4 `kumu` 更新時の版整合性（閲覧時再コンパイルは行わない）

閲覧リクエストの中で遅延再コンパイル（Lazy Recompile）を行うと、同時アクセスでの多重実行や GET 内の書き込み副作用が起きるため **採用しない**。

1. Viewer バンドルは **`/assets/kumu-viewer-<kumuCommit>.js`** のように commit SHA 付きで保存し、過去版の Viewer も残す。
2. `GET /s/:slug` は D1 の `decks.kumu_commit` に対応する Viewer JS を読み込むため、古い commit でコンパイルされた `scene.json` も常に一致する Viewer で安全に表示され続ける。
3. 既存デッキを新しい `kumu` commit へ移行したい場合は、デプロイ後の **非同期バッチ**（管理 CLI / Cloudflare Queues）で再コンパイルし新リビジョンを発行する。

---

## 6. MCP サーバー & HTTP デプロイ設計

### 6.1 MCP 認証方式の比較と選定

- **エンドポイント**: `POST /mcp`, `GET /mcp`, `DELETE /mcp`（Streamable HTTP 仕様準拠）
- **認証方式**:
  - 簡易・CLI 向け: Better Auth の `apiKey` プラグインによる Bearer Token。
  - Remote MCP クライアント向け OAuth 2.1 + PKCE + Dynamic Client Registration は以下の 2 案を **Phase 0 で動作検証のうえ選定** する:

| 案 | 構成 | メリット | 懸念・検証事項 |
|---|---|---|---|
| **案 A: Cloudflare 公式 MCP スタック併用** | **`agents` (`createMcpHandler`) + `@cloudflare/workers-oauth-provider`**（ログイン画面・ユーザー DB は Better Auth + D1） | ・Cloudflare Workers 上での Remote MCP + OAuth 2.1（DCR / PKCE / `/.well-known/oauth-protected-resource`）の実績が豊富。<br>・MCP トランスポート実装も公式パッケージに任せられる。 | ・Better Auth と `workers-oauth-provider` を繋ぐグルーコードが必要（ログイン完了後に `completeAuthorization` を呼ぶ形）。 |
| **案 B: Better Auth 単一スタック** | **Better Auth（MCP / OAuth Provider プラグイン）+ `@modelcontextprotocol/sdk`** | ・認証とトークン管理が Better Auth + D1 に 1 本化され構成が単純。 | ・Better Auth の MCP プラグインの Workers (D1) 上での最新仕様・Remote MCP クライアント（DCR 等）との互換性が未確認。 |

### 6.2 MCP ツール一覧（アルファ版は最小 5 ツールに絞る）

ファイル本文を MCP 引数に流さず、**制御と短期デプロイトークン／実行コマンドの発行** に徹する。`pull` や `rollback` は Phase 2 へ分離する。

| MCP ツール名 | フェーズ | 役割・主な引数・返り値 |
|---|---|---|
| `kumu_prepare_deploy` | **Phase 1** | **デプロイ準備（トークン＆コマンド発行）**。<br>・新規（`deckId` 省略、任意 `slug`, `visibility`）なら `decks` には書かず予定 ULID を採番し、`deploy_tokens` に `mode='create'` で登録。更新（`deckId` 指定）なら所有権と現在の `active_rev_id` を確認し `mode='update'` で登録。<br>・返り値: `{ deckId, deployUrl, token, expiresAt, expectedRevId, serverKumuCommit, command }`。<br>・`command` はトークンを引数ではなく **環境変数** で渡す形にする（例: `KUMU_DEPLOY_TOKEN="..." npx https://<domain>/cli/kumu-host-<sha>.tgz push deck.json --url https://<domain>/api/decks/<id>/deploy`）。 |
| `kumu_list_decks` | **Phase 1** | 自分のデプロイ済みデッキ一覧（`deckId`, `slug`, `title`, `visibility`, `pageCount`, `activeRevId`, `kumuCommit`, `url`, `updatedAt`）。 |
| `kumu_get_deck` | **Phase 1** | 特定デッキのメタデータ・公開 URL・`activeRevId`・最新 `diagnostics`・`serverKumuCommit`。 |
| `kumu_update_deck` | **Phase 1** | `visibility`（`private` / `unlisted` / `public`）や `slug` の変更。 |
| `kumu_delete_deck` | **Phase 1** | デッキ削除（D1 レコード削除 + 関連 R2 オブジェクトの削除／GC 対象化）。 |
| `kumu_prepare_pull` | Phase 2 | 短期 `pullToken` と `GET /api/decks/:id/source` の取得コマンドを発行。 |
| `kumu_rollback_deck` | Phase 2 | 指定 `revisionId` へ D1 の `active_*` ポインタを CAS 更新で切り戻す。 |

### 6.3 プッシュ CLI の配布方式決定と処理手順

未リリースの `kumu` を組み込むプッシュ CLI の配布方式を比較し、**サーバー配信 CLI 方式を採用**する。

| 案 | 方式 | 判定・理由 |
|---|---|---|
| **案 1: サーバーから CLI を配信（採用）** | サーバーが Static Assets として `GET /cli/kumu-host-<kumuSha>.tgz` を配信し、`kumu_prepare_deploy` が `npx https://<domain>/cli/kumu-host-<kumuSha>.tgz push ...` を返す。 | ・**プッシュ CLI とサーバーの `kumu` commit SHA の一致が自動で保証される**。<br>・`trackingFs` で `code.src`・入れ子・フォルダ外の `theme_file` まで過不足なく集められる。<br>・※Phase 0 で `npx <URL>` の実機動作を確認し、環境に制約があれば同サーバー配信の単一バンドル JS（`curl -fsSL https://<domain>/cli/kumu-host-<kumuSha>.mjs \| node - push ...`）へフォールバックする。 |
| **案 2: CLI なし（`tar` + `curl` でフォルダごと送信）** | デッキフォルダを `tar` で固めて `curl` 送信し、サーバー側でコンパイルして不足ファイルを報告する。 | **不採用**。`render/` 等の生成物や `.git` を除外する手間が発生し、フォルダ外の `theme_file` や `code.src` を漏れなく送れないため。 |

- **プッシュ CLI（`kumu-host push <deck.json>`）の処理手順**:
  1. **版照合**: CLI 自身にビルド時埋め込みされた `cliKumuCommit` と、サーバー応答（または `--server-commit`）の `serverKumuCommit` を照合し、不一致なら警告する。
     - ※**限界の明記**: `kumu --version` は `0.3.2`（`package.json` の版番号）しか出力せず commit SHA を出さないため、ユーザーがローカルで実行した `kumu lint` / `kumu render` のバイナリとサーバーの `kumu` commit がずれていても自動検出できない。ローカルの `kumu` も同じ commit へ揃えて使う運用とする。
  2. **`trackingFs` による必要ファイル収集**: `@mats16/kumu/compile` の `trackingFs(nodeFs(), attempted)` を使って `deck.json` を 1 回ドライランコンパイルする。
  3. **実在ファイルへの絞り込み**: `trackingFs`（中身は `overlayFs(base, undefined, attempted)`）は存在確認しただけのパスや存在しないパスも `attempted` に記録するため、**`attempted` から実際に存在する通常ファイル（`existsSync(p) && statSync(p).isFile()`）だけ** に絞り込む。
  4. **境界・画像チェック**: 収集したファイルが基準ディレクトリ外に出ていないか検証する（`theme_file` や `code.src` が上位ディレクトリにある場合は相対パス解決の扱いを正規化するかエラー案内）。アルファ版ではローカル画像ファイルが含まれていたら送信前に明示エラーで停止する。
  5. **メタデータ解決**: `copyright` / `company` / `composer` は CLI 引数 → 環境変数（`KUMU_COPYRIGHT`, `KUMU_COMPANY`, `KUMU_COMPOSER`）の順で解決する。
  6. **HTTP 送信**: 環境変数 `KUMU_DEPLOY_TOKEN`（未設定時は `KUMU_API_KEY`）を `Authorization: Bearer ...` ヘッダに載せ、`POST /api/decks/:id/deploy` へ送信する（`--dry-run` 時は `dryRun: true` を送りトークンを消費しない）。

### 6.4 典型的な制作〜デプロイフロー

```text
1. [ローカル] deck.json / 01-cover.json / code.src ファイル等を作成
2. [ローカル] kumu lint deck.json && kumu render deck.json --out render --changed で品質確認
3. [ローカル] ブラウザ描画の最終確認には kumu html または kumu serve を使用
4. [MCP]      エージェントが kumu_prepare_deploy(deckId?, slug?, visibility?) を呼ぶ
              → 短期トークンと実行コマンド（KUMU_DEPLOY_TOKEN=... npx https://.../cli/kumu-host-<sha>.tgz push ...）を受け取る
5. [Bash]     エージェントがコマンドを実行（trackingFs で実在ファイルのみ自動収集 → HTTP POST）
6. [サーバー] Workers が compileDeck → R2 保存 → D1 db.batch で新規作成/CAS 更新 → 公開 URL を返却
7. [閲覧]     ユーザーが /s/:slug を開くと、Cache API キャッシュ済み SceneDeck + kumu-viewer-<sha>.js で即描画
```

---

## 7. `kumu` 仕様上の制約とルール明記

### 7.1 テーマの制約（`--theme-dir` 不可）

- サーバー側には `kumu` の **組み込みテーマ（`blue`, `navy`, `white`）のみ** が存在する（いずれも画像を参照しないためアルファ版でそのまま動作する）。
- ローカルの `--theme-dir` / `KUMU_THEME_DIR` による名前参照はサーバー上で解決できないため、カスタムテーマを使う場合は **`deck.json` の `theme_file`（`trackingFs` が自動収集してバンドルに含める）** または **インライン `theme` オブジェクト** に限る。

### 7.2 `copyright` と `company` の優先順位

`kumu` 本体の仕様に合わせ、優先順位は以下の通りとする:

1. **テーマ内に書かれた `copyright` / `company`（最優先）** — テーマ（`theme_file` またはインライン `theme`）が値を持つ場合、デプロイ時の引数より優先される。
2. **デプロイ時の明示引数**（`POST /api/decks/:id/deploy` の `copyright` / `company`、プッシュ CLI の `--copyright` / `--company`）。
3. **ローカル環境変数**（プッシュ CLI がフォールバックとして読む `KUMU_COPYRIGHT` / `KUMU_COMPANY`）。
4. 未指定時は空文字（組み込みテーマ `blue`/`navy`/`white` は既定値を持たない）。

### 7.3 `composer` の制限（任意コード実行防止）

- `composer` は組み込みの **`"default"` と `"sharp"` のみ許可**（厳格なホワイトリスト検証）。
- ユーザー持ち込みの `composer.ts` / `.js` モジュールは **受け付けない**（サーバー側で任意のコードを実行することになるため）。

### 7.4 ローカル画像埋め込みの扱い（アルファ vs Phase 2）

- **アルファリリース（Phase 1）**:
  - ローカル画像の埋め込み・アップロードは **サポート外**（プッシュ CLI・サーバー双方でローカル画像参照を検出したら明示エラーを返す）。
  - Iconify アイコン（`icon` / `card.icon` / `list.icon`）や外部 `https://` URL 画像は `kumu/viewer` の `resolveIcon` / `resolveImage` でそのまま表示可能。
- **Phase 2（ローカル画像対応時）**:
  - `trackingFs` で収集した画像（ページ内画像＋テーマ内画像）を `assets/{deckId}/{assetHash}` に保存し、`builds/{deckId}/{buildHash}/manifest.json` にパス → `/r/:deckId/assets/:assetHash/:name` の対応表を記録する。
  - `GET /s/:slug` の **HTML シェルにこの `assetMap`（JSON）を埋め込み**、`viewer-entry.ts` から `createRenderer({ resolveImage: (ref) => assetMap[ref] ?? ... })` へ渡す。
  - コンパイル時は `spec/image-meta.ts`（`imageRatio`）が `fs.readBytes` を呼ぶため、Workers 上でコンパイルする間は画像合計上限を **10 MB 以下**（1 画像 2 MB）に制限する。10 MB 超が必要になったら Phase 3 の Cloudflare Containers へ移す。

---

## 8. セキュリティ・制約設計

- **公開範囲とアクセス制御**:
  - `private`: `owner_id === session.user.id` のみ閲覧可。HTML / `scene.json` すべて認証必須。キャッシュは既定で `private, no-store`（または `must-revalidate` + `ETag`）。
  - `unlisted`: `slug` を知る人のみ閲覧可（`<meta name="robots" content="noindex, nofollow">` を付与）。
  - `public`: 誰でも閲覧可。
- **バンドル内パスの検証（`code.src` 対応しつつ安全に）**:
  - `code.src` は `.py`, `.ts`, `.sql`, `.sh`, `.yaml` など任意のテキスト拡張子を取るため、拡張子ホワイトリストではなく **UTF-8 テキスト検証 + 厳格なパス正規化**（`..`・先頭 `/`・バックスラッシュ・NUL/制御文字を拒否）で保護する。
  - サーバー側の `memoryFs` にはバンドル内のファイルしか存在せず、ホスト FS アクセスは一切発生しない。
- **短期デプロイトークンの保護**:
  - `deploy_tokens` は平文保存せず SHA-256 ハッシュのみ D1 に保存。TTL 5〜10 分、対象 `deck_id` と `mode` に限定。コマンド引数ではなく環境変数 `KUMU_DEPLOY_TOKEN` で渡し、本番デプロイ時に即使用済み化（`dryRun` では消費しない）。
- **CSP（Content Security Policy）**:
  - `@mats16/kumu/viewer` は `eval` やインラインハンドラを使わない設計のため、Viewer ページに `script-src 'self'`、`style-src 'self' https://fonts.googleapis.com`、`font-src 'self' https://fonts.gstatic.com`、`img-src 'self' https: data:` の厳格な CSP を適用する（初期設定データは `<script type="application/json" id="kumu-config">` に格納し、外部 JS から `JSON.parse` で読む）。
- **サイズ・クォータ上限（アルファ初期値）**:
  - 1 ファイル上限: 512 KB / デッキ合計バンドル上限: 4 MB / 最大 100 ページ
  - ユーザーあたりレート制限・総ストレージ上限を設ける。

---

## 9. 想定ディレクトリ構成

```text
kumu-hosting/
├── wrangler.jsonc              # Workers, D1, R2, Static Assets 設定 (カスタムドメイン必須)
├── drizzle.config.ts           # D1 マイグレーション設定
├── package.json                # @mats16/kumu は vendor/kumu/dist/npm を file: 参照
├── vendor/
│   └── kumu/                   # mats16/kumu (git submodule, commit SHA 固定)
├── docs/
│   └── slide-hosting-plan.md   # 本ドキュメント
├── drizzle/                    # D1 SQL マイグレーション
├── packages/
│   └── cli/                    # サーバー配信するプッシュ CLI (kumu-host-<sha>.tgz にパック)
│       └── src/
│           ├── index.ts        # CLI エントリ (push、環境変数トークン、版照合)
│           └── collect.ts      # trackingFs + 実在ファイル絞り込み・ローカル画像拒否
├── src/
│   ├── index.ts                # Hono エントリポイント（ルーティング集約）
│   ├── env.ts                  # Cloudflare Bindings 型定義 (D1, R2 等)
│   ├── auth/
│   │   └── index.ts            # Better Auth (+ OAuth 2.1 連携)
│   ├── db/
│   │   ├── schema.ts           # Drizzle スキーマ (Auth + decks + deck_revisions + deploy_tokens)
│   │   └── decks.ts            # デッキ CRUD & db.batch 新規作成 / CAS 更新
│   ├── storage/
│   │   └── r2.ts               # 不変 R2 KVS ラッパー (src / builds)
│   ├── kumu/
│   │   ├── compile.ts          # files → memoryFs → compileDeck → R2 builds
│   │   └── hash.ts             # srcHash / buildHash 算出
│   ├── mcp/
│   │   ├── server.ts           # MCP サーバー初期化 & 認証ミドルウェア
│   │   └── tools.ts            # kumu_prepare_deploy 等アルファ版 5 ツール
│   ├── routes/
│   │   ├── deploy.ts           # POST /api/decks/:id/deploy
│   │   ├── viewer.ts           # GET /s/:slug (D1 1クエリ + kumu-config 埋め込み)
│   │   ├── artifacts.ts        # GET /r/:deckId/:buildHash/scene.json (Cache API + R2)
│   │   └── api.ts              # 管理画面用 REST API (/api/decks, /api/keys 等)
│   └── web/                    # Vite ビルド対象（Workers Static Assets として配信）
│       ├── viewer-entry.ts     # @mats16/kumu/viewer マウント（kumu-viewer-<sha>.js 出力）
│       └── app/                # 管理 UI (ログイン・デッキ一覧・公開設定・削除・API Key)
└── test/
    ├── collect.test.ts         # trackingFs 収集 (実在絞り込み / code.src / 入れ子 / theme_file / 画像拒否)
    ├── compile.test.ts         # Workers 環境での compileDeck テスト
    ├── cas.test.ts             # db.batch 初回作成・CAS 競合（孤立 revision が出ないこと）テスト
    └── access-control.test.ts  # private/unlisted/public 認可・404・キャッシュヘッダ検証
```

---

## 10. 段階的実装ロードマップ

### Phase 0: 技術スパイク（ローカル検証済み・本番検証は残存）

- [x] `vendor/kumu` の固定 commit で `bun run build:npm` を実行し、`@mats16/kumu/compile` の `wrangler dev` 動作と Worker バンドルサイズを確認した。
- [x] Node 24 の `npx <URL> push ...` をローカル Worker 配信の tarball で検証した。CLI の実行基盤は Node 24 を正式対象とし、Bun は kumu のビルドに使用する。
- [ ] カスタムドメイン上で Worker の `caches.default` が期待通りキャッシュヒットし R2 読み取りをバイパスできることを実機確認する。
- [ ] D1 の `db.batch`（`INSERT ... SELECT ... WHERE active_rev_id = ?` + `UPDATE ... WHERE active_rev_id = ?`）のトランザクション挙動と競合時の 0 行動作を実環境 D1 で確認する。
- [x] 案 B の Better Auth + OAuth Provider + MCP SDK を採用し、ローカル D1 上で DCR・S256 PKCE・同意・JWT・refresh・MCP 呼び出しを検証した。
- [ ] Claude Code / Claude Desktop から本番 Origin への接続を確認する。

### Phase 1: アルファリリース / MVP（最小機能セット・ローカル画像非対応）

ローカルの `kumu` CLI で作ったスライドを「MCP で準備 → サーバー配信 CLI でデプロイ → URL で高速閲覧」できる最小完全版を作る。

- [x] Hono + Wrangler 初期化（D1, R2, Static Assets）。カスタムドメイン・実リソースは配置時に設定する。
- [x] Better Auth + D1、GitHub / ローカル検証用メールログイン、API Key、OAuth フロー。
- [x] D1 スキーマ、`db.batch` 初回作成・CAS・トークン claim、R2 不変スナップショット。
- [x] deploy API（コンパイル、画像拒否、composer ホワイトリスト、dryRun 非消費、容量・レート制限）。
- [x] サーバー配信プッシュ CLI（SHA + バンドルハッシュの tarball、trackingFs、実在ファイル、UTF-8・境界検証）。
- [x] Viewer とアーティファクト配信（D1 認可 → Cache API → R2、HTML / scene は no-store）。
- [x] MCP の 5 ツール。
- [x] 管理 UI（ログイン、一覧、公開範囲・slug、削除、API Key 発行・失効）。

### Phase 2: ローカル画像埋め込み・pull・ロールバック・運用整備

Phase 1 と同一のデータモデル（不変の `src/`・`builds/` と D1 ポインタ切替）の上に無停止で積み上げる。

- [ ] ローカル画像対応: `trackingFs` での画像収集、ハッシュ差分アップロード（`assets/{deckId}/{assetHash}`）、`builds/{deckId}/{buildHash}/manifest.json` への `assetMap` 保存、HTML シェルへの `assetMap` 埋め込みによる `resolveImage` 連携（Workers コンパイル時は画像合計 10 MB 上限）。
- [ ] `kumu_prepare_pull` / `GET /api/decks/:id/source`（pull 機能）と `kumu_rollback_deck`・管理 UI 上のリビジョン履歴／ロールバック。
- [ ] D1 未参照の R2 孤立オブジェクト（CAS 競合・削除済み分）を掃除する GC バッチ（Cron Trigger）。
- [ ] `kumu` commit 更新時のデプロイ後バッチ再コンパイルスクリプト（過去 SHA の Viewer を残しつつ段階移行）。
- [ ] 必要に応じた R2 カスタムドメイン直接配信（方式 B）または Zone Purge API 導入。

### Phase 3: サーバー側ラスタライズ・拡張（必要になったタイミングで着手）

- [ ] **Cloudflare Containers**（`kumu` 単体バイナリ + TTF 同梱）導入による OGP 画像生成（`GET /s/:slug/og.webp` + `renders/{pageRenderHash}.webp` キャッシュ）。
- [ ] 10 MB 超の大容量画像アセット対応のための Container 側コンパイル移行、およびローカル CLI なし環境向けのリモート `lint` / `render` 追加。
- [ ] チーム / 組織単位の共有テーマ登録、パスワード保護・許可ドメイン制限。

---

## 11. 着手前に決めておきたい事項・未実測リスク

1. **カスタムドメイン**: Cache API（`caches.default`）を有効にするためカスタムドメインが必須。どのドメインで運用するか（例: `https://<domain>/s/:slug`）。
2. **Cloudflare プラン**: Workers Paid（月額 $5〜、バンドル上限 10 MB）前提で進めてよいか（Phase 0 でバンドルサイズ実測）。
3. **公開範囲引き下げ時の方針（確定）**: §5.3 のとおり、毎回の D1 認可とブラウザ no-store を採用。Cache API の本文は認可後だけ配信する。
4. **ログインプロバイダ（確定）**: 本番は GitHub OAuth。localhost / 127.0.0.1 のみ明示フラグでメール登録を許可する。
5. **残る未検証事項**: 実際の Cloudflare D1 の CAS、カスタムドメイン・複数 PoP の Cache API、実クライアントの OAuth 接続、UI のブラウザ目視、Phase 3 の Containers 料金・コールドスタート。ローカル Workers/D1 と Node の npx 配布は検証済み。
