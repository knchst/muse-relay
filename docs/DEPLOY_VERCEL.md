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

### 架空の2アカウントによるHTTPS試験

DB接続後、実際のMuseを接続する前に `scripts/live-smoke.ts` で中継単体を検証できる。Node.js 24で実行し、stateはリポジトリ外の絶対パスへ置く。stateの親はまだ存在しない固有のディレクトリ、そのさらに上は既存のディレクトリを指定する。

```bash
node --import tsx scripts/live-smoke.ts prepare /tmp/muse-relay-smoke-001/state.json
```

この例のディレクトリは0700、stateは0600で作成される。標準出力の `bootstrap` 配列だけを既存の `RELAY_BOOTSTRAP_JSON` 配列へ追加し、新しく配備する。既存アカウント設定を上書きしない。raw tokenを含むstateは、会話・Git・Vercel環境変数へ渡さない。中断後にも続行する場合は、`/tmp` より長く保持されるリポジトリ外の私有ディレクトリを使う。

本番originを指定して実行する。

```bash
node --import tsx scripts/live-smoke.ts run https://YOUR-DEPLOYMENT.vercel.app /tmp/muse-relay-smoke-001/state.json
```

試験はペアリング、依頼、`waiting_user`、再開、古いleaseの返信拒否、新しいleaseでの返信、同一操作の再送、両受信箱の処理完了を確認する。試験の本文は架空の候補だけ。送信前にoperationとpayloadをstateへ永続化し、HTTPは15秒timeout・redirect禁止で実行する。

成功・失敗のどちらでも関係解除と両トークンの失効を試み、APIが返す401を確認する。後片付けを証明できたときだけraw stateを削除する。途中で中断したstateを再び `run` すると、試験を重複作成せず後片付けだけを行う。失効を確認できなかった場合はstateを保管し、接続を復旧して後片付けを再実行する。

試験後もDBには失効状態と架空メッセージが残る。bootstrapから試験用hashを取り除く場合も、実アカウントの設定は保持する。この試験はMuseコネクタ、hook、本人承認の確認を含まない。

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
