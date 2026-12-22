"""在 GitHub 的 Mac 主機上實測：處理一首合成的歌、Chrome 視窗、關窗後自動結束。結果用 ::notice 印出來。"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
import soundfile as sf

APPDIR = Path.home() / "Library/Application Support/LeihuLiantai"
B = "http://127.0.0.1:8765"
bad = []


def note(k, v, ok=True):
    v = str(v).replace("%", "%25").replace("\r", "").replace("\n", "%0A")[:3500]
    print(f"::{'notice' if ok else 'error'} title={k}::{v}", flush=True)
    if not ok:
        bad.append(k)


def api(path, data=None, method=None, headers=None, raw=False):
    if isinstance(data, dict):
        data, headers = json.dumps(data).encode(), {"Content-Type": "application/json"}
    r = urllib.request.Request(B + path, data=data, method=method or ("POST" if data is not None else "GET"), headers=headers or {})
    b = urllib.request.urlopen(r, timeout=120).read()
    return b if raw else json.loads(b)


def make_song(p):
    subprocess.run(["say", "-r", "150", "-o", "/tmp/v.aiff", "we are walking down the river tonight. the moon is shining over the water. "
                    "sing with me until the morning. we are walking down the river tonight. the stars are falling from the sky."], check=True)
    subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16@44100", "/tmp/v.aiff", "/tmp/v.wav"], check=True)
    v, sr = sf.read("/tmp/v.wav", dtype="float32")
    v = v if v.ndim == 1 else v[:, 0]
    v = np.concatenate([np.zeros(sr * 3, np.float32), v, np.zeros(sr * 3, np.float32)])
    v = np.concatenate([v, v])
    t = np.arange(len(v)) / sr
    m = sum(0.05 * np.sin(2 * np.pi * f * t) * (0.5 + 0.5 * np.cos(2 * np.pi * 2 * t)) for f in (110, 165, 220, 277, 330))
    st = np.stack([v * 0.7 + m, v * 0.7 + m * 0.9], 1)
    sf.write(p, st / np.abs(st).max() * 0.9, sr)
    return len(v) / sr


def wait_job(sid, limit):
    t0, seen = time.time(), []
    while time.time() - t0 < limit:
        st = api("/api/status")
        js = [j for j in st["jobs"] if j.get("song") == sid]
        for j in js:
            s = str(j.get("step"))
            if not seen or seen[-1][1] != s:
                seen.append((round(time.time() - t0), s))
        if not js and time.time() - t0 > 5:
            return round(time.time() - t0), seen
        time.sleep(1)
    return None, seen


def main():
    for _ in range(120):
        try:
            st = api("/api/status")
            break
        except Exception:
            time.sleep(1)
    else:
        return note("啟動", (APPDIR / "logs/app.log").read_text()[-3000:], False)
    note("狀態", {k: st.get(k) for k in ("version", "mac", "modules")}, st.get("mac") is True)
    time.sleep(6)
    ps = subprocess.run(["pgrep", "-fl", "user-data-dir=.*LeihuLiantai"], capture_output=True, text=True).stdout
    log = (APPDIR / "logs/app.log").read_text()
    note("Chrome 視窗", ps[:300] + "\nalive 連線：" + str("GET /api/songs" in log), bool(ps) and "GET /api/songs" in log)
    note("desktop.log", (APPDIR / "logs/desktop.log").read_text()[-600:])
    dur = make_song("/tmp/test.wav")

    def upload(name):
        bd = "xxBOUNDARYxx"
        body = (f"--{bd}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: audio/wav\r\n\r\n").encode() \
            + Path("/tmp/test.wav").read_bytes() + f"\r\n--{bd}--\r\n".encode()
        return api("/api/songs", body, headers={"Content-Type": f"multipart/form-data; boundary={bd}"})
    cfg = {"auto_recognize_lyrics": True, "whisper_model": "small"}
    api("/api/config", cfg)
    r = upload("mac test.wav")
    sid = r["id"]
    took, seen = wait_job(sid, 1500)
    d = APPDIR / "library" / sid
    files = sorted(f"{p.name}:{p.stat().st_size}" for p in d.iterdir())
    meta = json.loads((d / "meta.json").read_text())
    note("匯入一首（標準）", f"{dur:.0f} 秒的歌，{took} 秒處理完\n{seen}\nnotes={meta.get('notes')} model={meta.get('vocal_model')}\n{files}",
         bool(took) and any(f.startswith("lead.") for f in files) and any(f.startswith("inst.") for f in files) and any(f.startswith("lyrics.lrc") for f in files))
    if (d / "lyrics.lrc").exists():
        note("歌詞", (d / "lyrics.lrc").read_text()[:900])
    pj = json.loads((d / "pitch.json").read_text())
    note("旋律", f"{len(pj['notes'])} 個音", len(pj["notes"]) > 10)
    # 分離有沒有真的分開：伴奏軌裡人聲段落的能量應該遠小於主唱
    lead, sr = sf.read(next(d.glob("lead.*")), dtype="float32"); inst, _ = sf.read(next(d.glob("inst.*")), dtype="float32")
    rms = lambda x: float(np.sqrt(np.mean(x ** 2)))
    note("分離結果", f"lead rms {rms(lead):.4f}（開頭 2 秒 {rms(lead[:2 * sr]):.5f}）、inst rms {rms(inst):.4f}、nan {np.isnan(lead).any()}",
         rms(lead) > 0.01 and rms(lead[:2 * sr]) < 0.2 * rms(lead))
    for name, fn in (("KEY 轉換", lambda: api(f"/api/songs/{sid}/variant", {"key": 2, "speed": 1})),
                     ("本機對齊", lambda: api(f"/api/songs/{sid}/align/local", {"text": "We are walking down the river tonight\nThe moon is shining over the water\nSing with me until the morning"}))):
        try:
            t0 = time.time(); r = fn(); jid = r.get("job"); jid = jid.get("id") if isinstance(jid, dict) else jid or r.get("id")
            s = {}
            while jid and time.time() - t0 < 900:
                s = api(f"/api/jobs/{jid}")
                if s.get("status") not in ("queued", "running"):
                    break
                time.sleep(1)
            note(name, f"{time.time() - t0:.0f} 秒 {json.dumps(s or r, ensure_ascii=False)[:600]}", s.get("status", "done") == "done")
        except Exception as e:
            note(name, f"{type(e).__name__}: {e} {getattr(e, 'read', lambda: b'')()[:300]}", False)
    if os.environ.get("TEST_HQ") == "1":
        api("/api/config", {"mac_hq": True})
        r = upload("mac hq warmup.wav")   # 第一首會觸發下載模型，這首先用標準
        for _ in range(1500):
            s = api("/api/status")
            if all((s.get(k) or {}).get("state") == "ready" for k in ("hq", "hqv")) and not s["jobs"]:
                break
            time.sleep(1)
        note("高品質模型", {k: s.get(k) for k in ("hq", "hqv")})
        r = upload("mac hq.wav"); sid2 = r["id"]
        took, seen = wait_job(sid2, 2400)
        m2 = json.loads((APPDIR / "library" / sid2 / "meta.json").read_text())
        note("匯入一首（高品質）", f"{took} 秒\n{seen}\nnotes={m2.get('notes')} model={m2.get('vocal_model')}", bool(took))
    log = (APPDIR / "logs/app.log").read_text()
    err = [l for l in log.splitlines() if re.search(r"Error|Traceback|失敗|warn", l, re.I) and "GET /" not in l]
    note("app.log 錯誤", "\n".join(err[-25:]) or "沒有")
    note("分離裝置", "\n".join([l for l in log.splitlines() if re.search(r"MPS|CoreML|torch device|acceleration", l)][-8:]) or "（沒有記錄）")
    subprocess.run(["pkill", "-f", "user-data-dir=.*LeihuLiantai"])
    for i in range(40):
        time.sleep(1)
        if not subprocess.run(["pgrep", "-f", "LeihuLiantai/app.py"], capture_output=True).stdout:
            note("關視窗後結束", f"{i + 1} 秒後伺服器結束")
            break
    else:
        note("關視窗後結束", "伺服器還在跑", False)


main()
sys.exit(1 if bad else 0)
