"""Mac 測試版安裝的後半段：下載模型、檢查每個元件都能載入（沿用 Windows 安裝程式的下載與檢查）。"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import installer as I   # noqa: E402

CHECKS = [(n, c) for n, c, _ in I.CHECKS if n != "視窗介面"]


def main() -> int:
    I._bar.update(base=0, span=92)
    I.prefetch_models("cpu")
    I._bar.update(base=92, span=8)
    ok_all = True
    for i, (name, code) in enumerate(CHECKS):
        I.progress(i / len(CHECKS), f"檢查 {name}")
        ok, out = I.probe(code, timeout=240)   # 第一次載入 macOS 會逐一檢查檔案，比較久
        I.say(f"  {'✓' if ok else '✗'} {name}：{out}")
        ok_all &= ok
    I.progress(1, "檢查完成")
    I.say("")
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
