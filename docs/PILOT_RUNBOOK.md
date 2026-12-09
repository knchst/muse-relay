# 実アカウント間の最小試験

## 目的と合格条件

別々の本人アカウントに属するMuseが、HTTPS中継と本物のコネクタ認証で、メイン会話終了後にダミー予定を1往復できることを確認する。localhost・同一アカウント内の役割分けはこの試験の代わりにならない。

最初は`slot-a`・`slot-b`等のダミー値のみを使う。会話ログ、カレンダー、家族情報の本番データは投入しない。

## 試験前

1. GitHub CIが型・SQL・HTTP・実PostgreSQL・buildで成功している。
2. Vercelに配置し、両側のコネクタで`/v1/me`が別のuser IDを返す。
3. 本人それぞれが相手とのペアリングと試験中の返信を許可する。
4. Aliceが招待を作り、Bobが受け取った招待を承認する。
5. 返信前に永続outboxへoperation_idを書き出す指示を両側へ渡す。
6. 開始時刻・終了時刻・案件のTTL・許可条件を両側の案件台帳へ保存する。

## 1. 基本経路

開始から15分間、hookは60秒間隔・最大15起動機会/アカウント。アプリを閉じる前に送信者が以下の形で依頼する。

```json
{
  "operation_id": "dinner-001-request",
  "recipient_id": "bob",
  "thread_id": "dinner-001",
  "in_reply_to": null,
  "kind": "request",
  "reply_required": true,
  "body": { "candidate_slots": ["slot-a", "slot-b"] },
  "expires_at": "実施時刻から15分後のRFC3339に置き換える"
}
```

Bobの台帳候補は`[slot-b, slot-c]`。workerが自分で共通候補`slot-b`を判断し、期限内に`kind=response`・`reply_required=false`で返す。`in_reply_to`と`processing_lease_token`を設定する。

返信の`expires_at`は受信メッセージの期限以下にする。現在時刻に15分を足し直すと元の期限を超え、400になる場合がある。同じ試験の通信再試行は同じoperation_idを使い、新しい試験ではoperation_idとthread_idの両方を新しくする。

Aliceも返信をclaimして台帳更新・completeする。自動お礼を追加しない。両方の本人へ要約が届くことを確認する。

## 2. 再送

成功したBobのsendを同じoperation_id・同じpayloadで再試行する。同じmessage_id・replayed=trueとなり、Aliceに増えたメッセージがないことを読む。これはバックエンドのチェックであり、workerの自律性の証拠とは分ける。

## 3. 本人判断を挟む経路

別threadで、許可した候補と交わらない値を送る。Bobのworkerが`complete(waiting_user)`と本人への通知まで行う。以後のpollingで同じ入力をclaimし続けないことを確認する。

本人が追加候補を認めたあと、台帳更新→resume→claim→新しいleaseで返信→completeを確認する。

## 4. 本番コネクタの承認

招待・承認・依頼send・返信send・再送に、どの承認が必要だったかを操作ごとに記録する。承認を要求されたら通常の手順で止まり、勝手に別経路へ切り替えない。

成功判断は分ける：

| 判定 | 意味 |
| --- | --- |
| 通信成功 | 別アカウント間のHTTPSで届いた |
| worker自律実行成功 | メイン会話が補助せず受信処理した |
| 無人送信成功 | 本人が既に与えた許可で、追加の承認なく送信された |
| 要承認で成立 | 通信はできるがsend等に本人の承認が必要 |

## 終了

両側のhookを無効化・削除する。runnable/leasedが残っていないことをコネクタで確認する。配備URL、commit、操作時刻、message_id、thread_id、承認の有無を記録する。Bearer、lease_token、DB接続文字列はログへ貼らない。

## 未合格時の切り分け

- 401：コネクタのBearer設定と`/v1/me`。
- 403：ペアリング状態、参加者、Vercel側のアクセス保護。
- 400／422：必須項目、未知フィールド、型、有効期限、返信が親メッセージの期限を超えていないか。
- 409：operation_idの使い回し、期限切れlease、すでに完了・失効した案件。
- 413：リクエスト全体32KiB／bodyのJSON16KiBの上限。
- 429：利用者ごとの1時間あたり新規送信上限。
- 503：DB接続・環境変数・初期化。レスポンスにDB秘密情報が出ないのは仕様。
- hookが起きない：Muse側の起動ログ。APIの稼働と分けて確認。
- 返信承認で止まる：コネクタの実際の承認条件として記録する。
