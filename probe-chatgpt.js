// probe-chatgpt.js — скрипт-зонд для ChatGPT Android.
// Цель: только ловить, что ChatGPT сам спрашивает у Play Billing,
// и что Play отвечает. Ничего не покупает, launchBillingFlow здесь нет.
//
// Зачем: offerToken живёт ~15 минут и привязан к аккаунту.
// Скрипт опрашивает все известные ChatGPT SKU и логирует
// productId, offerId, basePlanId, цену, период, hasToken.
// Сам токен в лог не пишется — только флаг наличия.
//
// Порядок запуска:
//   1) Запустить эмулятор с root (Android x86_64, >= API 30).
//   2) Убедиться, что frida-server запущен от root:
//        adb shell su -c "/data/local/tmp/frida-server &"
//   3) Прицепиться:
//        frida -U -f com.openai.chatgpt -l probe-chatgpt.js --no-pause
//      или к запущенному приложению:
//        frida -U -n ChatGPT -l probe-chatgpt.js --no-pause
//   4) Нажать кнопку Upgrade внутри ChatGPT и смотреть строки [gpt-probe].
//   5) Для повторного опроса без перезапуска:
//        rpc.probe()  — в консоли Frida
//
// Пример вывода:
//   [gpt-probe] script_start  candidates=9
//   [gpt-probe] pairip  status=bypassed  pages=12
//   [gpt-probe] setup  code=0
//   [gpt-probe] product  id=chatgpt_plus_monthly  title=ChatGPT Plus (ChatGPT)
//   [gpt-probe] offer  product=chatgpt_plus_monthly  offerId=plus-1-month-free-trial  basePlan=monthly  priceMicros=0  period=P1M  hasToken=true
//   [gpt-probe] done

// Все известные ChatGPT SKU. Play вернёт только живые для данного аккаунта.
var CANDIDATES = [
  "oai.chatgpt.plus",
  "oai.chatgpt.go",
  "oai.chatgpt.prolite",
  "oai.chatgpt.pro",
  "oai.chatgpt.promax",
  "chatgpt_plus_monthly",
  "chatgpt_go_monthly"
];

// Для пассивного перехвата запросов из самого приложения:
var PRODUCT_KEYS = ["productId", "skuId", "product_id", "sku", "product"];

var clientRef = null;
var appLoader = null;
var ctxRef    = null;
var held      = [];
function hold(x) { held.push(x); return x; }
function L(v)  { Java.classFactory.loader = v; }
function clip(x) {
  try { var s = String(x); return s.length > 800 ? s.slice(0, 800) : s; }
  catch (e) { return "?"; }
}

// ─── Логгер ────────────────────────────────────────────────────────────────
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
  console.log("[gpt-probe] " + bits.join("  "));
}

// ─── 1. Обход libpairipcore.so ─────────────────────────────────────────────
// Заполняем все RX-страницы модуля байтом 0xC3 (RET), чтобы каждая
// функция anti-tamper немедленно возвращала управление.
function bypassPairip() {
  var mod = Process.findModuleByName("libpairipcore.so");
  if (!mod) {
    log("pairip", { status: "not_found" });
    return;
  }
  var patched = 0;
  Process.enumerateRanges("r-x").forEach(function (r) {
    if (r.base.compare(mod.base) < 0 ||
        r.base.compare(mod.base.add(mod.size)) >= 0) return;
    try {
      Memory.protect(r.base, r.size, "rwx");
      var buf = new Uint8Array(r.size);
      buf.fill(0xC3);
      Memory.writeByteArray(r.base, buf.buffer);
      patched++;
    } catch (e) {}
  });
  log("pairip", { status: "bypassed", pages: patched });
}

// ─── 2. Поиск BillingClient в загрузчиках приложения ─────────────────────
// ChatGPT включает billing в свой APK — внешний DEX не нужен.
function loadBilling() {
  L(null);
  ctxRef = Java.use("android.app.ActivityThread")
               .currentApplication()
               .getApplicationContext();
  var found = null;
  Java.enumerateClassLoaders({
    onMatch: function (loader) {
      if (found) return;
      try {
        if (loader.loadClass("com.android.billingclient.api.BillingClient"))
          found = loader;
      } catch (e) {}
    },
    onComplete: function () {}
  });
  if (found) {
    appLoader = found;
    L(appLoader);
    log("dex", { path: "app-classloader" });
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
      appLoader = DexClassLoader.$new(DEX_PATHS[i], cache, null, ctxRef.getClassLoader().getParent());
      L(appLoader);
      Java.use("com.android.billingclient.api.BillingClient");
      log("dex", { path: DEX_PATHS[i] });
      return true;
    }
  } catch (e) {
    appLoader = null;
    L(null);
  }

  log("boot_err", { m: "BillingClient not found (push module_521.apk to /data/local/tmp/)" });
  return false;
}

// ─── 3. Пассивный перехват запросов самого приложения ────────────────────
function hookAppQueries() {
  try {
    var JSONObject = Java.use("org.json.JSONObject");
    JSONObject.put.overload("java.lang.String", "java.lang.Object")
      .implementation = function (k, v) {
        try {
          if (PRODUCT_KEYS.indexOf(String(k)) !== -1)
            log("app_query", { product: String(v) });
        } catch (e) {}
        return this.put(k, v);
      };
  } catch (e) { log("hook_json_err", { m: clip(e) }); }

  try {
    var Bundle = Java.use("android.os.Bundle");
    Bundle.putString.overload("java.lang.String", "java.lang.String")
      .implementation = function (k, v) {
        try {
          if (PRODUCT_KEYS.indexOf(String(k)) !== -1)
            log("app_query", { product: String(v) });
        } catch (e) {}
        return this.putString(k, v);
      };
    Bundle.putStringArrayList.overload("java.lang.String", "java.util.ArrayList")
      .implementation = function (k, v) {
        try {
          var key = String(k);
          if (key === "ITEM_ID_LIST" || key === "SKU_OFFER_ID_TOKEN_LIST" || PRODUCT_KEYS.indexOf(key) !== -1) {
            log("app_bundle_list", { key: key, val: clip(v ? v.toString() : "null") });
          }
        } catch (e) {}
        return this.putStringArrayList(k, v);
      };
    Bundle.getStringArrayList.overload("java.lang.String")
      .implementation = function (k) {
        var res = this.getStringArrayList(k);
        try {
          if (String(k) === "DETAILS_LIST" && res) {
            for (var i = 0; i < res.size(); i++) {
              var raw = String(res.get(i));
              try {
                var obj = JSON.parse(raw);
                var pid = obj.productId || "?";
                var offs = obj.subscriptionOfferDetails || [];
                if (offs.length === 0) {
                  log("details_item", { product: pid, offers: 0 });
                } else {
                  for (var j = 0; j < offs.length; j++) {
                    var o = offs[j];
                    log("details_offer", {
                      product: pid,
                      offerId: o.offerId || "",
                      basePlan: o.basePlanId || "",
                      token: o.offerIdToken || ""
                    });
                  }
                }
              } catch (pe) {
                log("details_list", { idx: i, json: raw });
              }
            }
          }
        } catch (e) {}
        return res;
      };
  } catch (e) { log("hook_bundle_err", { m: clip(e) }); }

  // Перехват IInAppBillingService$Stub$Proxy (если не обфусцирован)
  try {
    var Proxy = Java.use("com.android.vending.billing.IInAppBillingService$Stub$Proxy");
    var methods = Proxy.class.getDeclaredMethods();
    for (var i = 0; i < methods.length; i++) {
      (function (mName) {
        if (!Proxy[mName] || !Proxy[mName].overloads) return;
        Proxy[mName].overloads.forEach(function (ov) {
          ov.implementation = function () {
            try {
              var args = [];
              for (var j = 0; j < arguments.length; j++) {
                args.push(clip(arguments[j]));
              }
              log("aidl_" + mName, { args: args.join(" | ") });
            } catch (e) {}
            return ov.apply(this, arguments);
          };
        });
      })(methods[i].getName());
    }
    log("aidl_hook", { status: "ok" });
  } catch (e) {
    log("aidl_hook", { status: "obfuscated_or_missing" });
  }
}

// ─── 4. Вывод найденных офферов ────────────────────────────────────────────
function logOffers(list) {
  L(appLoader);
  var PD  = Java.use("com.android.billingclient.api.ProductDetails");
  var SOD = Java.use("com.android.billingclient.api.ProductDetails$SubscriptionOfferDetails");
  var PP  = Java.use("com.android.billingclient.api.ProductDetails$PricingPhase");
  for (var i = 0; i < list.size(); i++) {
    var pd  = Java.cast(list.get(i), PD);
    var pid = String(pd.getProductId());
    log("product", { id: pid, title: String(pd.getTitle() || "") });
    var offs = pd.getSubscriptionOfferDetails();
    if (!offs) { log("no_offers", { product: pid }); continue; }
    for (var j = 0; j < offs.size(); j++) {
      var o    = Java.cast(offs.get(j), SOD);
      var oid  = String(o.getOfferId()   || "");
      var base = String(o.getBasePlanId()|| "");
      var tok  = String(o.getOfferToken()|| "");
      var price = "", period = "", mode = "";
      try {
        var ph = o.getPricingPhases().getPricingPhaseList();
        if (ph && ph.size() > 0) {
          var first = Java.cast(ph.get(0), PP);
          price  = String(first.getPriceAmountMicros());
          period = String(first.getBillingPeriod());
          mode   = String(first.getRecurrenceMode());
        }
      } catch (e2) {}
      log("offer", {
        product: pid, offerId: oid, basePlan: base,
        priceMicros: price, period: period, recurrenceMode: mode,
        hasToken: !!tok
      });
    }
  }
}

// ─── 5. Опрос кандидатов ────────────────────────────────────────────────────
function queryCandidates() {
  L(appLoader);
  var Prod   = Java.use("com.android.billingclient.api.QueryProductDetailsParams$Product");
  var Params = Java.use("com.android.billingclient.api.QueryProductDetailsParams");
  var PDL    = Java.use("com.android.billingclient.api.ProductDetailsResponseListener");
  var PL = Java.registerClass({
    name: "gp.ProbePL" + Date.now(),
    implements: [PDL],
    methods: {
      onProductDetailsResponse: function (res, list) {
        log("pd", {
          code: res.getResponseCode(),
          n: list ? list.size() : 0,
          msg: String(res.getDebugMessage() || "")
        });
        if (res.getResponseCode() !== 0 || !list) {
          log("done", {});
          return;
        }
        try { logOffers(list); } catch (e) { log("log_err", { m: clip(e) }); }
        log("done", {});
      }
    }
  });
  var arr = Java.use("java.util.ArrayList").$new();
  for (var i = 0; i < CANDIDATES.length; i++) {
    arr.add(
      Prod.newBuilder()
          .setProductId(CANDIDATES[i])
          .setProductType("subs")
          .build()
    );
  }
  hold(PL);
  clientRef.queryProductDetailsAsync(
    Params.newBuilder().setProductList(arr).build(),
    hold(PL.$new())
  );
  log("query_sent", { n: arr.size(), skus: CANDIDATES.join(",") });
}

// ─── 6. Точка входа ─────────────────────────────────────────────────────────
function startBilling() {
  bypassPairip();
  if (!loadBilling()) return;

  var BillingClient = Java.use("com.android.billingclient.api.BillingClient");
  var PUL = Java.use("com.android.billingclient.api.PurchasesUpdatedListener");
  var Lst = Java.registerClass({
    name: "gp.ProbePUL" + Date.now(),
    implements: [PUL],
    methods: {
      onPurchasesUpdated: function (r, p) {
        log("purchase_cb", { code: r.getResponseCode(), n: p ? p.size() : 0 });
      }
    }
  });

  var builder = BillingClient.newBuilder(ctxRef);
  builder.setListener(hold(Lst.$new()));
  hold(Lst);
  try { builder.enablePendingPurchases(); } catch (e) {}
  clientRef = builder.build();

  var SLL = Java.use("com.android.billingclient.api.BillingClientStateListener");
  var SL  = Java.registerClass({
    name: "gp.ProbeSLL" + Date.now(),
    implements: [SLL],
    methods: {
      onBillingSetupFinished: function (r) {
        log("setup", { code: r.getResponseCode(), msg: String(r.getDebugMessage() || "") });
        if (r.getResponseCode() === 0) queryCandidates();
      },
      onBillingServiceDisconnected: function () { log("disc", {}); }
    }
  });
  hold(SL);
  clientRef.startConnection(hold(SL.$new()));
}

// ─── RPC-экспорт ────────────────────────────────────────────────────────────
rpc.exports = {
  probe: function () {
    Java.perform(function () { queryCandidates(); });
    return "probe sent";
  },
  status: function () {
    return { booted: !!clientRef, candidates: CANDIDATES.length };
  },
  addCandidate: function (sku) {
    if (CANDIDATES.indexOf(sku) === -1) CANDIDATES.push(sku);
    return CANDIDATES;
  }
};

function waitForAppAndBoot(attempt) {
  var tries = attempt || 0;
  Java.perform(function () {
    L(null);
    var app = null;
    try {
      app = Java.use("android.app.ActivityThread").currentApplication();
    } catch (e) {}
    if (app) {
      startBilling();
      return;
    }
    if (tries >= 30) {
      log("boot_err", { m: "currentApplication() timeout" });
      return;
    }
    setTimeout(function () { waitForAppAndBoot(tries + 1); }, 500);
  });
}

// ─── Автозапуск ─────────────────────────────────────────────────────────────
var scriptStarted = false;
setImmediate(function () {
  Java.perform(function () {
    if (scriptStarted) return;
    scriptStarted = true;
    log("script_start", { candidates: CANDIDATES.length });
    hookAppQueries();
    waitForAppAndBoot(0);
  });
});
