# Vercelへの配備

## 1. 新規repo

GitHubリポジトリを作成し、コード、lockfile、CIをpushする。公開範囲は所有者が設定する。`.env.local`、`credentials/`、DB接続文字列はコミットしない。

## 2. Vercelプロジェクト

VercelでGitHub repoをimportする。Framework PresetはNext.js、Root Directoryはルート、Node.jsは24.x。Installは`npm ci`、Buildは`npm run build`。`vercel.json`でNext.jsを指定済み。

このプロジェクトにはVercel Cronや常駐workerは不要。Muse側のhook/cronが起動を担当する。

## 3. PostgreSQL

Vercel MarketplaceのNeon等で、このrelay専用のPostgreSQLを作成してプロジェクトに接続する。試験時は利用可能な無料枠を選ぶ。料金や契約が必要な選択は所有者が判断する。

本番とPreviewは異なるDB・異なるアカウント資格情報を使う。Previewへ本番の接続文字列を共用しない。DBと関数のリージョンは近づける。

アプリは`DATABASE_URL`を優先し、未設定時のみ`POSTGRES_URL`を使う。プロバイダが指定するpooling用URLを使う。TLSは接続URLの設定に従う。証明書検証を無効化する設定を追加しない。

## 4. アカウント登録

信頼できるローカル環境で次を実行する。

```bash
npm ci
npm run credentials -- alice bob
```

`credentials/bootstrap.json`のJSON配列を`RELAY_BOOTSTRAP_JSON`へ設定する。これはuser IDとSHA-256ハッシュだけ。各`.token`はその本人のMuseコネクタの安全な資格情報入力へ渡す。raw tokenを会話・hook・repoに書かない。

環境変数を更新したら新しいDeploymentを作成する。既存Deploymentの環境変数は変更されない。

| 変数 | 必須 | 値 |
| --- | --- | --- |
| `DATABASE_URL`または`POSTGRES_URL` | 必須 | 専用PostgreSQLの接続URL |
| `RELAY_BOOTSTRAP_JSON` | 初回登録に必要 | `[{"user_id":"alice","token_sha256":"64桁のhash"},…]` |
| `RELAY_PUBLIC_URL` | コネクタへのimport時に推奨 | 本番HTTPS origin。未設定時はOpenAPIのserversを省略 |
| `NEXT_TELEMETRY_DISABLED` | 任意 | `1` |

`NEXT_PUBLIC_`を資格情報の名前に付けない。アプリのクライアントコードへ秘密を渡さない。

## 5. 配備後の確認

1. `/health`が200。これはHTTPプロセスだけの確認。
2. `/openapi.json`が200でOpenAPIを返す。
3. 認証なしの`/v1/me`が401。
4. 各人のコネクタから`/v1/me`を呼び、対応する`user_id`が返る。
5. ペアリング前の送信が403。
6. 実アカウント試験を実行し、sender/receiver・別アカウント・承認の有無を記録する。

VercelのDeployment ProtectionがAPI到達を妨げる場合は、まず403やログインHTMLの原因を確認する。本番ホストとBearer認証の組み合わせで到達できる設定を検討し、トークンをURLへ埋め込む回避策は使わない。既存のセキュリティ設定を無断で弱めない。

## 接続プールと初期化

`pg.Pool`はwarm instanceごとに最大3接続。Vercel上では`attachDatabasePool`を使ってidle接続を管理する。初期化は初回リクエストで実行し、DB上のadvisory lockで重複DDLを防ぐ。初期化失敗は503、次回リクエストで再試行する。build時にDB接続は行わない。

503の`service_not_configured`は接続先やアカウント登録設定の不足・不備、`database_unavailable`はDB操作が完了できなかったことを表す。`/openapi.json`だけが`configuration_invalid`を返す場合は`RELAY_PUBLIC_URL`を確認する。どの場合もレスポンスに実際の接続文字列は出さない。

## 失効と復旧

自分のトークンは`POST /v1/me/revoke-token`で失効する。旧ハッシュをbootstrapへ残したまま再起動しても復活しない。新トークンが必要なら新しい乱数値を発行し、別のhashを同じuser IDへ追加する。旧tokenの失効とコネクタ側の更新を確認する。

DBのバックアップ・復元は接続先プロバイダの機能で管理する。復元で過去の配送状態へ戻ると再送判断に影響するため、復元中は送信を止め、各Museのoutboxと照合してから再開する。

## 公式資料

- [VercelのGit配備](https://vercel.com/docs/git)
- [Marketplace Storage](https://vercel.com/docs/marketplace-storage)
- [Functionsと接続プール](https://vercel.com/kb/guide/connection-pooling-with-functions)
- [環境変数](https://vercel.com/docs/environment-variables)
- [Next.js Route Handlers](https://nextjs.org/docs/app/api-reference/file-conventions/route)
