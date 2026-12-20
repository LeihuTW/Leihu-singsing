# -*- coding: utf-8 -*-
"""2.5.0 歌詞逐字強制對齊（MMS，本機、離線）

和舊的「本機對齊」不同：舊方法先用語音辨識「聽寫」歌詞再拿去比對，聽錯字（同音字、合音、前奏雜音）就會對錯；
這裡不聽寫：歌詞已經知道，直接問聲學模型「這些音（中文轉成拼音）分別落在聲音的哪裡」（CTC 強制對齊）。
〈童話鎮〉實測：平均誤差 175 ms → 85 ms，誤差 0.2 秒內的字 74% → 96%。

方法移植自 E:\\Claude\\code用\\逐字對齊（align_core.py）。
- 模型：Meta MMS 強制對齊模型（torchaudio MMS_FA；約 1.2 GB，第一次用時從 Meta 官方下載到 models\\mms）。
  授權 CC BY-NC 4.0（非商業使用）。
- 中文轉無聲調拼音用 pypinyin（MIT；沒裝會自動用 pip 裝，純 Python、很小）。
- 這個檔案只在顯示卡子程式（gpu_worker）裡被載入，主程式不用載入 PyTorch。
"""
from __future__ import annotations

import math
import os
import re
import subprocess
import sys
from pathlib import Path

import numpy as np

SR = 16000
CJK = re.compile(r"[㐀-鿿豈-﫿\U00020000-\U0002ffff]")
KANA = re.compile(r"[぀-ヿ]")
UNIT_RE = re.compile(r"[A-Za-z0-9']+|[^\sA-Za-z0-9']")
MODEL_URL = "https://dl.fbaipublicfiles.com/mms/torchaudio/ctc_alignment_mling_uroman/model.pt"
LOW = 0.6   # 把握度低於這個值的字所在的句子標成「需檢查」
# 2.4.4 放寬：原本照〈童話鎮〉調的標準（0.7）用在實際的歌上，七成以上的句子都被標，太多了。
# 唱歌時聲學比對分數本來就偏低，單獨一個「分數很低」或「長音＋轉音」不再單獨標；兩個以上的原因疊在一起才標。
PENALTY = {"查不到讀音": 0.5, "聲學比對分數很低": 0.35, "聲學比對分數很低1": 0.2, "聲學比對分數偏低": 0.1,
           "長音": 0.2, "轉音": 0.15, "合音重疊": 0.25, "主唱聲音很小": 0.45, "和前一字擠在一起": 0.5}
CHECK_V = 2


def still_flagged(reasons) -> bool:
    """舊版（標準比較嚴）存下的需檢查句子，用新標準重新判斷（只有原因清單，所以是近似）。"""
    rs = set(reasons or [])
    if "聲學比對分數很低" in rs:
        rs.discard("聲學比對分數偏低")
    return 1.0 - sum(PENALTY.get(r, 0.0) for r in rs) < LOW

_MODEL: dict = {}
_opencc = None


def model_dir(models: Path) -> Path:
    """模型放在 models\\mms。已經在別的地方下載過（例如獨立的「逐字歌詞對齊」工具）：
    在 models\\mms\\use_dir.txt 寫那個資料夾（裡面有 hub\\checkpoints\\model.pt），就直接用，不用再下載 1.2 GB。"""
    d = models / "mms"
    try:
        alt = Path((d / "use_dir.txt").read_text("utf-8").strip())
        if (alt / "hub" / "checkpoints" / "model.pt").exists():
            return alt
    except Exception:
        pass
    return d


def model_file(models: Path) -> Path:
    return model_dir(models) / "hub" / "checkpoints" / "model.pt"


def can_align(lines: list[str]) -> bool:
    """日文（假名）先不用這個方法：要另外的讀音轉換，還是走舊方法。"""
    return not any(KANA.search(l) for l in lines)


# ───────────────────────── 套件、模型 ─────────────────────────
def ensure_pypinyin() -> None:
    try:
        import pypinyin  # noqa: F401
        return
    except ImportError:
        pass
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe" and (exe.parent / "python.exe").exists():
        exe = exe.parent / "python.exe"
    r = subprocess.run([str(exe), "-m", "pip", "install", "--disable-pip-version-check", "pypinyin==0.55.0"],
                       capture_output=True, text=True, timeout=600,
                       creationflags=0x08000000 if sys.platform == "win32" else 0)
    import importlib
    importlib.invalidate_caches()
    try:
        import pypinyin  # noqa: F401
    except ImportError:
        raise RuntimeError("安裝拼音套件（pypinyin）失敗：" + ((r.stderr or r.stdout or "").strip().splitlines() or ["?"])[-1])


def ensure_model(models: Path, progress=None) -> None:
    """第一次使用：下載對齊模型（約 1.2 GB），先存 .part，完整才改名，中斷不會留下壞檔。"""
    f = model_file(models)
    if f.exists():
        return
    import urllib.request
    f.parent.mkdir(parents=True, exist_ok=True)
    part = f.with_suffix(".part")
    req = urllib.request.Request(MODEL_URL, headers={"User-Agent": "LeihuLiantai"})
    with urllib.request.urlopen(req, timeout=60) as r, open(part, "wb") as out:
        total = int(r.headers.get("Content-Length") or 0)
        done, last = 0, -1
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            out.write(b)
            done += len(b)
            pct = int(done * 100 / total) if total else 0
            if progress and pct != last:
                last = pct
                progress(f"第一次使用：下載對齊模型（約 1.2 GB，只要下載一次） {pct}%", 0.05 + 0.3 * done / max(total, 1))
    if total and done != total:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"對齊模型下載不完整（{done}/{total}）")
    os.replace(part, f)


def _load_model(models: Path, device: str):
    if _MODEL.get("dev") != device:
        os.environ["TORCH_HOME"] = str(model_dir(models))
        from torchaudio.pipelines import MMS_FA as bundle
        m = _MODEL.get("m")
        model = (m if m is not None else bundle.get_model(with_star=True)).to(device).eval()
        _MODEL.update(m=model, d=bundle.get_dict(star="*"), dev=device)
    return _MODEL["m"], _MODEL["d"]


# ───────────────────────── 文字 → 字母 ─────────────────────────
def line_units(line: str) -> list[tuple[int, str]]:
    """和練唱台 pipeline._unit_spans 一樣的切法（位置一致），只留要對時間的字：中文一字一個、英文一詞一個。"""
    out = []
    for m in UNIT_RE.finditer(line):
        s = m.group()
        if CJK.match(s) or re.match(r"[A-Za-z0-9']+$", s) or re.match(r"[가-힯]", s):
            out.append((m.start(), s))
    return out


def _romanize(units: list[tuple[int, str]]) -> list[str]:
    from pypinyin import lazy_pinyin, Style
    global _opencc
    cjk = [u for _, u in units if CJK.match(u)]
    py = []
    if cjk:
        s = "".join(cjk)
        try:   # pypinyin 的詞庫以簡體為主：繁轉簡後判斷破音字比較準
            if _opencc is None:
                from opencc import OpenCC
                _opencc = OpenCC("t2s")
            s2 = _opencc.convert(s)
            if len(s2) != len(s):
                s2 = s
        except Exception:
            s2 = s
        py = lazy_pinyin(s2, style=Style.NORMAL, v_to_u=True, errors=lambda x: ["a"] * len(x))
    out, k = [], 0
    for _, u in units:
        if CJK.match(u):
            r = py[k] if k < len(py) else "a"
            k += 1
        else:
            r = u
        r = re.sub(r"[^a-z']", "", r.lower().replace("ü", "u").replace("ê", "e")) or "a"
        out.append(r)
    return out


# ───────────────────────── 聲音 ─────────────────────────
def load_vocal(d: Path, back_ranges=None) -> np.ndarray:
    """主唱人聲 16 kHz 單聲道。指定成合音的段落（例如男聲 RAP）把合音軌也加進來，那段的歌詞才對得到。"""
    import soundfile as sf
    import torch
    import torchaudio.functional as AF

    def rd(p):
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        return AF.resample(torch.from_numpy(y.mean(axis=1)), sr, SR).numpy()
    lead = next((d / f"lead{e}" for e in (".flac", ".wav") if (d / f"lead{e}").exists()), None)
    if lead is None:
        raise RuntimeError("這首還沒有分離出主唱人聲")
    y = rd(lead)
    back = next((d / f"back{e}" for e in (".flac", ".wav") if (d / f"back{e}").exists()), None)
    if back_ranges and back is not None:
        b = rd(back)
        n = min(len(y), len(b))
        for a, z in back_ranges:
            i, j = max(0, int(float(a) * SR)), min(n, int(float(z) * SR))
            if j > i:
                y[i:j] += b[i:j]
    return y


def emissions(y: np.ndarray, models: Path, device: str, chunk_s: float = 20.0, ctx_s: float = 2.0):
    """整首每 20 ms 的 log 機率。分段算（不吃光顯示卡記憶體），每段前後多給 2 秒上下文。"""
    import torch
    model, _ = _load_model(models, device)
    hop = 320
    n = len(y)
    total = int(math.ceil(n / hop))
    out = None
    chunk, ctx = int(chunk_s * SR), int(ctx_s * SR)
    chunk -= chunk % hop
    ctx -= ctx % hop
    pos = 0
    with torch.inference_mode():
        while pos < n:
            a, b = max(0, pos - ctx), min(n, pos + chunk + ctx)
            seg = torch.from_numpy(np.ascontiguousarray(y[a:b])).to(device)[None]
            seg = seg / (seg.abs().max() + 1e-6) * 0.9
            em, _ = model(seg)
            em = torch.log_softmax(em, dim=-1)[0].float().cpu().numpy()
            if out is None:
                out = np.zeros((total, em.shape[1]), dtype=np.float32)
            f0 = (pos - a) // hop
            nf = min(chunk // hop, total - pos // hop)
            take = em[f0:f0 + nf]
            out[pos // hop: pos // hop + len(take)] = take
            if len(take) < nf:
                out[pos // hop + len(take): pos // hop + nf] = em[-1]
            pos += chunk
    return out, n / SR / total


# ───────────────────────── 對齊 ─────────────────────────
def force_align(em, frame_s: float, lines: list[str], models: Path, device: str, skip=()):
    """回傳每個字 dict(line, pos, text, start, end, ctc, nlet)。skip：不對齊的句子（例如這版沒唱的句子）。"""
    import torch
    import torchaudio.functional as AF
    _, dic = _load_model(models, device)
    star = dic["*"]
    targets, owner, units = [], [], []
    for li, line in enumerate(lines):
        if li in skip:
            continue
        us = line_units(line)
        if not us:
            continue
        targets.append(star)
        owner.append(None)
        for (pos, txt), r in zip(us, _romanize(us)):
            ui = len(units)
            units.append({"line": li, "pos": pos, "text": txt, "start": 0.0, "end": 0.0, "ctc": 0.0, "nlet": 0, "reasons": []})
            for ch in r:
                if ch in dic:
                    targets.append(dic[ch])
                    owner.append(ui)
                    units[ui]["nlet"] += 1
    targets.append(star)
    owner.append(None)
    if not units:
        return []
    if len(targets) * 2 > em.shape[0]:
        raise RuntimeError("歌詞太長、音檔太短，無法對齊")
    ali, sc = AF.forced_align(torch.from_numpy(em)[None], torch.tensor([targets], dtype=torch.int32), blank=0)
    spans = AF.merge_tokens(ali[0], sc[0].exp())
    per: dict = {}
    for sp, ow in zip(spans, owner):
        if ow is not None:
            per.setdefault(ow, []).append(sp)
    missing = []
    for ui, u in enumerate(units):
        sps = per.get(ui)
        if not sps:
            missing.append(ui)
            continue
        u["start"] = sps[0].start * frame_s
        u["end"] = u["ctc_end"] = sps[-1].end * frame_s
        u["ctc"] = float(np.mean([s.score for s in sps]))
    for ui in missing:   # 查不到讀音的字：放在前後兩字中間，把握度記 0
        u = units[ui]
        p = next((units[j] for j in range(ui - 1, -1, -1) if j not in missing), None)
        nx = next((units[j] for j in range(ui + 1, len(units)) if j not in missing), None)
        a = p["ctc_end"] if p else (nx["start"] - 0.3 if nx else 0.0)
        b = nx["start"] if nx else a + 0.3
        u["start"] = max(0.0, a if b - a < 0.6 else b - 0.3)
        u["end"] = u["ctc_end"] = max(u["start"] + 0.05, b)
        u["reasons"].append("查不到讀音")
    return units


def _rms(d: Path, name: str):
    import soundfile as sf
    p = next((d / f"{name}{e}" for e in (".flac", ".wav") if (d / f"{name}{e}").exists()), None)
    if p is None:
        return None
    y, sr = sf.read(str(p), dtype="float32", always_2d=True)
    y = y.mean(axis=1)
    hop = int(sr * 0.01)
    n = len(y) // hop
    return np.sqrt((y[: n * hop].reshape(n, hop) ** 2).mean(axis=1) + 1e-12)


def refine(units: list[dict], d: Path, notes: list) -> None:
    """結束時間、把握度（權重依〈童話鎮〉實測：各原因出現時該字的平均誤差）。"""
    for i in range(1, len(units)):
        if units[i]["start"] < units[i - 1]["start"] + 0.03:
            units[i]["start"] = units[i - 1]["start"] + 0.03
    lead, back = _rms(d, "lead"), _rms(d, "back")
    for i, u in enumerate(units):
        nxt = units[i + 1] if i + 1 < len(units) else None
        if nxt is not None and nxt["line"] == u["line"]:
            u["end"] = nxt["start"]
            continue
        lim = min(u["start"] + 2.5, nxt["start"] - 0.05 if nxt else u["start"] + 2.5)
        end = max(u["end"], u["start"] + 0.15)
        if lead is not None:
            seg = lead[int(u["start"] / 0.01):int(lim / 0.01)]
            if len(seg):
                on = np.where(seg > max(seg.max() * 0.12, 1e-4))[0]
                if len(on):
                    end = max(end, u["start"] + (on[-1] + 1) * 0.01)
        u["end"] = min(max(end, u["start"] + 0.1), lim)
    for i, u in enumerate(units):
        rs, score = [], 1.0
        P_ = PENALTY
        if "查不到讀音" in u["reasons"]:
            rs.append("查不到讀音"); score -= P_["查不到讀音"]
        elif u["ctc"] < 0.15:
            rs.append("聲學比對分數很低"); score -= P_["聲學比對分數很低"] if u["nlet"] != 1 else P_["聲學比對分數很低1"]
        elif u["ctc"] < 0.25:
            rs.append("聲學比對分數偏低"); score -= P_["聲學比對分數偏低"] if u["nlet"] != 1 else 0.05
        if u["end"] - u["start"] > 1.2:
            rs.append("長音"); score -= P_["長音"]
        inside = [m for a, b, m in notes if u["start"] + 0.08 < a < u["end"] - 0.05]
        if len(inside) >= 2 and max(inside) - min(inside) >= 2:
            rs.append("轉音"); score -= P_["轉音"]
        if lead is not None and back is not None:
            k0 = int(u["start"] / 0.01)
            k1 = max(k0 + 5, int(u["end"] / 0.01))
            le = float(lead[k0:k1].mean()) if k1 <= len(lead) and k1 > k0 else 0.0
            be = float(back[k0:k1].mean()) if k1 <= len(back) and k1 > k0 else 0.0
            if be > 0.6 * le and be > 0.01:
                rs.append("合音重疊"); score -= P_["合音重疊"]
            if le < 0.004:
                rs.append("主唱聲音很小"); score -= P_["主唱聲音很小"]
        if i and units[i - 1]["line"] == u["line"] and u["start"] - units[i - 1]["start"] < 0.07:
            rs.append("和前一字擠在一起"); score -= P_["和前一字擠在一起"]
        u["conf"] = round(max(0.0, min(1.0, score)), 2)
        u["reasons"] = rs


def align(d: Path, lines: list[str], models: Path, notes: list, back_ranges=None, skip=(), progress=None,
          device: str | None = None) -> list[dict]:
    """整首對齊。回傳每個字 dict(line, pos, text, start, end, conf, reasons)。"""
    import torch
    prog = progress or (lambda s, p: None)
    ensure_pypinyin()
    ensure_model(models, prog)
    device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    prog("讀取主唱人聲", 0.4)
    y = load_vocal(d, back_ranges)
    prog("計算每個字的位置（" + ("顯示卡" if device == "cuda" else "CPU，約半分鐘") + "）", 0.5)
    try:
        em, frame_s = emissions(y, models, device)
    except RuntimeError as e:   # 顯示卡記憶體不夠：改用 CPU，慢一點但能完成
        if device != "cuda" or "out of memory" not in str(e).lower():
            raise
        torch.cuda.empty_cache()
        device = "cpu"
        em, frame_s = emissions(y, models, device)
    prog("強制對齊", 0.85)
    units = force_align(em, frame_s, lines, models, device, skip=set(skip))
    refine(units, d, notes)
    return [{k: (round(v, 3) if isinstance(v, float) else v) for k, v in u.items() if k in
             ("line", "pos", "text", "start", "end", "conf", "reasons")} for u in units]
