"""做出 Mac 測試版：installer/out/LeihuLiantai-<版本>-Mac-beta.zip（裡面是 雷虎練唱台.app）。Linux、Mac 都能跑。
需要 pillow（做圖示）。uv（安裝 Python 與套件的工具）固定版本，從 PyPI 下載並核對檢查碼。"""
import hashlib
import io
import json
import plistlib
import urllib.request
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "installer" / "out"
UV_VERSION = "0.14.0"
UV_SHA256 = "facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee"
PY_FILES = ["app.py", "pipeline.py", "claude_api.py", "share.py", "score_sheet.py", "hotkeys.py", "gpu_worker.py",
            "exporter.py", "mms_align.py", "installer.py", "desktop_mac.py", "VERSION"]
STATIC = ["index.html", "app.js", "style.css", "help.html", "overlay.html", "timing.html", "icon.ico", "icon.png",
          "kenzi.png", "linepay.png", "song-list-template.csv"]
EXEC = {"Contents/MacOS/launcher", "Contents/Resources/app/mac/install.command", "Contents/Resources/app/mac/uv"}


def uv_binary() -> bytes:
    cache = REPO / "installer" / "payload-mac-uv.whl"
    if not cache.exists():
        meta = json.load(urllib.request.urlopen(f"https://pypi.org/pypi/uv/{UV_VERSION}/json"))
        url = next(u["url"] for u in meta["urls"] if u["filename"].endswith("macosx_11_0_arm64.whl"))
        cache.write_bytes(urllib.request.urlopen(url).read())
    data = cache.read_bytes()
    if hashlib.sha256(data).hexdigest() != UV_SHA256:
        cache.unlink()
        raise SystemExit("uv 的檢查碼不符")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return z.read(next(n for n in z.namelist() if n.endswith("/scripts/uv")))


def icns() -> bytes:
    from PIL import Image
    im = Image.open(REPO / "static" / "icon.png").convert("RGBA").resize((1024, 1024), Image.LANCZOS)
    b = io.BytesIO()
    im.save(b, "ICNS")
    return b.getvalue()


def main() -> None:
    version = (REPO / "VERSION").read_text("utf-8").strip()
    files: dict[str, bytes] = {}
    app = "Contents/Resources/app/"
    for f in PY_FILES:
        files[app + f] = (REPO / f).read_bytes()
    for f in STATIC:
        files[f"{app}static/{f}"] = (REPO / "static" / f).read_bytes()
    for p in sorted((REPO / "static" / "fonts").iterdir()):
        files[f"{app}static/fonts/{p.name}"] = p.read_bytes()
    for f in ("install.command", "install_mac.py", "requirements-mac.txt"):
        files[f"{app}mac/{f}"] = (REPO / "mac" / f).read_bytes()
    files[app + "版權與使用聲明.txt"] = (REPO / "installer" / "license.txt").read_bytes()
    files[app + "mac/uv"] = uv_binary()
    h = hashlib.sha256()
    for k in sorted(files):
        h.update(k.encode() + b"\0" + files[k])
    files[app + "BUILD"] = f"{version}-{h.hexdigest()[:12]}\n".encode()   # 內容有變就會重新跑一次安裝
    files["Contents/MacOS/launcher"] = (REPO / "mac" / "launcher.sh").read_bytes()
    files["Contents/Resources/icon.icns"] = icns()
    files["Contents/Info.plist"] = plistlib.dumps({
        "CFBundleName": "雷虎練唱台", "CFBundleDisplayName": "雷虎練唱台", "CFBundleIdentifier": "tw.leihu.liantai",
        "CFBundleExecutable": "launcher", "CFBundleIconFile": "icon", "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version, "CFBundleVersion": version, "LSMinimumSystemVersion": "14.0",
        "LSArchitecturePriority": ["arm64"], "NSHighResolutionCapable": True, "CFBundleDevelopmentRegion": "zh_TW"})
    OUT.mkdir(parents=True, exist_ok=True)
    out = OUT / f"LeihuLiantai-{version}-Mac-beta.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for k in sorted(files):
            assert b"\r\n" not in files[k] or not k.endswith((".command", "launcher")), k
            zi = zipfile.ZipInfo(f"雷虎練唱台.app/{k}", (2026, 1, 1, 0, 0, 0))
            zi.create_system = 3
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = (0o100755 if k in EXEC else 0o100644) << 16
            z.writestr(zi, files[k])
    print(out, f"{out.stat().st_size / 1e6:.1f} MB", hashlib.sha256(out.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
