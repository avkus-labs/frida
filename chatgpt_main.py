# -*- coding: utf-8 -*-
"""
Запуск Frida-скрипта для ChatGPT Android.

  python chatgpt_main.py

Подключается к эмулятору через ADB, проверяет frida-server,
обходит libpairipcore.so, зондирует Google Play Billing и открывает
экран оформления подписки ChatGPT. Подтверждение оплаты — за пользователем.

Использование:
  python chatgpt_main.py                        # интерактивное меню
  python chatgpt_main.py --plan plus_1m         # запустить конкретный тариф
  python chatgpt_main.py --plan plus_1m --serial emulator-5554
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import lzma
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
JS_PATH = HERE / "chatgpt.js"

PKG = "com.openai.chatgpt"
ACT = PKG + "/com.openai.chatgpt.MainActivity"
FRIDA_REMOTE = "/data/local/tmp/frida-server"

# SHA-256 известных бинарей frida-server (android-x86_64)
KNOWN_FRIDA_XZ_SHA256 = {
    ("17.9.1",  "android-x86_64"): "f5f1205ffb3cb145de9264a8c6aa7aa8724a2e33df319d476f2ef67cac453c5f",
    ("17.27.4", "android-x86_64"): "e30e8d8dcefa6d8b78b5b6a613b42c102d5dfa0e0e47ac7ce27590dc8f05a4db",
}
KNOWN_FRIDA_BIN_SHA256 = {
    ("17.9.1",  "android-x86_64"): "fd677533f1215654308e06db3c34905ed6a456a39343696b2f38ead09415884d",
    ("17.27.4", "android-x86_64"): "69846bb6e0a554bc776f9e71a57bc03a9af983f8eeec232d5875989e5199a977",
}
ABI_ASSET = {
    "arm64-v8a":   "android-arm64",
    "armeabi-v7a": "android-arm",
    "x86_64":      "android-x86_64",
    "x86":         "android-x86",
}

# Группы тарифов (соответствуют var PLANS в chatgpt.js)
GROUPS = [
    ("Plus", [
        "plus_1m", "plus_10usd", "plus_base",
        "plus_6m", "plus_12m", "plus_3day",
    ]),
    ("Go", [
        "go_base", "go_1m", "go_3m", "go_12m",
    ]),
    ("Pro", [
        "prolite_base", "pro_base", "promax_base",
    ]),
]

SHA256_RE = re.compile(r"\b([0-9a-fA-F]{64})\b")
SAFE_REMOTE_PATH_RE = re.compile(r"^/[A-Za-z0-9._/-]+$")

EMU_PORTS = (
    7555, 7556, 16384, 16416, 16448, 16480, 16385,
    5555, 5554, 5556, 5560, 62001, 21503,
)


# ─── stdio ──────────────────────────────────────────────────────────────────

def _fix_stdio():
    if sys.platform != "win32":
        return
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def info(msg):  print(f"[*] {msg}", flush=True)
def ok(msg):    print(f"[+] {msg}", flush=True)
def warn(msg):  print(f"[!] {msg}", flush=True)
def fail(msg):  print(f"[x] {msg}", flush=True)


# ─── ADB ────────────────────────────────────────────────────────────────────

def find_adb_exe():
    found = shutil.which("adb")
    if found:
        return found
    extras = []
    for key in ("ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_SDK"):
        root = os.environ.get(key)
        if root:
            extras.append(str(Path(root) / "platform-tools" / ("adb.exe" if os.name == "nt" else "adb")))
    extras += [
        os.path.expandvars(r"%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"),
        r"C:\platform-tools\adb.exe",
        r"C:\Android\sdk\platform-tools\adb.exe",
    ]
    extras += glob.glob(r"C:\Program Files\MuMu*\**\adb.exe", recursive=True)
    extras += glob.glob(r"D:\Program Files\MuMu*\**\adb.exe", recursive=True)
    for p in extras:
        if p and os.path.isfile(p):
            return p
    return "adb"


class Adb:
    def __init__(self, serial="", explicit=False):
        self._exe = None
        env_serial = os.environ.get("ANDROID_SERIAL") or ""
        self.serial = serial or env_serial
        self.explicit = bool(explicit or self.serial)

    @property
    def exe(self):
        if not self._exe:
            self._exe = find_adb_exe()
        return self._exe

    def _cmd(self, args, serial=None, timeout=None):
        cmd = [self.exe]
        s = self.serial if serial is None else serial
        if s:
            cmd += ["-s", s]
        return subprocess.run(
            cmd + args,
            stdin=subprocess.DEVNULL,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout,
        )

    def run(self, args, serial=None, timeout=None):
        return self._cmd(args, serial=serial, timeout=timeout)

    def shell(self, *parts):
        r = self._cmd(["shell", *parts])
        return ((r.stdout or "") + (r.stderr or "")).strip()

    def devices(self):
        rows = []
        out = self._cmd(["devices"], serial="").stdout or ""
        for ln in out.splitlines()[1:]:
            bits = ln.split()
            if len(bits) >= 2 and bits[-1] == "device":
                rows.append(bits[0])
        return rows

    def _connect_emulators(self):
        for port in EMU_PORTS:
            r = self._cmd(["connect", f"127.0.0.1:{port}"], serial="")
            text = ((r.stdout or "") + (r.stderr or "")).strip()
            if "connected" in text.lower() or "already" in text.lower():
                ok(f"adb connect 127.0.0.1:{port}")

    def discover(self):
        info(f"adb: {self.exe}")
        rows = self.devices()
        if not rows:
            self._cmd(["kill-server"], serial="")
            time.sleep(0.8)
            self._cmd(["start-server"], serial="")
            time.sleep(1.0)
            rows = self.devices()
        if not rows:
            self._connect_emulators()
            time.sleep(0.6)
            rows = self.devices()
        if not rows:
            fail("ADB не видит устройств. Запустите эмулятор или подключите телефон с root.")
            sys.exit(1)
        return rows

    def pick(self):
        if self.serial:
            info(f"adb: {self.exe}")
            rows = self.devices()
            if self.serial not in rows and ":" in self.serial:
                self._cmd(["connect", self.serial], serial="")
                rows = self.devices()
            if self.serial not in rows:
                fail(f"Устройство {self.serial} недоступно в `adb devices`.")
                sys.exit(1)
            os.environ["ANDROID_SERIAL"] = self.serial
            ok(f"Устройство: {self.serial}")
            return self.serial
        rows = self.discover()
        self.serial = rows[0]
        os.environ["ANDROID_SERIAL"] = self.serial
        ok(f"Устройство: {self.serial}")
        return self.serial


adb = Adb()


# ─── Утилиты ────────────────────────────────────────────────────────────────

def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest().lower()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 256)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()


def is_elf_binary(path):
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x7fELF"
    except OSError:
        return False


def remote_sha256(remote_path):
    if not SAFE_REMOTE_PATH_RE.match(remote_path):
        raise ValueError(f"Небезопасный удалённый путь: {remote_path!r}")
    out = adb.shell("ls", remote_path)
    if "No such" in out:
        return ""
    for args in (["sha256sum", "-b", remote_path], ["toybox", "sha256sum", "-b", remote_path]):
        try:
            r = adb.run(["shell", *args], timeout=15)
            out = ((r.stdout or "") + (r.stderr or "")).strip()
        except subprocess.TimeoutExpired:
            continue
        m = SHA256_RE.search(out)
        if m:
            return m.group(1).lower()
    return ""


def shell_is_root():
    return "uid=0" in adb.shell("id")


def has_root():
    if shell_is_root():
        return True
    if "uid=0" in adb.shell("su", "-c", "id"):
        return True
    return "uid=0" in adb.shell("su", "0", "id")


def su_sh(cmd):
    qcmd = shlex.quote(cmd)
    if shell_is_root():
        r = adb.run(["shell", f"sh -c {qcmd}"], timeout=20)
        return ((r.stdout or "") + (r.stderr or "")).strip()
    r = adb.run(["shell", f"su -c {qcmd}"], timeout=20)
    text = ((r.stdout or "") + (r.stderr or "")).strip()
    if r.returncode != 0 or "inaccessible" in text or "not found" in text.lower():
        r = adb.run(["shell", f"su 0 sh -c {qcmd}"], timeout=20)
        text = ((r.stdout or "") + (r.stderr or "")).strip()
    return text


def google_accounts():
    out = adb.shell("dumpsys", "account")
    names = re.findall(r"Account \{name=([^,}]+),\s*type=com\.google", out or "")
    if names:
        return [n.strip() for n in names]
    names = re.findall(r"type=com\.google[^\n]*name=([^\s,\}]+)", out or "")
    return [n.strip() for n in names]


# ─── Проверки окружения ────────────────────────────────────────────────────

def host_frida_version():
    try:
        import frida
        return getattr(frida, "__version__", "") or ""
    except Exception:
        pass
    exe = shutil.which("frida")
    if not exe:
        return ""
    try:
        r = subprocess.run([exe, "--version"], capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        return ((r.stdout or r.stderr or "").strip().split() or [""])[0]
    except OSError:
        return ""


def ensure_host_frida():
    ver = host_frida_version()
    if ver:
        ok(f"Frida на компьютере: {ver}")
        return ver
    warn("Frida не найдена. Установка frida-tools…")
    r = subprocess.run(
        [sys.executable, "-m", "pip", "install", "-U", "frida-tools"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if r.returncode != 0:
        fail((r.stderr or r.stdout or "Ошибка pip").strip()[:400])
        sys.exit(1)
    ver = host_frida_version()
    if not ver:
        fail("frida-tools установлен, но команда frida недоступна. Проверьте PATH.")
        sys.exit(1)
    ok(f"Frida на компьютере: {ver}")
    return ver


def device_abi():
    abi = adb.shell("getprop", "ro.product.cpu.abi") or ""
    return abi.splitlines()[0].strip() if abi else ""


def fetch_github_asset_sha256(ver, abi_tag):
    pinned = KNOWN_FRIDA_XZ_SHA256.get((ver, abi_tag))
    if pinned:
        return pinned
    url = f"https://api.github.com/repos/frida/frida/releases/tags/{ver}"
    req = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "User-Agent": "frida-verifier",
    })
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            release = json.loads(resp.read().decode("utf-8", "replace"))
        asset_name = f"frida-server-{ver}-{abi_tag}.xz"
        for asset in release.get("assets") or []:
            if asset.get("name") != asset_name:
                continue
            digest = str(asset.get("digest") or "")
            if digest.lower().startswith("sha256:"):
                cand = digest.split(":", 1)[1].strip().lower()
                if len(cand) == 64:
                    return cand
    except Exception as e:
        warn(f"Не удалось получить SHA-256 из GitHub API: {e}")
    return ""


def ensure_frida_server(frida_ver):
    """Гарантирует, что frida-server нужной версии запущен на устройстве от root."""
    abi = device_abi()
    abi_tag = ABI_ASSET.get(abi, "android-x86_64")
    info(f"ABI устройства: {abi}  →  {abi_tag}")

    remote_ver = adb.shell("cat", "/data/local/tmp/frida-server.ver").strip()
    dev_hash = remote_sha256(FRIDA_REMOTE)
    pinned_bin = KNOWN_FRIDA_BIN_SHA256.get((frida_ver, abi_tag), "")

    if remote_ver == frida_ver and dev_hash and (not pinned_bin or dev_hash == pinned_bin):
        ok(f"frida-server {frida_ver} уже на устройстве")
    else:
        asset_name = f"frida-server-{frida_ver}-{abi_tag}.xz"
        url = (
            f"https://github.com/frida/frida/releases/download/{frida_ver}/{asset_name}"
        )
        expected_xz_sha = fetch_github_asset_sha256(frida_ver, abi_tag)
        info(f"Загрузка {asset_name}…")
        xz_tmp = Path(tempfile.gettempdir()) / asset_name
        try:
            urllib.request.urlretrieve(url, xz_tmp)
        except Exception as e:
            fail(f"Не удалось скачать frida-server: {e}")
            sys.exit(1)
        if expected_xz_sha:
            actual = sha256_file(xz_tmp)
            if actual != expected_xz_sha:
                fail(f"SHA-256 mismatch для {asset_name}: {actual}")
                sys.exit(1)
            ok("SHA-256 архива проверен")
        raw = lzma.open(xz_tmp).read()
        bin_tmp = xz_tmp.with_suffix("")
        bin_tmp.write_bytes(raw)
        xz_tmp.unlink(missing_ok=True)
        if pinned_bin:
            actual_bin = sha256_file(bin_tmp)
            if actual_bin != pinned_bin:
                fail(f"SHA-256 mismatch для распакованного frida-server: {actual_bin}")
                bin_tmp.unlink(missing_ok=True)
                sys.exit(1)
            ok("SHA-256 бинаря проверен")
        r = adb.run(["push", str(bin_tmp), FRIDA_REMOTE])
        bin_tmp.unlink(missing_ok=True)
        if r.returncode != 0:
            fail("adb push frida-server не удался")
            sys.exit(1)
        adb.shell("chmod", "755", FRIDA_REMOTE)
        # Запомнить версию
        su_sh(f"echo {frida_ver} > /data/local/tmp/frida-server.ver")
        ok(f"frida-server {frida_ver} скопирован на устройство")

    # Запустить от root (если ещё не запущен)
    running = adb.shell("ps", "-A")
    if "frida-server" not in running:
        info("Запуск frida-server…")
        su_sh(f"{FRIDA_REMOTE} -D &")
        time.sleep(1.5)
    ok("frida-server запущен")


def ensure_root():
    if not has_root():
        fail("Root недоступен. Нужен рутированный эмулятор (например, Android x86_64 AVD с Magisk).")
        sys.exit(1)
    ok("Root доступен")


def ensure_google_account():
    accounts = google_accounts()
    if not accounts:
        fail("На устройстве нет аккаунта Google. Войдите в Play Store.")
        sys.exit(1)
    ok(f"Аккаунт Google: {accounts[0]}")


def ensure_chatgpt():
    out = adb.shell("pm", "path", PKG)
    if "package:" not in out:
        fail(f"ChatGPT ({PKG}) не установлен. Скачайте APK и установите через `adb install`.")
        sys.exit(1)
    ok(f"ChatGPT установлен: {out.strip()}")


# ─── Парсинг тарифов из chatgpt.js ────────────────────────────────────────

def parse_plans(js_text):
    block = re.search(r"var PLANS\s*=\s*\{([\s\S]*?)\n\};", js_text)
    if not block:
        return {}
    plans = {}
    for m in re.finditer(
        r"(\w+)\s*:\s*\{\s*sku:\s*\"([^\"]+)\"\s*,\s*offer:\s*\"([^\"]*)\"\s*,\s*note:\s*\"([^\"]*)\"",
        block.group(1),
    ):
        plans[m.group(1)] = {"sku": m.group(2), "offer": m.group(3), "note": m.group(4)}
    return plans


def grouped_plans(plans):
    used = set()
    groups = []
    for title, ids in GROUPS:
        items = [(pid, plans[pid]) for pid in ids if pid in plans]
        if items:
            groups.append((title, items))
            used.update(pid for pid, _ in items)
    extra = [(pid, plans[pid]) for pid in plans if pid not in used]
    if extra:
        groups.append(("Другие", extra))
    return groups


def flatten_menu(groups):
    rows = []
    for title, items in groups:
        for pid, spec in items:
            rows.append((title, pid, spec))
    return rows


def print_menu(plans):
    groups = grouped_plans(plans)
    rows = flatten_menu(groups)
    print()
    print("=" * 64)
    print("  Тарифы ChatGPT")
    print("=" * 64)
    n = 1
    index = {}
    for title, items in groups:
        print(f"\n  [{title}]")
        for pid, spec in items:
            print(f"  {n:3d}. {pid:<20} {spec['note']}")
            index[str(n)] = pid
            index[pid] = pid
            n += 1
    print()
    print("  Введите номер или название тарифа")
    print("  e  Проверить и подготовить окружение")
    print("  g  Перезапустить ChatGPT и загрузить скрипт повторно")
    print("  l  Показать тарифы ещё раз")
    print("  q  Выход")
    print()
    return index, rows


# ─── Frida-сессия ───────────────────────────────────────────────────────────

class Session:
    def __init__(self, plans):
        self.plans = plans
        self.session = None
        self.script = None
        self._lock = threading.Lock()
        self._status = {}

    def _on_message(self, message, data):
        if message.get("type") == "send":
            payload = message.get("payload") or {}
            ev = payload.get("ev", "")
            bits = [ev]
            for k, v in payload.items():
                if k == "ev":
                    continue
                if v is None or v == "":
                    continue
                bits.append(f"{k}={v}")
            print(f"  [gpt] {'  '.join(bits)}", flush=True)
            with self._lock:
                self._status = payload
        elif message.get("type") == "error":
            stack = message.get("stack") or ""
            print(f"  [gpt-err] {message.get('description', '')}  {stack[:200]}", flush=True)

    def attach(self):
        try:
            import frida
        except ImportError:
            fail("Пакет frida не установлен. Выполните: pip install frida-tools")
            sys.exit(1)

        js_text = JS_PATH.read_text(encoding="utf-8")
        try:
            dev = frida.get_usb_device(timeout=5)
        except Exception as e:
            fail(f"Нет USB-устройства Frida: {e}")
            sys.exit(1)

        # Запустить/возобновить ChatGPT
        try:
            pid = dev.spawn([PKG])
            self.session = dev.attach(pid)
            dev.resume(pid)
            info(f"ChatGPT запущен (pid={pid})")
        except Exception:
            try:
                self.session = dev.attach(PKG)
                info("Прицепились к запущенному ChatGPT")
            except Exception as e2:
                fail(f"Не удалось прицепиться к ChatGPT: {e2}")
                sys.exit(1)

        self.script = self.session.create_script(js_text)
        self.script.on("message", self._on_message)
        self.script.load()
        ok("Скрипт chatgpt.js загружен")
        time.sleep(1.0)

    def buy(self, plan_id):
        if plan_id not in self.plans:
            fail(f"Неизвестный тариф: {plan_id}")
            return
        spec = self.plans[plan_id]
        info(f"Покупка: {plan_id}  sku={spec['sku']}  offer={spec['offer'] or '(base)'}  {spec['note']}")
        try:
            result = self.script.exports_sync.buy(plan_id)
            info(f"Ответ скрипта: {result}")
        except Exception as e:
            fail(f"rpc.buy({plan_id}) ошибка: {e}")

    def status(self):
        try:
            s = self.script.exports_sync.status()
            info(f"Статус: {s}")
        except Exception as e:
            fail(f"rpc.status() ошибка: {e}")

    def detach(self):
        try:
            if self.session:
                self.session.detach()
        except Exception:
            pass


# ─── Главный цикл ───────────────────────────────────────────────────────────

def run_env_check(frida_ver):
    info("Проверка окружения…")
    adb.pick()
    ensure_root()
    ensure_google_account()
    ensure_chatgpt()
    ensure_frida_server(frida_ver)
    ok("Окружение готово")


def main():
    _fix_stdio()

    ap = argparse.ArgumentParser(description="ChatGPT Frida launcher")
    ap.add_argument("--plan", help="ID тарифа (например, plus_1m)")
    ap.add_argument("--serial", help="ADB serial устройства")
    ap.add_argument("--frida-ver", default="17.27.4", help="Версия frida-server (по умолчанию: 17.27.4)")
    args = ap.parse_args()

    if args.serial:
        adb.serial = args.serial
        adb.explicit = True

    frida_ver = args.frida_ver

    if not JS_PATH.exists():
        fail(f"chatgpt.js не найден: {JS_PATH}")
        sys.exit(1)

    js_text = JS_PATH.read_text(encoding="utf-8")
    plans = parse_plans(js_text)
    if not plans:
        fail("Не удалось разобрать PLANS из chatgpt.js")
        sys.exit(1)
    ok(f"Загружено тарифов: {len(plans)}")

    # Режим --plan: без интерактивного меню
    if args.plan:
        if args.plan not in plans:
            fail(f"Неизвестный тариф: {args.plan}. Доступны: {', '.join(plans)}")
            sys.exit(1)
        adb.pick()
        ensure_host_frida()
        ensure_root()
        ensure_google_account()
        ensure_chatgpt()
        ensure_frida_server(frida_ver)
        sess = Session(plans)
        sess.attach()
        sess.buy(args.plan)
        input("\nНажмите Enter для выхода…")
        sess.detach()
        return

    # Интерактивное меню
    adb.pick()
    ensure_host_frida()

    sess = None

    def get_session():
        nonlocal sess
        if sess is None:
            ensure_root()
            ensure_google_account()
            ensure_chatgpt()
            ensure_frida_server(frida_ver)
            sess = Session(plans)
            sess.attach()
        return sess

    while True:
        index, rows = print_menu(plans)
        try:
            choice = input("→ ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break

        if not choice:
            continue
        if choice.lower() == "q":
            break
        if choice.lower() == "l":
            continue
        if choice.lower() == "e":
            run_env_check(frida_ver)
            continue
        if choice.lower() == "g":
            if sess:
                sess.detach()
                sess = None
            adb.shell("am", "force-stop", PKG)
            time.sleep(0.5)
            get_session()
            continue

        plan_id = index.get(choice)
        if not plan_id:
            warn(f"Неизвестный ввод: {choice!r}")
            continue

        get_session().buy(plan_id)

    if sess:
        sess.detach()
    ok("Выход")


if __name__ == "__main__":
    main()
