# ローカル検証結果

この記録はTypeScript実装のローカル検証。Museから受領した先行localhost実験の成功とは区別する。

## 実行環境

- Node.js 24.22.3
- Next.js 16.5.1
- TypeScript 7.0.2
- PGlite 0.6.3

## 結果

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

ローカル環境にはPostgreSQLサーバーがない。通常のOSパッケージ導入は管理権限不足で失敗したため、実PostgreSQLの3件を成功扱いにしていない。GitHub ActionsにはPostgreSQL 16の専用テストDBを設定済み。

以下は外部アカウント・配備後に確認する：

1. GitHub Actionsでの全テスト。
2. Vercelと実PostgreSQLの接続、アカウントbootstrap。
3. 別々の本人アカウントでのMuseコネクタ認証。
4. workerの本番sendに必要な承認。
5. 15分の実アカウント試験とwaiting_userからの再開。

PGliteはSQLと状態遷移を確認できるが、ネットワーク越しの独立PostgreSQL接続を使う試験の代用にはしない。
