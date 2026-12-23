/* =====================================================================
   Kart Kokpiti — Raporlar ekranı (borcun seyri, aylık faiz, ödeme geçmişi)
   app.js (kabuk) önce yüklenir; ortak yardımcılar App.I üzerinden gelir.
   ===================================================================== */
(function () {
  "use strict";
  const K = window.KT, App = window.App, I = App.I;
  const { moneyHtml, moneyMultiHtml, cardColor, fmtTL0, esc, $, mh } = I;

  const MONTHS_BACK = 12;
  const PAY = p => (p.kind || "pay") === "pay";   // iade ve döviz çevirme (convIn/convOut) ödeme değildir

  /* ay sonu (bu ay için bugün) */
  const monthEnd = (ym, t) => { if (ym === K.ymOf(t)) return t; const [y, m] = ym.split("-").map(Number); return new Date(y, m, 0); };

  /* ayların listesi: en fazla 12 ay, ilk veri ayından önce başlamaz */
  function monthRange(DB, t) {
    const nowYM = K.ymOf(t);
    const firsts = DB.statements.map(s => s.month).concat(DB.payments.map(p => p.d.slice(0, 7))).filter(Boolean).sort();
    let start = K.ymAdd(nowYM, -(MONTHS_BACK - 1));
    if (firsts.length && firsts[0] > start) start = firsts[0];
    const out = [];
    for (let m = start; m <= nowYM; m = K.ymAdd(m, 1)) out.push(m);
    return out;
  }

  /* bankanın ekstreye yazdığı faiz varsa o, yoksa uygulamanın tahmini (interestReport.perRow), ekstre ayına göre */
  function interestByMonth(DB, months, t) {
    const IR = K.interestReport(DB, t.getFullYear(), t);
    const out = {}; months.forEach(m => out[m] = { bank: 0, est: 0 });
    DB.cards.forEach(c => K.accountsOf(c).forEach(ccy => {
      K.ledger(DB, c.id, ccy, t).rows.forEach(r => {
        if (!r.isCut || !out[r.month]) return;
        const p = IR.perRow[r.id]; if (!p) return;
        const v = p.bank != null ? p.bank : p.est; if (!(v > 0)) return;
        const tl = K.toTL(DB, v, ccy, r.month) || 0;
        if (p.bank != null) out[r.month].bank += tl; else out[r.month].est += tl;
      });
    }));
    return { byMonth: out, year: IR };
  }

  function paymentsByMonth(DB, months) {
    const out = {}; months.forEach(m => out[m] = { tl: 0, n: 0 });
    DB.payments.filter(PAY).forEach(p => {
      const m = p.d.slice(0, 7); if (!out[m]) return;
      out[m].tl += K.toTL(DB, +p.a || 0, p.ccy, m) || 0; out[m].n++;
    });
    return out;
  }

  /* basit çubuk grafik: parts = [{ v, cls }] (alttan üste), label = çubuğun üstündeki yazı */
  function barsHtml(rows) {
    const max = Math.max(1, ...rows.map(r => r.parts.reduce((a, p) => a + p.v, 0)));
    return `<div class="bars">${rows.map(r => {
      const tot = r.parts.reduce((a, p) => a + p.v, 0);
      return `<div class="b" title="${esc(r.tip)}"><div class="bcol"><em>${tot > 0.5 ? fmtTL0(tot) : ""}</em>
        <div class="bstack" style="height:${tot > 0.5 ? `calc((100% - 74px) * ${(tot / max).toFixed(4)})` : "2px"}">${r.parts.slice().reverse().filter(p => p.v > 0.5).map(p => `<i class="${p.cls}" style="flex:${p.v}"></i>`).join("")}</div></div>
        <span>${K.MONTHS_SHORT[+r.m.slice(5) - 1]}${r.m.slice(5) === "01" || r.first ? `<small>${r.m.slice(2, 4)}</small>` : ""}</span></div>`;
    }).join("")}</div>`;
  }

  /* değişim etiketi: borç artınca kırmızı ▲, azalınca yeşil ▼ */
  const deltaHtml = d => Math.abs(d) < 0.5 ? `<span class="faint">değişmedi</span>`
    : `<span class="${d > 0 ? "bad" : "ok"}">${d > 0 ? "▲" : "▼"} ${K.fmt(Math.abs(d))}</span>`;

  function renderRaporlar() {
    const el = $("#page-raporlar"), DB = App.DB, t = App.today();
    if (!DB.cards.length || (!DB.statements.length && !DB.payments.length)) {
      el.innerHTML = `<div class="card"><div class="empty">${I.emptyArt("report")}Rapor için önce kart ve ekstre gir. Ekstreler ve ödemeler biriktikçe borcunun seyri, faiz ve ödeme geçmişi burada aylara göre görünür.</div></div>`;
      return;
    }
    const months = monthRange(DB, t), nowYM = K.ymOf(t);
    const debt = months.map(m => ({ m, v: K.summary(DB, monthEnd(m, t)).totalTL }));
    const INT = interestByMonth(DB, months, t);
    const PM = paymentsByMonth(DB, months);

    const cur = debt[debt.length - 1].v;
    const back3 = debt[Math.max(0, debt.length - 4)];
    const paid12 = months.reduce((a, m) => a + PM[m].tl, 0);
    const paidN = months.reduce((a, m) => a + PM[m].n, 0);
    const IY = INT.year;

    const stat = (k, v, s) => `<div class="card"><div class="stat"><span class="k">${k}</span><span class="v">${v}</span><span class="s">${s}</span></div></div>`;
    const statsHtml = `<div class="stats" style="grid-template-rows:none;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin-bottom:var(--s5)">
      ${stat("Şu anki borç", moneyHtml(cur), `${K.monthLabel(back3.m, true)}'dan beri ${deltaHtml(cur - back3.v)}`)}
      ${stat(`Son ${months.length} ayda ödenen`, moneyHtml(paid12), `${paidN} ödeme`)}
      ${stat(`${t.getFullYear()} yılında faiz`, `<span class="${IY.total > 0.5 ? "bad" : ""}">${moneyHtml(IY.total)}</span>`, [IY.bank > 0.5 ? "bankadan " + K.fmt(IY.bank) : "", IY.est > 0.5 ? "tahmini " + K.fmt(IY.est) : "", IY.inst > 0.5 ? "ekstre taksiti " + K.fmt(IY.inst) : ""].filter(Boolean).join(" · ") || "faiz yok")}
      ${stat("Bu ay ödenen", moneyHtml(PM[nowYM] ? PM[nowYM].tl : 0), `${PM[nowYM] ? PM[nowYM].n : 0} ödeme`)}
      ${(() => { const ST = K.onTimeStreak(DB, t); if (!ST.total) return "";
        return stat("Zamanında ödeme serisi", `<span class="${ST.months ? "ok" : "warn"}">${ST.months} ay</span>`,
          ST.months ? `${K.monthLabel(ST.since, true)}'dan beri her asgari son ödeme gününe kadar ödendi` : `${K.monthLabel(ST.broken.month, true)}: ${ST.broken.late.map(x => esc(x.card.name)).join(", ")} gecikti`); })()}
    </div>`;

    /* borcun seyri */
    const debtRows = debt.map((x, i) => ({ m: x.m, first: i === 0, parts: [{ v: x.v, cls: "t1" }],
      tip: K.monthLabel(x.m) + (x.m === nowYM ? " (bugün)" : " sonu") + ": " + K.fmt(x.v) + (i ? " · önceki aya göre " + (x.v - debt[i - 1].v >= 0 ? "+" : "−") + K.fmt(Math.abs(x.v - debt[i - 1].v)) : "") }));
    const prev = debt.length > 1 ? debt[debt.length - 2] : null;
    const debtHtml = `<div class="sec-title"><h2>Borcun seyri</h2><span class="hint">her ay sonu kesilmiş ekstrelerden kalan · TL karşılığı</span></div>
      <div class="card">${barsHtml(debtRows)}
        <div class="lim-legend" style="margin-top:var(--s3)">${prev ? `<span>geçen aya göre ${deltaHtml(cur - prev.v)}</span>` : ""}<span>${K.monthLabel(debt[0].m, true)}'dan beri ${deltaHtml(cur - debt[0].v)}</span></div>
      </div>`;

    /* aylık faiz */
    const anyInt = months.some(m => INT.byMonth[m].bank + INT.byMonth[m].est > 0.5);
    const intHtml = `<div><div class="sec-title"><h2>Aylık faiz</h2><span class="hint">ekstreye giren faiz · ekstre ayına göre</span></div>
      <div class="card">${anyInt ? barsHtml(months.map((m, i) => ({ m, first: i === 0,
        parts: [{ v: INT.byMonth[m].bank, cls: "t1" }, { v: INT.byMonth[m].est, cls: "t3" }],
        tip: K.monthLabel(m) + " ekstresi: " + K.fmt(INT.byMonth[m].bank + INT.byMonth[m].est) })))
        + `<div class="lim-legend" style="margin-top:var(--s3)"><span><i class="t1"></i>bankanın yazdığı</span><span><i class="t3"></i>uygulamanın tahmini</span></div>
           <div class="faint" style="font-size:12px;margin-top:var(--s2)">Ekstreye bankanın yazdığı faizi girdiysen o, girmediysen önceki ekstreden kalan borç için tahmin kullanılır.${IY.inst > 0.5 ? ` Uygulamada kayıtlı ekstre taksitlendirmelerinin faiz payı (${K.fmt(IY.inst)}) yukarıdaki yıllık toplamda var, grafikte yok.` : ""}</div>`
        : `<div class="empty" style="padding:14px 8px">Bu aylarda ekstrelerine faiz girmemiş. 🎉</div>`}</div></div>`;

    /* ödeme geçmişi */
    const last = DB.payments.filter(PAY).slice().sort((a, b) => b.d < a.d ? -1 : b.d > a.d ? 1 : 0).slice(0, 10);
    const payHtml = `<div><div class="sec-title"><h2>Ödeme geçmişi</h2><span class="hint">aylık toplam · TL karşılığı</span></div>
      <div class="card">${paidN ? barsHtml(months.map((m, i) => ({ m, first: i === 0, parts: [{ v: PM[m].tl, cls: "t1" }],
        tip: K.monthLabel(m) + ": " + K.fmt(PM[m].tl) + " · " + PM[m].n + " ödeme" })))
        : `<div class="empty" style="padding:14px 8px">Bu aylarda ödeme girilmemiş.</div>`}</div></div>`;
    const lastHtml = last.length ? `<div class="sec-title"><h2>Son ödemeler</h2><span class="hint">en yeni ${last.length}</span></div>
      <div class="card"><div class="list">${last.map(p => {
        const c = K.cardById(DB, p.cardId);
        return `<div class="item" style="--bank:${c ? cardColor(c) : "var(--line-2)"}"><span class="bar"></span>
          <div><div class="t">${c ? esc(c.name) : "Silinmiş kart"}${p.ccy !== "TRY" ? ` <span class="pill">${p.ccy}</span>` : ""}</div><div class="m">${K.fmtDate(p.d, true)}${p.note ? " · " + esc(p.note) : ""}</div></div>
          <div class="r"><div class="amt" style="font-size:16px">${moneyHtml(+p.a || 0, p.ccy)}</div></div></div>`;
      }).join("")}</div></div>` : "";

    /* yıl özeti (ocakta geçen yıl) */
    const YR = t.getMonth() === 0 ? t.getFullYear() - 1 : t.getFullYear();
    const YS = K.yearSummary(DB, YR, t);
    const ysHtml = `<div class="sec-title"><h2>${YR} özeti</h2><span class="hint">${YR === t.getFullYear() ? "bugüne kadar" : "geçen yıl"} · TL karşılığı</span></div>
      <div class="stats" style="grid-template-rows:none;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));margin-bottom:var(--s2)">
        ${stat("Yeni harcama", moneyHtml(YS.spend), YS.skipped.length ? "faiz hariç · " + YS.skipped.map(m => K.monthLabel(m, true)).join(", ") + " ilk ekstre, sayılmadı" : "faiz hariç")}
        ${stat("Ödenen", moneyHtml(YS.paid), YS.payN + " ödeme")}
        ${stat("Faiz", `<span class="${YS.interest > 0.5 ? "bad" : ""}">${moneyHtml(YS.interest)}</span>`, YS.topCard ? "en çok " + esc(YS.topCard.card.name) + ": " + K.fmt(YS.topCard.total) : "faiz ödenmedi")}
        ${YS.shared.map(s => stat(esc(s.person.name) + " ile hesaplaşma", Object.keys(s.in).length ? moneyMultiHtml(s.in) : "—",
          (Object.keys(s.in).length ? esc(s.person.name) + " sana ödedi" : "") + (Object.keys(s.out).length ? (Object.keys(s.in).length ? " · " : "") + "sen ödedin " + K.fmtMulti(s.out) : ""))).join("")}
      </div>`;

    /* ödeme ısı haritası: gün gün ödenen (TL), en fazla son 53 hafta, ilk ödemeden önce başlamaz */
    const payDays = {};
    DB.payments.filter(PAY).forEach(p => { payDays[p.d] = (payDays[p.d] || 0) + (K.toTL(DB, +p.a || 0, p.ccy, p.d.slice(0, 7)) || 0); });
    const pdKeys = Object.keys(payDays).sort();
    let heatHtml = "";
    if (pdKeys.length) {
      const day0 = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 364), first = K.parseISO(pdKeys[0]);
      const s0 = first > day0 ? first : day0;
      const start = new Date(s0.getFullYear(), s0.getMonth(), s0.getDate() - ((s0.getDay() + 6) % 7));   // pazartesiye
      const vals = Object.values(payDays).filter(v => v > 0.5).sort((a, b) => a - b);
      const q = f => vals[Math.min(vals.length - 1, Math.floor(vals.length * f))];
      const lv = v => !(v > 0.5) ? 0 : v <= q(0.25) ? 1 : v <= q(0.5) ? 2 : v <= q(0.75) ? 3 : 4;
      const cells = [];
      for (let d = new Date(start); d <= t; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
        const k = K.isoDate(d), v = payDays[k] || 0;
        cells.push(`<i class="l${lv(v)}" title="${K.fmtDate(k, true)}${v > 0.5 ? ": " + K.fmt(v) : ": ödeme yok"}"></i>`);
      }
      const days = pdKeys.filter(k => K.parseISO(k) >= start).length;
      heatHtml = `<div class="sec-title"><h2>Ödeme günleri</h2><span class="hint">${K.fmtDate(K.isoDate(start), true)} – bugün · ${days} gün ödeme yapıldı</span></div>
        <div class="card"><div class="heat-wrap"><div class="heat">${cells.join("")}</div></div>
        <div class="lim-legend" style="margin-top:var(--s3)"><span>az</span><span class="heat-key"><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i></span><span>çok</span><span class="faint">her kare bir gün, sütunlar hafta (pazartesi üstte)</span></div></div>`;
    }

    /* bankanın faizi ↔ uygulamanın tahmini */
    const IC = K.interestCheck(DB, t).filter(r => r.month >= months[0]);
    const icHtml = IC.length ? (() => {
      const sb = IC.reduce((a, r) => a + (K.toTL(DB, r.bank, r.ccy, r.month) || 0), 0), se = IC.reduce((a, r) => a + (K.toTL(DB, r.est, r.ccy, r.month) || 0), 0);
      const d = sb - se;
      return `<div class="sec-title"><h2>Bankanın faizi ve tahmin</h2><span class="hint">${IC.length} ekstre · toplamda ${Math.abs(d) < 0.5 ? "aynı" : `tahmin ${K.fmt(Math.abs(d))} ${d < 0 ? "fazla" : "az"}`}</span></div>
      <div class="card"><div class="list">${IC.map(r => {
        const big = Math.abs(r.diff) > Math.max(1, r.bank * 0.1);
        return `<div class="item" style="--bank:${cardColor(r.card)}"><span class="bar"></span>
          <div><div class="t">${esc(r.card.name)}${r.ccy !== "TRY" ? ` <span class="pill">${r.ccy}</span>` : ""}</div><div class="m">${K.monthLabel(r.month)} ekstresi · tahmin ${K.fmt(r.est, r.ccy)} · <span class="${big ? "warn" : "faint"}">${Math.abs(r.diff) < 0.005 ? "fark yok" : "fark " + (r.diff > 0 ? "+" : "−") + K.fmt(Math.abs(r.diff), r.ccy)}</span></div></div>
          <div class="r"><div class="amt" style="font-size:16px">${moneyHtml(r.bank, r.ccy)}</div></div></div>`;
      }).join("")}</div>
      <div class="faint" style="font-size:12px;margin-top:var(--s2)">Bankanın ekstreye yazdığı faiz girilmiş ekstreler. Fark = banka − tahmin; %10'dan büyük farklar turuncu.</div></div>`;
    })() : "";

    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:var(--s4)"><div><h2 style="font-size:22px">Raporlar</h2><div class="muted" style="font-size:14px">${K.monthLabel(months[0])} – ${K.monthLabel(nowYM)}</div></div>
        <button class="btn ghost" data-act="printMonth">${I.ic("receipt")} Aylık özeti yazdır</button></div>
      ${statsHtml}
      ${ysHtml}
      ${debtHtml}
      <div class="grid g2" style="margin-top:0">${intHtml}${payHtml}</div>
      ${icHtml}
      ${heatHtml}
      ${lastHtml}
    `;
  }

  /* yazdırılabilir aylık özet: o ay kesilen ekstreler, o ayki ödemeler ve hesaplaşmalar */
  function monthReportHtml(DB, ym, t) {
    const pr = K.interestReport(DB, +ym.slice(0, 4), t).perRow;
    const rows = [];
    DB.cards.forEach(c => K.accountsOf(c).forEach(ccy => K.ledger(DB, c.id, ccy, t).rows.forEach(r => {
      if (r.isCut && r.month === ym) rows.push({ c, ccy, r, int: pr[r.id] ? (pr[r.id].bank != null ? pr[r.id].bank : pr[r.id].est) : 0, bank: !!(pr[r.id] && pr[r.id].bank != null) });
    })));
    const tl = (v, ccy) => K.toTL(DB, v, ccy, ym) || 0;
    const sum = f => rows.reduce((a, x) => a + tl(f(x), x.ccy), 0);
    const pays = DB.payments.filter(p => PAY(p) && p.d.slice(0, 7) === ym).sort((a, b) => a.d < b.d ? -1 : 1);
    const sets = DB.shared.settlements.filter(s => s.d && s.d.slice(0, 7) === ym);
    const person = id => (DB.shared.people.find(p => p.id === id) || {}).name || "?";
    const nm = x => esc(x.c.name) + (x.ccy !== "TRY" ? " " + x.ccy : "");
    return `<div class="print-month">
      <h4>${K.monthLabel(ym)} ekstreleri</h4>
      ${rows.length ? `<table class="ptable wide"><thead><tr><th>Kart</th><th>Ekstre</th><th>Son ödeme</th><th>Ödenen</th><th>Kalan</th><th>Faiz</th></tr></thead><tbody>
        ${rows.map(x => `<tr><td>${nm(x)}</td><td data-l="Ekstre">${K.fmt(x.r.amount, x.ccy)}</td><td data-l="Son ödeme">${K.fmtDate(K.isoDate(x.r.due), true)}</td><td data-l="Ödenen">${K.fmt(x.r.paid, x.ccy)}</td><td data-l="Kalan">${K.fmt(x.r.rem, x.ccy)}</td><td data-l="Faiz">${x.int > 0.005 ? K.fmt(x.int, x.ccy) + (x.bank ? "" : " (tahmin)") : "—"}</td></tr>`).join("")}
        <tr class="tot"><td>Toplam (TL karşılığı)</td><td data-l="Ekstre">${K.fmt(sum(x => x.r.amount))}</td><td></td><td data-l="Ödenen">${K.fmt(sum(x => x.r.paid))}</td><td data-l="Kalan">${K.fmt(sum(x => x.r.rem))}</td><td data-l="Faiz">${K.fmt(sum(x => x.int || 0))}</td></tr></tbody></table>`
        : `<p class="faint">Bu ay kesilen ekstre yok.</p>`}
      <h4>${K.monthLabel(ym)} ödemeleri</h4>
      ${pays.length ? `<table class="ptable"><thead><tr><th>Tarih</th><th>Kart</th><th>Tutar</th><th>Not</th></tr></thead><tbody>
        ${pays.map(p => { const c = K.cardById(DB, p.cardId); return `<tr><td>${K.fmtDate(p.d, true)}</td><td>${c ? esc(c.name) : "Silinmiş kart"}${p.ccy !== "TRY" ? " " + p.ccy : ""}</td><td>${K.fmt(+p.a || 0, p.ccy)}</td><td>${esc(p.note || "")}</td></tr>`; }).join("")}
        <tr class="tot"><td colspan="2">Toplam (TL karşılığı)</td><td>${K.fmt(pays.reduce((a, p) => a + (K.toTL(DB, +p.a || 0, p.ccy, ym) || 0), 0))}</td><td>${pays.length} ödeme</td></tr></tbody></table>`
        : `<p class="faint">Bu ay ödeme yok.</p>`}
      ${sets.length ? `<h4>Ortak harcama hesaplaşmaları</h4><table class="ptable"><tbody>${sets.map(s => `<tr><td>${K.fmtDate(s.d, true)}</td><td>${s.dir === "out" ? "Sen → " + esc(person(s.personId)) : esc(person(s.personId)) + " → sen"}</td><td>${K.fmt(+s.amount || 0, s.ccy)}</td></tr>`).join("")}</tbody></table>` : ""}
      <p class="faint" style="font-size:12px">Kart Kokpiti · ${K.fmtDate(K.isoDate(t), true)} tarihinde hazırlandı</p></div>`;
  }
  function openPrintMonth() {
    const DB = App.DB, t = App.today(), ms = monthRange(DB, t).slice().reverse();
    if (!ms.length) return;
    App.modal(`${mh("Aylık özet")}
      <div class="no-print"><label class="lbl" style="margin-top:0">Ay</label><select id="prM">${ms.map(m => `<option value="${m}">${K.monthLabel(m)}</option>`).join("")}</select></div>
      <div id="prBody"></div>
      <div class="btnrow"><button class="btn" id="prGo">${I.ic("receipt")} Yazdır / PDF</button><button class="btn ghost" data-close>Kapat</button></div>`, { wide: true });
    const draw = () => { $("#prBody").innerHTML = monthReportHtml(DB, $("#prM").value, t); };
    $("#prM").onchange = draw; draw();
    $("#prGo").onclick = () => {
      document.body.classList.add("printing");
      const off = () => { document.body.classList.remove("printing"); window.removeEventListener("afterprint", off); };
      window.addEventListener("afterprint", off);
      window.print();
      setTimeout(off, 1000);
    };
  }
  Object.assign(App.ACT, { printMonth: () => openPrintMonth() });

  Object.assign(I, { renderRaporlar, interestByMonth, paymentsByMonth });
})();
