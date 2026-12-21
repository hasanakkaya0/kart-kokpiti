/* =====================================================================
   Kart Kokpiti — komut paleti (Ctrl+K): sayfaya git, işlem başlat, karta ödeme/ekstre.
   "wings 5000" gibi tutar yazılırsa o kartın ödeme formu tutarı dolu açılır ("usd", "€" ile hesap seçilir).
   app.js ve form dosyalarından sonra yüklenir; ortak yardımcılar App.I üzerinden gelir.
   ===================================================================== */
(function () {
  "use strict";
  const K = window.KT, App = window.App, I = App.I;
  const { ic, esc, $, mh, activeCards, cardColor } = I;

  const low = s => String(s || "").toLocaleLowerCase("tr");
  const CCY_WORDS = { TRY: ["tl", "₺", "try", "lira"], EUR: ["eur", "euro", "€", "avro"], USD: ["usd", "dolar", "$"] };
  const NOEV = { preventDefault() { } };
  const act = (a, d) => () => App.ACT[a](d || {}, document.body, NOEV);

  function commands() {
    const out = [];
    [["quickPay", "Ödeme yaptım", "card"], ["quickStatement", "Ekstre geldi", "receipt"], ["batchStatement", "Toplu ekstre gir", "layers"],
      ["periodUpdate", "Dönem içi harcamaları güncelle", "cart"], ["pendNew", "Bekleyen işlem ekle", "hourglass"], ["quickShared", "Ortak harcama ekle", "users"],
      ["openPlanner", "Elimdeki parayı dağıt", "bulb"], ["openPayoff", "Borç bitiş planı", "flag"], ["addCard", "Kart ekle", "card"],
      ["dataCheck", "Veri kontrolü", "ok"], ["fetchRates", "Güncel kuru çek", "fx"], ["exportJSON", "Yedek indir", "save"], ["showKeys", "Klavye kısayolları", "keyboard"]]
      .forEach(([a, n, i]) => { if (App.ACT[a]) out.push({ label: n, hint: "işlem", icon: i, run: act(a) }); });
    [["ozet", "Özet"], ["kartlar", "Kartlar"], ["ortak", "Ortak harcamalar"], ["raporlar", "Raporlar"], ["ayarlar", "Ayarlar"]]
      .forEach(([t, n]) => out.push({ label: n, hint: "sayfa", icon: "dash", run: () => App.setTab(t) }));
    activeCards().forEach(c => {
      const col = cardColor(c), accs = K.accountsOf(c);
      out.push({ label: c.name, hint: "kart detayı", icon: "card", color: col, run: act("cardDetail", { card: c.id }) });
      accs.forEach(ccy => {
        const nm = c.name + (accs.length > 1 ? " " + ccy : "");
        out.push({ label: nm + " · ödeme", hint: "ödeme", icon: "card", color: col, run: act("pay", { card: c.id, ccy }) });
        out.push({ label: nm + " · ekstre", hint: "ekstre", icon: "receipt", color: col, run: act("newStatement", { card: c.id, ccy }) });
      });
    });
    return out;
  }

  /* sorgu: tutar ve para birimi kelimeleri ayrılır, kalan kelimelerin hepsi etikette geçmeli */
  function parse(q) {
    let amount = null, ccy = null;
    const rest = [];
    low(q).split(/\s+/).filter(Boolean).forEach(w => {
      const cw = Object.keys(CCY_WORDS).find(k => CCY_WORDS[k].includes(w));
      if (cw) { ccy = cw; return; }
      if (/\d/.test(w) && /^[\d.,+]+$/.test(w)) { const v = K.calc(w); if (v > 0) { amount = v; return; } }
      rest.push(w);
    });
    return { amount, ccy, rest };
  }
  function results(q, all) {
    const P = parse(q);
    if (P.amount) {   // "wings 5000" → kart adı eşleşen hesaplara dolu ödeme
      const out = [];
      activeCards().forEach(c => {
        if (P.rest.length && !P.rest.every(w => low(c.name).includes(w))) return;
        const accs = K.accountsOf(c), ccy = P.ccy && accs.includes(P.ccy) ? P.ccy : accs[0];
        if (P.ccy && ccy !== P.ccy) return;
        out.push({ label: `${c.name}: ${K.fmt(P.amount, ccy)} ödeme`, hint: "ödeme formu", icon: "card", color: cardColor(c),
          run: () => I.openPayment(c.id, ccy, { amount: P.amount }) });
      });
      return out.slice(0, 8);
    }
    if (!P.rest.length) return all.slice(0, 8);
    return all.filter(c => P.rest.every(w => low(c.label + " " + c.hint).includes(w)))
      .sort((a, b) => (low(b.label).startsWith(P.rest[0]) ? 1 : 0) - (low(a.label).startsWith(P.rest[0]) ? 1 : 0))
      .slice(0, 8);
  }

  function openPalette() {
    const all = commands();
    let list = [], sel = 0;
    App.modal(`${mh("Ne yapmak istiyorsun?")}
      <input type="text" id="cpQ" placeholder="ara ya da yaz: wings 5000, qnb ekstre, raporlar…" autocomplete="off" autofocus>
      <div class="list cp-list" id="cpL"></div>
      <div class="faint" style="font-size:12px;margin-top:var(--s2)">↑↓ seç · Enter aç · Esc kapat</div>`);
    const q = $("#cpQ"), L = $("#cpL");
    const draw = () => {
      list = results(q.value, all);
      if (sel >= list.length) sel = 0;
      L.innerHTML = list.length ? list.map((c, i) => `<div class="item clickable cp-it${i === sel ? " on" : ""}" data-i="${i}" style="--bank:${c.color || "var(--line-2)"}"><span class="bar"></span>
        <div><div class="t">${ic(c.icon)} ${esc(c.label)}</div></div><div class="r"><span class="faint" style="font-size:12px">${esc(c.hint)}</span></div></div>`).join("")
        : `<div class="empty" style="padding:14px 8px">Eşleşen yok</div>`;
    };
    const go = i => { const c = list[i]; if (!c) return; App.closeModal(); c.run(); };
    q.addEventListener("input", () => { sel = 0; draw(); });
    q.addEventListener("keydown", e => {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && list.length) { e.preventDefault(); sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length; draw(); }
      else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); go(sel); }
    });
    L.addEventListener("click", e => { const it = e.target.closest("[data-i]"); if (it) go(+it.dataset.i); });
    draw();
  }

  Object.assign(I, { openPalette });
  Object.assign(App.ACT, { palette: () => openPalette() });
})();
