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
HANGUL = re.compile(r"[가-힣]")
_KANA_RO = {c: r for row, rs in (
    ("あいうえお", "a i u e o"), ("かきくけこ", "ka ki ku ke ko"), ("さしすせそ", "sa shi su se so"), ("たちつてと", "ta chi tsu te to"),
    ("なにぬねの", "na ni nu ne no"), ("はひふへほ", "ha hi fu he ho"), ("まみむめも", "ma mi mu me mo"), ("やゆよ", "ya yu yo"),
    ("らりるれろ", "ra ri ru re ro"), ("わをん", "wa o n"), ("がぎぐげご", "ga gi gu ge go"), ("ざじずぜぞ", "za ji zu ze zo"),
    ("だぢづでど", "da ji zu de do"), ("ばびぶべぼ", "ba bi bu be bo"), ("ぱぴぷぺぽ", "pa pi pu pe po"), ("ゃゅょ", "ya yu yo"),
    ("ぁぃぅぇぉ", "a i u e o")) for c, r in zip(row, rs.split())}
_KANA_RO.update({chr(ord(c) + 0x60): r for c, r in list(_KANA_RO.items())})   # 片假名
_KO = ("g kk n d tt r m b pp s ss - j jj ch k t p h".split(),
       "a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i".split(),
       "- k k k n n n t l k m l l l p l m p p t t ng t t k t p t".split())
_DIG, _DIG_EN = "ling yi er san si wu liu qi ba jiu".split(), "zero one two three four five six seven eight nine".split()


def _hangul(c: str) -> str:
    k = ord(c) - 0xAC00
    return (_KO[0][k // 588] + _KO[1][k % 588 // 28] + _KO[2][k % 28]).replace("-", "")


def _number(s: str, zh: bool) -> str:
    """歌詞裡的阿拉伯數字怎麼唸：中文歌 100 唸「一百」、25 唸「二十五」，520、2005 這種一個一個唸。"""
    if not zh:
        return "".join(_DIG_EN[int(c)] for c in s)
    n = int(s)
    if s[0] == "0" or len(s) > 4 or (n >= 100 and n % 100):
        return "".join(_DIG[int(c)] for c in s)
    out = ""
    for unit, name in ((1000, "qian"), (100, "bai"), (10, "shi")):
        if n >= unit:
            q, n = divmod(n, unit)
            out += ("" if unit == 10 and q == 1 and not out else _DIG[q]) + name
    return out + (_DIG[n] if n or not out else "")
UNIT_RE = re.compile(r"[A-Za-z0-9']+|[^\sA-Za-z0-9']")
MODEL_URL = "https://dl.fbaipublicfiles.com/mms/torchaudio/ctc_alignment_mling_uroman/model.pt"
LOW = 0.6   # 把握度低於這個值的字所在的句子標成「需檢查」
# 2.4.4 放寬：原本照〈童話鎮〉調的標準（0.7）用在實際的歌上，七成以上的句子都被標，太多了。
# 唱歌時聲學比對分數本來就偏低，單獨一個「分數很低」或「長音＋轉音」不再單獨標；兩個以上的原因疊在一起才標。
PENALTY = {"查不到讀音": 0.5, "聲學比對分數很低": 0.35, "聲學比對分數很低1": 0.2, "聲學比對分數偏低": 0.1,
           "長音": 0.2, "轉音": 0.15, "合音重疊": 0.25, "主唱聲音很小": 0.45, "這裡幾乎沒有人聲": 0.45, "和前一字擠在一起": 0.5,
           "和線上歌詞的時間差很多": 0.6, "這版可能沒唱這句": 0.6}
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
    text = "".join(lines)
    k = len(KANA.findall(text))   # 中文歌裡零星的「の」「ワ」不算日文歌
    return k <= 0.03 * (k + len(CJK.findall(text)))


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
        if CJK.match(s) or re.match(r"[A-Za-z0-9']+$", s) or HANGUL.match(s) or s in _KANA_RO:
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
        if u == "の" and cjk:   # 中文歌詞裡的「の」當「的」唱
            u = "de"
        elif u in _KANA_RO:
            u = _KANA_RO[u]
        elif HANGUL.match(u):
            u = _hangul(u)
        elif not CJK.match(u):
            u = re.sub(r"[0-9]+", lambda m: _number(m.group(), bool(cjk)), u)
        if CJK.match(u):
            r = py[k] if k < len(py) else "a"
            k += 1
        else:
            r = u
        r = re.sub(r"[^a-z']", "", r.lower().replace("ü", "u").replace("ê", "e")) or "a"
        out.append(r)
    return out


# ───────────────────────── 聲音 ─────────────────────────
def load_vocal(d: Path) -> np.ndarray:
    """主唱＋合音加在一起，16 kHz 單聲道。
    2.4.5：以前只聽主唱。副歌、和聲句常有整段被分到合音軌，主唱軌幾乎是空的，那幾句會被放到別的地方，還把前後句擠歪。"""
    import soundfile as sf
    import torch
    import torchaudio.functional as AF

    def rd(p):
        y, sr = sf.read(str(p), dtype="float32", always_2d=True)
        return AF.resample(torch.from_numpy(y.mean(axis=1)), sr, SR).numpy()
    find = lambda k: next((d / f"{k}{e}" for e in (".flac", ".wav") if (d / f"{k}{e}").exists()), None)
    lead, back = find("lead"), find("back")
    if lead is None:
        raise RuntimeError("這首還沒有分離出主唱人聲")
    y = rd(lead)
    if back is not None:
        b = rd(back)
        n = min(len(y), len(b))
        y = y[:n] + b[:n]
    return y


def emissions(y: np.ndarray, models: Path, device: str, chunk_s: float = 20.0, ctx_s: float = 5.0):
    """整首每 20 ms 的 log 機率。分段算（不吃光顯示卡記憶體），每段前後多給 5 秒上下文（2 秒時，段落交界處小聲的句子會認不出來）。"""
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


def silent_level(v: np.ndarray) -> float:
    """人聲低於多少算「沒有人在唱」。錄音本來就小聲的歌（〈怎樣〉的主歌）要跟著降低，不能用固定值。"""
    return min(0.004, 0.05 * float(np.percentile(v, 95))) if len(v) else 0.0


def quiet_penalty(em: np.ndarray, frame_s: float, d: Path, cost: float = 5.0) -> np.ndarray:
    """完全沒有人聲的地方（間奏、曲末）扣掉字母的分數，避免把歌詞放進沒聲音的地方。空白和 * 不扣。"""
    tr = [v for v in (_rms(d, "lead"), _rms(d, "back")) if v is not None]
    if not tr:
        return em
    n = min(len(v) for v in tr)
    v = np.convolve(np.sqrt(sum(x[:n] ** 2 for x in tr)), np.ones(30) / 30, "same")
    idx = np.minimum((np.arange(len(em)) * frame_s * 100).astype(int), n - 1)
    em = em.copy()
    em[v[idx] < silent_level(v), 1:em.shape[1] - 1] -= cost
    return em


# ───────────────────────── 對齊 ─────────────────────────
CREDIT = re.compile(r"^[^:：]{0,16}(作詞|作词|作曲|編曲|编曲|填詞|製作|制作|監製|监制|混音|錄音|录音|和聲|和声|合聲|母帶|母带|後期|后期|工程|"
                    r"吉他|貝斯|贝斯|鼓手|弦樂|弦乐|鋼琴|钢琴|鍵盤|設計|设计|企劃|企划|統籌|统筹|出品|發行|发行|演唱|原唱|"
                    r"\b(?:OP|SP|Lyrics|Composer|Arranger|Producer|Mixing|Mastering|Recording)\b)[^:：]{0,12}[:：]", re.I)
CREDIT1 = re.compile(r"^\s*[詞词曲鼓]\s*[:：]")


def is_credit(line: str) -> bool:
    """「混音師：…」「錄音工程師：…」這種資訊行：歌裡沒有唱，不能拿去對。"""
    return bool(CREDIT.match(line) or CREDIT1.match(line))


def viterbi(em: np.ndarray, targets: list[int], lo: np.ndarray, hi: np.ndarray):
    """CTC 強制對齊，每個字母可以限制只能落在 lo～hi 格之間（torchaudio 的版本不能限制）。
    回傳每個字母 (起始格, 結束格, 平均機率)；限制互相矛盾、排不出來時回傳 None。"""
    T, L = len(em), len(targets)
    S = 2 * L + 1
    tg = np.asarray(targets)
    lab = np.zeros(S, dtype=np.int64)
    lab[1::2] = tg
    skip = np.zeros(S, dtype=bool)   # 可以跳過中間的空白：前後兩個字母不一樣
    skip[3::2] = tg[1:] != tg[:-1]
    slo, shi = np.zeros(S, dtype=np.int64), np.full(S, T, dtype=np.int64)
    slo[1::2], shi[1::2] = lo, hi
    NEG = -1e18
    a = np.full(S, NEG)
    a[0] = em[0, 0]
    if slo[1] <= 0 < shi[1]:
        a[1] = em[0, lab[1]]
    bp = np.zeros((T, S), dtype=np.uint8)
    p1, p2 = np.empty(S), np.empty(S)
    for t in range(1, T):
        p1[0] = NEG
        p1[1:] = a[:-1]
        p2[:2] = NEG
        p2[2:] = np.where(skip[2:], a[:-2], NEG)
        best, mv = a, np.zeros(S, dtype=np.uint8)
        m = p1 > best
        best, mv = np.where(m, p1, best), np.where(m, 1, mv)
        m = p2 > best
        best, mv = np.where(m, p2, best), np.where(m, 2, mv)
        bp[t] = mv
        a = best + em[t, lab]
        a[(t < slo) | (t >= shi)] = NEG
        a[a < NEG / 2] = NEG
    s = S - 1 if a[S - 1] >= a[S - 2] else S - 2
    if a[s] <= NEG / 2:
        return None
    path = np.empty(T, dtype=np.int64)
    for t in range(T - 1, -1, -1):
        path[t] = s
        s -= int(bp[t, s])
    out = []
    for j in range(L):
        x, y = np.searchsorted(path, 2 * j + 1, "left"), np.searchsorted(path, 2 * j + 1, "right")   # path 只會往前走
        if y <= x:
            return None
        out.append((int(x), int(y), float(np.exp(em[x:y, tg[j]]).mean())))
    return out


def force_align(em, frame_s: float, lines: list[str], models: Path, device: str, skip=(), windows=None):
    """回傳每個字 dict(line, pos, text, start, end, ctc, nlet)。skip：不對齊的句子（例如這版沒唱的句子）。
    windows：{第幾句: (最早, 最晚, 開頭最晚)} 秒，這句的字只能放在這段裡；排不出來時回傳 None。"""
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
    if windows:
        from types import SimpleNamespace
        T = em.shape[0]
        lo, hi = np.zeros(len(targets), dtype=np.int64), np.full(len(targets), T, dtype=np.int64)
        for k, ow in enumerate(owner):
            w = windows.get(units[ow]["line"]) if ow is not None else None
            if w:
                lo[k], hi[k] = max(0, int(w[0] / frame_s)), min(T, int(w[1] / frame_s) + 1)
                if ow == 0 or units[ow - 1]["line"] != units[ow]["line"]:   # 第一個字：句子開頭的範圍
                    if owner[k - 1] != ow:
                        hi[k] = min(hi[k], int(w[2] / frame_s) + 1)
        res = viterbi(em, targets, lo, hi)
        if res is None:
            return None
        spans = [SimpleNamespace(start=x, end=y, score=c) for x, y, c in res]
    else:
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


def _line_stat(units: list[dict]) -> dict[int, tuple[float, float]]:
    """每句的 (開頭秒數, 平均比對分數)。"""
    by: dict = {}
    for u in units:
        by.setdefault(u["line"], []).append(u)
    return {li: (us[0]["start"], float(np.mean([u["ctc"] for u in us]))) for li, us in by.items()}


def hint_offset(st: dict, hints: dict) -> tuple[float, float]:
    """線上歌詞和這個版本差幾秒（中位數），以及有多少比例的句子一致（差 0.8 秒內）。"""
    d = np.array([st[li][0] - hints[li] for li in hints if li in st])
    if len(d) < 6:
        return 0.0, 0.0
    med = float(np.median(d))
    return med, float((np.abs(d - med) < 0.8).mean())


def align_with_hints(run, hints: dict, total: float):
    """run(windows) → units。先不限制對一次；線上歌詞的句子時間和大部分句子都一致時（同一個版本），
    還差很多的那幾句就是跑掉了：限制每句要在線上歌詞時間附近，再對一次。
    限制後聲音反而更不像的句子，表示線上歌詞那幾句的時間才是錯的，放掉限制。回傳 (units, 位移, 一致比例)。"""
    units = run(None)
    st = _line_stat(units)
    off, agree = hint_offset(st, hints)
    if agree < 0.7:   # 版本不同、或線上歌詞時間本來就亂：不能當依據
        return units, off, agree
    hs = sorted((h, li) for li, h in hints.items())
    free, tight, units2 = set(), set(), None
    for _ in range(5):
        bad = [li for h, li in hs if li in st and li not in free and abs(st[li][0] - h - off) > 1.0]
        if not bad:
            break
        win = {}
        for k, (h, li) in enumerate(hs):
            if li in free:
                continue
            nx = next((x for x, _ in hs[k + 1:] if x > h + 0.05), None)
            end = (nx if nx is not None and nx - h < 12 else h + 12) + off + 1.5
            r = 0.3 if li in tight else 1.0
            win[li] = (max(0.0, h + off - r), min(total, max(end, h + off + 2.5)), h + off + r)
        u2 = run(win)
        if u2 is None:   # 排不出來（那幾句擠在一起）：只放掉差最多的句子再試
            free.update(sorted(bad, key=lambda li: -abs(st[li][0] - hints[li] - off))[:max(1, len(bad) // 2)])
            continue
        s2 = _line_stat(u2)
        worse = [li for li in bad if li in s2 and s2[li][1] < 0.5 * st[li][1] and st[li][1] > 0.25]
        if worse:
            free.update(worse)
            continue
        faint = [li for li in bad if li in s2 and s2[li][1] < 0.1 and li not in tight]   # 怎麼放都聽不清楚：直接照線上歌詞的時間
        if not faint:
            return u2, off, agree
        tight.update(faint)
        units2 = u2
    else:
        return (units2 if units2 is not None else units), off, agree
    return units, off, agree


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


def refine(units: list[dict], d: Path, notes: list, hints=None, off: float = 0.0, agree: float = 0.0) -> None:
    """結束時間、把握度（權重依〈童話鎮〉實測：各原因出現時該字的平均誤差）。"""
    for i in range(1, len(units)):
        if units[i]["start"] < units[i - 1]["start"] + 0.03:
            units[i]["start"] = units[i - 1]["start"] + 0.03
    lead, back = _rms(d, "lead"), _rms(d, "back")
    voice = lead   # 主唱＋合音：判斷句尾、有沒有人在唱（有些句子只有合音軌有聲音）
    if lead is not None and back is not None:
        n = min(len(lead), len(back))
        voice = np.sqrt(lead[:n] ** 2 + back[:n] ** 2)
    quiet = silent_level(voice) if voice is not None else 0.0
    for i, u in enumerate(units):
        nxt = units[i + 1] if i + 1 < len(units) else None
        if nxt is not None and nxt["line"] == u["line"]:
            u["end"] = nxt["start"]
            continue
        lim = min(u["start"] + 2.5, nxt["start"] - 0.05 if nxt else u["start"] + 2.5)
        end = max(u["end"], u["start"] + 0.15)
        if voice is not None:
            seg = voice[int(u["start"] / 0.01):int(lim / 0.01)]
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
            k1 = min(max(k0 + 5, int(u["end"] / 0.01)), len(lead), len(back))   # 最後一個字可能剛好超出曲末
            le = float(lead[k0:k1].mean()) if k1 > k0 else 0.0
            be = float(back[k0:k1].mean()) if k1 > k0 else 0.0
            if be > 0.6 * le and be > 0.01:
                rs.append("合音重疊"); score -= P_["合音重疊"]
            if max(le, be) < quiet:
                rs.append("這裡幾乎沒有人聲"); score -= P_["這裡幾乎沒有人聲"]
        if i and units[i - 1]["line"] == u["line"] and u["start"] - units[i - 1]["start"] < 0.07:
            rs.append("和前一字擠在一起"); score -= P_["和前一字擠在一起"]
        u["conf"] = round(max(0.0, min(1.0, score)), 2)
        u["reasons"] = rs
    # 同一句歌詞在別處唱得好好的，這裡卻擠成不到一半的時間：歌詞多寫了一段，這版沒唱
    by: dict = {}
    for u in units:
        by.setdefault(u["line"], []).append(u)
    same: dict = {}
    for li, us in by.items():
        if len(us) >= 4:
            same.setdefault("".join(u["text"] for u in us), []).append((us[-1]["start"] - us[0]["start"], us))
    for group in same.values():
        longest = max(w for w, _ in group)
        for w, us in group:
            if longest > 1.0 and w < 0.5 * longest and (len(us) - 1) / max(w, 0.05) > 5.5:   # 每秒超過 5.5 個字才算擠
                us[0]["reasons"].append("這版可能沒唱這句")
                us[0]["conf"] = min(us[0]["conf"], 0.4)
    if not hints or agree < 0.7:
        return
    # 有同版本的線上歌詞可以對照：句子開頭對得上就不用因為「長音、分數低」再請使用者檢查；差很多的才標
    st, sure = _line_stat(units), {"這版可能沒唱這句", "和前一字擠在一起", "查不到讀音", "這裡幾乎沒有人聲"}
    seen = set()
    for u in units:
        h = hints.get(u["line"])
        if h is None:
            continue
        gap = abs(st[u["line"]][0] - h - off)
        if gap > 1.0 and u["line"] not in seen:
            u["reasons"].append("和線上歌詞的時間差很多")
            u["conf"] = min(u["conf"], 0.4)
        elif gap < 0.4 and u["conf"] < LOW and not sure & set(u["reasons"]):
            u["conf"] = LOW
        seen.add(u["line"])


def align(d: Path, lines: list[str], models: Path, notes: list, skip=(), progress=None,
          device: str | None = None, hints: dict | None = None) -> list[dict]:
    """整首對齊。回傳每個字 dict(line, pos, text, start, end, conf, reasons)。
    hints：{第幾句: 線上歌詞的秒數}，用來防止句子跑到別的地方。"""
    import torch
    prog = progress or (lambda s, p: None)
    ensure_pypinyin()
    ensure_model(models, prog)
    device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    prog("讀取人聲", 0.4)
    y = load_vocal(d)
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
    em = quiet_penalty(em, frame_s, d)
    skip = set(skip) | {i for i, l in enumerate(lines) if is_credit(l)}
    hints = {int(k): float(v) for k, v in (hints or {}).items() if int(k) not in skip}
    if hints:   # 線上歌詞比這個音檔長（版本比較短、結尾剪掉）：超出音檔的時間不能用
        hints = {k: v for k, v in hints.items() if v < len(y) / SR - 1.0}
    units, off, agree = align_with_hints(lambda w: force_align(em, frame_s, lines, models, device, skip=skip, windows=w),
                                         hints, len(y) / SR)
    refine(units, d, notes, hints, off, agree)
    return [{k: (round(v, 3) if isinstance(v, float) else v) for k, v in u.items() if k in
             ("line", "pos", "text", "start", "end", "conf", "reasons")} for u in units]
