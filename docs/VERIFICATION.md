# 検証結果

この記録はTypeScript実装のローカル・CI・配備検証。Museから受領した先行localhost実験の成功とは区別する。

## Vercel初回配備（2026-12-10 JST）

commit `4806d6c0dd93cf85691d71ad9cf8e220a41d4d60` をGitHubからProductionへ配備し、Vercelの状態が **READY**、ビルドログが `Deployment completed` であることを確認した。

- Next.js、Node.js 24.x、`npm ci`、`npm run build`。関数リージョンはSingapore（`sin1`）。
- [配備の詳細](https://vercel.com/moksha-studio-llcs-projects/muse-relay/FF3tjyswrMEMPr4evcDYRZjKmZ8K)
- [本番URL](https://muse-relay-chi.vercel.app)

登録済みProductionドメインで、共有リンクやbypassを使わず、匿名HTTPS GETによる `/health` 200、`/openapi.json` 200、`/v1/me` 401（アプリのBearer不足エラー）を確認した。自動生成されたteam aliasはVercel認証へ302を返すため、コネクタには上記本番URLを使う。Deployment Protectionの設定変更はしていない。

この時点ではDBとアカウントbootstrapは未設定。認証付きのAPI往復は未検証。READYと匿名HTTP確認だけでは、Muse間通信の稼働完了を表さない。

`RELAY_PUBLIC_URL` はProductionの環境変数へ設定済み。環境変数は次の配備から反映される。

架空の2アカウントでHTTPS往復と後片付けを行う `scripts/live-smoke.ts` を追加した。資格情報の準備・入力拒否・当該ファイルの型チェックはローカルで成功した。実HTTPSへの試験はまだ実行していない。

## GitHub Actionsでの追加検証（2026-12-10 JST）

[CI run #1](https://github.com/knchst/muse-relay/actions/runs/48334106602)で、commit `426e2a820fe3d56d8da079c92a5bd70c60aa46ff`の検証がすべて成功した。

- Node.js 24・PostgreSQL 16の独立CI環境で`npm ci`成功。
- 型チェック成功。
- **28件成功・0失敗・0skip**。ローカルで未実行だった実PostgreSQLの3件も成功。
- 本番ビルド成功。

実PostgreSQLで、独立接続プール間の同時claim、古いleaseの返信拒否と成功済み送信の冪等性、pair/token失効の永続化を確認した。以降の表は先行するローカル検証の記録を保持している。

## 実行環境

- Node.js 24.22.3
- Next.js 16.5.1
- TypeScript 7.0.2
- PGlite 0.6.3

## ローカルでの結果

| 検証 | 結果 |
| --- | --- |
| `npm run typecheck` (`next typegen` + `tsc --noEmit`) | 成功 |
| `npm test` | 28件中25成功・0失敗・3skip |
| Store / PGlite | 12件成功 |
| HTTP / PGlite | 12件成功 |
| 実PostgreSQL用の接続先ガード | 1件成功 |
| 独立pool間の実PostgreSQL試験 | 3件未実行 |
| `npm run build` | 成功 |
| `next start`による実HTTP確認 | 成功 |
| `npm audit --omit=dev --audit-level=high` | 検出0件 |

HTTP確認は、トップページ200、healthのJSON、OpenAPI 3.1、Bearerなし401、DB未設定503を本番buildのサーバーに対して確認した。試験サーバーは終了済み。

## 確認した不変条件

- 受信箱のアカウント分離、送信者の偽装フィールド拒否。
- 招待の受諾が済む前の送信拒否。
- 受信→返信→完了、成功済み送信の再試行による重複防止。
- 古いleaseによる新規返信の拒否。
- 本人判断待ちの保留と再開、古い完了tokenの失効。
- pair・token取消の維持。再bootstrapによるtoken復活防止。
- 実受信byte数に基づく上限、型・余分なフィールド・不正UTF-8の拒否。
- 期限・案件の参加者固定・件数上限。
- 入力本文・認証情報・DB接続文字列をエラーや監査へ混ぜない。
- OpenAPIの認証と書込み操作の説明。

## 未実行の確認

ローカル環境にはPostgreSQLサーバーがないため、実PostgreSQLの3件は上記GitHub ActionsのPostgreSQL 16で確認した。

以下は外部アカウント・配備後に確認する：

1. Vercelと実PostgreSQLの接続、アカウントbootstrap。
2. 別々の本人アカウントでのMuseコネクタ認証。
3. workerの本番sendに必要な承認。
4. 15分の実アカウント試験とwaiting_userからの再開。

PGliteはSQLと状態遷移を確認できるが、ネットワーク越しの独立PostgreSQL接続を使う試験の代用にはしない。
