"""雷虎練唱台 Mac 測試版的啟動程式。

Windows 版的視窗是 WebView2；Mac 內建的網頁元件（WKWebView）不能選聲音輸出裝置，所以 Mac 版的畫面
用 Chrome（或 Edge、Brave）的「應用程式視窗」開，沒有的話用預設瀏覽器。
麥克風權限由那個瀏覽器自己詢問。關掉視窗後，伺服器（app.py --exit-when-closed）會自己結束。
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROFILE = ROOT / ".appwin"
BROWSERS = ("Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium")


def find_browser() -> Path | None:
    for name in BROWSERS:
        for base in (Path("/Applications"), Path.home() / "Applications"):
            if (base / f"{name}.app").is_dir():
                return base / f"{name}.app"
    return None


def open_window(url: str) -> bool:
    """開一個練唱台視窗。回傳 True＝獨立視窗；False＝只能用預設瀏覽器開。"""
    app = find_browser()
    if app:
        PROFILE.mkdir(exist_ok=True)
        # 經過 open 啟動：麥克風權限算在瀏覽器頭上，不會變成向練唱台的啟動程式要
        r = subprocess.run(["open", "-na", str(app), "--args", f"--app={url}", f"--user-data-dir={PROFILE}",
                            "--window-size=1380,920", "--no-first-run", "--no-default-browser-check",
                            "--disable-extensions", "--disable-sync",
                            "--autoplay-policy=no-user-gesture-required"], capture_output=True)
        if r.returncode == 0:
            return True
    subprocess.run(["open", url], capture_output=True)
    return False


def close_browser() -> None:
    """Mac 的瀏覽器關掉視窗後程式還會留在 Dock；練唱台專用的那一個跟著結束（用設定資料夾分辨，不動使用者平常的瀏覽器）。"""
    subprocess.run(["pkill", "-TERM", "-f", f"--user-data-dir={PROFILE}"], capture_output=True)


def dialog(text: str, buttons: tuple[str, ...] = ("好",)) -> str:
    q = lambda s: '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'
    script = (f"display dialog {q(text)} with title {q('雷虎練唱台')} buttons "
              f"{{{', '.join(map(q, buttons))}}} default button {len(buttons)}")
    r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True)
    return r.stdout.strip().rsplit("button returned:", 1)[-1]


def ready(port: int) -> bool:
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ping", timeout=2).read()
        return True
    except Exception:
        return False


def port_busy(port: int) -> bool:
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)   # 剛關掉的連線還在 TIME_WAIT 不算有人用
    try:
        s.bind(("127.0.0.1", port))
        return False
    except OSError:
        return True
    finally:
        s.close()


def pick_port(preferred: int) -> int:
    if not port_busy(preferred):
        return preferred
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def running_instance(port: int) -> bool:
    try:
        d = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=3).read())
        return os.path.realpath(d.get("root", "")) == os.path.realpath(ROOT)
    except Exception:
        return False


def main() -> int:
    os.chdir(ROOT)
    (ROOT / "logs").mkdir(exist_ok=True)
    log = open(ROOT / "logs" / "desktop.log", "a", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr = log
    t0 = time.time()
    preferred = int(os.environ.get("LIANTAI_PORT", "8765"))
    found = next((p for p in range(preferred, preferred + 10) if port_busy(p) and running_instance(p)), None)
    if found:
        if dialog("雷虎練唱台已經開啟，視窗在 Dock 裡的瀏覽器圖示。", ("再開一個視窗", "好")) == "再開一個視窗":
            open_window(f"http://127.0.0.1:{found}/")
        return 0
    port = pick_port(preferred)
    lp = ROOT / "logs" / "app.log"
    if lp.exists() and lp.stat().st_size > 10 * 1024 * 1024:
        os.replace(lp, lp.with_name("app.log.old"))
    env = dict(os.environ, LIANTAI_PORT=str(port), PYTHONIOENCODING="utf-8", PYTHONUTF8="1", PYTHONUNBUFFERED="1",
               LANG="zh_TW.UTF-8", PYTORCH_ENABLE_MPS_FALLBACK="1")
    with open(lp, "a", encoding="utf-8") as out:
        proc = subprocess.Popen([sys.executable, str(ROOT / "app.py"), "--no-browser", "--exit-when-closed",
                                 "--parent-pid", str(os.getpid())], cwd=str(ROOT), env=env, stdout=out, stderr=out)
    now = lambda: time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"{now()} 練唱台 Mac 版：伺服器 pid {proc.pid}，http://127.0.0.1:{port}")
    end = time.time() + 120
    while not ready(port):
        if proc.poll() is not None or time.time() > end:
            proc.kill()
            print(f"{now()} 處理伺服器啟動失敗")
            dialog("雷虎練唱台無法啟動。原因記錄在「資源庫/Application Support/LeihuLiantai/logs」裡的 app.log。")
            return 1
        time.sleep(0.1)
    own = open_window(f"http://127.0.0.1:{port}/")
    print(f"{now()} 伺服器就緒，啟動花了 {time.time() - t0:.1f} 秒（{'獨立視窗' if own else '預設瀏覽器'}）")
    proc.wait()
    close_browser()
    print(f"{now()} 練唱台結束")
    return 0


if __name__ == "__main__":
    sys.exit(main())
