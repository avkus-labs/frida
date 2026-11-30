// chatgpt.js — Frida-скрипт для ChatGPT Android (com.openai.chatgpt).
//
// Аналог frida.js, но для ChatGPT/RevenueCat + Google Play Billing.
// Принцип идентичен: перехватываем queryProductDetailsAsync, получаем
// живой offerToken от Play для нужного offerId, открываем launchBillingFlow.
// Подписку подтверждает пользователь вручную — скрипт ничего сам не покупает.
//
// Запуск:
//   1. Открыть ChatGPT на эмуляторе, дождаться главного экрана.
//   2. frida -U -n ChatGPT -l chatgpt.js
//   3. Дождаться "ready" в логе.
//   4. Нажать кнопку "Upgrade" в ChatGPT.
//   5. В Google Play弹窗 подтвердить подписку.
//
// Или через main: python chatgpt_main.py --plan plus_1m
// ------------------------------------------------------------

// ---- Таблица планов ----------------------------------------
// offerId берётся из Google Play в момент запроса (динамический
// offerToken). offerId — статичный идентификатор слота.

var PLANS = {
  // ---- ChatGPT Plus ($19.99/мес) --------------------------
  plus_base:    { sku: "oai.chatgpt.plus",    offer: "",                          note: "Plus $19.99/мес (без триала)" },
  plus_1m:      { sku: "oai.chatgpt.plus",    offer: "plus-1-month-free-trial",   note: "Plus 1 месяц бесплатно → $19.99/мес" },
  plus_6m:      { sku: "oai.chatgpt.plus",    offer: "2wqkodfx51z2x",             note: "Plus 6 месяцев бесплатно [кандидат]" },
  plus_12m:     { sku: "oai.chatgpt.plus",    offer: "2ispxs5mtgz35",             note: "Plus 12 месяцев бесплатно [кандидат]" },
  plus_3day:    { sku: "oai.chatgpt.plus",    offer: "3-day-free-trial",          note: "Plus 3 дня бесплатно [кандидат]" },
  plus_10usd:   { sku: "oai.chatgpt.plus",    offer: "1-month-10-dollars",        note: "Plus первый месяц $10 → $19.99/мес" },
  // ---- ChatGPT Go ($10/мес) -------------------------------
  go_base:      { sku: "oai.chatgpt.go",      offer: "",                          note: "Go $10/мес (без триала)" },
  go_1m:        { sku: "oai.chatgpt.go",      offer: "1-month-free-trial",        note: "Go 1 месяц бесплатно [кандидат]" },
  go_3m:        { sku: "oai.chatgpt.go",      offer: "16ei8n9du5wh6",             note: "Go 3 месяца бесплатно [кандидат]" },
  go_12m:       { sku: "oai.chatgpt.go",      offer: "1r5t7n9qz0y1u",             note: "Go 12 месяцев бесплатно [кандидат]" },
  // ---- ChatGPT Pro / Pro Lite / Pro Max -------------------
  prolite_base: { sku: "oai.chatgpt.prolite", offer: "",                          note: "Pro Lite $100/мес" },
  pro_base:     { sku: "oai.chatgpt.pro",     offer: "",                          note: "Pro $200/мес" },
  promax_base:  { sku: "oai.chatgpt.promax",  offer: "",                          note: "Pro Max $500/мес" }
};

var TARGET = "";
var ADDON  = "";

// ---- Состояние --------------------------------------------
var dexLoader  = null;
var ctxRef     = null;
var clientRef  = null;
var booted     = false;
var held       = [];

function hold(x) { held.push(x); return x; }
function L(v)   { Java.classFactory.loader = v; }
function clip(x) {
  try { var s = String(x); return s.length > 800 ? s.slice(0, 800) : s; }
  catch (e) { return "?"; }
}
function keys() { var a = []; for (var k in PLANS) a.push(k); return a; }
function planList() {
  var a = [];
  for (var k in PLANS) a.push({ id: k, sku: PLANS[k].sku, offer: PLANS[k].offer, note: PLANS[k].note });
  return a;
}
function onJava(fn) { Java.perform(fn); }

function log(ev, extra) {
  var o = extra || {};
  o.ev = ev;
  send(o);
  var bits = [ev];
  for (var k in extra) {
    if (k === "ev") continue;
    var v = extra[k];
    if (v === undefined || v === null || v === "") continue;
    bits.push(k + "=" + v);
  }
  console.log("[gpt] " + bits.join("  "));
}

// ---- Шаг 0: нейтрализация libpairipcore.so (Appdome anti-tamper) ----
// Заполняет все исполняемые секции библиотеки байтом 0xC3 (RET),
// чтобы любая проверка на инъекцию мгновенно возвращала управление.
function bypassPairip() {
  try {
    var mod = Process.findModuleByName("libpairipcore.so");
    if (!mod) {
      log("pairip_skip", { m: "libpairipcore.so not loaded yet" });
      return false;
    }
    var patched = 0;
    Process.enumerateRanges("r-x").forEach(function(r) {
      if (r.base.compare(mod.base) < 0 ||
          r.base.compare(mod.base.add(mod.size)) >= 0) return;
      try {
        Memory.protect(r.base, r.size, "rwx");
        var buf = new Uint8Array(r.size);
        buf.fill(0xC3); // RET — все функции мгновенно возвращают управление
        Memory.writeByteArray(r.base, buf.buffer);
        patched += r.size;
      } catch (e2) {}
    });
    log("pairip_patched", { bytes: patched, base: mod.base });
    return true;
  } catch (e) {
    log("pairip_err", { m: clip(e) });
    return false;
  }
}

// ---- Шаг 1: Загрузка BillingClient из загрузчика приложения ----
// ChatGPT бандлит BillingClient внутри APK — module_521.apk не нужен.
function loadBilling() {
  L(null);
  try {
    ctxRef = Java.use("android.app.ActivityThread").currentApplication().getApplicationContext();
  } catch (e) {
    log("ctx_err", { m: clip(e) });
    return false;
  }

  // Пробуем найти BillingClient в загрузчике приложения
  var found = null;
  Java.enumerateClassLoaders({
    onMatch: function(loader) {
      if (found) return;
      try {
        if (loader.loadClass("com.android.billingclient.api.BillingClient")) found = loader;
      } catch (e) {}
    },
    onComplete: function() {}
  });
  if (found) {
    dexLoader = found;
    L(dexLoader);
    log("billing_loaded", { via: "app-classloader" });
    return true;
  }

  // Fallback: загружаем module_521.apk (если BillingClient обфусцирован R8/ProGuard)
  var DEX_PATHS = ["/data/local/tmp/module_521.apk"];
  try {
    var DexClassLoader = Java.use("dalvik.system.DexClassLoader");
    var cache = ctxRef.getCodeCacheDir().getAbsolutePath();
    var File = Java.use("java.io.File");
    for (var i = 0; i < DEX_PATHS.length; i++) {
      if (!File.$new(DEX_PATHS[i]).exists()) continue;
      dexLoader = DexClassLoader.$new(DEX_PATHS[i], cache, null, ctxRef.getClassLoader().getParent());
      L(dexLoader);
      Java.use("com.android.billingclient.api.BillingClient");
      log("billing_loaded", { via: DEX_PATHS[i] });
      return true;
    }
  } catch (e) {
    dexLoader = null;
    L(null);
  }

  log("boot_err", { m: "BillingClient not found (push module_521.apk to /data/local/tmp/)" });
  return false;
}

// ---- Шаг 2: Поиск активного Activity ----------------------------
function getActivity() {
  L(null);
  var found = null;
  try {
    var th = Java.use("android.app.ActivityThread").currentActivityThread();
    var it = th.mActivities.value.values().iterator();
    while (it.hasNext()) {
      var rec = it.next();
      try {
        var act = rec.activity.value;
        if (!act || act.isFinishing()) continue;
        try { if (act.isDestroyed()) continue; } catch (e1) {}
        var paused = false;
        try { paused = rec.paused.value; } catch (e2) {}
        if (!paused) { found = act; break; }
        if (!found) found = act;
      } catch (e3) {}
    }
  } catch (e) { log("act_err", { m: clip(e) }); }
  if (!found) {
    try {
      Java.choose("android.app.Activity", {
        onMatch: function(a) {
          try { if (!found && !a.isFinishing()) found = a; } catch (e4) {}
        },
        onComplete: function() {}
      });
    } catch (e5) {}
  }
  return found;
}

function planOf(name) {
  var p = PLANS[name];
  if (!p) return null;
  return { name: name, sku: p.sku, offer: p.offer, note: p.note };
}

// ---- Шаг 3: Подключение к Google Play Billing -------------------
function connectThen(fn) {
  L(dexLoader);
  var BillingClient = Java.use("com.android.billingclient.api.BillingClient");
  var PUL = Java.use("com.android.billingclient.api.PurchasesUpdatedListener");
  var Lst = Java.registerClass({
    name: "rc.GPT_PPA" + Date.now(),
    implements: [PUL],
    methods: {
      onPurchasesUpdated: function(r, p) {
        log("purchase_cb", { code: r.getResponseCode(), msg: String(r.getDebugMessage() || ""), n: p ? p.size() : 0 });
      }
    }
  });
  var b = BillingClient.newBuilder(ctxRef);
  b.setListener(hold(Lst.$new()));
  hold(Lst);
  try { b.enablePendingPurchases(); } catch (e) {}
  try {
    var PPP = Java.use("com.android.billingclient.api.PendingPurchasesParams");
    b.enablePendingPurchases(PPP.newBuilder().enableOneTimeProducts().build());
  } catch (e2) {}
  clientRef = b.build();

  var SLL = Java.use("com.android.billingclient.api.BillingClientStateListener");
  var SL = Java.registerClass({
    name: "rc.GPT_PPB" + Date.now(),
    implements: [SLL],
    methods: {
      onBillingSetupFinished: function(r) {
        log("setup", { code: r.getResponseCode(), msg: String(r.getDebugMessage() || "") });
        if (r.getResponseCode() === 0) fn();
      },
      onBillingServiceDisconnected: function() { log("disc", {}); }
    }
  });
  hold(SL);
  clientRef.startConnection(hold(SL.$new()));
}

// ---- Шаг 4: Открытие экрана оформления -------------------------
function launchFlow(hit, hitOffer, spec) {
  L(dexLoader);
  var PDP = Java.use("com.android.billingclient.api.BillingFlowParams$ProductDetailsParams");
  var BFP = Java.use("com.android.billingclient.api.BillingFlowParams");
  var l = Java.use("java.util.ArrayList").$new();
  var tok = String(hitOffer.getOfferToken());
  log("use_token", { n: tok.length, sku: spec.sku, offer: spec.offer, target: spec.name });
  l.add(PDP.newBuilder().setProductDetails(hit).setOfferToken(tok).build());
  var params = BFP.newBuilder().setProductDetailsParamsList(l).build();
  L(null);
  var Handler = Java.use("android.os.Handler");
  var Looper  = Java.use("android.os.Looper");
  var tries = [0];
  var R = Java.registerClass({
    name: "rc.GPT_PPR" + Date.now(),
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run: function() {
        try {
          var act = getActivity();
          log("activity", { a: act ? String(act.getClass().getName()) : "null", try: tries[0] });
          if (!act) {
            if (tries[0] < 8) {
              tries[0] += 1;
              Handler.$new(Looper.getMainLooper()).postDelayed(R.$new(), 400);
              return;
            }
            log("no_activity", {});
            return;
          }
          L(dexLoader);
          var Activity = Java.use("android.app.Activity");
          var r2 = clientRef.launchBillingFlow(Java.cast(act, Activity), params);
          log("launched", { code: r2.getResponseCode(), msg: String(r2.getDebugMessage() || "") });
        } catch (e) { log("launch_err", { m: clip(e) }); }
      }
    }
  });
  hold(R);
  Handler.$new(Looper.getMainLooper()).post(hold(R.$new()));
}

// ---- Шаг 5: Запрос деталей оффера у Google Play ----------------
function queryOfferThen(spec) {
  L(dexLoader);
  var Prod   = Java.use("com.android.billingclient.api.QueryProductDetailsParams$Product");
  var Params = Java.use("com.android.billingclient.api.QueryProductDetailsParams");
  var PDL    = Java.use("com.android.billingclient.api.ProductDetailsResponseListener");
  var PL = Java.registerClass({
    name: "rc.GPT_PPC" + Date.now(),
    implements: [PDL],
    methods: {
      onProductDetailsResponse: function(res, list) {
        log("pd", { code: res.getResponseCode(), n: list ? list.size() : 0, msg: String(res.getDebugMessage() || "") });
        if (res.getResponseCode() !== 0 || !list) { log("done", {}); return; }
        L(dexLoader);
        var PD  = Java.use("com.android.billingclient.api.ProductDetails");
        var SOD = Java.use("com.android.billingclient.api.ProductDetails$SubscriptionOfferDetails");
        var hit = null, hitOffer = null;
        for (var i = 0; i < list.size(); i++) {
          var pd  = Java.cast(list.get(i), PD);
          var pid = String(pd.getProductId());
          log("product", { id: pid, title: String(pd.getTitle() || "") });
          var offs = pd.getSubscriptionOfferDetails();
          if (!offs) continue;
          for (var j = 0; j < offs.size(); j++) {
            var o   = Java.cast(offs.get(j), SOD);
            var oid = String(o.getOfferId() || "");
            log("offer", { product: pid, offerId: oid, hasToken: !!o.getOfferToken() });
            if (pid === spec.sku && oid === spec.offer) { hit = pd; hitOffer = o; }
          }
        }
        if (!hit || !hitOffer) {
          // Если нет offerId — ищем базовый план (offer == "")
          if (spec.offer === "") {
            L(dexLoader);
            var PD2  = Java.use("com.android.billingclient.api.ProductDetails");
            var SOD2 = Java.use("com.android.billingclient.api.ProductDetails$SubscriptionOfferDetails");
            for (var ii = 0; ii < list.size(); ii++) {
              var pd2 = Java.cast(list.get(ii), PD2);
              if (String(pd2.getProductId()) !== spec.sku) continue;
              var offs2 = pd2.getSubscriptionOfferDetails();
              if (!offs2 || offs2.size() === 0) continue;
              hit = pd2;
              hitOffer = Java.cast(offs2.get(0), SOD2);
            }
          }
          if (!hit || !hitOffer) {
            log("no_offer", { sku: spec.sku, offer: spec.offer, target: spec.name });
            return;
          }
        }
        launchFlow(hit, hitOffer, spec);
      }
    }
  });
  var arr = Java.use("java.util.ArrayList").$new();
  arr.add(Prod.newBuilder().setProductId(spec.sku).setProductType("subs").build());
  hold(PL);
  clientRef.queryProductDetailsAsync(Params.newBuilder().setProductList(arr).build(), hold(PL.$new()));
  log("query_sent", { sku: spec.sku, offer: spec.offer });
}

// ---- run / boot ------------------------------------------------
function run(target) {
  var spec = planOf(target);
  if (!spec) { log("bad_target", { target: target, keys: keys().join(",") }); return; }
  TARGET = spec.name;
  log("perform", { target: spec.name, sku: spec.sku, offer: spec.offer, note: spec.note });
  if (!clientRef) { log("boot_err", { m: "BillingClient not ready" }); return; }
  queryOfferThen(spec);
}

function boot(attempt) {
  if (booted && clientRef) {
    log("ready", { plans: keys().length, reused: true });
    return;
  }
  var tries = attempt || 0;
  L(null);
  var app = null;
  try {
    app = Java.use("android.app.ActivityThread").currentApplication();
  } catch (e) {}
  if (!app) {
    if (tries >= 30) {
      log("ctx_err", { m: "currentApplication() timeout" });
      return;
    }
    setTimeout(function() { onJava(function() { boot(tries + 1); }); }, 500);
    return;
  }
  bypassPairip();
  if (!loadBilling()) return;
  connectThen(function() {
    booted = true;
    log("ready", { plans: keys().length, reused: false });
  });
}

// ---- RPC-экспорты (для chatgpt_main.py) -----------------------
rpc.exports = {
  plans:  function() { return planList(); },
  status: function() { return { booted: booted, target: TARGET }; },
  buy:    function(name) {
    var t = name || TARGET;
    onJava(function() { run(t); });
    return "buy " + t;
  }
};

// ---- Автозапуск при инъекции ----------------------------------
// Слушаем cfg-сообщение от chatgpt_main.py
recv("cfg", function onCfg(msg) {
  var p = (msg && msg.payload) ? msg.payload : (msg || {});
  TARGET = p.target || TARGET;
  onJava(function() { run(TARGET); });
  recv("cfg", onCfg);
});

var scriptStarted = false;
setImmediate(function() {
  onJava(function() {
    if (scriptStarted) return;
    scriptStarted = true;
    log("script_start", { plans: keys().length });
    boot();
  });
});
