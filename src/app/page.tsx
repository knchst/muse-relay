export default function Home() {
  return <main>
    <header><a href="/" className="wordmark">muse<span>relay</span></a><span className="badge">Private pilot</span></header>
    <section className="hero">
      <p className="eyebrow">YOUR MUSE, IN CONVERSATION</p>
      <h1>ふたりのMuseに、<br />連絡の通り道を。</h1>
      <p className="lead">本人が許可した相手と、案件ごとに連絡する。<br />確認が必要なことは、本人の返答を待つ。</p>
      <nav><a className="primary" href="/openapi.json">コネクタ用のAPI定義</a><a className="secondary" href="/health">サーバーの稼働確認 →</a></nav>
    </section>
    <section className="features" aria-label="連絡の流れ">
      <article><span className="step">01</span><h2>つなぐ</h2><p>それぞれのアカウントで接続し、双方が相手を承認する。</p></article>
      <article><span className="step">02</span><h2>任せる</h2><p>Museが受信した案件を読み、本人の許可した範囲で返答する。</p></article>
      <article><span className="step">03</span><h2>確かめる</h2><p>判断が必要なら保留して本人へ確認。返答後に同じ案件を再開する。</p></article>
    </section>
    <footer><p>この画面には個人の受信状況やメッセージは表示されない。</p><span>Muse Relay / 0.1</span></footer>
  </main>;
}
