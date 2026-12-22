#!/bin/bash
# 雷虎練唱台 Mac 測試版：安裝／更新（在「終端機」裡執行）。中斷時重新打開 App 就會接著裝。
APPDIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APPDIR" || exit 1
mkdir -p logs
export LANG=zh_TW.UTF-8 PYTHONUTF8=1 UV_NO_CONFIG=1
export UV_PYTHON_INSTALL_DIR="$APPDIR/python" UV_CACHE_DIR="$APPDIR/downloads/uv" UV_PYTHON_PREFERENCE=only-managed UV_NO_PROGRESS=
UV="$APPDIR/mac/uv"; PY="$APPDIR/.venv/bin/python"
say() { echo "$1"; echo "$1" >> logs/install.log; }
fail() {
  say ""; say "安裝沒有完成：$1"
  say "請確認網路連線後，再打開一次「雷虎練唱台」，會接著安裝。紀錄在 $APPDIR/logs/install.log"
  exit 1
}
printf '\033]0;雷虎練唱台 安裝中（請勿關閉）\007'
say ""
say "===== 雷虎練唱台 $(cat VERSION) Mac 測試版　$(date '+%Y-%m-%d %H:%M') ====="
say "會下載大約 3 GB，依網路速度約 10～30 分鐘。期間請不要關掉這個視窗。"
FREE=$(df -k "$APPDIR" | awk 'NR==2 {print int($4/1048576)}')
[ "$FREE" -lt 8 ] && fail "磁碟空間不足（剩 ${FREE} GB，至少需要 8 GB）"

pkill -f "$APPDIR/app.py" 2>/dev/null; pkill -f "$APPDIR/desktop_mac.py" 2>/dev/null
rm -f .installed_build

say ""; say "[1/4] 準備 Python 3.11（不影響電腦上原本的 Python）"
"$UV" python install 3.11 || fail "Python 下載失敗"
if ! "$PY" -c "import ssl, json" 2>/dev/null; then
  "$UV" venv --clear --seed --python 3.11 .venv || fail "Python 環境建立失敗"
fi
say ""; say "[2/4] 安裝套件（分離、音高、歌詞辨識）"
"$UV" pip install --python "$PY" --no-deps --require-hashes -r mac/requirements-mac.txt || fail "套件安裝失敗"
"$UV" pip install --python "$PY" -q --no-deps -U yt-dlp || true
say ""; say "[3/4] 下載 AI 模型並檢查"
"$PY" mac/install_mac.py || fail "有元件無法使用（上面有 ✗ 的項目）"
rm -rf downloads
cp BUILD .installed_build
say ""; say "[4/4] 完成。雷虎練唱台會自動開啟，這個視窗可以關掉了。"
printf '\033]0;雷虎練唱台 安裝完成\007'
[ -n "$LEIHU_NO_TERMINAL" ] && exit 0
"$PY" -c "import subprocess,sys; subprocess.Popen([sys.executable, 'desktop_mac.py'], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)"
