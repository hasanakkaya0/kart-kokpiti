/* Ekran testleri: siteyi görünmez Chrome'da açar, gerçek tuşlarla kullanır.
   Çalıştırma: node tests/ui.test.js      (Chrome kurulu olmalı; yolu farklıysa CHROME=... ver; başka kurulum yok)
   Tarih 24 Aralık 2026'ya sabit, veri uydurma, senkron kapalı: gerçek veriye ve buluta dokunmaz. */
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path"), { spawn } = require("child_process");
const ROOT = path.join(__dirname, ".."), sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; return; }
  fail++; console.log(`✗ ${name}\n    beklenen ${JSON.stringify(want)}\n    gelen    ${JSON.stringify(got)}`);
};

/* ---------- site: dosyalar olduğu gibi, yalnızca Firebase çıkarılır ---------- */
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
const server = http.createServer((q, r) => {
  const rel = decodeURIComponent(q.url.split("?")[0]).replace(/^\/$/, "/index.html"), f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || rel === "/sw.js") { r.statusCode = 404; return r.end(); }
  let b = fs.readFileSync(f);
  if (rel === "/index.html") b = String(b).replace(/<script src="https:[^>]*><\/script>/g, "");
  if (rel === "/js/firebase-config.js") b = "";
  r.setHeader("content-type", MIME[path.extname(f)] || "text/plain"); r.end(b);
});

/* ---------- Chrome ---------- */
function findChrome() {
  const list = [process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  const c = list.find(x => x && fs.existsSync(x));
  if (!c) throw new Error("Chrome bulunamadı; CHROME=<yol> ver");
  return c;
}
/* yavaş makinede (GitHub) Chrome bazen açılamıyor: 30 sn bekle, olmazsa temiz bir profille yeniden dene */
async function start() {
  let why = "";
  for (let n = 1; n <= 3; n++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kk-ui-")), pf = path.join(dir, "DevToolsActivePort");
    const proc = spawn(findChrome(), ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + dir, "--no-first-run", "--lang=tr", ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "", dead = false;
    proc.stderr.on("data", d => { err = (err + d).slice(-600); });
    proc.once("exit", () => { dead = true; });
    for (let i = 0; i < 300 && !dead; i++) {
      const s = fs.existsSync(pf) ? fs.readFileSync(pf, "utf8") : "";
      if (s.includes("\n")) return { dir, proc, addr: s.trim().split("\n") };
      await sleep(100);
    }
    proc.kill("SIGKILL");
    why = `${dead ? "hemen kapandı" : "30 sn'de açılmadı"}. ${err.trim()}`;
    console.log(`Chrome ${n}. denemede ${why}`);
  }
  throw new Error("Chrome açılamadı: " + why);
}
async function launch() {
  const { dir, proc, addr: [port, wsPath] } = await start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("Chrome'a bağlanılamadı")); });
  let id = 0; const wait = new Map(), handlers = new Map();
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { const w = wait.get(d.id); wait.delete(d.id); if (d.error) w.j(new Error(d.error.message)); else w.r(d.result); }
    else if (handlers.has(d.sessionId)) handlers.get(d.sessionId)(d);
  };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => { wait.set(++id, { r, j }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const close = async () => {
    const gone = new Promise(r => proc.once("exit", r));
    try { await send("Browser.close"); } catch (e) { proc.kill(); }
    await Promise.race([gone, sleep(3000)]); ws.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* geçici klasör, sistem temizler */ }
  };
  return { send, handlers, close };
}

/* her test kendi sayfasında ve kendi localStorage'ında çalışır */
const FREEZE = `{ const R = Date, T = new R(2026, 11, 24, 12).getTime();
  window.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; }`;
const KEYS = { "⏎": ["Enter", 13, "\r"], "⌫": ["Backspace", 8], "⎋": ["Escape", 27], "←": ["ArrowLeft", 37] };
async function open(chrome, base, { width = 1300, theme = "light", db } = {}) {
  const { browserContextId } = await chrome.send("Target.createBrowserContext");
  const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => chrome.send(m, p, sessionId), errors = [];
  let loaded; const load = new Promise(r => { loaded = r; });
  chrome.handlers.set(sessionId, d => {
    if (d.method === "Runtime.exceptionThrown") errors.push((d.params.exceptionDetails.exception || {}).description || d.params.exceptionDetails.text);
    if (d.method === "Page.javascriptDialogOpening") s("Page.handleJavaScriptDialog", { accept: false });
    if (d.method === "Page.loadEventFired") loaded();
  });
  await s("Runtime.enable"); await s("Page.enable");
  await s("Emulation.setFocusEmulationEnabled", { enabled: true });
  await s("Emulation.setDeviceMetricsOverride", { width, height: 850, deviceScaleFactor: 1, mobile: width < 700 });
  await s("Page.addScriptToEvaluateOnNewDocument", { source: FREEZE + `if (!localStorage.kartTakip_theme) { localStorage.kartTakip_theme = "${theme}"; ${db ? `localStorage.kartTakip_v2 = ${JSON.stringify(JSON.stringify(db))};` : ""} }` });
  await s("Page.navigate", { url: base }); await load;
  const ev = async e => {
    const r = await s("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(e.slice(0, 100) + " → " + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text));
    return r.result.value;
  };
  const type = async text => {
    for (const k of text) {
      const v = KEYS[k];
      if (!v) { await s("Input.dispatchKeyEvent", { type: "char", text: k, key: k }); continue; }
      const p = { key: v[0], code: v[0], windowsVirtualKeyCode: v[1] };
      await s("Input.dispatchKeyEvent", { type: v[2] ? "keyDown" : "rawKeyDown", text: v[2], ...p }); await s("Input.dispatchKeyEvent", { type: "keyUp", ...p });
    }
  };
  const until = async (e, what) => { for (let i = 0; i < 60; i++) { if (await ev(e)) return; await sleep(50); } throw new Error("beklenen olmadı: " + (what || e)); };
  const focus = async sel => { await ev(`(() => { const x = document.querySelector(${JSON.stringify(sel)}); x.focus(); if (x.select) x.select(); })()`); };
  return { ev, type, until, focus, errors, click: sel => ev(`document.querySelector(${JSON.stringify(sel)}).click()`), modalOpen: () => ev(`modalBg.classList.contains("open")`) };
}

/* ---------- uydurma veri ---------- */
function fixture() {
  const KT = require("../js/core.js"), DB = KT.seed();
  DB.cards = [
    { id: "a", name: "Mavi Kart", bank: "Banka A", ccys: ["TRY"], limit: 100000, cutDay: 7, dueDay: 17, minMode: "auto", archived: false },
    { id: "b", name: "Yeşil Kart", bank: "Banka B", ccys: ["TRY"], limit: 50000, cutDay: 12, dueDay: 22, minMode: "auto", archived: false },
  ];
  DB.statements = [{ id: "s1", cardId: "a", ccy: "TRY", month: "2026-12", amount: 10000 }];
  DB.installments = [{ id: "i1", cardId: "a", ccy: "TRY", desc: "Klavye", per: 900, count: 6, start: "2026-11" }];
  DB.shared.people = [{ id: "p", name: "Ayşe" }];
  return KT.normalize(DB);
}
const EST = `App.DB.statements.filter(s => s.estimate).sort((x, y) => x.month < y.month ? -1 : 1).map(s => s.cardId + " " + s.month + " " + s.amount + (s.instIncl ? " dahil" : ""))`;

/* ================= testler ================= */
const tests = {
  async "tutar kutusu"(pg) {
    await pg.ev(`App.ACT.pay({ card: "a", ccy: "TRY" })`);
    for (const [keys, want] of [["3050-2500", 550], ["12500+3000", 15500], ["24000/6", 4000], ["12500⌫", 1250], ["1234567⌫⌫", 12345], ["12.5", 12.5], ["12.500", 12500], ["1250,75", 1250.75], ["3050-2500←←←←←⌫", -2195]]) {
      await pg.ev(`pAmt.value = ""`); await pg.focus("#pAmt"); await pg.type(keys);
      eq("tutar kutusu " + keys, await pg.ev(`KT.calc(pAmt.value)`), want);
    }
  },
  async "ödeme"(pg) {
    await pg.ev(`App.ACT.pay({ card: "a", ccy: "TRY" })`);
    await pg.focus("#pAmt"); await pg.type("3050-50⏎"); await pg.until(`App.DB.payments.length === 1`, "ödeme kaydı");
    eq("ödeme kaydedilir", await pg.ev(`[App.DB.payments[0].a, KT.ledger(App.DB, "a", "TRY", App.today()).debt]`), [3000, 7000]);
    eq("ödeme penceresi kapanır", await pg.modalOpen(), false);
    await pg.ev(`App.undo()`);
    eq("ödeme geri alınır", await pg.ev(`KT.ledger(App.DB, "a", "TRY", App.today()).debt`), 10000);
  },
  async "dönem içi · karta göre"(pg) {
    await pg.ev(`App.ACT.periodUpdate({})`); await pg.click(`#puView [data-v=kart]`);
    eq("ilk ay odaklı", await pg.ev(`document.activeElement.dataset.m`), "2027-01");
    await pg.type("8000⏎3050-2500⏎4100⏎");
    eq("üç ay pencere kapanmadan kaydedilir", [await pg.modalOpen(), await pg.ev(EST)], [true, ["a 2027-01 8000", "a 2027-02 550 dahil", "a 2027-03 4100 dahil"]]);
    eq("yazılan taksitten azsa taksit sayılır", await pg.ev(`KT.ledger(App.DB, "a", "TRY", App.today()).rows.find(r => r.month === "2027-02").fresh`), 900);
    await pg.type("77⎋"); await pg.until(`!modalBg.classList.contains("open")`);
    eq("Esc son yazılanı kaybetmez", (await pg.ev(EST)).pop(), "a 2027-04 77 dahil");
    await pg.ev(`App.ACT.periodOne({ card: "a", ccy: "TRY", month: "2027-04" })`); await pg.focus("#puRows [autofocus]"); await pg.type("⌫⏎");
    eq("boşaltınca silinir", (await pg.ev(EST)).length, 3);
    await pg.focus(`#puRows input[data-m="2027-05"]`); await pg.type("500"); await pg.ev(`puAcc.value = "b|TRY"; puAcc.dispatchEvent(new Event("change"))`);
    eq("kart değişince yazılan kaybolmaz", (await pg.ev(EST)).pop(), "a 2027-05 500 dahil");
  },
  async "taksit önizlemesi"(pg) {
    await pg.ev(`App.DB.statements.push({ id: "e", cardId: "a", ccy: "TRY", month: "2027-01", amount: 5000, basis: "new", estimate: true, instIncl: true })`);
    const fresh = `["2027-01", "2027-02"].map(m => { const r = KT.ledger(App.DB, "a", "TRY", App.today()).rows.find(x => x.month === m); return r ? r.fresh : KT.instSum(App.DB, "a", "TRY", m); })`;
    const shown = `[...document.querySelectorAll("#iPreview .up-row")].slice(0, 2).map(r => KT.calc(r.querySelector(".up-total").textContent))`;
    await pg.ev(`App.ACT.newInst({ card: "a", ccy: "TRY" }); iAcc.value = "a|TRY"; iDesc.value = "Kulaklık"; iCount.value = 3; iStart.value = "2027-01"`);
    await pg.focus("#iPer"); await pg.type("600");
    const before = await pg.ev(shown);
    eq("yeni taksit önizlemesi", before, [5600, 1500]);
    await pg.click("#iSave"); eq("kaydedilen önizlemeyle aynı", await pg.ev(fresh), before);
    await pg.ev(`App.ACT.editInst({ id: App.DB.installments[1].id })`);
    eq("düzenlerken ikinci kez eklenmez", await pg.ev(shown), before);
    await pg.click("#iDel"); eq("silince geri düşer", await pg.ev(fresh), [5000, 900]);
  },
  async "ortak harcama · hızlı giriş"(pg) {
    const n = `App.DB.shared.entries.length`, at = `document.activeElement.id`;
    await pg.ev(`App.ACT.quickShared({})`);
    eq("tutar odaklı", await pg.ev(at), "hAmt");
    await pg.type("120,50⏎"); eq("Enter tarihe geçer", await pg.ev(at), "hDate");
    await pg.type("⏎"); eq("Enter kaydedip yenisini açar", [await pg.ev(n), await pg.ev(at), await pg.ev(`hAmt.value`)], [1, "hAmt", ""]);
    await pg.type("⏎"); eq("boş tutar eklenmez", await pg.ev(n), 1);
    await pg.click("#hFast"); await pg.type("40⏎");
    eq("kapalıyken Enter kaydedip kapatır", [await pg.ev(n), await pg.modalOpen()], [2, false]);
    eq("Ayşe'nin borcu yarısı", await pg.ev(`KT.sharedBalance(App.DB, "p").TRY`), 80.25);
  },
};
tests["kartlar · telefon"] = Object.assign(async pg => {
  await pg.ev(`App.DB.installments.push({ id: "old", cardId: "b", ccy: "TRY", desc: "Biten", per: 100, count: 2, start: "2026-10" }); App.setTab("kartlar")`);
  const vis = sel => `[...document.querySelectorAll('${sel}')].filter(x => x.checkVisibility()).length`;
  eq("üst düğmeler gizli, yeni kart satırı duruyor", await pg.ev(`[${vis(".khead .btn")}, ${vis(".ccard.add")}]`), [0, 1]);
  eq("taksitte kalan tutar görünür", await pg.ev(`document.querySelector(".inst-row").innerText.includes("kalan ₺3.600,00")`), true);
  eq("biten taksit katlı", await pg.ev(`[${vis(".inst-row")}, document.querySelector(".inst-done > summary").innerText]`), [1, "Biten taksitler (1)"]);
  await pg.click(".inst-done > summary"); await pg.until(`App.fold.instDone`); await pg.ev(`App.render()`);
  eq("açılan liste yeniden çizimde açık kalır", await pg.ev(vis(".inst-row")), 2);
  await pg.ev(`App.DB.payments = []; App.ACT.cardDetail({ card: "a" })`);
  eq("beş işlem tek sırada", await pg.ev(`new Set([...document.querySelectorAll(".dacts .btn")].map(x => x.offsetTop)).size`), 1);
  const det = `!!document.querySelector("#modal .alert .det").offsetParent`;
  const before = await pg.ev(det); await pg.click("#modal .alert .grow");
  eq("faiz açıklaması dokununca açılır", [before, await pg.ev(det)], [false, true]);
}, { opts: { width: 375 } });
/* ortak pencere düzeni: tutar en üstte ve büyük, tek kaydet düğmesi, sil ayrı, açıklama ⓘ'de */
const layout = async pg => {
  const top = sel => `Math.round(document.querySelector("${sel}").getBoundingClientRect().top)`;
  const W = [["ödeme", `App.ACT.pay({ card: "a", ccy: "TRY" })`, "#pAmt", "#pAcc", 0], ["ekstre", `App.ACT.editStatement({ id: "s1" })`, "#sAmt", "#sAcc", 1],
    ["taksit", `App.ACT.editInst({ id: "i1" })`, "#iPer", "#iAcc", 1], ["kart", `App.ACT.editCard({ card: "a" })`, "", "", 2], ["toplu", `App.ACT.batchStatement()`, "", "", 0],
    ["bekleyen", `App.ACT.pendNew({ card: "a" })`, "#wAmt", "#wCard", 0], ["dönem içi", `App.ACT.periodUpdate({})`, "", "", 0], ["ortak harcama", `App.ACT.shAdd({})`, "#hAmt", "#hCard", 1],
    ["ekstre taksiti", `App.ACT.stmtInst({ card: "a", ccy: "TRY" })`, "#siP", "#siN", 0], ["gezi", `App.ACT.shTripForm({})`, "", "", 0]];
  for (const [name, js, amt, acc, quiet] of W) {
    await pg.ev(js);
    eq(name + ": tek büyük düğme, seyrek işler altta", await pg.ev(`[document.querySelectorAll("#modal .mfoot > .btn").length, document.querySelectorAll("#modal .quiet button").length, document.querySelector("#modal").lastElementChild.className]`), [1, quiet, "btnrow mfoot"]);
    if (amt) eq(name + ": tutar büyük ve karttan önce", await pg.ev(`[document.querySelector("${amt}").classList.contains("big"), ${top(amt)} < ${top(acc)}]`), [true, true]);
    if (name !== "ödeme") {
      const vis = `document.querySelector("#modal .mhelp").checkVisibility()`, a = await pg.ev(vis);
      await pg.click("#modal .mh-q"); const b = await pg.ev(vis); await pg.click("#modal .mh-q");
      eq(name + ": açıklama ⓘ ile açılıp kapanır", [a, b, await pg.ev(vis)], [false, true, false]);
    }
    await pg.ev(`App.closeModal()`);
  }
  await pg.ev(`App.ACT.pendNew({ card: "a" })`); await pg.focus("#wAmt"); await pg.type("250,5"); await pg.click("#wSave");
  eq("bekleyen kaydedilir", await pg.ev(`App.DB.pending.map(x => x.cardId + x.amountTL)`), ["a250.5"]);
  await pg.ev(`App.DB.pending = []; App.ACT.shAdd({})`);
  const foot = `[document.querySelector("#modal .mfoot > .btn").textContent, document.querySelector("#modal .quiet button").textContent]`, f1 = await pg.ev(foot);
  await pg.click("#hFast"); const f2 = await pg.ev(foot); await pg.click("#hFast");
  eq("hızlı giriş açık / kapalı: büyük düğme değişir", [f1, f2, await pg.ev(foot)], [["Kaydet + yeni", "Kaydet ve kapat"], ["Harcamayı kaydet", "Kaydet + yeni"], ["Kaydet + yeni", "Kaydet ve kapat"]]);
  await pg.focus("#hAmt"); await pg.type("80"); await pg.click("#hSave");
  eq("Kaydet ve kapat", [await pg.modalOpen(), await pg.ev(`App.DB.shared.entries.map(e => e.amount)`)], [false, [80]]);
  await pg.ev(`App.ACT.shSettle({})`); await pg.focus("#stAmt"); await pg.type("15"); await pg.click("#stSave");
  eq("kısmi hesaplaşma", await pg.ev(`KT.sharedBalance(App.DB, "p").TRY`), 25);
  await pg.ev(`App.ACT.openPlanner({})`); await pg.focus("#plAmt"); await pg.type("3000⏎"); await pg.until(`!!document.querySelector("#plApply")`, "dağıtım");
  await pg.focus("#plAmt"); await pg.type("⏎");
  eq("dağıtımda Enter ödeme kaydetmez", [await pg.modalOpen(), await pg.ev(`App.DB.payments.length`)], [true, 0]);
  await pg.ev(`App.closeModal()`);
  await pg.ev(`App.ACT.editCard({ card: "a" }); cName.value = "Yeni Ad"`); await pg.click("#cSave");
  eq("katlı alanlar kaydederken kaybolmaz", await pg.ev(`[App.DB.cards[0].name, App.DB.cards[0].bank, App.DB.cards[0].cutDay, App.DB.cards[0].limit]`), ["Yeni Ad", "Banka A", 7, 100000]);
  await pg.ev(`App.ACT.pay({ card: "a", ccy: "TRY" })`); await pg.click("#pFill [data-fill]:last-child"); await pg.click("#pSave");
  eq("Tamamı düğmesi borcu kapatır", await pg.ev(`KT.ledger(App.DB, "a", "TRY", App.today()).debt`), 0);
  await pg.ev(`App.ACT.batchStatement(); bMonth.value = "2026-12"; bMonth.dispatchEvent(new Event("change"))`);
  await pg.focus(`#bRows input[data-acc="b|TRY"]`); await pg.type("1500,5"); await pg.click("#bSave");
  eq("toplu ekstre kaydeder, ötekine dokunmaz", await pg.ev(`App.DB.statements.map(s => s.cardId + s.amount)`), ["a10000", "b1500.5"]);
};
tests["ortak pencere düzeni · telefon"] = Object.assign(pg => layout(pg), { opts: { width: 375 } });
tests["ortak pencere düzeni · bilgisayar"] = Object.assign(pg => layout(pg), { opts: { width: 1300 } });
/* her sayfadaki her düğmeye bas: hata vermesin, yana taşmasın */
const SKIP = /^(export|import|reset|loadDemo|fetchRates|print|share|shShare|shMsg|undo|theme|toggleTheme)/;
const smoke = (width, theme) => async pg => {
  await pg.ev(`App.ACT.loadDemo(); App.closeModal()`);
  const where = `${width}px ${theme}`, snap = await pg.ev(`App.snap()`);
  for (const tab of ["ozet", "kartlar", "ortak", "raporlar", "ayarlar"]) {
    await pg.ev(`App.setTab("${tab}")`);
    eq(`${where} ${tab}: sayfa taşmıyor`, await pg.ev(`document.documentElement.scrollWidth <= ${width}`), true);
    const acts = await pg.ev(`[...new Set([...document.querySelectorAll("#page-${tab} [data-act]")].map(x => x.dataset.act))]`);
    for (const a of acts.filter(x => !SKIP.test(x))) {
      const before = pg.errors.length;
      const over = await pg.ev(`(() => {
        const x = document.querySelector('#page-${tab} [data-act="${a}"]'); if (!x) return "";
        x.click(); const m = document.querySelector("#modal"), open = modalBg.classList.contains("open");
        const r = open && m.scrollWidth > m.clientWidth + 1 ? "pencere " + m.scrollWidth + " > " + m.clientWidth : "";
        App.closeModal(); App.DB = JSON.parse(${JSON.stringify(snap)}); App.setTab("${tab}"); return r; })()`);
      eq(`${where} ${tab} → ${a}`, [over, ...pg.errors.slice(before)], [""]);
    }
  }
};
tests["bütün düğmeler · telefon açık"] = Object.assign(smoke(375, "light"), { opts: { width: 375 } });
tests["bütün düğmeler · telefon koyu"] = Object.assign(smoke(360, "dark"), { opts: { width: 360, theme: "dark" } });
tests["bütün düğmeler · bilgisayar"] = Object.assign(smoke(1300, "light"), { opts: { width: 1300 } });

(async () => {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`, chrome = await launch();
  try {
    await Promise.all(Object.entries(tests).map(async ([name, fn]) => {
      const pg = await open(chrome, base, Object.assign({ db: fixture() }, fn.opts));
      try { await fn(pg); } catch (e) { fail++; console.log(`✗ ${name}: ${e.message}`); }
      eq(name + ": sayfa hatası yok", pg.errors, []);
    }));
  } finally { await chrome.close(); server.close(); }
  console.log(`\nekran: ${pass} geçti, ${fail} kaldı`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
