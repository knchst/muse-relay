# PostgreSQLの検証

tests/postgres.test.tsは、実際のPostgreSQLサーバーとpg接続プールを使う任意実行の統合試験。PGliteによる単体試験とは別に、独立した接続プール間のロック・再送・永続化を確認する。

## 試験内容

1. 別々の接続プールから同じ受信箱を同時にclaimし、有効な処理予約が一つになる。
2. 古いleaseでの新規返信を拒否する。送信成功後の結果取り逃しでは、同じoperation_idの再試行が同じmessage_idを返す。
3. 接続取消とトークン失効がStoreを作り直しても残る。初期化データの再適用で失効トークンを復活させない。

環境変数RELAY_TEST_POSTGRES_URLがない場合、この3件は明示的にskipする。指定されているのに接続できない場合は失敗する。skipをPostgreSQLでの成功として扱わない。

## 専用DBとschema

接続先はloopbackホストの専用DB名relay_testに限定する。DATABASE_URLやPOSTGRES_URLを試験用接続先として流用しない。queryによるhost、database、optionsなどの上書きも拒否する。

各試験はrelay_test_<UUID>という固有schemaを作り、そのschemaを接続のsearch_pathに設定する。終了時は関連プールを閉じ、自分が作ったschemaだけを削除する。既存schemaやDB全体をリセットしない。

## ローカル実行例

以下のパスワードは、loopback上の使い捨てテストコンテナ専用の公開値。本番接続の資格情報には使わない。

~~~bash
docker run --rm --name muse-relay-pg-test \
  -e POSTGRES_USER=relay_test \
  -e POSTGRES_PASSWORD=local-ci-test-only \
  -e POSTGRES_DB=relay_test \
  -p 127.0.0.1:5432:5432 postgres:16
~~~

PostgreSQLが起動したら、別のターミナルで実行する。

~~~bash
RELAY_TEST_POSTGRES_URL='postgresql://relay_test:local-ci-test-only@127.0.0.1:5432/relay_test' npm test
~~~

試験後にコンテナを停止する。

~~~bash
docker stop muse-relay-pg-test
~~~

## GitHub Actions

.github/workflows/ci.ymlがNode.js 24と使い捨てPostgreSQL 16を用意し、npm ci、型検査、全試験、Next.js buildを実行する。CIはRELAY_TEST_POSTGRES_URLを必ず設定するため、PostgreSQL試験が未設定のままskipして成功する構成にはしない。

このworkflowを追加したこと自体は、CIやPostgreSQLでの試験成功を意味しない。実行結果を確認してから成功と記録する。

## 一次資料

- node-postgres Pool: https://node-postgres.com/apis/pool
- PostgreSQL service container: https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers
- GitHub checkout: https://github.com/actions/checkout
- GitHub setup-node: https://github.com/actions/setup-node
