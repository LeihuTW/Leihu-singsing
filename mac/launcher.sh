#!/bin/bash
# 雷虎練唱台.app 的執行檔：第一次（或更新後）先開「終端機」安裝，之後直接啟動。
# 程式、歌曲庫都在 ~/Library/Application Support/LeihuLiantai，.app 本身不寫入任何東西。
RES="$(cd "$(dirname "$0")/../Resources" && pwd)"
APPDIR="$HOME/Library/Application Support/LeihuLiantai"
export LANG=zh_TW.UTF-8 PYTHONUTF8=1

if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" != "1" ]; then
  osascript -e 'display dialog "雷虎練唱台 Mac 測試版只支援 Apple 晶片（M1 以後）的 Mac。" with title "雷虎練唱台" buttons {"好"} default button 1' >/dev/null
  exit 1
fi

if [ "$(cat "$APPDIR/.installed_build" 2>/dev/null)" != "$(cat "$RES/app/BUILD")" ]; then
  mkdir -p "$APPDIR"
  # 使用者已經允許開啟這個 App；複製出來的程式檔不再帶「從網路下載」的標記
  ditto --noqtn "$RES/app" "$APPDIR" || exit 1
  chmod +x "$APPDIR/mac/install.command" "$APPDIR/mac/uv"
  if [ -n "$LEIHU_NO_TERMINAL" ]; then exec "$APPDIR/mac/install.command"; fi
  exec open -a Terminal "$APPDIR/mac/install.command"
fi
cd "$APPDIR" || exit 1
nohup "$APPDIR/.venv/bin/python" "$APPDIR/desktop_mac.py" >/dev/null 2>&1 &
