/* =====================================================================
   Kart Kokpiti — cihazlar arası senkron (Firebase Auth + Firestore)
   Senkron yapılandırılmışsa giriş ZORUNLU: sayfa, giriş durumu netleşene
   kadar tam ekran bir açılış ekranının (#splash) arkasında kalır; giriş
   yapılmamışsa splash'in yerini — hiçbir an arkası görünmeden — bir giriş
   formu alır. "Giriş yapmadan devam et" seçeneği yoktur, bilerek.

   Giriş olur olmaz tam otomatik, iki yönlü senkron: bu cihazdaki değişiklik
   birkaç saniyede buluta gider, başka cihazdaki değişiklik de otomatik
   (anlık) burada görünür — hiçbir onay istenmez. İki cihazda birden değişiklik
   yapıldıysa kayıt kayıt birleştirilir (K.mergeDB): karşılaştırma noktası, iki
   tarafın son ortak hâli olan "base"dir ve cihazda saklanır. Buluta yazmadan önce
   buluttaki hâl okunur (transaction), görülmemiş bir değişiklik ezilmez.

   Veri Firestore'da düz JSON olarak durur (şifreleme yok, bilerek — Petek/
   Planner ile aynı yaklaşım). Güvenliği sağlayan Firestore güvenlik kuralları:
   yalnızca sahibinin hesabı (uid) okuyup yazabilir, bkz. firebase/firestore.rules.
   app.js (kabuk) önce yüklenir; bu dosya en son yüklenir (App.commit tanımlı olmalı).
   ===================================================================== */
(function () {
  "use strict";
  const K = window.KT, App = window.App, I = App.I;
  const { esc, toast, $, $$ } = I;

  const CFG = window.KK_FIREBASE;
  const META_KEY = "kartTakip_syncMeta";   // şifresiz: yalnızca { lastSyncAt, lastDir } — ekrandaki "son senkron" için
  const BASE_KEY = "kartTakip_syncBase";   // bulutla son ortak hâl (JSON); bundan farklı olan yerel veri henüz gönderilmemiştir
  const DEVICE_KEY = "kartTakip_deviceId"; // şifresiz, rastgele — yalnızca "bu değişiklik hangi cihazdan geldi" ayrımı için
  const SPLASH_MAX_MS = 10000;             // bu süre içinde giriş durumu netleşmezse kullanıcıyı asla hapsetme

  let auth = null, db = null, status = "idle", lastError = null;
  const RETRY_MS = 30000, PUSH_TIMEOUT_MS = 20000, WARN_AFTER_MS = 6000;
  let pushTimer = null, unsub = null, pendingCloud = null, applyingRemote = false, firstCheck = true, splashTimer = null;
  let base = null;            // buluttaki son bilinen metin
  let synced = false;         // bu oturumda bulutun hâli en az bir kez görüldü mü (görülmeden yazılmaz)
  let pushing = false, again = false, rev = 0, unsent = false, unsentAt = 0, bootEmpty = false;
  try { base = localStorage.getItem(BASE_KEY); } catch (e) { /* yoksay */ }

  const signedIn = () => !!(auth && auth.currentUser);
  const modalOpen = () => $("#modalBg").classList.contains("open");
  const parse = str => K.normalize(JSON.parse(str));
  function setBase(str) { base = str; try { localStorage.setItem(BASE_KEY, str); } catch (e) { /* yoksay */ } }
  const dirty = () => base == null || !K.same(App.DB, parse(base));
  function setUnsent(v) { if (v && !unsent) unsentAt = Date.now(); unsent = v; refresh(); if (v) setTimeout(refresh, WARN_AFTER_MS + 100); }
  function schedulePush(ms) { clearTimeout(pushTimer); pushTimer = setTimeout(pushNow, ms); }

  const ready = () => !!(CFG && CFG.apiKey && window.firebase);

  function deviceId() {
    try {
      let id = localStorage.getItem(DEVICE_KEY);
      if (!id) { id = "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem(DEVICE_KEY, id); }
      return id;
    } catch (e) { return "d" + Math.random().toString(36).slice(2, 8); }
  }

  /* ---------------- açılış ekranı ---------------- */
  function hideSplash() {
    const el = document.getElementById("splash");
    if (!el || el.classList.contains("done")) return;
    el.classList.add("done"); setTimeout(() => el.remove(), 450);
  }
  function hideSplashNow() { const el = document.getElementById("splash"); if (el) el.remove(); }
  function showConnectError() {
    const el = document.getElementById("splash"); if (!el) return;
    const inner = el.querySelector(".sp-in"); if (!inner) return;
    inner.innerHTML = `<b>Bağlanılamadı</b><p class="note" style="margin:0">İnternet bağlantını kontrol et.</p><button class="btn sm" id="spRetry">Yeniden dene</button>`;
    const r = document.getElementById("spRetry"); if (r) r.onclick = () => location.reload();
  }
  function removeAuthScreen() { const el = document.querySelector(".auth-bg"); if (el) el.remove(); }
  function showAuthScreen() {
    hideSplashNow();
    if (document.querySelector(".auth-bg")) return;
    const el = document.createElement("div");
    el.className = "auth-bg";
    el.innerHTML = `
      <form class="auth" novalidate>
        <div class="auth-brand"><img src="assets/logo.svg" alt=""><b>Kart Kokpiti</b></div>
        <p class="auth-sub">Giriş yap; telefon ve bilgisayar aynı veriyi görsün.</p>
        <label class="lbl" style="margin-top:0">E-posta</label>
        <input type="email" id="auE" autocomplete="username" required>
        <label class="lbl">Şifre</label>
        <input type="password" id="auP" autocomplete="current-password" required>
        <p class="auth-err" id="auErr" role="alert"></p>
        <button type="submit" class="btn" id="auGo">Giriş yap</button>
        <button type="button" class="linkbtn" id="auReset" style="justify-self:center">Şifremi unuttum</button>
      </form>`;
    document.body.appendChild(el);
    const q = sel => el.querySelector(sel);
    const err = (t, ok) => { q("#auErr").textContent = t || ""; q("#auErr").classList.toggle("ok", !!ok); };
    q("#auReset").onclick = () => {
      const e = q("#auE").value.trim();
      if (!e) { err("Önce e-postanı yaz."); q("#auE").focus(); return; }
      auth.sendPasswordResetEmail(e).then(() => err("Sıfırlama bağlantısı e-postana gönderildi.", true), x => err(friendlyErr(x)));
    };
    el.querySelector("form").onsubmit = ev => {
      ev.preventDefault();
      const e = q("#auE").value.trim(), p = q("#auP").value;
      if (!e || !p) { err("E-posta ve şifreyi yaz."); return; }
      q("#auGo").disabled = true; err("");
      auth.signInWithEmailAndPassword(e, p).then(() => el.remove(), x => { q("#auGo").disabled = false; err(friendlyErr(x)); });
    };
    setTimeout(() => q("#auE").focus(), 50);
  }

  /* ---------------- Firebase başlat ---------------- */
  function init() {
    if (auth) return;
    if (!ready()) { hideSplashNow(); return; }   // yapılandırma yok: eskisi gibi yalnızca yerel, kullanıcıyı hapsetme
    try {
      firebase.initializeApp(CFG);
      auth = firebase.auth();
      db = firebase.firestore();
      splashTimer = setTimeout(() => { if (firstCheck) showConnectError(); }, SPLASH_MAX_MS);
      auth.onAuthStateChanged(async user => {
        if (firstCheck) { clearTimeout(splashTimer); firstCheck = false; }
        if (user) {
          if (App.DB && base != null && dirty()) setUnsent(true);   // önceki oturumdan gönderilememiş değişiklik
          startListening();
          try { fromSnap(await docRef().get()); } catch (e) { /* dinleyici zaten deneyecek */ }
          removeAuthScreen(); hideSplash();
        } else {
          stopListening();
          showAuthScreen();
        }
        if (App.DB) App.render();
      }, () => hideSplashNow());   // onAuthStateChanged kendisi hata verirse (nadir) kullanıcıyı hapsetme
    } catch (e) { lastError = e.message; hideSplashNow(); }
  }

  /* ---------------- durum (zaman damgası) ---------------- */
  function loadMeta() { try { return JSON.parse(localStorage.getItem(META_KEY) || "{}"); } catch (e) { return {}; } }
  function saveMeta(m) { try { localStorage.setItem(META_KEY, JSON.stringify(m)); } catch (e) { /* yoksay */ } }
  function docRef() { return db.collection("kartkokpiti").doc("veri"); }

  function friendlyErr(e) {
    const code = (e && e.code) || "";
    const map = {
      "auth/wrong-password": "e-posta ya da şifre yanlış", "auth/invalid-credential": "e-posta ya da şifre yanlış",
      "auth/invalid-email": "e-posta geçersiz", "auth/missing-password": "şifreyi yaz", "auth/user-not-found": "böyle bir hesap yok",
      "auth/network-request-failed": "internet bağlantısı yok", unavailable: "internet bağlantısı yok", timeout: "bulut yanıt vermedi", "auth/too-many-requests": "çok fazla deneme — biraz bekle",
    };
    return map[code] || (e && e.message) || "bilinmeyen hata";
  }

  async function logout() { if (unsent) await pushNow(); stopListening(); await auth.signOut(); }

  /* ---------------- gönder ---------------- */
  async function pushNow() {
    clearTimeout(pushTimer);
    if (!signedIn() || !synced) return;   // bulutun hâli görülünce receive() zaten gönderir
    if (pushing) { again = true; return; }
    if (!dirty()) { setUnsent(false); return; }
    pushing = true; status = "syncing"; lastError = null; refresh();
    const sent = JSON.stringify(App.DB), sentRev = rev, known = base;
    let written = sent;
    try {
      let tm;
      const tx = db.runTransaction(async x => {
        const s = await x.get(docRef());
        written = sent;
        if (s.exists && s.data().data !== known) {   // bu cihazın henüz görmediği bir hâl var: ezme, birleştir
          const remote = parse(s.data().data), m = K.mergeDB(known == null ? null : parse(known), JSON.parse(sent), remote);
          if (K.same(m, remote)) { written = s.data().data; return; }
          written = JSON.stringify(m);
        }
        x.set(docRef(), { data: written, writerId: deviceId(), updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
      });
      await Promise.race([tx, new Promise((_, no) => { tm = setTimeout(() => no({ code: "timeout" }), PUSH_TIMEOUT_MS); })]).finally(() => clearTimeout(tm));
      saveMeta({ lastSyncAt: Date.now(), lastDir: "push" });
      if (sentRev === rev) unsent = false;
      if (written === sent) { if (base === known) setBase(written); if (pendingCloud === written) pendingCloud = null; if (sentRev !== rev) again = true; }
      else receive(written, { own: true });
    } catch (e) { lastError = friendlyErr(e); schedulePush(RETRY_MS); }
    pushing = false; status = "idle"; refresh();
    if (again) { again = false; schedulePush(500); }
  }

  /* değişiklikten birkaç saniye sonra sessizce buluta gönder (buluttan az önce gelen bir güncellemeyi geri yollama) */
  const origCommit = App.commit;
  App.commit = function (...args) {
    const r = origCommit.apply(App, args);
    if (!applyingRemote && signedIn()) { rev++; if (dirty()) { setUnsent(true); schedulePush(2500); } }
    return r;
  };
  /* sayfa kapanırken / arka plana geçerken beklemeden gönder; yetişmezse sonraki açılışta fark görülüp gönderilir */
  document.addEventListener("visibilitychange", () => { if (unsent) pushNow(); });
  window.addEventListener("online", () => { if (unsent) pushNow(); });
  window.addEventListener("offline", () => refresh());

  /* ---------------- al: gerçek zamanlı dinleyici ---------------- */
  function startListening() {
    stopListening();
    unsub = docRef().onSnapshot(fromSnap, e => { lastError = friendlyErr(e); refresh(); });
  }
  function stopListening() { if (unsub) { unsub(); unsub = null; } }
  function fromSnap(snap) {
    if (snap.metadata.hasPendingWrites) return;             // kendi yazdığımız, sunucuya ulaşmadı
    if (!snap.exists) {                                     // bulut gerçekten boşsa ilk yükleme (çevrimdışıyken "yok" yanıtına güvenme)
      if (!snap.metadata.fromCache) { synced = true; base = null; pushNow(); }
      return;
    }
    const d = snap.data();
    try { receive(d.data, { own: d.writerId === deviceId(), ms: d.updatedAt ? d.updatedAt.toMillis() : 0 }); }
    catch (e) { lastError = friendlyErr(e); refresh(); }
  }

  const isEmpty = x => !x.cards.length && !x.shared.entries.length && !x.payments.length;

  /* buluttaki hâli al: yereldeki gönderilmemiş değişikliklerle birleştir.
     Bir pencere/form açıkken DB değişip yazılanı silmesin diye pencere kapanana (ve kaydı bitene) kadar bekletilir. */
  function receive(str, o) {
    const first = !synced; synced = true;
    const remote = parse(str), local = JSON.parse(JSON.stringify(App.DB));
    /* yerel kayıt boş açıldı (yeni cihaz, silinmiş ya da okunamayan kayıt) ama bulut dolu: boşluğu "hepsi silindi" sayma */
    if (first && isEmpty(local) && !isEmpty(remote)) { base = null; bootEmpty = true; }
    if (str === base) { pendingCloud = null; if (first && dirty()) { setUnsent(true); schedulePush(0); } refresh(); return; }
    if (K.same(remote, local)) { setBase(str); pendingCloud = null; if (!pushing) unsent = false; refresh(); return; }
    if (modalOpen()) {
      if (!pendingCloud && !o.own) toast("Diğer cihazdan güncelleme geldi — pencere kapanınca uygulanacak");
      pendingCloud = str; return;
    }
    pendingCloud = null;
    let merged;
    if (bootEmpty) { merged = isEmpty(local) ? remote : K.mergeDB(null, local, remote); bootEmpty = false; }
    else if (base != null) merged = K.mergeDB(parse(base), local, remote);
    /* ortak hâl henüz bilinmiyor (bu sürüme ilk geçiş): buluttakini bu cihaz yazdıysa fark = gönderilmemiş değişiklik;
       zaten görülmüş bir hâlse kayıtları birleştir; daha yeniyse bulut geçerli */
    else if (o.own) merged = local;
    else if (o.ms && o.ms <= (loadMeta().lastSyncAt || 0)) merged = K.mergeDB(null, local, remote);
    else merged = remote;
    setBase(str);
    if (!K.same(merged, local)) {
      saveMeta({ lastSyncAt: Date.now(), lastDir: "pull" });
      applyingRemote = true;
      try { App.replaceDB(merged, "Diğer cihazdan senkronize edildi"); } finally { applyingRemote = false; }
    }
    const d = dirty(); setUnsent(d); if (d) schedulePush(0);
  }
  const origCloseModal = App.closeModal;
  App.closeModal = function (...args) {
    const r = origCloseModal.apply(App, args);
    /* formlar önce pencereyi kapatıp sonra kaydeder: bekleyen güncelleme kayıttan SONRA birleşsin */
    setTimeout(() => { if (pendingCloud && !modalOpen()) receive(pendingCloud, {}); }, 0);
    return r;
  };

  /* ---------------- gönderilmemiş değişiklik işareti (üst bar) + Ayarlar kartını tazele ---------------- */
  function refresh() {
    const late = signedIn() && unsent && (!!lastError || !navigator.onLine || Date.now() - unsentAt > WARN_AFTER_MS);
    let el = document.getElementById("syncWarn");
    if (late && !el) {
      el = document.createElement("button"); el.id = "syncWarn"; el.type = "button"; el.dataset.act = "goSettings";
      el.title = "Son değişikliklerin henüz buluta gitmedi; bu cihazda kayıtlı, bağlantı gelince kendiliğinden gönderilir";
      el.innerHTML = I.ic("late") + "<span>Gönderilmedi</span>";
      const sp = $(".topbar .spacer"); if (sp) sp.after(el);
    } else if (!late && el) el.remove();
    const card = $("#syncCard"); if (card) { card.innerHTML = html(); bind(card); }
  }

  /* manuel "şimdi kontrol et" — otomasyon zaten çalışıyor, internet kesintisi sonrası zorlamak için */
  async function syncNow() {
    if (!signedIn()) return;
    try {
      if (unsent && synced) await pushNow(); else fromSnap(await docRef().get());
      toast(lastError ? "Senkron hatası: " + lastError : "Senkronize edildi");
    } catch (e) { lastError = friendlyErr(e); refresh(); toast("Senkron hatası: " + lastError); }
  }

  /* ---------------- Ayarlar'daki kart: görünüm + olaylar (yalnızca giriş yapılmış durumda görülür) ---------------- */
  function relTime(ms) {
    const d = Math.max(0, Date.now() - ms), m = Math.round(d / 60000);
    if (m < 1) return "az önce"; if (m < 60) return m + " dk önce";
    const h = Math.round(m / 60); if (h < 24) return h + " saat önce";
    return Math.round(h / 24) + " gün önce";
  }
  function html() {
    if (!ready()) return `<div class="empty">Senkron bu sürümde yapılandırılmadı.</div>`;
    const user = auth && auth.currentUser;
    if (!user) return `<div class="empty">Senkrona bağlanıyor…</div>`;   // normalde buraya düşülmez: giriş olmadan bu sayfa görülemez
    const meta = loadMeta();
    return `
      <div class="kv-line"><span>Hesap</span><span class="num">${esc(user.email)}</span></div>
      <div class="kv-line"><span>Durum</span><span class="num ${status === "syncing" ? "" : unsent ? "warn" : "ok"}">${status === "syncing" ? "senkronize ediliyor…" : unsent ? "gönderilmemiş değişiklik var" : "açık · otomatik · iki yönlü"}</span></div>
      <div class="kv-line"><span>Son senkron</span><span class="num">${meta.lastSyncAt ? relTime(meta.lastSyncAt) : "henüz yok"}</span></div>
      ${lastError ? `<div class="flag" style="margin-top:var(--s1)">${esc(lastError)}</div>` : ""}
      <div class="btnrow"><button class="btn ghost sm" id="syNow">Şimdi kontrol et</button><button class="btn ghost sm" id="syLogout">Çıkış yap</button></div>
      <div class="note" style="margin-top:var(--s3)">Her iki yönde otomatik: bir cihazda değiştir, birkaç saniyede diğerinde görünsün. İki cihazda birden
        değişiklik yaparsan kayıtlar birleştirilir; yalnızca aynı kaydı ikisinde de değiştirdiysen son gönderen kazanır. Yalnızca senin hesabın erişebilir (Firestore güvenlik kuralları).</div>`;
  }
  function bind(el) {
    const on = (sel, fn) => { const e = $(sel, el); if (e) e.onclick = fn; };
    on("#syNow", syncNow);
    on("#syLogout", logout);   // çıkış sonrası auth state değişimi kendiliğinden giriş ekranını açar
  }

  init();
  Object.assign(I, { Sync: { html, bind } });
})();
