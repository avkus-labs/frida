# ChatGPT — Frida Scripts

Скрипты для зондирования и активации подписок ChatGPT Android через Google Play Billing. Аналог основных скриптов репозитория, но для `com.openai.chatgpt`.

> [!WARNING]
> Скрипты предназначены только для исследования безопасности (security research) на **собственном** устройстве или эмуляторе. Любое коммерческое использование нарушает ToS OpenAI и Google Play. offerToken привязан к аккаунту и истекает примерно через 15 минут.

---

## Файлы

| Файл | Описание |
|---|---|
| `chatgpt.js` | Основной Frida-хук: bypass libpairipcore + queryProductDetailsAsync + launchBillingFlow |
| `probe-chatgpt.js` | Зонд: только слушает, ничего не покупает. Показывает живые offerId/offerToken |
| `chatgpt_main.py` | Python-лаунчер с интерактивным меню (аналог `main.py`) |

---

## Требования

- **Эмулятор**: Android x86\_64, API 30+, с root (например, AVD + Magisk или LDPlayer)
- **ChatGPT APK**: установлен (`adb install com.openai.chatgpt_*.apk`)
- **Google аккаунт**: вошедший в Play Store на эмуляторе
- **Eligibility**: аккаунт ещё не использовал данный триал
- **ПК**: Python 3.9+, пакет `frida-tools`

```bash
pip install frida-tools
```

---

## Быстрый старт

### 1. Подготовка устройства (ADB + root + frida-server)

Если на эмуляторе нет `su` (например, BlissOS / userdebug-сборка), переключите `adbd` в root:

```powershell
adb -s 127.0.0.1:15555 root
adb -s 127.0.0.1:15555 push module_521.apk /data/local/tmp/module_521.apk
```

Также можно запустить `python chatgpt_main.py` — он автоматически проверит ADB, root, скопирует и запустит `frida-server` нужной версии.

> [!NOTE]
> На **Frida 17.x** запуск скрипта из Python (`chatgpt_main.py`) может падать с `ReferenceError: 'Java' is not defined`, так как в Frida 17 объект `Java` убран из встроенного runtime `create_script()`. После запуска `frida-server` используйте прямой запуск через **Frida CLI** (`frida -U ...`), который подгружает `frida-java-bridge` автоматически.

### 2. Прямой запуск через Frida CLI (основной способ)

```powershell
# Перезапустить приложение и запустить под Frida
adb -s 127.0.0.1:15555 shell am force-stop com.openai.chatgpt
frida -U -f com.openai.chatgpt -l chatgpt.js

# Или прицепиться к уже открытому ChatGPT
frida -U -N com.openai.chatgpt -l chatgpt.js

# После появления [gpt] ready в консоли Frida:
rpc.exports.buy("plus_1m")
```

*(Флаг `--no-pause` в Frida 17 удалён — указывать его не нужно.)*

Если `frida -U -f ...` падает по таймауту на эмуляторе, отключите USAP и запустите повторно:

```powershell
adb -s 127.0.0.1:15555 shell setprop persist.device_config.runtime_native.usap_pool_enabled false
```

**Последний шаг — подтверждение оплаты в окне Google Play — за пользователем.**

---

## Тарифы

| ID | SKU | offerId | Описание |
|---|---|---|---|
| `plus_base` | oai.chatgpt.plus | *(base plan)* | Plus \$19.99/мес без триала |
| `plus_1m` | oai.chatgpt.plus | plus-1-month-free-trial | **Plus 1 месяц бесплатно** |
| `plus_10usd` | oai.chatgpt.plus | 1-month-10-dollars | Plus первый месяц \$10 |
| `plus_6m` | oai.chatgpt.plus | 2wqkodfx51z2x | Plus 6 месяцев бесплатно *(кандидат)* |
| `plus_12m` | oai.chatgpt.plus | 2ispxs5mtgz35 | Plus 12 месяцев бесплатно *(кандидат)* |
| `plus_3day` | oai.chatgpt.plus | 3-day-free-trial | Plus 3 дня бесплатно *(кандидат)* |
| `go_base` | oai.chatgpt.go | *(base plan)* | Go \$8/мес без триала |
| `go_1m` | oai.chatgpt.go | 1-month-free-trial | Go 1 месяц бесплатно *(кандидат)* |
| `go_3m` | oai.chatgpt.go | 16ei8n9du5wh6 | Go 3 месяца бесплатно *(кандидат)* |
| `go_12m` | oai.chatgpt.go | 1r5t7n9qz0y1u | Go 12 месяцев бесплатно *(кандидат)* |
| `prolite_base` | oai.chatgpt.prolite | *(base plan)* | Pro Lite \$100/мес |
| `pro_base` | oai.chatgpt.pro | *(base plan)* | Pro \$200/мес |
| `promax_base` | oai.chatgpt.promax | *(base plan)* | Pro Max \$500/мес |

> [!IMPORTANT]
> offerId — статичный идентификатор слота. **offerToken** динамический: скрипт получает его в реальном времени через `queryProductDetailsAsync`. Если Play не вернул токен для данного offerId — значит аккаунт не eligible для этого оффера.

---

## Зонд и перехват офферов (`probe-chatgpt.js`)

Только слушает и опрашивает `BillingClient` — ничего не покупает. Используется для:
- проверки, какие SKU и офферы доступны для текущего аккаунта и региона;
- пассивного перехвата `ITEM_ID_LIST`, `DETAILS_LIST` и `SKU_OFFER_ID_TOKEN_LIST` в `Bundle` (ловит реальные запросы и ответы самого ChatGPT);
- диагностики перед покупкой.

```powershell
# Важно: для перехвата DETAILS_LIST при старте лучше запускать через -f
adb -s 127.0.0.1:15555 shell am force-stop com.openai.chatgpt
frida -U -f com.openai.chatgpt -l probe-chatgpt.js

# Либо прицепиться к уже открытому (поймает нажатие Upgrade):
frida -U -N com.openai.chatgpt -l probe-chatgpt.js

# Принудительный повторный опрос кандидатов в консоли Frida:
rpc.exports.probe()

# Добавить кандидата на лету:
rpc.exports.addCandidate("oai.chatgpt.team")
```

Пример вывода:
```
[gpt-probe] script_start  candidates=7
[gpt-probe] pairip  status=not_found
[gpt-probe] dex  path=/data/local/tmp/module_521.apk
[gpt-probe] setup  code=0
[gpt-probe] details_offer  product=oai.chatgpt.plus  offerId=plus-1-month-free-trial  basePlan=oai-chatgpt-plus-1m-1999  token=...
[gpt-probe] offer  product=oai.chatgpt.plus  offerId=plus-1-month-free-trial  basePlan=oai-chatgpt-plus-1m-1999  priceMicros=0  period=P1M  hasToken=true
[gpt-probe] offer  product=oai.chatgpt.go  basePlan=oai-chatgpt-go-1m-1000  priceMicros=8000000  period=P1M  hasToken=true
[gpt-probe] done
```

`hasToken=false` означает, что аккаунт не eligible (триал уже использован или оффер недоступен).

---

## Как это работает

```
1. bypassPairip()
   └─ Находит libpairipcore.so (Appdome anti-tamper SDK, если загружен)
   └─ Заполняет все RX-секции байтом 0xC3 (RET)

2. loadBilling()
   └─ Ищет BillingClient в загрузчиках приложения
   └─ Если классы обфусцированы R8/ProGuard — загружает /data/local/tmp/module_521.apk
      через DexClassLoader с родителем getClassLoader().getParent()

3. queryProductDetailsAsync(sku)
   └─ Запрашивает у Google Play актуальный offerToken для заданного offerId
   └─ offerToken действителен ~15 мин, привязан к аккаунту и стране

4. launchBillingFlow(offerToken)
   └─ Открывает нативный экран оформления Google Play
   └─ Пользователь подтверждает (или отменяет) вручную
```

---

## Troubleshooting

| Симптом | Причина | Решение |
|---|---|---|
| `pairip: not_found` | Нет libpairipcore.so | Нормально для некоторых версий APK — продолжаем |
| `BillingClient not found` | Старая версия APK | Обновите ChatGPT до актуальной версии |
| `setup code=3` | Play Services недоступен | Установите Google Play Services на эмулятор |
| `hasToken=false` | Аккаунт не eligible | Аккаунт уже использовал триал, нужен другой аккаунт |
| `pd code=5` (DEVELOPER_ERROR) | Неверный SKU | SKU мог смениться, запустите probe для поиска новых |
| `pd code=7` (ITEM_ALREADY_OWNED) | Подписка уже активна | Используйте `plus_base` без оффера |
| `launchBillingFlow` не открывается | Activity не найдена | Дождитесь полной загрузки ChatGPT перед запуском скрипта |
| `frida-server` не запускается | Root недоступен | Нужен эмулятор с Magisk или `adb root` |

---

## Переменные среды

```bash
ANDROID_SERIAL=emulator-5554   # выбрать конкретное устройство
```

---

## RPC-интерфейс chatgpt.js

```javascript
// Список доступных планов
rpc.exports.plans()   // → [{id, sku, offer, note}, ...]

// Статус скрипта
rpc.exports.status()  // → {booted, target, dexLoader}

// Запуск покупки
rpc.exports.buy("plus_1m")
```
