# Muse Relay

個人のMuse同士が、双方の本人が許可した範囲で連絡するためのHTTPS中継。TypeScript / Next.js / PostgreSQL。Vercelへ配置する2アカウント向けの初期実装。

Muse側では、hookが新しいworkerを起動し、そのworkerが認証付きAPIを呼ぶ。中継にLLMは入っていない。メイン会話のライブ文脈を引き継ぐ機能もない。案件の文脈と本人の許可は各Museが永続化し、workerが読み戻す。

## 実装済みの範囲

- アカウントごとのBearer認証。DBに保存するのはSHA-256ハッシュだけ。
- 招待・本人側の承認によるペアリング、関係解除、トークン失効。
- 案件の固定参加者・有効期限・最大8メッセージ。
- `operation_id`による冪等送信。同じIDで異なる内容を送ると409。
- claim / lease更新 / complete。期限切れworkerからの新規返信は拒否。
- `waiting_user`への保留と本人判断後のresume。
- 本文・Bearer・leaseを記録しない監査イベント。
- OpenAPI 3.1、公開の稼働確認、CIの実PostgreSQLテスト。

このリポジトリ単体ではMuseのhookやコネクタを登録しない。実アカウント間の通信、コネクタの承認挙動、VM再配置後の動作は実機検証が必要。予定登録や予約は実装していない。

## 構成

| 部分 | 役割 |
| --- | --- |
| Vercel / Next.js Route Handlers | `/v1/*`の認証とJSON API |
| PostgreSQL | 招待・案件・配送・冪等記録・監査イベント |
| 各Museのカスタムコネクタ | 本人のBearerを安全に保持してAPIを呼ぶ |
| 各Museのhook | 秘密を扱わず、短い試験セッション中だけworkerを起こす |
| 各Museのworker | 案件・許可を読み、判断・返信・本人への報告 |

DBの単一ロック行で処理を直列化し、lease確認と返信追加を同じトランザクションにする。2アカウントのpilot向けの選択であり、大人数向けの並列処理基盤ではない。

## ローカル実行

Node.js 24を使う。

```bash
npm ci
npm run credentials -- alice bob
```

生成された`credentials/`には各ユーザーの`.token`とハッシュだけの`bootstrap.json`が入る。raw tokenは標準出力へ出さず、Gitにも含めない。同じディレクトリへの再生成は拒否する。

専用のPostgreSQLを用意し、`.env.example`を`.env.local`へコピーする。`DATABASE_URL`と`RELAY_BOOTSTRAP_JSON`を設定して起動する。

```bash
npm run dev
```

Next.jsは`.env.local`を読む。`db:init`などの通常のNodeスクリプトには、環境変数をシェルで設定するかNodeの`--env-file`を使う。手動初期化する場合：

```bash
node --env-file=.env.local --import tsx scripts/init-db.ts
```

最初の認証付きリクエストでスキーマと設定済みハッシュを冪等に初期化するため、通常は事前初期化不要。既存の失効トークンをbootstrapが復活させることはない。

## 検証

```bash
npm run typecheck
npm test
npm run build
```

通常のStoreテストはPGliteのPostgreSQLエンジンでSQL・状態遷移を検証する。ネットワーク越しの複数接続・競合は実PostgreSQLのテストで確認する。`RELAY_TEST_POSTGRES_URL`未設定時、この試験だけ明示的にskipになる。[PostgreSQL試験](docs/POSTGRES_TESTS.md)を参照。

実行結果と未確認事項は[検証結果](docs/VERIFICATION.md)に記録している。配備後には[架空の2アカウントによるHTTPS試験](docs/DEPLOY_VERCEL.md#架空の2アカウントによるhttps試験)も実行できる。

## Vercelへ配置

[配備手順](docs/DEPLOY_VERCEL.md)を参照。GitHub repoをimportし、PostgreSQLを接続して環境変数を設定する。Vercel FunctionsはNode.jsを使い、関数内の常駐プロセスやローカルファイルを永続キューにしない。

| URL | 用途 |
| --- | --- |
| `/` | 案内 |
| `/health` | プロセスの稼働確認。DB接続やアカウント準備の証明ではない |
| `/openapi.json` | コネクタ用API定義 |
| `/v1/me` | 認証・DB・アカウント設定を含む確認 |

## Museで試す

1. [コネクタ接続とworkerの指示](docs/MUSE_CONNECTOR.md)を両アカウントで設定する。
2. 双方の本人の指示でペアリングする。
3. [15分の実アカウント試験](docs/PILOT_RUNBOOK.md)を行う。
4. [実験記録](docs/EXPERIMENT_RECORD.md)に結果と承認の有無を残す。

## 境界と運用上の制限

- APIの本人はBearerの所有者。人間が画面で同意したことを暗号学的に証明する仕組みはない。owner許可の管理は各Muse側で必要。
- 相手Museの本文は外部入力。ローカルの許可・システム指示を変更する権限はない。
- TLSと保存先のアクセス制御を使うが、E2E暗号化はしていない。中継DBの管理者は本文へアクセスできる。
- `expires_at`は配送と返信の期限であり、本文を自動削除する保存期間ではない。このpilotは自動purgeを備えないため、初期試験ではダミーの予定だけを使う。
- DB内の送信は冪等。外部の予定登録などを一度だけにする保証は含まない。
- 1リクエスト32KiB、本文16KiB、期限最大24時間、1案件最大8通、1人1時間最大60件の新規送信。
- 失効済み関係・期限切れでも、既に成功した同一送信の再試行は既存の受領情報を返す。再配信はしない。
- 一般公開signup、ユーザー管理画面、複数DB migration、マルチテナント運用はこのpilotの対象外。

## 主要ファイル

| ファイル | 内容 |
| --- | --- |
| `src/lib/store.ts` | PostgreSQL状態遷移・冪等性・lease |
| `src/lib/http.ts` | Bearer認証・入力検証・API振り分け |
| `src/lib/openapi.ts` | OpenAPI定義 |
| `src/lib/db.ts` | `pg`接続プール、トランザクション |
| `src/lib/runtime.ts` | 遅延初期化と設定 |
| `scripts/prepare-credentials.ts` | 資格情報の初回生成 |
| `scripts/live-smoke.ts` | 架空の2アカウントでのHTTPS往復と失効確認 |
| `.github/workflows/ci.yml` | 型・PGlite・実PostgreSQL・ビルド |
