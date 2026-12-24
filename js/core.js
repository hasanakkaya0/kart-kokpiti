/* =====================================================================
   Kart Kokpiti — çekirdek mantık (arayüzden bağımsız, Node ile test edilebilir)
   ---------------------------------------------------------------------
   TEMEL KURAL (devir karışmasın diye):
   • Bir kartın her para birimi ayrı bir "hesap"tır (TRY / EUR / USD).
   • Ekstre tutarı = bankadaki "Dönem Borcu" (önceki dönemden kalan dahil).
   • Ödemeler ekstreye değil HESABA girilir; tarihine göre otomatik olarak
     "o tarihte geçerli olan son kesilmiş ekstre"ye yazılır.
   • Güncel borç = hesabın EN SON KESİLMİŞ ekstresinden kalan. Eski ekstrelerin
     kalanı toplanmaz — "devretti" olarak gösterilir. Böylece borç asla ikiye katlanmaz.
   ===================================================================== */
(function (root) {
  "use strict";

  const CCYS = ["TRY", "EUR", "USD"];
  const CCY_SYM = { TRY: "₺", EUR: "€", USD: "$" };
  const CCY_NAME = { TRY: "TL", EUR: "Euro", USD: "Dolar" };
  const MONTHS = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
  const MONTHS_SHORT = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
  const DEFAULT_CATS = ["Yeme-İçme", "Market", "Ulaşım", "Konaklama", "Alışveriş", "Eğlence", "Kişisel", "Sağlık", "Faturalar", "Hediye", "Diğer"];
  const EPS = 0.005;
  /* TCMB azami kart faizi (aylık %), dönem borcu 30 bin altı / 30–180 bin / 180 bin üstü.
     Her dönem "from" tarihinden itibaren kesilen ekstrelere uygulanır (from: null = en baştan). */
  const OLD_TIERS = [{ max: 30000, akt: 3.25, gec: 3.55 }, { max: 180000, akt: 3.75, gec: 4.05 }, { max: null, akt: 4.25, gec: 4.55 }];
  const DEFAULT_TIER_SETS = [
    { from: null, tiers: OLD_TIERS },                                                                                          // 1 Eylül 2026
    { from: "2026-12-01", tiers: [{ max: 30000, akt: 3.08, gec: 3.38 }, { max: 180000, akt: 3.58, gec: 3.88 }, { max: null, akt: 4.08, gec: 4.38 }] }
  ];
  const copySets = sets => sets.map(s => ({ from: s.from || null, tiers: s.tiers.map(x => Object.assign({}, x)) }));

  /* ---------------- veri ---------------- */
  function seed() {
    return {
      v: 2,
      cards: [],
      groups: [],          // ortak limit grupları {id,name,limit}
      statements: [],      // {id,cardId,ccy,month,amount,cutDate?,dueDate?,minPay?}
      payments: [],        // {id,cardId,ccy,d,a,note?}
      pending: [],         // bekleyen işlemler {id,cardId,amountTL,ccy(yansıyacağı),note,d}
      installments: [],    // {id,cardId,ccy,desc,per,count,start}
      rates: {},           // {"2026-10": {EUR:55.1, USD:47.2}}
      settings: {
        minRule: { threshold: 100000, low: 20, high: 40 },
        aktRate: 3.5,
        gecRate: 3.8,
        taxMult: 1.30,     // KKDF %15 + BSMV %15
        // TCMB azami faiz kademeleri (bireysel kart, dönem borcuna göre, aylık %), geçerlilik tarihli dönemler
        tierSets: copySets(DEFAULT_TIER_SETS),
        myName: "Ben"
      },
      shared: { people: [], trips: [], categories: DEFAULT_CATS.slice(), entries: [], settlements: [] },
      meta: { created: isoDate(new Date()), lastBackup: null }
    };
  }

  function uid(prefix) {
    return (prefix || "x") + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* eski/eksik alanları tamamlar — kullanıcının verisi korunur */
  function normalize(DB) {
    const s = seed();
    if (!DB || typeof DB !== "object") return s;
    for (const k of ["cards", "groups", "statements", "payments", "installments"]) if (!Array.isArray(DB[k])) DB[k] = [];
    if (!DB.rates || typeof DB.rates !== "object") DB.rates = {};
    const rawSets = DB.settings && DB.settings.tierSets, rawTiers = DB.settings && DB.settings.rateTiers;
    DB.settings = Object.assign({}, s.settings, DB.settings || {});
    /* eski tek kademe tablosu (rateTiers) → tarihli dönemler. Eski TCMB varsayılanı duruyorsa 1 Aralık 2026 dönemi de eklenir. */
    if (Array.isArray(rawSets) && rawSets.length) DB.settings.tierSets = rawSets;
    else if (Array.isArray(rawTiers) && rawTiers.length) {
      DB.settings.tierSets = [{ from: null, tiers: rawTiers }];
      if (JSON.stringify(rawTiers.map(x => [x.max, x.akt, x.gec])) === JSON.stringify(OLD_TIERS.map(x => [x.max, x.akt, x.gec]))) DB.settings.tierSets.push(copySets(DEFAULT_TIER_SETS)[1]);
    }
    delete DB.settings.rateTiers;
    DB.settings.minRule = Object.assign({}, s.settings.minRule, (DB.settings && DB.settings.minRule) || {});
    DB.shared = Object.assign({}, s.shared, DB.shared || {});
    for (const k of ["people", "trips", "entries", "settlements"]) if (!Array.isArray(DB.shared[k])) DB.shared[k] = [];
    if (!Array.isArray(DB.shared.categories) || !DB.shared.categories.length) DB.shared.categories = DEFAULT_CATS.slice();
    DB.meta = Object.assign({}, s.meta, DB.meta || {});
    if (!Array.isArray(DB.pending)) DB.pending = [];
    DB.statements.forEach(st => {      // eski "bunun provizyonda" alanı → bekleyen işleme çevrilir
      if (st.provTL > 0) {
        const c = DB.cards.find(x => x.id === st.cardId);
        const fx = c && Array.isArray(c.ccys) ? c.ccys.find(x => x !== "TRY") : null;
        DB.pending.push({ id: uid("w"), cardId: st.cardId, amountTL: round2(st.provTL), ccy: fx || "USD", note: "provizyon", d: st.updated || isoDate(new Date()) });
        st.amount = round2(Math.max(0, st.amount - st.provTL));
      }
      delete st.provTL;
    });
    DB.cards.forEach(c => {
      if (!Array.isArray(c.ccys) || !c.ccys.length) c.ccys = ["TRY"];
      if (!c.cutDay) c.cutDay = 8;
      if (!c.dueDay) c.dueDay = 18;
      if (!c.minMode) c.minMode = "auto";
      if (c.archived === undefined) c.archived = false;
      if (!c.rateMode) c.rateMode = "auto";   // eski elle girilmiş oranlar artık kademeden otomatik (elle seçilirse kullanılır)
    });
    DB.v = 2;
    return DB;
  }

  /* ---------------- iki cihazın verisini birleştirme (senkron) ---------------- */
  const isObj = x => !!x && typeof x === "object" && !Array.isArray(x);
  /* anahtar sırasına bakmadan derin eşitlik; undefined alan = alan yok (JSON'daki gibi) */
  function same(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
    if (!isObj(a) || !isObj(b)) return false;
    const ka = Object.keys(a).filter(k => a[k] !== undefined), kb = Object.keys(b).filter(k => b[k] !== undefined);
    return ka.length === kb.length && ka.every(k => same(a[k], b[k]));
  }
  /* base = iki tarafın son ortak hâli (yoksa null). Yalnızca bir taraf değiştirdiyse o alınır; ikisi de değiştirdiyse
     kayıtlar kimliğe göre tek tek birleşir, aynı kayıt iki yerde değiştiyse local kazanır (base yoksa remote).
     Bir tarafta silinip diğerinde değiştirilen kayıt korunur. */
  function mergeDB(base, local, remote) {
    const isList = x => Array.isArray(x) && x.every(i => isObj(i) && i.id != null);
    const pick = (l, r) => base ? l : r;
    const byId = (b, l, r, key) => {
      const map = x => new Map((x || []).map(i => [i.id, i])), B = map(b), L = map(l), M = map(r);
      const ids = (x, y) => x.filter(i => y.has(i.id)).map(i => i.id);
      const localMoved = !!b && !same(ids(b, L), ids(l, B));       // elle sıralama bu cihazda değiştiyse o sıra kalır
      const order = [...new Set((localMoved ? [...l, ...r] : [...r, ...l]).map(i => i.id))];
      return order.map(id => {
        const o = B.get(id), x = L.get(id), y = M.get(id);
        if (x && y) {
          if (same(x, y) || same(o, x)) return y;
          if (same(o, y)) return x;
          if (key === "cards") return obj(o, x, y);
          if (key === "statements" && !!x.estimate !== !!y.estimate) return x.estimate ? y : x;   // bankadan girilen ekstre tahmini ezer
          return pick(x, y);
        }
        const one = x || y;
        return o && same(o, one) ? null : one;                     // diğer tarafta silinmiş ve burada değişmemiş → silinir
      }).filter(Boolean);
    };
    const val = (b, l, r, key) => {
      if (same(l, r) || same(b, l)) return r;
      if (same(b, r)) return l;
      if (isObj(l) && isObj(r)) return obj(b, l, r);
      if (isList(l) && isList(r)) return byId(isList(b) ? b : null, l, r, key);
      return pick(l, r);
    };
    const obj = (b, l, r) => {
      const out = {};
      new Set([...Object.keys(r), ...Object.keys(l)]).forEach(k => { const v = val(isObj(b) ? b[k] : undefined, l[k], r[k], k); if (v !== undefined) out[k] = v; });
      return out;
    };
    const out = normalize(JSON.parse(JSON.stringify(val(base || undefined, local, remote))));
    /* aynı hesabın aynı ayı iki cihazda ayrı ayrı girildiyse tek ekstre kalsın: bankadan girilen, yoksa bu cihazınki */
    const mine = new Set((local.statements || []).map(s => s.id)), score = s => (s.estimate ? 0 : 2) + (mine.has(s.id) === !!base ? 1 : 0), best = {};
    const keyOf = s => s.cardId + "|" + s.ccy + "|" + s.month;
    out.statements.forEach(s => { const k = keyOf(s); if (!best[k] || score(s) > score(best[k])) best[k] = s; });
    out.statements = out.statements.filter(s => best[keyOf(s)] === s);
    /* bir tarafta silinen karta / kişiye diğer tarafta kayıt eklendiyse kart / kişi geri gelir (kayıt sahipsiz kalmasın) */
    const restore = (list, from, refs) => {
      const has = new Set(list.map(x => x.id));
      refs.forEach(id => { if (!id || has.has(id)) return; const x = from.map(f => (f || []).find(i => i.id === id)).find(Boolean); if (x) { list.push(JSON.parse(JSON.stringify(x))); has.add(id); } });
    };
    const src = [local, remote, base].filter(Boolean);
    restore(out.cards, src.map(s => s.cards), [...out.statements, ...out.payments, ...out.installments, ...out.pending].map(x => x.cardId));
    restore(out.shared.people, src.map(s => s.shared && s.shared.people), [...out.shared.entries, ...out.shared.settlements].map(x => x.personId));
    return out;
  }

  /* ---------------- sayı / tarih yardımcıları ---------------- */
  const round2 = v => Math.round((+v || 0) * 100) / 100;
  const pad = n => String(n).padStart(2, "0");
  function isoDate(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function parseISO(s) { if (!s) return null; const [y, m, d] = String(s).split("-").map(Number); return new Date(y, m - 1, d || 1); }
  function ymOf(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1); }
  function ymAdd(ym, k) { const [y, m] = ym.split("-").map(Number); return ymOf(new Date(y, m - 1 + k, 1)); }
  function ymDiff(a, b) { const [ay, am] = a.split("-").map(Number), [by, bm] = b.split("-").map(Number); return (by - ay) * 12 + (bm - am); }
  function daysIn(y, m0) { return new Date(y, m0 + 1, 0).getDate(); }
  function clampDate(y, m0, day) { const d = new Date(y, m0, 1); return new Date(d.getFullYear(), d.getMonth(), Math.min(day, daysIn(d.getFullYear(), d.getMonth()))); }
  function dayDiff(a, b) { return Math.round((b - a) / 86400000); } // b - a (gün)
  function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
  function monthLabel(ym, short) { const [y, m] = ym.split("-"); return (short ? MONTHS_SHORT : MONTHS)[+m - 1] + " " + (short ? y.slice(2) : y); }

  const GROUPED = /^[1-9]\d{0,2}(\.\d{3})+$/;   // binlik noktalı sayı: 12.500
  /* "10000-6000", "3*1500+250", "1.250,50+300" gibi ifadeleri çözer */
  function calc(str) {
    if (str == null) return NaN;
    if (typeof str === "number") return isFinite(str) ? str : NaN;
    let s = String(str).trim().replace(/[₺€$\s]/g, "");
    if (!s) return NaN;
    if (/[^0-9+\-*/().,]/.test(s)) return NaN;
    // her sayı kendi başına okunur: 1.250,50 → 1250.50 · 12.500 → 12500 · 12.5 → 12.5
    s = s.replace(/[\d.,]+/g, n => n.includes(",") ? n.replace(/\./g, "").replace(/,/g, ".") : GROUPED.test(n) ? n.replace(/\./g, "") : n);
    try {
      const v = Function('"use strict";return(' + s + ')')();
      return (typeof v === "number" && isFinite(v)) ? v : NaN;
    } catch (e) { return NaN; }
  }
  /* tutar kutusunda yazarken binlik nokta: 12500 → 12.500. prev: tuştan önceki değer, pos: imleç, del: silme mi.
     Elle yazılan ondalık nokta (12.5) kalır; ama 12.500'den silince kalan "12.50" ondalık değil 1.250'dir.
     İşlemde (3.050-2500) yalnızca noktalı bir sayının içi değiştiyse o sayı yeniden düzenlenir. */
  function groupLive(prev, s, pos, del) {
    const same = { value: s, pos };
    if (!/^[\d.,+\-*/()\s]*$/.test(s)) return same;
    const plain = /^[\d.,]*$/.test(s), nums = x => String(x || "").match(/[\d.,]+/g) || [];
    const old = nums(prev), aligned = old.length === nums(s).length;
    let i = -1;
    const out = s.replace(/[\d.,]+/g, n => {
      i++;
      const was = aligned && GROUPED.test(old[i]) && old[i] !== n;
      if (!plain && !(was && (del || pos < s.length))) return n;
      if ((n.match(/,/g) || []).length > 1) return n;
      if (/^\d+\.\d{0,2}$/.test(n) && !(was && del)) return n;
      const [ip, dp] = n.split(",");
      return ip.replace(/\./g, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".") + (dp === undefined ? "" : "," + dp);
    });
    if (out === s) return same;
    const left = s.slice(0, pos).replace(/\./g, "").length;   // imlecin solunda nokta dışında kaç karakter var
    let np = 0, c = 0; while (np < out.length && c < left) { if (out[np] !== ".") c++; np++; }
    return { value: out, pos: np };
  }

  /* ---------------- kart / hesap ---------------- */
  const cardById = (DB, id) => DB.cards.find(c => c.id === id);
  const groupById = (DB, id) => DB.groups.find(g => g.id === id);

  /* asgari oran için esas alınan limit: ortak limit grubundaysa grubun limiti */
  function effectiveLimit(DB, card) {
    if (card.groupId) { const g = groupById(DB, card.groupId); if (g && g.limit > 0) return g.limit; }
    return card.limit > 0 ? card.limit : null;
  }
  /* asgari ödeme oranı (0-1) + açıklaması */
  function minRateInfo(DB, card) {
    const r = DB.settings.minRule;
    if (card.minMode === "manual" && card.minRate > 0) return { rate: card.minRate / 100, why: "elle girildi", auto: false };
    const lim = effectiveLimit(DB, card);
    if (!lim) return { rate: r.high / 100, why: "limit girilmedi → %" + r.high + " varsayıldı", auto: true, missing: true };
    const low = lim <= r.threshold;
    return { rate: (low ? r.low : r.high) / 100, why: "limit " + (low ? "≤ " : "> ") + fmtPlain(r.threshold) + " → %" + (low ? r.low : r.high), auto: true };
  }

  function cutDateOf(st, card) {
    if (st.cutDate) return parseISO(st.cutDate);
    const [y, m] = st.month.split("-").map(Number);
    return clampDate(y, m - 1, (card && card.cutDay) || 8);
  }
  function dueDateOf(st, card) {
    if (st.dueDate) return parseISO(st.dueDate);
    const cut = cutDateOf(st, card);
    const cd = (card && card.cutDay) || 8, dd = (card && card.dueDay) || 18;
    // son ödeme günü kesimden küçükse ertesi aya düşer (örn. kesim 25, ödeme 5)
    return dd > cd ? clampDate(cut.getFullYear(), cut.getMonth(), dd) : clampDate(cut.getFullYear(), cut.getMonth() + 1, dd);
  }
  /* kartın bir sonraki kesim tarihi */
  function nextCutDate(card, today) {
    const t = startOfDay(today || new Date());
    let d = clampDate(t.getFullYear(), t.getMonth(), card.cutDay || 8);
    if (d <= t) d = clampDate(t.getFullYear(), t.getMonth() + 1, card.cutDay || 8);
    return d;
  }

  /* bir hesabın (kart+para birimi) tüm ekstre zinciri — devir, ödeme, durum */
  function ledger(DB, cardId, ccy, today) {
    const card = cardById(DB, cardId);
    const t = startOfDay(today || new Date());
    const sts = DB.statements.filter(s => s.cardId === cardId && s.ccy === ccy)
      .map(s => ({ st: s, cut: cutDateOf(s, card), due: dueDateOf(s, card) }))
      .sort((a, b) => a.cut - b.cut);
    const pays = DB.payments.filter(p => p.cardId === cardId && p.ccy === ccy)
      .map(p => ({ p, d: parseISO(p.d) })).sort((a, b) => a.d - b.d);
    const mr = card ? minRateInfo(DB, card).rate : 0.4;
    const rows = sts.map(x => ({
      id: x.st.id, st: x.st, month: x.st.month, basis: x.st.basis === "new" ? "new" : "total",
      amount: round2(x.st.amount), cut: x.cut, due: x.due, isCut: t >= x.cut,
      payments: [], paid: 0, rem: 0, devirIn: 0, newSpend: null, exactMin: x.st.minPay > 0,
      // ekstre taksitlendirme: bu ekstreden taksite çevrilen tutar (borçtan çıkar, gelecek aylara taksit olarak gelir)
      restructs: DB.installments.filter(t => t.kind === "stmt" && t.stId === x.st.id && t.cardId === cardId && t.ccy === ccy),
      restruct: 0
    }));
    rows.forEach(r => { r.restruct = round2(r.restructs.reduce((a, t) => a + (+t.principal || 0), 0)); });
    const orphan = [];
    // ödemeyi, tarihinden önceki/eşit son kesime ata
    pays.forEach(({ p, d }) => {
      let idx = -1;
      for (let i = 0; i < rows.length; i++) { if (rows[i].cut <= d) idx = i; else break; }
      if (idx < 0) orphan.push(p); else rows[idx].payments.push(p);
    });
    let lastCutIdx = -1;
    rows.forEach((r, i) => { if (r.isCut) lastCutIdx = i; });
    rows.forEach((r, i) => {
      const prev = i > 0 ? rows[i - 1] : null;
      r.estimate = !!r.st.estimate;
      if (r.basis === "new") {
        // tutar "sadece yeni harcama" olarak girildi → dönem borcu = yeni + önceki kalan (dinamik)
        r.devirIn = prev ? prev.bal : 0;   // fazla ödeme (eksi bakiye) varsa düşer
        let base = r.amount;
        r.spend = r.amount;
        // dönem içi tahmin: taksitler tutara dahil değilse o dönemin taksitlerini ekle
        // dahilse de ekstre o ayın taksit toplamından az olamaz: eksik kalan kısım eklenir
        if (r.estimate) {
          const inst = instSum(DB, cardId, ccy, r.month);
          r.instAdded = r.st.instIncl ? round2(Math.max(0, inst - base)) : inst;
          r.instShort = !!r.st.instIncl && r.instAdded > EPS;
          base = round2(base + r.instAdded);
        }
        r.newSpend = base;
        r.amount = round2(base + r.devirIn);
      } else if (prev && prev.isCut) {
        r.devirIn = prev.bal;                       // önceki dönemden bu ekstreye geçen (fazla ödemede eksi)
        r.newSpend = round2(r.amount - r.devirIn);  // bu dönemin yeni harcaması (faiz dahil)
      } else if (!prev) r.newSpend = r.amount;
      r.fresh = r.newSpend != null ? r.newSpend : r.amount; // tahminlerde kullanılan "yeni" kısım
      r.minPay = r.exactMin ? round2(r.st.minPay) : round2(r.amount * mr);
      // iade / alacak: borcu düşürür ama asgariyi karşılamaz (bankada da asgari değişmez)
      // döviz → TL çevrimi: banka ödenmeyen döviz borcunu TL'ye çevirip TL hesabına aktarır.
      // convOut (döviz hesabında) borcu düşürür, convIn (TL hesabında) borcu artırır; ikisi de asgariyi etkilemez.
      const sumK = k => round2(r.payments.filter(p => (p.kind || "pay") === k).reduce((a, p) => a + (+p.a || 0), 0));
      r.paid = sumK("pay");
      r.refund = sumK("refund");
      r.convOut = sumK("convOut");
      r.convIn = sumK("convIn");
      r.bal = round2(r.amount - r.paid - r.refund - r.restruct - r.convOut + r.convIn);   // eksi = fazla ödeme (alacak bakiye)
      r.rem = Math.max(0, r.bal);
      r.credit = round2(Math.max(0, -r.bal));
      r.minGap = round2(Math.max(0, r.minPay - r.paid - r.restruct));
      const daysToDue = dayDiff(t, r.due);
      r.daysToDue = daysToDue;
      if (!r.isCut) { r.status = "future"; r.label = r.estimate ? "Dönem içi" : "Kesilmedi"; }
      else if (i < lastCutIdx) {
        if (r.rem <= EPS) { r.status = "closed"; r.label = r.credit > EPS ? "Fazla ödendi → " + MONTHS[+rows[i + 1].month.slice(5) - 1] : (r.convOut > EPS ? "TL'ye çevrildi" : r.restruct > EPS ? "Taksitlendirildi" : "Kapandı"); }
        else { r.status = "carried"; r.label = "Devretti → " + MONTHS[+rows[i + 1].month.slice(5) - 1]; r.devirOut = r.rem; }
      } else { // güncel ekstre
        r.current = true;
        if (r.rem <= EPS) { r.status = "paid"; r.label = r.credit > EPS ? "Fazla ödendi · alacak" : (r.convOut > EPS ? "TL'ye çevrildi" : r.restruct > EPS ? "Taksitlendirildi" : "Ödendi"); }
        else if (daysToDue < 0) {
          if (r.minGap <= EPS) { r.status = "carry"; r.label = "Asgari ödendi · kalan devredecek"; }
          else { r.status = "late"; r.label = "Gecikmede · " + (-daysToDue) + " gün"; }
        } else if (r.minGap <= EPS) { r.status = "minok"; r.label = "Asgari ödendi"; }
        else { r.status = "due"; r.label = daysToDue === 0 ? "Bugün son gün" : daysToDue + " gün kaldı"; }
      }
    });
    const current = lastCutIdx >= 0 ? rows[lastCutIdx] : null;
    const futures = rows.filter(r => !r.isCut);
    return { card, ccy, rows, current, futures, orphan, debt: current ? current.rem : 0, credit: current ? current.credit : 0 };
  }

  /* kartın aktif hesap listesi */
  function accountsOf(card) { return (card.ccys || ["TRY"]).slice().sort((a, b) => CCYS.indexOf(a) - CCYS.indexOf(b)); }

  /* ---------------- kur ---------------- */
  function rateFor(DB, ym, ccy) {
    if (ccy === "TRY") return 1;
    const keys = Object.keys(DB.rates).filter(k => DB.rates[k] && DB.rates[k][ccy] > 0).sort();
    if (!keys.length) return null;
    let best = null;
    for (const k of keys) { if (k <= ym) best = k; }
    return DB.rates[best || keys[0]][ccy];
  }
  function toTL(DB, v, ccy, ym) {
    if (ccy === "TRY") return v;
    const r = rateFor(DB, ym || ymOf(new Date()), ccy);
    return r ? v * r : null;
  }

  /* ---------------- faiz tahmini ---------------- */
  /* güncel ekstre son ödemeyi geçtiyse bir sonraki ekstreye yansıyacak aylık faiz (vergiler dahil) */
  /* dönem borcuna (TL karşılığı) göre TCMB kademesi */
  /* "at" tarihinde geçerli kademe dönemi (verilmezse bugün) */
  function tierSetAt(DB, at) {
    const S = DB.settings.tierSets && DB.settings.tierSets.length ? DB.settings.tierSets : DEFAULT_TIER_SETS;
    const d = startOfDay(at || new Date());
    let best = S[0];
    S.forEach(x => { if (!x.from || parseISO(x.from) <= d) { if (!best.from || (x.from && x.from >= best.from)) best = x; } });
    return best;
  }
  function tierFor(DB, amountTL, at) {
    const set = tierSetAt(DB, at), T = set.tiers;
    for (let i = 0; i < T.length; i++) {
      const tr = T[i];
      if (tr.max == null || (i === 0 ? amountTL < tr.max : amountTL <= tr.max)) return { tier: tr, idx: i, tiers: T, set };
    }
    return { tier: T[T.length - 1], idx: T.length - 1, tiers: T, set };
  }
  function tierLabel(T, idx) {
    const lo = idx > 0 ? T[idx - 1].max : null, hi = T[idx].max;
    if (lo == null) return "dönem borcu " + fmtPlain(hi) + " ₺ altı";
    if (hi == null) return "dönem borcu " + fmtPlain(lo) + " ₺ üstü";
    return "dönem borcu " + fmtPlain(lo) + "–" + fmtPlain(hi) + " ₺";
  }
  /* bir ekstrenin faiz oranı: kart "elle" ise kartın oranı, değilse dönem borcuna göre kademe.
     Kademe tabanı: TL hesabında o ekstrenin TL dönem borcu; döviz hesabında kartın TL + döviz (TL karşılığı) ekstre toplamı.
     Kademe dönemi ekstrenin kesim tarihine göre (row yoksa "at", o da yoksa bugün).
     amountTL verilmezse row'dan hesaplanır. eff = vergiler dahil aylık %. */
  function rateInfo(DB, card, row, ccy, amountTL, at) {
    const tax = DB.settings.taxMult || 1.3;
    if (card && card.rateMode === "manual" && typeof card.aktRate === "number") {
      const akt = card.aktRate, gec = typeof card.gecRate === "number" ? card.gecRate : round2(akt + 0.3);
      return { akt, gec, eff: akt * tax, effGec: gec * tax, tax, auto: false, why: "kart için elle girildi" };
    }
    let base = amountTL, parts = null;
    if (base == null) {
      if (card && row && ccy && ccy !== "TRY") { const T = cardStmtTL(DB, card, row.month); base = T.total; parts = T.parts; }
      else if (row) base = row.amount;
      else base = 0;
    }
    const { tier, idx, tiers } = tierFor(DB, base || 0, row ? row.cut : at);
    const multi = parts && parts.length > 1;
    return { akt: tier.akt, gec: tier.gec, eff: tier.akt * tax, effGec: tier.gec * tax, tax, auto: true, tierIdx: idx, base: round2(base || 0), parts,
      yearly: round2(tier.akt * 12),
      why: (multi ? parts.map(x => CCY_NAME[x.ccy]).join(" + ") + " toplam ekstre " + fmt(base) + " → " : "") + tierLabel(tiers, idx) };
  }
  /* kartın bir aydaki tüm hesap ekstreleri (TL karşılığı, o ayın kuruyla) */
  function cardStmtTL(DB, card, month) {
    const parts = [];
    accountsOf(card).forEach(ccy => {
      const r = ledger(DB, card.id, ccy, new Date(2100, 0, 1)).rows.find(x => x.month === month);
      if (!r || !(r.amount > EPS)) return;
      const v = ccy === "TRY" ? r.amount : toTL(DB, r.amount, ccy, month);
      if (v != null) parts.push({ ccy, amount: r.amount, tl: round2(v) });
    });
    return { parts, total: round2(parts.reduce((a, x) => a + x.tl, 0)) };
  }
  /* oranı "%3,75 + vergiler = %4,875" biçiminde yazar */
  function fmtRate(v) { return "%" + String(Math.round(v * 1000) / 1000).replace(".", ","); }

  function carryCost(DB, row, card) {
    if (!row || row.rem <= EPS) return 0;
    const ri = rateInfo(DB, card, row, row.st ? row.st.ccy : "TRY");
    const gap = Math.min(row.minGap, row.rem);
    return round2(((gap * ri.gec) + (row.rem - gap) * ri.akt) / 100 * ri.tax);
  }

  /* gün gün işleyen faiz. Dönem borcu son ödeme gününe kadar TAMAMEN ödenirse faiz yok. Ödenmezse faiz, hesap
     kesimini izleyen günden bir sonraki kesime kadar her günün ödenmemiş bakiyesine işler (aylık oran / 30, vergili);
     o gün yapılan ödeme o günün bakiyesini düşürür. Son ödeme gününden sonra asgarinin ödenmeyen kısmına gecikme
     oranı uygulanır. Faiz bir sonraki ekstreye gelir.
     Son ödeme günü henüz gelmediyse (provisional) hesap "tamamı ödenmezse" varsayımıyla yapılır: tamamı ödenirse silinir.
     opts.extra: [{ d: Date, a }] — simülasyon için varsayımsal ödemeler.
     Dönüş: sofar = bugüne kadar, full = sonraki kesime kadar (başka ödeme yapılmazsa), lateDays, nextCut. */
  function accrual(DB, card, L, idx, today, opts) {
    const t = startOfDay(today || new Date());
    const r = L.rows[idx];
    const none = { sofar: 0, full: 0, lateDays: 0, nextCut: null, unpaidAtDue: 0, provisional: false };
    if (!r || !r.isCut) return none;
    const nextCut = idx + 1 < L.rows.length ? L.rows[idx + 1].cut : cutDateOf({ month: ymAdd(r.month, 1) }, card);
    const ri = rateInfo(DB, card, r, L.ccy);
    const mv = r.payments.map(p => ({ d: parseISO(p.d), a: +p.a || 0, k: p.kind || "pay" }))
      .concat(((opts && opts.extra) || []).map(x => ({ d: startOfDay(x.d), a: +x.a || 0, k: "pay" })))
      .sort((a, b) => a.d - b.d);
    const sign = m => m.k === "convIn" ? 1 : -1;
    // son ödeme gününe kadarki hareketlerle kalan: 0 ise faiz yok
    let B = r.amount - r.restruct;
    mv.forEach(m => { if (m.d <= r.due) B += sign(m) * m.a; });
    if (B <= EPS) return Object.assign({}, none, { nextCut });
    let bal = r.amount - r.restruct, gap = r.minPay - r.restruct, i = 0;
    const take = until => { while (i < mv.length && mv[i].d <= until) { const m = mv[i++]; bal += sign(m) * m.a; if (m.k === "pay") gap -= m.a; } };
    take(r.cut);
    // bankalar gibi: son ödeme gününe kadar yapılan ödemeler kesim gününde yapılmış sayılır (faiz, son ödeme günü kalan
    // tutara kesimin ertesinden işler); sonraki ödemeler o günün bakiyesini düşürür. Oran güne göre: dönem içinde yeni
    // kademe dönemi başlarsa o günden itibaren yeni oran.
    const tierAt = ri.auto ? (d => tierFor(DB, ri.base, d).tier) : null;
    let sum = 0, sofar = 0, gapAtDue = 0;
    for (let d = new Date(r.cut.getFullYear(), r.cut.getMonth(), r.cut.getDate() + 1); d <= nextCut; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      take(d);
      const b = d <= r.due ? B : Math.max(0, bal), g = d > r.due ? Math.min(Math.max(0, gap), b) : 0;
      if (+d === +r.due) gapAtDue = Math.min(Math.max(0, gap), b);
      const tr = tierAt ? tierAt(d) : ri;
      const v = ((b - g) * tr.akt + g * tr.gec) / 100 / 30 * ri.tax;
      sum += v; if (d <= t) sofar += v;
    }
    const after = mv.filter(m => m.d > r.due);
    const lastPay = after.length ? after[after.length - 1].d : r.due;
    const closed = bal <= EPS;
    const until = t < nextCut ? t : nextCut;
    return { sofar: round2(sofar), full: round2(sum), nextCut, unpaidAtDue: round2(B), gapAtDue: round2(gapAtDue), ri, provisional: t <= r.due,
      lateDays: Math.max(0, dayDiff(r.due, closed ? lastPay : until)), closedLate: closed };
  }

  /* faiz sayacı: bir yılda ekstrelere giren faiz (TL). Ekstreye bankanın yazdığı faiz girildiyse o,
     yoksa önceki ekstreden devreden kalan için uygulamanın tahmini; + ekstre taksitlerinin faiz payı. */
  function interestReport(DB, year, today) {
    const t = startOfDay(today || new Date());
    const perRow = {}, byCard = {};
    let bank = 0, est = 0, inst = 0, accruing = 0, accruingSoft = 0;
    const bc = c => byCard[c.id] || (byCard[c.id] = { card: c, bank: 0, est: 0, inst: 0, accruing: 0 });
    DB.cards.forEach(c => accountsOf(c).forEach(ccy => {
      const L = ledger(DB, c.id, ccy, t);
      L.rows.forEach((r, i) => {
        if (r.current) { const A = accrual(DB, c, L, i, t); if (A.sofar > EPS) { const v = toTL(DB, A.sofar, ccy, r.month) || 0; accruing += v; bc(c).accruing += v; if (A.provisional) accruingSoft += v; } }
        if (!r.isCut) return;
        const prev = i > 0 ? L.rows[i - 1] : null;
        const e = prev && prev.isCut ? accrual(DB, c, L, i - 1, t).full : 0;
        const b = r.st.interest > 0 ? round2(r.st.interest) : null;
        perRow[r.id] = { bank: b, est: e };
        if (r.month.slice(0, 4) !== String(year)) return;
        const v = b != null ? b : e; if (!(v > 0)) return;
        const tl = toTL(DB, v, ccy, r.month) || 0;
        if (b != null) { bank += tl; bc(c).bank += tl; } else { est += tl; bc(c).est += tl; }
      });
    }));
    DB.installments.filter(x => x.kind === "stmt").forEach(x => {
      const c = cardById(DB, x.cardId); if (!c) return;
      const lastCut = ymAdd(nextPeriodMonth(c, t), -1);
      const share = (x.per * x.count - x.principal) / x.count;
      for (let k = 0; k < x.count; k++) {
        const m = ymAdd(x.start, k);
        if (m > lastCut || m.slice(0, 4) !== String(year)) continue;
        if (x.pullAt && m > x.pullAt) continue;
        let v = share;
        if (x.pullAt && m === x.pullAt) { const n = x.count - k; v = x.pullAmount > 0 ? Math.max(0, x.pullAmount - x.principal / x.count * n) : share * n; }
        const tl = toTL(DB, v, x.ccy, m) || 0; inst += tl; bc(c).inst += tl;
      }
    });
    const list = Object.values(byCard).map(o => ({ card: o.card, bank: round2(o.bank), est: round2(o.est), inst: round2(o.inst), accruing: round2(o.accruing), total: round2(o.bank + o.est + o.inst) })).filter(o => o.total > EPS || o.accruing > EPS);
    return { year, bank: round2(bank), est: round2(est), inst: round2(inst), accruing: round2(accruing), accruingSoft: round2(accruingSoft), total: round2(bank + est + inst), byCard: list, perRow };
  }

  /* bankanın ekstreye yazdığı faiz ↔ uygulamanın tahmini, ekstre başına (yeniden eskiye) */
  function interestCheck(DB, today) {
    const t = startOfDay(today || new Date()), pr = interestReport(DB, t.getFullYear(), t).perRow, out = [];
    DB.cards.forEach(c => accountsOf(c).forEach(ccy => ledger(DB, c.id, ccy, t).rows.forEach(r => {
      const p = r.isCut && pr[r.id]; if (!p || p.bank == null) return;
      const est = round2(p.est || 0);
      out.push({ card: c, ccy, month: r.month, bank: p.bank, est, diff: round2(p.bank - est) });
    })));
    return out.sort((a, b) => a.month < b.month ? 1 : a.month > b.month ? -1 : (a.card.name || "").localeCompare(b.card.name || ""));
  }

  /* veri kontrolü: eksik kur, eksik ekstre, tutmayan devir, kartsız ortak harcama.
     { level: "bad"|"warn"|"info", cardId, text } — yalnızca hesaplamayı etkileyebilecek şeyler */
  function dataCheck(DB, today) {
    const t = startOfDay(today || new Date()), pr = interestReport(DB, t.getFullYear(), t).perRow, out = [];
    const add = (level, cardId, text) => out.push({ level, cardId, text });
    // kur: o aydan önce hiç kur yoksa sonraki ayın kuru kullanılıyor (TL karşılığı tahmini)
    const need = {};
    const mark = (m, ccy) => { if (ccy && ccy !== "TRY" && m) (need[ccy] = need[ccy] || new Set()).add(m); };
    DB.statements.forEach(s => mark(s.month, s.ccy));
    DB.payments.forEach(p => mark(p.d && p.d.slice(0, 7), p.ccy));
    Object.keys(need).forEach(ccy => {
      const keys = Object.keys(DB.rates).filter(k => DB.rates[k] && DB.rates[k][ccy] > 0).sort();
      const ms = [...need[ccy]].sort();
      if (!keys.length) { add("bad", null, `${CCY_NAME[ccy] || ccy} kuru hiç girilmemiş: ${ccy} borçları TL toplamlarına girmiyor.`); return; }
      const early = ms.filter(m => m < keys[0]);
      if (early.length) add("warn", null, `${early.map(m => monthLabel(m)).join(", ")} için ${ccy} kuru yok; ${monthLabel(keys[0])} kuru kullanılıyor.`);
    });
    DB.cards.forEach(c => accountsOf(c).forEach(ccy => {
      const rows = ledger(DB, c.id, ccy, t).rows.filter(r => r.isCut);
      const nm = c.name + (accountsOf(c).length > 1 ? " " + ccy : "");
      rows.forEach((r, i) => {
        const prev = i > 0 ? rows[i - 1] : null;
        // eksik ekstre: arada ay atlanmış ve önceki ekstreden borç devrediyor
        if (prev && ymDiff(prev.month, r.month) > 1 && prev.rem > EPS) {
          const miss = []; for (let m = ymAdd(prev.month, 1); m < r.month; m = ymAdd(m, 1)) miss.push(monthLabel(m));
          add("warn", c.id, `${nm}: ${miss.join(", ")} ekstresi girilmemiş, ${monthLabel(prev.month)}'dan ${fmt(prev.rem, ccy)} devir var.`);
        }
        if (r.basis !== "total" || !prev) return;
        // tutmayan devir: bankanın toplamı uygulamanın devrinden az
        if (r.fresh < -EPS) add("warn", c.id, `${nm} ${monthLabel(r.month)}: ekstre toplamı (${fmt(r.amount, ccy)}) devirden (${fmt(r.devirIn, ccy)}) ${fmt(-r.fresh, ccy)} az. Önceki dönemde girilmemiş bir ödeme ya da iade olabilir.`);
        // bankanın faizi yeni tutardan büyük: aynı türden bir eksik
        const p = pr[r.id];
        if (r.fresh >= -EPS && p && p.bank != null && p.bank > r.fresh + 0.5) add("warn", c.id, `${nm} ${monthLabel(r.month)}: bankanın yazdığı faiz (${fmt(p.bank, ccy)}) bu ekstredeki yeni tutardan (${fmt(Math.max(0, r.fresh), ccy)}) büyük. Önceki dönemden ${fmt(p.bank - Math.max(0, r.fresh), ccy)} tutarında bir iade, alacak ya da döviz çevirme farkı eksik olabilir.`);
      });
    }));
    // kartsız açık ortak harcama (ödeme günü tahmin ediliyor)
    (DB.shared && DB.shared.people || []).forEach(pp => {
      const n = sharedOpen(DB, pp.id).rows.filter(r => !r.e.cardId && r.e.paidBy !== "them" && Math.abs(r.open) > EPS).length;
      if (n) add("info", null, `${pp.name}: ${n} açık ortak harcamada kart seçilmemiş; ödeme günü en çok kullandığın kartın döngüsüne göre tahmin ediliyor.`);
    });
    const order = { bad: 0, warn: 1, info: 2 };
    return out.sort((a, b) => order[a.level] - order[b.level]);
  }

  /* yıl özeti: yeni harcama (faiz ve kartın ilk ekstre ayı hariç), ödemeler, faiz, en çok faiz ödenen kart, ortak hesaplaşmalar */
  function yearSummary(DB, year, today) {
    const t = startOfDay(today || new Date()), Y = String(year);
    const IR = interestReport(DB, year, t), pr = IR.perRow;
    let spend = 0;
    const skipped = new Set();
    DB.cards.forEach(c => {
      const first = DB.statements.filter(s => s.cardId === c.id).reduce((a, s) => !a || s.month < a ? s.month : a, null);
      accountsOf(c).forEach(ccy => ledger(DB, c.id, ccy, t).rows.forEach(r => {
        if (!r.isCut || r.month.slice(0, 4) !== Y) return;
        if (r.month === first) { if (r.fresh > EPS) skipped.add(r.month); return; }
        const p = pr[r.id], fresh = Math.max(0, r.fresh);
        const fz = Math.min(fresh, p ? (p.bank != null ? p.bank : p.est) || 0 : 0);
        spend += toTL(DB, fresh - fz, ccy, r.month) || 0;
      }));
    });
    let paid = 0, payN = 0;
    DB.payments.forEach(p => {
      if ((p.kind || "pay") !== "pay" || !p.d || p.d.slice(0, 4) !== Y) return;
      paid += toTL(DB, +p.a || 0, p.ccy || "TRY", p.d.slice(0, 7)) || 0; payN++;
    });
    const top = IR.byCard.slice().sort((a, b) => b.total - a.total)[0] || null;
    const shared = (DB.shared && DB.shared.people || []).map(person => {
      const inn = {}, out = {};
      DB.shared.settlements.filter(s => s.personId === person.id && s.d && s.d.slice(0, 4) === Y).forEach(s => {
        const o = s.dir === "out" ? out : inn; o[s.ccy] = round2((o[s.ccy] || 0) + (+s.amount || 0));
      });
      return { person, in: inn, out };
    }).filter(x => Object.keys(x.in).length || Object.keys(x.out).length);
    return { year, spend: round2(spend), skipped: [...skipped].sort(), paid: round2(paid), payN, interest: IR.total, interestBank: IR.bank,
      topCard: top && top.total > EPS ? { card: top.card, total: top.total } : null, shared };
  }

  /* zamanında ödeme serisi: son ödeme günü geçmiş ekstreler, son ödeme ayına göre gruplanır; bir ayda her ekstrenin asgarisi
     son ödeme gününe kadar ödendiyse o ay "zamanında". Seri = en yeni aydan geriye kesintisiz zamanında ay sayısı. */
  function onTimeStreak(DB, today) {
    const t = startOfDay(today || new Date()), byM = {};
    DB.cards.forEach(c => accountsOf(c).forEach(ccy => ledger(DB, c.id, ccy, t).rows.forEach(r => {
      if (!r.isCut || !(r.due < t) || !(r.amount > EPS)) return;
      const paid = r.payments.filter(p => (p.kind || "pay") === "pay" && parseISO(p.d) <= r.due).reduce((a, p) => a + (+p.a || 0), 0);
      const late = (r.minPay - r.restruct) - paid > 0.5;
      const m = ymOf(r.due);
      (byM[m] = byM[m] || { month: m, late: [] });
      if (late) byM[m].late.push({ card: c, ccy, month: r.month });
    })));
    const ms = Object.keys(byM).sort().reverse();
    let n = 0;
    for (const m of ms) { if (byM[m].late.length) break; n++; }
    const brk = ms[n] ? byM[ms[n]] : null;
    return { months: n, total: ms.length, since: n ? ms[n - 1] : null, broken: brk ? { month: brk.month, late: brk.late } : null };
  }

  /* eşit taksitli (anüite) ödeme: anapara, aylık oran (ondalık), taksit sayısı */
  function annuity(P, r, n) { if (!(n > 0)) return 0; if (!(r > 0)) return round2(P / n); return round2(P * r / (1 - Math.pow(1 + r, -n))); }
  /* taksitin kalan anaparası (k taksit ödendikten sonra) */
  function annuityLeft(per, r, nLeft) { if (!(nLeft > 0)) return 0; if (!(r > 0)) return round2(per * nLeft); return round2(per * (1 - Math.pow(1 + r, -nLeft)) / r); }

  /* ---------------- özet ---------------- */
  function summary(DB, today) {
    const t = startOfDay(today || new Date());
    const nowYM = ymOf(t);
    const debt = { TRY: 0, EUR: 0, USD: 0 };
    const credit = { TRY: 0, EUR: 0, USD: 0 };
    const items = [];      // güncel (kesilmiş) ekstreler
    const upcoming = [];   // kesilmemiş tahmini ekstreler
    let missingRate = new Set();
    DB.cards.filter(c => !c.archived).forEach(c => {
      accountsOf(c).forEach(ccy => {
        const L = ledger(DB, c.id, ccy, t);
        if (L.current) {
          debt[ccy] += L.current.rem;
          credit[ccy] = round2((credit[ccy] || 0) + L.current.credit);
          const A = accrual(DB, c, L, L.rows.indexOf(L.current), t);
          items.push({ card: c, ccy, row: L.current, ledger: L, accr: A, interest: A.full });
        }
        if (L.futures.length) upcoming.push({ card: c, ccy, row: L.futures[0] }); // yalnız sıradaki dönem
      });
    });
    let totalTL = 0;
    CCYS.forEach(ccy => {
      debt[ccy] = round2(debt[ccy]);
      if (debt[ccy] > EPS) { const v = toTL(DB, debt[ccy], ccy, nowYM); if (v == null) missingRate.add(ccy); else totalTL += v; }
    });
    items.sort((a, b) => a.row.due - b.row.due);
    upcoming.sort((a, b) => a.row.cut - b.row.cut);
    const open = items.filter(i => i.row.rem > EPS);
    const late = open.filter(i => i.row.status === "late");
    const minDue = open.reduce((a, i) => { const v = toTL(DB, i.row.minGap, i.ccy, nowYM); return a + (v || 0); }, 0);
    return { debt, credit, totalTL: round2(totalTL), items, open, late, upcoming, missingRate: [...missingRate], minDueTL: round2(minDue), nowYM };
  }

  /* limit doluluğu: grup bazında ya da kart bazında (döviz borcu TL karşılığı dahil) */
  function limitUsage(DB, today) {
    const out = [];
    const nowYM = ymOf(today || new Date());
    /* döviz hesapları o ayın kuruyla TL'ye çevrilir; kur yoksa "missing" listesine düşer (sessizce 0 sayılmaz) */
    const parts = c => { const a0 = accountsOf(c).reduce((a, ccy) => {
      const L = ledger(DB, c.id, ccy, today);
      const P = pendingLoad(DB, c, ccy, today);
      const native = round2(L.debt - L.credit + P.period + P.inst);
      if (ccy !== "TRY" && Math.abs(native) > EPS) {
        const r = rateFor(DB, nowYM, ccy);
        if (!r) { a.missing.push({ card: c.name, ccy, amount: native }); return a; }
        a.fx.push({ card: c.name, ccy, amount: native, rate: r, tl: round2(native * r) });
      }
      a.debt += toTL(DB, L.debt - L.credit, ccy, nowYM) || 0;   // alacak bakiye limiti açar
      a.period += toTL(DB, P.period, ccy, nowYM) || 0;
      a.inst += toTL(DB, P.inst, ccy, nowYM) || 0;
      return a;
    }, { debt: 0, period: 0, inst: 0, prov: 0, fx: [], missing: [] }); a0.prov += cardPending(DB, c.id).total; return a0; };
    const pack = (p, limit) => {
      const used = round2(p.debt + p.period + p.inst + p.prov);
      return { debt: round2(p.debt), period: round2(p.period), inst: round2(p.inst), prov: round2(p.prov), used, limit: limit || null, avail: limit ? round2(limit - used) : null, fx: p.fx, missing: p.missing };
    };
    DB.groups.forEach(g => {
      const cs = DB.cards.filter(c => c.groupId === g.id && !c.archived);
      if (!cs.length) return;
      const p = cs.map(parts).reduce((a, x) => ({ debt: a.debt + x.debt, period: a.period + x.period, inst: a.inst + x.inst, prov: a.prov + x.prov, fx: a.fx.concat(x.fx), missing: a.missing.concat(x.missing) }), { debt: 0, period: 0, inst: 0, prov: 0, fx: [], missing: [] });
      out.push(Object.assign({ kind: "group", id: g.id, name: g.name, sub: cs.map(c => c.name).join(" + "), color: null }, pack(p, g.limit)));
    });
    DB.cards.filter(c => !c.archived && !(c.groupId && groupById(DB, c.groupId))).forEach(c => {
      out.push(Object.assign({ kind: "card", id: c.id, name: c.name, sub: c.bank || "", color: c.color }, pack(parts(c), c.limit)));
    });
    return out;
  }

  /* aylara göre ekstre toplamı (TL karşılığı) — trend grafiği için */
  /* aylara göre YENİ harcama (devir hariç) — trend grafiği için */
  function monthlyTotals(DB, months, today) {
    const acc = {}; months.forEach(m => acc[m] = 0);
    DB.cards.forEach(c => accountsOf(c).forEach(ccy => {
      ledger(DB, c.id, ccy, today).rows.forEach(r => {
        if (!(r.month in acc)) return;
        const v = toTL(DB, Math.max(0, r.fresh), ccy, r.month); acc[r.month] += v || 0;
      });
    }));
    return months.map(m => ({ month: m, total: round2(acc[m]) }));
  }

  /* ---------------- taksitler ---------------- */
  /* o aya düşen taksitler. pullAt: kalan taksitler erken kapatıldı → hepsi o ayın ekstresine gelir */
  function instFor(DB, month) {
    return DB.installments.map(t => {
      const idx = ymDiff(t.start, month) + 1;
      if (idx < 1 || idx > t.count) return null;
      if (t.pullAt && month > t.pullAt) return null;
      if (t.pullAt && month === t.pullAt) { const n = t.count - idx + 1; return { t, idx, n, amount: t.pullAmount > 0 ? round2(t.pullAmount) : round2(t.per * n), pulled: true }; }
      return { t, idx, n: 1, amount: t.per };
    }).filter(Boolean);
  }
  /* bir taksitte bugüne kadar ekstreye girmiş taksit sayısı */
  function instDone(t, ym) {
    if (t.pullAt && ym >= t.pullAt) return t.count;
    return Math.min(t.count, Math.max(0, ymDiff(t.start, ym) + 1));
  }
  function instSum(DB, cardId, ccy, month) {
    return round2(instFor(DB, month).filter(x => x.t.cardId === cardId && x.t.ccy === ccy).reduce((a, x) => a + x.amount, 0));
  }

  /* tutarı "taksitler dahil" yazılmış, kesilmemiş aylara sonradan girilen taksit o tutarda yoktur → eklenir (x.bumps),
     taksit değişince / silinince geri alınır. skip: taksitin zaten bankanın rakamında olduğu kayıtlar */
  function bumpInst(DB, x, today, skip) {
    const c = cardById(DB, x.cardId), t = startOfDay(today || new Date()), out = [];
    for (let k = 0; k < x.count; k++) {
      const m = ymAdd(x.start, k);
      const st = DB.statements.find(z => z.cardId === x.cardId && z.ccy === x.ccy && z.month === m && z.estimate && z.instIncl);
      if (!st || (skip && skip.has(st.id)) || cutDateOf(st, c) <= t) continue;
      const it = instFor(DB, m).find(i => i.t.id === x.id); if (!it) continue;
      st.amount = round2(st.amount + it.amount); out.push({ id: st.id, add: it.amount, month: m });
    }
    if (out.length) x.bumps = out; else delete x.bumps;
    return out;
  }
  function unbumpInst(DB, x) {
    (x.bumps || []).forEach(b => { const st = DB.statements.find(z => z.id === b.id); if (st) st.amount = round2(st.amount - b.add); });
    delete x.bumps;
  }
  /* taksiti ekler (x yoksa) ya da değiştirir; data'da değeri undefined olan alan silinir */
  function saveInst(DB, x, data, today) {
    const skip = new Set();
    if (x) {
      const mine = new Set((x.bumps || []).map(b => b.id));
      DB.statements.forEach(s => {
        if (s.cardId === x.cardId && s.ccy === x.ccy && s.estimate && s.instIncl && !mine.has(s.id) && instFor(DB, s.month).some(i => i.t.id === x.id)) skip.add(s.id);
      });
      unbumpInst(DB, x);
    } else { x = { id: uid("i") }; DB.installments.push(x); }
    Object.assign(x, data);
    Object.keys(data).forEach(k => { if (data[k] === undefined) delete x[k]; });
    bumpInst(DB, x, today, skip);
    return x;
  }
  function removeInst(DB, x) { unbumpInst(DB, x); DB.installments = DB.installments.filter(i => i !== x); }

  /* ---------------- gelecek aylar ---------------- */
  /* henüz kesilmemiş dönemlerin yeni harcama projeksiyonu: girilen tahmin varsa o, yoksa taksitler */
  function forecast(DB, n, today) {
    const t = startOfDay(today || new Date());
    const startYM = ymOf(t);
    const months = [];
    const ledgers = {};
    DB.cards.filter(c => !c.archived).forEach(c => accountsOf(c).forEach(ccy => { ledgers[c.id + "|" + ccy] = { card: c, ccy, L: ledger(DB, c.id, ccy, t) }; }));
    for (let k = 0; months.length < n && k < n + 2; k++) {
      const m = ymAdd(startYM, k);
      const items = [];
      let anyFuture = false;
      Object.values(ledgers).forEach(({ card, ccy, L }) => {
        const cut = cutDateOf({ month: m }, card);
        const row = L.rows.find(r => r.month === m);
        if (row ? row.isCut : t >= cut) return;          // bu ayın ekstresi kesildi → gelecek değil
        const inst = instSum(DB, card.id, ccy, m);
        if (row) items.push({ card, ccy, month: m, cut: row.cut, amount: round2(row.fresh), inst: row.estimate && !row.st.instIncl ? row.instAdded : (row.estimate ? null : 0), source: row.estimate ? "estimate" : "statement", row });
        else if (inst > EPS) items.push({ card, ccy, month: m, cut, amount: inst, inst, source: "inst", row: null });
        anyFuture = true;
      });
      // geç / eksik ödenen ekstrenin faizi: bir sonraki ekstreye gelir
      Object.values(ledgers).forEach(({ card, ccy, L }) => {
        if (!L.current) return;
        const A = accrual(DB, card, L, L.rows.indexOf(L.current), t);
        if (A.full > EPS && A.nextCut && ymOf(A.nextCut) === m && t < A.nextCut) { items.push({ card, ccy, month: m, cut: A.nextCut, amount: A.full, source: "interest", row: null }); anyFuture = true; }
      });
      // bekleyen (provizyon) işlemler: kartın bu dönemine TL olarak eklenir; yansıyınca ilgili hesabın dönem içine geçer
      DB.cards.filter(c => !c.archived).forEach(card => {
        if (nextPeriodMonth(card, t) !== m) return;
        const CP = cardPending(DB, card.id);
        if (CP.total > EPS) { items.push({ card, ccy: "TRY", month: m, cut: nextCutDate(card, t), amount: CP.total, source: "pending", row: null, count: CP.items.length }); anyFuture = true; }
      });
      if (!anyFuture) continue;
      const byCcy = { TRY: 0, EUR: 0, USD: 0 };
      let tl = 0, miss = false;
      items.forEach(i => { byCcy[i.ccy] = round2(byCcy[i.ccy] + i.amount); if (i.amount > EPS) { const v = toTL(DB, i.amount, i.ccy, m); if (v == null) miss = true; else tl += v; } });
      items.sort((a, b) => a.cut - b.cut);
      months.push({ month: m, items, byCcy, tl: round2(tl), missingRate: miss });
    }
    return months;
  }
  /* harcama zaman çizelgesi (TL): kesilen ekstrelerin yeni harcaması + bu dönem + gelecek aylar.
     Sadece verisi olan ilk aydan son aya kadar (en fazla back ay geri, fwd ay ileri). */
  function spendTimeline(DB, today, opts) {
    opts = opts || {};
    const t = startOfDay(today || new Date());
    const nowYM = ymOf(t), back = opts.back || 12, fwd = opts.fwd || 12;
    const lo = ymAdd(nowYM, -(back - 1)), hi = ymAdd(nowYM, fwd);
    const acc = {};
    const slot = m => acc[m] || (acc[m] = { month: m, cut: 0, interest: 0, period: 0, future: 0, shared: 0, initial: false, missingRate: false });
    const perRow = interestReport(DB, t.getFullYear(), t).perRow;   // ekstreye giren faiz: bankanın yazdığı, yoksa tahmin
    DB.cards.forEach(c => {
      // kartın uygulamadaki ilk ekstre ayı: o ayın "yeni harcaması" öncesi bilinmediği için eski borcu da içerir.
      // Sonradan açılan bir döviz hesabının ilk ekstresi bu sayılmaz.
      const first = DB.statements.filter(s => s.cardId === c.id).reduce((a, s) => !a || s.month < a ? s.month : a, null);
      accountsOf(c).forEach(ccy => {
        ledger(DB, c.id, ccy, t).rows.forEach((r, i) => {
          if (!r.isCut || r.month < lo || r.month > hi) return;
          const s = slot(r.month);
          const fresh = Math.max(0, r.fresh), pr = perRow[r.id];
          const fz = Math.min(fresh, pr ? (pr.bank != null ? pr.bank : pr.est) || 0 : 0);
          const v = toTL(DB, fresh - fz, ccy, r.month), vz = toTL(DB, fz, ccy, r.month);
          if (v == null) { if (r.fresh > EPS) s.missingRate = true; } else { s.cut += v; s.interest += vz; }
          if (i === 0 && r.month === first && r.fresh > EPS) s.initial = true;
        });
      });
    });
    forecast(DB, fwd + 1, t).forEach(fm => {
      if (fm.month < lo || fm.month > hi) return;
      const s = slot(fm.month);
      fm.items.forEach(i => {
        if (i.amount <= EPS || i.source === "interest") return;   // harcama grafiği: faiz hariç
        const v = toTL(DB, i.amount, i.ccy, fm.month);
        if (v == null) { s.missingRate = true; return; }
        if (fm.month === nextPeriodMonth(i.card, t)) s.period += v; else s.future += v;
      });
    });
    // kartla ödenen ortak harcamalarda karşı tarafın payı (yukarıdaki harcamanın içinde; grafikte ayrı gösterilir)
    (DB.shared && DB.shared.entries || []).forEach(e => {
      if (e.paidBy === "them" || !e.cardId || !e.d) return;
      const c = cardById(DB, e.cardId), st = c && stmtFor(DB, c, parseISO(e.d));
      const theirs = round2((+e.amount || 0) - myShare(e));
      if (!st || theirs <= EPS || st.month < lo || st.month > hi || !acc[st.month]) return;
      const v = toTL(DB, theirs, e.ccy || "TRY", st.month);
      if (v != null) acc[st.month].shared += v;
    });
    const filled = Object.values(acc).filter(s => s.cut + s.interest + s.period + s.future > EPS).map(s => s.month).sort();
    if (!filled.length) return [];
    const out = [];
    for (let m = filled[0]; m <= filled[filled.length - 1]; m = ymAdd(m, 1)) {
      const s = acc[m] || { month: m, cut: 0, interest: 0, period: 0, future: 0, shared: 0, initial: false, missingRate: false };
      s.cut = round2(s.cut); s.interest = round2(s.interest); s.period = round2(s.period); s.future = round2(s.future);
      s.shared = round2(Math.min(s.shared, s.cut + s.period + s.future));
      s.total = round2(s.cut + s.interest + s.period + s.future);
      out.push(s);
    }
    return out;
  }

  /* bir kartın sıradaki (kesilmemiş) dönem ayı */
  function nextPeriodMonth(card, today) { return ymOf(nextCutDate(card, today)); }

  /* henüz ekstreye girmemiş yük: dönem içi harcamalar + ileride kesilecek TÜM taksitler.
     Banka bunları limitten hemen düşer (taksitli alışverişin tamamı limiti bloke eder). */
  function pendingLoad(DB, card, ccy, today) {
    const t = startOfDay(today || new Date());
    const L = ledger(DB, card.id, ccy, t);
    const start = nextPeriodMonth(card, t);
    let horizon = start;
    DB.installments.filter(x => x.cardId === card.id && x.ccy === ccy).forEach(x => { const end = ymAdd(x.start, x.count - 1); if (end > horizon) horizon = end; });
    L.futures.forEach(r => { if (r.month > horizon) horizon = r.month; });
    let period = 0, inst = 0, periodRow = null;
    for (let m = start, g = 0; m <= horizon && g < 72; m = ymAdd(m, 1), g++) {
      const row = L.rows.find(r => r.month === m && !r.isCut);
      if (row) {
        if (m === start) periodRow = row;
        if (row.estimate) { period += row.spend; inst += row.instAdded || 0; }
        else period += Math.max(0, row.fresh);
      } else inst += instSum(DB, card.id, ccy, m);
    }
    return { period: round2(period), inst: round2(inst), total: round2(period + inst), periodRow, periodMonth: start };
  }

  /* bekleyen (provizyondaki) işlemler — kart bazında, TL olarak görünür; karta yansıyınca seçilen hesabın dönem içine geçer */
  function cardPending(DB, cardId) {
    const items = (DB.pending || []).filter(x => x.cardId === cardId);
    return { items, total: round2(items.reduce((a, x) => a + (+x.amountTL || 0), 0)) };
  }
  function installmentLoad(DB, fromYM, n) {
    const out = [];
    for (let k = 0; k < n; k++) {
      const m = ymAdd(fromYM, k);
      const list = instFor(DB, m);
      const byCcy = { TRY: 0, EUR: 0, USD: 0 };
      list.forEach(x => byCcy[x.t.ccy] = round2((byCcy[x.t.ccy] || 0) + x.amount));
      out.push({ month: m, list, byCcy });
    }
    return out;
  }

  /* ---------------- ödeme planlayıcı ---------------- */
  /* 1) gecikmiş asgariler  2) son ödemesi yaklaşan asgariler (sicil, mutlak öncelik)
     3) artan para: faizi en yüksek borçtan aşağı (avalanche). Faizler eşitse asgari oranı yüksek kart önce
        (her 1 ₺, sonraki ayın asgarisini %40'lık kartta %20'liğe göre iki kat düşürür), sonra küçük bakiye. */
  function planPayments(DB, budgetTL, today) {
    const S = summary(DB, today);
    let bud = round2(budgetTL);
    const alloc = new Map(), why = new Map();
    const tl = (v, ccy) => ccy === "TRY" ? v : (toTL(DB, v, ccy, S.nowYM) || v * 9e9);
    const rate = ccy => ccy === "TRY" ? 1 : (rateFor(DB, S.nowYM, ccy) || null);
    const put = (it, ccyAmt) => alloc.set(it, round2((alloc.get(it) || 0) + ccyAmt));
    const open = S.open.filter(i => i.ccy === "TRY" || rate(i.ccy));
    open.forEach(i => { i.ri = rateInfo(DB, i.card, i.row, i.ccy); i.mr = minRateInfo(DB, i.card).rate; });
    open.filter(i => i.row.minGap > EPS)
      .sort((a, b) => (a.row.status === "late" ? -1 : 0) - (b.row.status === "late" ? -1 : 0) || a.row.due - b.row.due)
      .forEach(i => {
        if (bud <= EPS) return;
        const use = Math.min(bud, tl(i.row.minGap, i.ccy));
        put(i, i.ccy === "TRY" ? use : use / rate(i.ccy));
        why.set(i, i.row.status === "late" ? "gecikmiş asgari" : "asgari");
        bud = round2(bud - use);
      });
    if (bud > EPS) {
      open.map(i => ({ i, left: round2(i.row.rem - (alloc.get(i) || 0)) })).filter(x => x.left > EPS)
        .sort((a, b) => (b.i.ri.eff - a.i.ri.eff) || (b.i.mr - a.i.mr) || (tl(a.left, a.i.ccy) - tl(b.left, b.i.ccy)))
        .forEach(x => {
          if (bud <= EPS) return;
          const use = Math.min(bud, tl(x.left, x.i.ccy));
          put(x.i, x.i.ccy === "TRY" ? use : use / rate(x.i.ccy));
          why.set(x.i, (why.get(x.i) ? why.get(x.i) + " + " : "") + "en pahalı borç " + fmtRate(x.i.ri.eff));
          bud = round2(bud - use);
        });
    }
    const lines = [];
    let saving = 0;
    alloc.forEach((amt, i) => {
      if (amt <= EPS) return;
      const kind = amt >= i.row.rem - EPS ? "kapatır" : (i.row.minGap > EPS && amt >= i.row.minGap - EPS ? "asgariyi karşılar" : "kısmi");
      const t = round2(tl(amt, i.ccy));
      const save = round2(t * i.ri.eff / 100);
      saving += save;
      lines.push({ item: i, amount: round2(amt), kind, tl: t, eff: i.ri.eff, why: why.get(i) || "", save });
    });
    return { lines, used: round2(budgetTL - bud), left: bud, saving: round2(saving) };
  }

  /* ---------------- borç bitiş simülasyonu ----------------
     Her ay "monthly" TL borca ayrılır ve son ödeme gününde ödenmiş sayılır. Ay 0 = şu anki (kesilmiş) ekstreler.
     Faiz accrual ile aynı kural: ekstre son ödemeye kadar tamamen ödenmezse kesimi izleyen günden sonraki kesime kadar
     her günün kalan bakiyesine işler (kesim → son ödeme arası tüm dönem borcu, sonra kalan), asgari eksiğine gecikme oranı.
     Ay 0'da gerçek ödemeler + o ayki varsayımsal ödeme kullanılır. Faiz sonraki ekstreye gelir; faize faiz işlemez.
     Sonraki ekstre = devreden + faiz + bilinen yeni yük (dönem içi, taksit, bekleyen). Dövizler bugünkü kurla TL'ye çevrilir.
     Önce tüm asgariler, artan para stratejiye göre.
     opts.minOnly: sadece asgari ödenirse (kıyas için).
     opts.strategy: "avalanche" (varsayılan, artan para en yüksek faizliye) | "snowball" (artan para en küçük bakiyeye). */
  function simulatePayoff(DB, monthly, today, opts) {
    opts = opts || {};
    const t = startOfDay(today || new Date());
    const nowYM = ymOf(t);
    const maxM = opts.maxMonths || 120;
    const F = forecast(DB, 36, t);
    const acc = [];
    DB.cards.filter(c => !c.archived).forEach(c => accountsOf(c).forEach(ccy => {
      const L = ledger(DB, c.id, ccy, t);
      const fx = ccy === "TRY" ? 1 : rateFor(DB, nowYM, ccy);
      if (!fx) return;   // kur yoksa hesaplanamaz
      const cur = L.current;
      const base = cur ? cur.month : ymAdd(nextPeriodMonth(c, t), -1);
      const charges = {};
      F.forEach(fm => fm.items.forEach(i => {
        if (i.card.id !== c.id || i.amount <= EPS || i.source === "interest") return;   // faizi simülasyon kendi hesaplar
        if (i.ccy !== ccy && !(i.source === "pending" && ccy === accountsOf(c)[0])) return;
        const k = ymDiff(base, fm.month); if (k < 1) return;
        const v = i.source === "pending" ? i.amount : i.amount * fx;
        charges[k] = (charges[k] || 0) + v;
      }));
      const lastK = Math.max(0, ...Object.keys(charges).map(Number));
      const bal = cur ? round2(cur.rem * fx) : 0;
      if (bal <= EPS && lastK === 0) return;
      acc.push({ card: c, ccy, base, charges, lastK, mr: minRateInfo(DB, c).rate, L, idx: cur ? L.rows.indexOf(cur) : -1, fx,
        bal, stmt: cur ? round2(cur.amount * fx) : 0, minGap: cur ? round2(Math.min(cur.minGap, cur.rem) * fx) : 0,
        paidOff: bal <= EPS ? 0 : null, interestSum: 0, int: 0, pendInt: 0 });
    }));
    if (!acc.length) return { months: [], accounts: [], totalInterest: 0, totalPaid: 0, endK: 0, done: true, shortMonths: 0 };
    const mainBase = acc.map(a => a.base).sort((a, b) => acc.filter(x => x.base === b).length - acc.filter(x => x.base === a).length)[0];
    const lastCharge = Math.max(...acc.map(a => a.lastK));
    /* kademe tabanı (rateInfo ile aynı): TL hesabında kendi ekstresi, döviz hesabında kartın tüm ekstreleri */
    const tierBase = a => a.ccy === "TRY" ? a.stmt : acc.filter(x => x.card.id === a.card.id).reduce((s2, x) => s2 + x.stmt, 0);
    const monthDates = (a, k) => { const m = ymAdd(a.base, k); return { cut: cutDateOf({ month: m }, a.card), due: dueDateOf({ month: m }, a.card), next: cutDateOf({ month: ymAdd(m, 1) }, a.card) }; };
    const riOf = (a, k) => rateInfo(DB, a.card, null, "TRY", tierBase(a), monthDates(a, k).cut);
    const months = [];
    let totalInterest = 0, totalPaid = 0, endK = null, shortMonths = 0;
    for (let k = 0; k <= maxM; k++) {
      let interestK = 0;
      if (k > 0) acc.forEach(a => {
        // önceki dönemin faizi + devreden + yeni yük → yeni ekstre
        const intr = a.pendInt; a.pendInt = 0;
        a.interestSum += intr; interestK += intr; a.int = round2(a.int + intr);
        a.stmt = round2(a.bal + intr + (a.charges[k] || 0));
        a.bal = a.stmt;
        a.minGap = round2(a.stmt * a.mr);
      });
      let bud = opts.minOnly ? Infinity : monthly + ((opts.extra && opts.extra[k]) || 0);
      let pay = 0, minNeed = 0;
      const paid = new Map();
      // 1) asgariler (son ödeme sırası yok: hepsi aynı ay)
      acc.forEach(a => { minNeed += Math.min(a.minGap, a.bal); });
      acc.slice().sort((a, b) => b.minGap - a.minGap).forEach(a => {
        const need = Math.min(a.minGap, a.bal); if (need <= EPS || bud <= EPS) return;
        const use = Math.min(bud, need); a.bal = round2(a.bal - use); a.minGap = round2(a.minGap - use); a.int = round2(Math.max(0, a.int - use));
        bud -= use; pay += use; paid.set(a, (paid.get(a) || 0) + use);
      });
      // 2) artan para: çığda en pahalıdan, kartopunda en küçük bakiyeden
      const effOf = a => riOf(a, k).eff;
      const byRate = (a, b) => (effOf(b) - effOf(a)) || (b.mr - a.mr) || (a.bal - b.bal);
      const order = opts.strategy === "snowball" ? (a, b) => (a.bal - b.bal) || byRate(a, b) : byRate;
      if (!opts.minOnly) acc.filter(a => a.bal > EPS)
        .sort(order)
        .forEach(a => {
          if (bud <= EPS) return;
          const use = Math.min(bud, a.bal); a.bal = round2(a.bal - use); a.int = round2(Math.max(0, a.int - use)); bud -= use; pay += use; paid.set(a, (paid.get(a) || 0) + use);
        });
      const short = minNeed - (pay > minNeed ? minNeed : pay) > 0.5;
      if (short) shortMonths++;
      totalInterest += interestK; totalPaid += pay;
      // sadece-asgari senaryosunda bakiye geometrik azalır; 1 ₺ altı "bitti" sayılır
      if (opts.minOnly) acc.forEach(a => { if (a.bal < 1 && k >= a.lastK) a.bal = 0; });
      // bu dönemin faizi (sonraki ekstreye gelir)
      acc.forEach(a => {
        if (k === 0 && a.idx >= 0) {
          const r = a.L.rows[a.idx], amt = (paid.get(a) || 0) / a.fx;
          const extra = amt > EPS ? [{ d: t <= r.due ? r.due : t, a: amt }] : [];
          a.pendInt = round2(accrual(DB, a.card, a.L, a.idx, t, { extra }).full * a.fx);
          return;
        }
        if (a.bal <= EPS) { a.pendInt = 0; return; }   // son ödemede tamamı ödendi → faiz yok
        const D = monthDates(a, k), ri = riOf(a, k);
        // son ödeme günündeki ödeme kesimden itibaren sayılır (accrual ile aynı kural): tüm dönem ödeme sonrası bakiyeye
        const b1 = Math.max(0, a.bal - a.int);   // faize faiz işlemez
        const dCD = Math.max(1, dayDiff(D.cut, D.due)), dDN = Math.max(0, dayDiff(D.due, D.next));
        const g = Math.min(Math.max(0, a.minGap), b1);
        a.pendInt = round2((b1 * (dCD + dDN) * ri.akt + g * dDN * (ri.gec - ri.akt)) / 100 / 30 * ri.tax);
      });
      acc.forEach(a => { if (a.bal <= EPS && a.pendInt <= EPS && k >= a.lastK) { if (a.paidOff == null) a.paidOff = k; } else a.paidOff = null; });
      const debtEnd = round2(acc.reduce((s2, a) => s2 + a.bal, 0));
      months.push({ k, month: ymAdd(mainBase, k), pay: round2(pay), interest: round2(interestK), minNeed: round2(minNeed), debtEnd, short,
        per: acc.map(a => ({ card: a.card, ccy: a.ccy, paid: round2(paid.get(a) || 0), bal: a.bal })) });
      if (debtEnd <= EPS && k >= lastCharge && acc.every(a => a.pendInt <= EPS)) { endK = k; break; }
    }
    return {
      months, endK, done: endK != null, endMonth: endK != null ? ymAdd(mainBase, endK) : null,
      totalInterest: round2(totalInterest), totalPaid: round2(totalPaid), shortMonths,
      accounts: acc.map(a => ({ card: a.card, ccy: a.ccy, paidOff: a.paidOff, paidOffMonth: a.paidOff != null ? ymAdd(mainBase, a.paidOff) : null, interest: round2(a.interestSum) }))
    };
  }

  /* asgarileri hiçbir ay aksatmamak için gereken en düşük aylık tutar (ikili arama) */
  /* aylık tutar hangi aydan başlar: bu ayın asgarileri zaten ödendiyse bu ay ek ödeme varsayılmaz (simulatePayoff "extra"sı) */
  function payoffStart(DB, monthly, today) {
    const m0 = simulatePayoff(DB, 0, today, { minOnly: true }).months[0];
    return m0 && m0.minNeed > EPS ? {} : { 0: -monthly };
  }
  function minMonthlyNeeded(DB, today) {
    const ok = m => simulatePayoff(DB, m, today, { maxMonths: 60 }).shortMonths === 0;
    let hi = 1000; while (!ok(hi) && hi < 5e6) hi *= 2;
    if (hi >= 5e6) return null;
    let lo = 0;
    for (let i = 0; i < 30 && hi - lo > 1; i++) { const mid = (lo + hi) / 2; if (ok(mid)) hi = mid; else lo = mid; }
    return Math.ceil(hi);
  }

  /* ---------------- ortak harcamalar ---------------- */
  /* bir harcamada "benim payım" (harcamanın kendi para biriminde) */
  function myShare(e) {
    const A = +e.amount || 0;
    const sp = e.split || { mode: "half" };
    switch (sp.mode) {
      case "me": return A;
      case "them": return 0;
      case "pct": return round2(A * (Math.max(0, Math.min(100, +sp.pct || 0)) / 100));
      case "custom": return round2(+sp.mine || 0);
      default: return round2(A / 2);
    }
  }
  /* harcamanın dengeye etkisi (+ = karşı taraf bana borçlanır) */
  function entryImpact(e) {
    const A = +e.amount || 0, mine = myShare(e), theirs = round2(A - mine);
    return e.paidBy === "them" ? -mine : theirs;
  }
  /* kişi bazında, para birimi başına denge: pozitif → o bana borçlu */
  function sharedBalance(DB, personId, filterFn) {
    const bal = { TRY: 0, EUR: 0, USD: 0 };
    DB.shared.entries.filter(e => e.personId === personId && (!filterFn || filterFn(e))).forEach(e => {
      bal[e.ccy] = round2((bal[e.ccy] || 0) + entryImpact(e));
    });
    if (!filterFn) {
      DB.shared.settlements.filter(s => s.personId === personId).forEach(s => {
        // in: o bana ödedi (alacağım azalır) · out: ben ona ödedim
        bal[s.ccy] = round2((bal[s.ccy] || 0) + (s.dir === "in" ? -s.amount : s.amount));
      });
    }
    CCYS.forEach(c => { if (Math.abs(bal[c]) < EPS) bal[c] = 0; });
    return bal;
  }
  /* kartla yapılan ortak harcamanın düştüğü ekstrenin son ödeme günü (ISO). Kesim gününde yapılan harcama sonraki ekstreye girer.
     Kartsızsa null. */
  /* bir tarihteki kart harcamasının düşeceği ekstre (kesim gününde yapılan sonrakine; girilmiş gerçek kesim tarihi dikkate alınır) */
  function stmtFor(DB, c, d) {
    for (let k = 0; k < 3; k++) {
      const ym = ymAdd(ymOf(d), k);
      const st = DB.statements.find(s => s.cardId === c.id && s.month === ym && s.cutDate) || { month: ym };
      if (d < cutDateOf(st, c)) return st;
    }
    return null;
  }
  function sharedCardDue(DB, e, cardId) {
    const c = (cardId || e.cardId) && cardById(DB, cardId || e.cardId);
    if (!c || !e.d) return null;
    const st = stmtFor(DB, c, parseISO(e.d));
    return st ? isoDate(dueDateOf(st, c)) : null;
  }
  /* kişinin harcamaları: vade + açık kısım. Vade: kartlıysa ekstrenin son ödeme günü; kartsızsa o kişiyle en çok kullanılan kartla
     yapılmış gibi (aynı kesim/ödeme döngüsü; kart yoksa kendi tarihi). Hesaplaşmalar önce bağlı oldukları harcamalara (entryIds), kalanı vadesi en eski açık harcamadan başlayarak
     kapatır. credit: hiçbir harcamaya yetmeyen fazla ödeme (para birimi başına, + = o bana fazla ödedi). */
  function sharedOpen(DB, personId) {
    const ents = DB.shared.entries.filter(e => e.personId === personId);
    const rows = ents.map(e => ({ e, due: sharedCardDue(DB, e), impact: entryImpact(e) }));
    const use = {};
    ents.forEach(e => { if (e.cardId && cardById(DB, e.cardId)) use[e.cardId] = (use[e.cardId] || 0) + 1; });
    const mainCard = Object.keys(use).sort((a, b) => use[b] - use[a])[0] || null;
    rows.forEach(r => { if (!r.due) r.due = (mainCard && sharedCardDue(DB, r.e, mainCard)) || r.e.d || ""; r.open = r.impact; r.sets = []; });
    rows.sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : (a.e.d || "") < (b.e.d || "") ? -1 : 1);
    const credit = { TRY: 0, EUR: 0, USD: 0 };
    const sets = DB.shared.settlements.filter(s => s.personId === personId).slice().sort((a, b) => (a.d || "") < (b.d || "") ? -1 : 1);
    const apply = (s, pool, left) => {
      const sign = s.dir === "in" ? 1 : -1;   // in: o bana ödedi → + açıkları kapatır
      pool.forEach(r => {
        if (left <= EPS || r.e.ccy !== s.ccy || r.open * sign <= EPS) return;
        const x = Math.min(left, r.open * sign);
        r.open = round2(r.open - x * sign); left = round2(left - x);
        if (r.sets.indexOf(s) < 0) r.sets.push(s);
      });
      return left;
    };
    const rest = sets.map(s => {
      const linked = Array.isArray(s.entryIds) && s.entryIds.length ? rows.filter(r => s.entryIds.indexOf(r.e.id) >= 0) : [];
      return { s, left: apply(s, linked, +s.amount || 0) };
    });
    rest.forEach(x => {
      x.left = apply(x.s, rows, x.left);
      if (x.left > EPS) credit[x.s.ccy] = round2(credit[x.s.ccy] + (x.s.dir === "in" ? x.left : -x.left));
    });
    rows.forEach(r => { if (Math.abs(r.open) < EPS) r.open = 0; });
    return { rows, credit, settlements: sets };
  }
  /* kişiden gelecek ilk ödeme: alacağın olduğu en yakın vade ve o günün neti (onun ödediği harcamalardaki payın düşülmüş).
     net: para birimi başına, + = o sana, − = sen ona. later: başka vadede de açık var. Alacak yoksa null. */
  function sharedNext(DB, personId) {
    const open = sharedOpen(DB, personId).rows.filter(r => Math.abs(r.open) > EPS);
    const due = open.filter(r => r.open > 0).map(r => r.due).sort()[0];
    if (due == null) return null;
    const net = { TRY: 0, EUR: 0, USD: 0 };
    open.filter(r => r.due === due).forEach(r => { net[r.e.ccy] = round2(net[r.e.ccy] + r.open); });
    return { due, net, later: open.some(r => r.due !== due) };
  }
  function sharedSummary(DB, entries) {
    const tot = { TRY: 0, EUR: 0, USD: 0 }, mine = { TRY: 0, EUR: 0, USD: 0 }, theirs = { TRY: 0, EUR: 0, USD: 0 };
    const paidMe = { TRY: 0, EUR: 0, USD: 0 }, paidThem = { TRY: 0, EUR: 0, USD: 0 };
    const byCat = {};
    let totTL = 0, mineTL = 0, theirsTL = 0;
    entries.forEach(e => {
      const A = +e.amount || 0, m = myShare(e), th = round2(A - m);
      tot[e.ccy] += A; mine[e.ccy] += m; theirs[e.ccy] += th;
      (e.paidBy === "them" ? paidThem : paidMe)[e.ccy] += A;
      const ym = (e.d || "").slice(0, 7) || ymOf(new Date());
      const r = e.ccy === "TRY" ? 1 : (e.rate || rateFor(DB, ym, e.ccy) || 0);
      totTL += A * r; mineTL += m * r; theirsTL += th * r;
      const cat = e.cat || "Diğer";
      byCat[cat] = (byCat[cat] || 0) + A * r;
    });
    const r2 = o => { CCYS.forEach(c => o[c] = round2(o[c])); return o; };
    return { tot: r2(tot), mine: r2(mine), theirs: r2(theirs), paidMe: r2(paidMe), paidThem: r2(paidThem), byCat, totTL: round2(totTL), mineTL: round2(mineTL), theirsTL: round2(theirsTL), count: entries.length };
  }

  /* ---------------- biçimlendirme ---------------- */
  const nf2 = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nf0 = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 0 });
  /* her zaman kuruşlu gösterilir (eski "noDec" isteği yok sayılır — kısıtlı bütçede kuruş önemli) */
  function fmt(v, ccy) {
    ccy = ccy || "TRY";
    return CCY_SYM[ccy] + nf2.format(round2(v || 0));
  }
  function fmtPlain(v) { return nf0.format(v || 0); }
  function fmtMulti(obj, opts) {
    const parts = CCYS.filter(c => Math.abs(obj[c] || 0) > EPS).map(c => fmt(Math.abs(obj[c]), c, opts));
    return parts.length ? parts.join(" + ") : fmt(0, "TRY", opts);
  }
  function fmtDate(d, withYear) {
    if (!d) return "";
    if (typeof d === "string") d = parseISO(d);
    return d.getDate() + " " + MONTHS_SHORT[d.getMonth()] + (withYear ? " " + d.getFullYear() : "");
  }

  const API = {
    CCYS, CCY_SYM, CCY_NAME, MONTHS, MONTHS_SHORT, DEFAULT_CATS, EPS,
    seed, normalize, same, mergeDB, uid, round2, pad, isoDate, parseISO, ymOf, ymAdd, ymDiff, clampDate, dayDiff, startOfDay, monthLabel, calc, groupLive,
    cardById, groupById, effectiveLimit, minRateInfo, cutDateOf, dueDateOf, nextCutDate, ledger, accountsOf,
    rateFor, toTL, carryCost, accrual, tierSetAt, DEFAULT_TIER_SETS, summary, limitUsage, monthlyTotals, instFor, instSum, instDone, bumpInst, unbumpInst, saveInst, removeInst, installmentLoad, forecast, spendTimeline, simulatePayoff, payoffStart, minMonthlyNeeded, interestReport, cardStmtTL, rateInfo, tierFor, fmtRate, annuity, annuityLeft, nextPeriodMonth, pendingLoad, cardPending, planPayments,
    myShare, entryImpact, sharedBalance, sharedCardDue, sharedOpen, sharedNext, interestCheck, dataCheck, yearSummary, onTimeStreak, sharedSummary, fmt, fmtPlain, fmtMulti, fmtDate
  };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  else root.KT = API;
})(typeof window !== "undefined" ? window : globalThis);
