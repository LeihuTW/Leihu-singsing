"""雷虎練唱台：本機伺服器。執行後用瀏覽器開 http://127.0.0.1:8765"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from pathlib import Path

from flask import Flask, abort, jsonify, request, send_file, send_from_directory

import claude_api as C
import pipeline as P
import share as SH
import score_sheet as SS   # 1.7：旋律譜匯出
import exporter as EX      # 2.3.0：匯出歌單、直播歌單回顧
import hotkeys as HK   # 2.0：自訂全域快捷鍵

VERSION = "2.5.0-test3"
HOST, PORT = "127.0.0.1", int(os.environ.get("LIANTAI_PORT", "8765"))
app = Flask(__name__, static_folder=str(P.ROOT / "static"), static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 1024 * 1024 * 1024
_SETTINGS_LOCK = threading.Lock()   # 設定檔、分類清單：讀出→修改→存回 之間不讓別的請求插進來


def _locked(fn):
    import functools

    @functools.wraps(fn)
    def wrap(*a, **k):
        with _SETTINGS_LOCK:
            return fn(*a, **k)
    return wrap


jobs = P.Jobs(live_safe=True, pipeline=True)   # 分離、分析、辨識：直播中暫停，不搶顯示卡
vjobs = P.Jobs()   # 移調／變速另外排隊：不會被分軌、評分卡住，也不會卡住它們


@app.errorhandler(P.UserError)
def user_error(e):
    return jsonify(error=str(e)), 400


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


class _QuietPolls(logging.Filter):
    """畫面每 1～5 秒會來問一次狀態，這些成功的例行請求不寫進 logs/app.log（不然一個月就幾十 MB，
    也蓋掉真正有用的訊息）。失敗的照樣記。"""
    QUIET = ('"GET /api/status', '"GET /api/overlay', '"POST /api/overlay', '"GET /api/hotkeys/', '"GET /static/',
             '"POST /api/duet/live', '"GET /api/timing/', '"POST /api/timing/state')

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        return not (any(q in msg for q in self.QUIET) and ('" 200 ' in msg or '" 304 ' in msg))


logging.getLogger("werkzeug").addFilter(_QuietPolls())


# ---------------------------------------------------------------- 狀態與設定

@app.get("/api/ping")
def ping():
    """桌面視窗用來確認伺服器已經起來（不做任何事，馬上回）。"""
    return jsonify(ok=True)


@app.get("/api/status")
def status():
    cfg = P.load_config()
    mods = P.module_status()
    q = cfg.get("karaoke_quality", "auto")
    hq = P.hq_status() if (q == "high" or (q == "auto" and mods.get("cuda"))) else None
    vq = cfg.get("vocal_quality", "auto")
    hqv = P.hqv_status() if (vq == "high" or (vq == "auto" and mods.get("cuda"))) else None
    if request.args.get("live") == "1":
        P.live_touch()
    live = P.live_status(cfg)
    live["holding"] = jobs.holding
    live["paused"] = jobs.paused
    return jsonify(version=VERSION, root=str(P.ROOT), modules=mods, cuda_note=P.CUDA_NOTE, hq=hq,
                   vram=(P.gpu_info(block=False) or {}).get("vram"), parallel_ok=P.parallel_ok(),
                   hq_model=P.HQ_KARAOKE, hqv=hqv, live=live, yt=bool(cfg.get("yt_enabled")),
                   claude_ready=bool(cfg.get("anthropic_api_key") or os.environ.get("ANTHROPIC_API_KEY")),
                   session_cost=C.summary()["session"]["cost_usd"],
                   remote=dict(REMOTE), yt_pause=dict(P.YT_PAUSE), update=dict(UPDATE), **_jobs_for_ui())


UI_QUEUE_SHOWN = 30


def _jobs_for_ui() -> dict:
    """畫面每秒會問一次進度。排隊的歌有好幾百首時，只送前 30 首（其餘只給數量），
    不然每秒都要傳、畫面也要重畫幾百列，介面會變得很卡。"""
    out, queued = [], 0
    for j in jobs.active() + vjobs.active():
        if j["status"] == "queued" and j["kind"] == "process":
            queued += 1
            if queued > UI_QUEUE_SHOWN:
                continue
        out.append(j)
    return {"jobs": out, "queued_total": queued}


@app.post("/api/youtube/resume")
def youtube_resume():
    """YouTube 限制解除後，繼續下載所有被暫停的歌。"""
    P.YT_PAUSE.update(on=False, reason="")
    n = 0
    for m in sorted(P.pending_downloads(), key=lambda m: m.get("created") or 0):
        if m["dl_state"] == "paused" and not _downloading(m["id"]):
            P.set_dl_state(P.song_dir(m["id"]), "queued")
            P.update_meta(P.song_dir(m["id"]), notes=[])
            yt_submit(m["id"], m["source_url"])
            n += 1
    return jsonify(resumed=n)


# 遠端開歌：本機的其他程式（例如點歌系統）請練唱畫面打開某首歌並切到指定 KEY。
# 練唱畫面輪詢 /api/status 時看到 seq 變了就照做。
REMOTE = {"seq": 0, "id": None, "key": 0}
_remote_lock = threading.Lock()


@app.before_request
def _local_only():
    """練唱台只給這台電腦自己的畫面和程式用。
    瀏覽器裡其他網站的網頁可以對 127.0.0.1 送出 POST（不需要預檢的簡單請求），
    不擋的話任何網站都能趁練唱台開著時改設定、加下載、清歌單；所以：
    1. Host 不是本機位址的一律拒絕（防 DNS rebinding）；
    2. 會改資料的請求（非 GET）如果帶了 Origin，必須是練唱台自己。"""
    host = (request.host or "").rsplit(":", 1)[0].strip("[]").lower()
    if host not in ("127.0.0.1", "localhost", "::1"):
        abort(403)
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("Origin")
        if origin and origin.rstrip("/").lower() not in (f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"):
            abort(403)
        # 2.3.0 搬移歌曲庫中：會寫進歌曲庫的操作先擋住（不然搬完會少掉這段時間的修改）
        if request.path in YT_GATED and not P.load_config().get("yt_enabled"):
            raise P.UserError("這個功能尚未開啟")
        if P.STORAGE["moving"] and request.method != "GET" and request.path.startswith(MOVE_BLOCK):
            raise P.UserError("正在搬移歌曲庫，搬完才能操作歌曲（大約幾分鐘，進度在處理清單）")


# 2.3.1：YouTube 下載、歌單批次匯入要先開啟（點左上標題五下）才能用
YT_GATED = ("/api/youtube", "/api/youtube/resolve", "/api/youtube/batch", "/api/youtube/sheet", "/api/sheet-template")
MOVE_BLOCK = ("/api/songs", "/api/youtube", "/api/batch", "/api/upgrade", "/api/categories", "/api/sheet")


@app.post("/api/remote/open")
def remote_open():
    # 只給本機程式呼叫：瀏覽器裡的網頁送出的請求一定帶 Origin，一律拒絕，
    # 避免任何網站趁你開著練唱台時切換歌曲
    if request.headers.get("Origin"):
        abort(403)
    body = request.get_json(force=True) or {}
    sid = body.get("id") or ""
    P.song_dir(sid)
    try:
        key = int(body.get("key", 0))
    except (TypeError, ValueError):
        raise P.UserError("KEY 格式不正確")
    if not -6 <= key <= 6:
        raise P.UserError("KEY 範圍是 ±6")
    with _remote_lock:
        REMOTE.update(seq=REMOTE["seq"] + 1, id=sid, key=key)
        return jsonify(seq=REMOTE["seq"])


UI_PREFS = P.ROOT / "ui_prefs.json"
UI_PREF_KEYS = {"masterVol", "micGain", "lastVol"}


@app.get("/api/ui-prefs")
def ui_prefs_get():
    """2.3.4：介面的音量設定（主音量、麥克風增益、各音軌音量），開程式時沿用上次關閉時的值。"""
    try:
        return jsonify(json.loads(UI_PREFS.read_text("utf-8")))
    except Exception:
        return jsonify({})


@app.post("/api/ui-prefs")
def ui_prefs_set():
    b = request.get_json(force=True) or {}
    try:
        cur = json.loads(UI_PREFS.read_text("utf-8")) if UI_PREFS.exists() else {}
    except Exception:
        cur = {}
    for k, v in b.items():
        if k in UI_PREF_KEYS:
            cur[k] = v
    P.atomic_write_text(UI_PREFS, json.dumps(cur, ensure_ascii=False))
    return jsonify(ok=True)


@app.get("/api/config")
def get_config():
    cfg = P.load_config()
    k = cfg.get("anthropic_api_key") or ""
    cfg["anthropic_api_key"] = (k[:7] + "…" + k[-4:]) if len(k) > 12 else ""
    cfg["has_key"] = bool(k or os.environ.get("ANTHROPIC_API_KEY"))
    return jsonify(cfg)


@app.post("/api/config")
@_locked
def set_config():
    body = request.get_json(force=True) or {}
    cfg = P.load_config()
    for k in P.DEFAULT_CONFIG:
        if k not in body:
            continue
        if k == "balance_usd":
            v = body[k]
            v = None if v in (None, "") else round(float(v), 2)
            if v != cfg.get("balance_usd"):
                cfg["balance_usd"], cfg["balance_set_at"] = v, (time.time() if v is not None else None)
            continue
        if k == "balance_set_at":
            continue
        if k == "anthropic_api_key":
            v = (body[k] or "").strip()
            if v == "" or "…" in v:
                if body.get("clear_key"):
                    cfg[k] = ""
                continue
            cfg[k] = v
        else:
            cfg[k] = body[k]
    P.save_config(cfg)
    return get_config()


# ---------------------------------------------------------------- 歌曲庫

@app.get("/api/songs")
def songs():
    out = P.list_songs()
    for m in out:   # 2.3.3：「精細處理排隊中」看實際的佇列，不只看歌曲資料裡的標記
        if m.get("fine_queued"):
            m["fine_queued"] = bool(jobs.find("process", m["id"], "fine"))
    return jsonify(out)


@app.get("/api/songs/search")
def songs_search():
    """歌曲庫搜尋：繁體、簡體互相找得到，另外列出歌名相近的歌。"""
    scope = request.args.get("scope", "all")
    return jsonify(P.search_songs(request.args.get("q", "")[:200], scope if scope in ("name", "lyrics", "all") else "all"))


@app.post("/api/songs")
def add_song():
    f = request.files.get("file")
    if not f or not f.filename:
        raise P.UserError("沒有收到檔案")
    P.LIB.mkdir(exist_ok=True)
    fd, name = tempfile.mkstemp(suffix=Path(f.filename).suffix, dir=P.LIB)
    os.close(fd)  # Windows 上檔案開著就無法搬移
    tmp = Path(name)
    f.save(tmp)
    sid = P.new_song(f.filename, tmp)
    cat = request.form.get("category") or None
    if cat in P.load_categories():
        P.update_meta(P.song_dir(sid), category=cat)
    steps = ["import", "separate", "pitch", "lyrics"]
    proc = P.process_song(sid, steps)

    def run(report, sid=sid):
        proc(report)
        try:
            after_process(sid)
        except Exception as e:   # 移調預跑等後續工作失敗，不影響這首歌已經處理好
            P.log_error("after_process", e)
    jid = jobs.submit("process", sid, run, label="all")
    return jsonify(id=sid, job=jid)


@app.post("/api/youtube")
def add_youtube():
    url = P.clean_youtube_url((request.get_json(force=True) or {}).get("url", ""))
    for m in P.list_songs():
        if m.get("source_url") != url:
            continue
        if m.get("steps", {}).get("import"):
            raise P.UserError(f"這首歌已經在歌曲庫裡：{m.get('title')}")
        if _downloading(m["id"]) or m.get("dl_state") == "queued":
            raise P.UserError(f"這首歌已經在下載佇列裡：{m.get('title')}")
        # 之前下載失敗或取消的同一首：直接用原本那一項重新下載，不另外多一項
        P.set_dl_state(P.song_dir(m["id"]), "queued")
        jid = yt_submit(m["id"], url)
        return jsonify(id=m["id"], job=jid, retried=True)
    sid = P.new_youtube_song(url)
    cat = (request.get_json(force=True) or {}).get("category") or None
    if cat in P.load_categories():
        P.update_meta(P.song_dir(sid), category=cat)
    jid = yt_submit(sid, url)
    return jsonify(id=sid, job=jid)


def prerender_key(sid: str) -> str | None:
    """這首歌有預設 KEY（例如表單的 -4）時，先把那個 KEY 的移調版本做好，打開就能直接唱。"""
    d = P.song_dir(sid)
    meta = P.read_meta(d)
    key = meta.get("key") or 0
    if not key or not meta.get("steps", {}).get("separate") or P.variant_ready(d, key, 1.0):
        return None
    label = f"{key}:1.0"
    return vjobs.find("variant", sid, label) or vjobs.submit(
        "variant", sid, lambda report: P.step_variant(d, key, 1.0, report), label=label)


def after_process(sid: str) -> None:
    """一首歌處理完：先做好預設 KEY 的移調版本；合音多的歌，依設定自動排一次精細處理（排在佇列最後）。"""
    meta = P.read_meta(P.song_dir(sid))
    if meta.get("fine_suggest") and not meta.get("fine_done") and P.load_config().get("auto_fine", True):
        queue_fine(sid)   # 精細處理完才做移調版本（重新分軌會清掉舊的移調版本）
    else:
        prerender_key(sid)


def queue_fine(sid: str) -> str:
    jid = jobs.find("process", sid, "fine")
    if jid:
        return jid
    P.update_meta(P.song_dir(sid), fine_queued=True)
    job = P.fine_job(sid, after=prerender_key)

    def run(report):
        try:
            job(report)
        except P.JobDeferred:
            raise   # 直播中先延後：還在佇列裡，標記保留
        except BaseException:
            P.update_meta(P.song_dir(sid), fine_queued=False)   # 失敗或取消：不要一直顯示「排隊中」
            raise
    return jobs.submit("process", sid, run, label="fine")


# ---------------------------------------------------------------- 佇列跨重開保存（2.3.3）
# 佇列只存在記憶體裡：以前重開練唱台，還在排的匯入、精細處理、最高品質、重新處理都會不見，
# 歌曲停在「旋律未完成」或一直顯示「排隊中」。現在每 3 秒把排隊中的工作（歌曲＋種類）存到檔案，
# 重開後照原本的順序排回去。YouTube 下載、主唱檢查、下播後補做高品質本來就會自己接續，不在這裡。
QUEUE_FILE = P.ROOT / "queue.json"
_QUEUE_READY = threading.Event()


def _restorable(label: str) -> bool:
    if label in ("all", "fine", "max", "upgrade"):
        return True
    parts = label.split(",") if label else []
    return bool(parts) and all(x in ("import", "separate", "pitch", "lyrics") for x in parts)


def _queue_snapshot() -> list[dict]:
    with jobs.lock:
        out, seen = [], set()
        order = [j for j in jobs.running] + [j for j, _ in jobs.pending]
        for jid in order:
            st = jobs.state.get(jid) or {}
            key = (st.get("song"), st.get("label"))
            if (st.get("kind") == "process" and st.get("song") and _restorable(st.get("label") or "")
                    and st.get("status") in ("queued", "running") and not st.get("cancel") and key not in seen):
                seen.add(key)
                out.append({"song": st["song"], "label": st["label"]})
        return out


def queue_saver() -> None:
    _QUEUE_READY.wait()
    last = None
    while True:
        try:
            snap = _queue_snapshot()
            if snap != last:
                P.atomic_write_text(QUEUE_FILE, json.dumps(snap, ensure_ascii=False))
                last = snap
        except Exception as e:
            P.log_error("queue_saver", e)
        time.sleep(3)


def _resubmit(sid: str, label: str) -> None:
    if not P.song_dir(sid).exists() or jobs.find("process", sid, label):
        return
    meta = P.read_meta(P.song_dir(sid))
    if label == "fine":
        if not meta.get("fine_done"):
            queue_fine(sid)
        return
    if label == "max":
        try:
            queue_max(sid)
        except P.UserError:
            pass   # 最高品質模型不在了：不排
        return
    if label == "upgrade":
        proc = P.process_song(sid, ["separate", "pitch"])

        def run(report, sid=sid, proc=proc):
            proc(report)
            prerender_key(sid)
        jobs.submit("process", sid, run, label="upgrade")
        return
    if label == "resume":
        submit_unfinished(sid, ["separate", "pitch"], label="resume")
        return
    if label == "all":
        steps = ["import", "separate", "pitch", "lyrics"]
        proc = P.process_song(sid, steps)

        def run(report, sid=sid, proc=proc):
            proc(report)
            try:
                after_process(sid)
            except Exception as e:
                P.log_error("after_process", e)
        jobs.submit("process", sid, run, label="all")
        return
    parts = label.split(",")
    if "import" not in parts and "lyrics" not in parts:
        submit_unfinished(sid, parts)   # 補做分離／旋律，做完沒歌詞的順便找線上歌詞
    else:
        jobs.submit("process", sid, P.process_song(sid, parts), label=label)


def restore_queue() -> None:
    """重開後把上次還在排的工作照順序排回去（只看 queue.json）。"""
    try:
        try:
            saved = json.loads(QUEUE_FILE.read_text("utf-8")) if QUEUE_FILE.exists() else []
        except Exception:
            saved = []
        n = 0
        for it in saved:
            try:
                _resubmit(str(it["song"]), str(it["label"]))
                n += 1
            except Exception as e:
                P.log_error("restore_queue", e)
        # 舊版留下的「精細處理排隊中」標記（佇列早就不見了）：清掉標記，不自動補排，
        # 免得一次冒出幾十首已經處理好的歌重跑；歌曲清單會改回「建議精細處理」按鈕，要做再按
        for m in P.list_songs():
            if m.get("fine_queued") and not jobs.find("process", m["id"], "fine"):
                P.update_meta(P.song_dir(m["id"]), fine_queued=False)
        if n:
            print(f"[job] 上次關掉時還在排的 {n} 個工作已重新排回佇列", flush=True)
    except Exception as e:
        P.log_error("restore_queue", e)
    finally:
        _QUEUE_READY.set()

def yt_submit(sid: str, url: str) -> str:
    return jobs.submit("process", sid, P.youtube_job(sid, url, after=after_process), label="youtube")


def prefetcher() -> None:
    """背景預先下載：佇列裡接下來的兩首 YouTube 歌，趁顯示卡在處理別首時先下載好。"""
    while True:
        time.sleep(3)
        try:
            if P.YT_PAUSE["on"]:
                continue
            for sid in jobs.upcoming("youtube", 2):
                P.prefetch_youtube(sid)
        except Exception as e:
            P.log_error("prefetcher", e)


def apply_sheet(sid: str, info: dict, batch_cat: str | None = None) -> None:
    """把表單的歌手、曲名、KEY、語言（＋分類）寫進歌曲資料。曲名有填就鎖住，下載完不會被 YouTube 標題蓋掉。"""
    d = P.song_dir(sid)
    meta = P.read_meta(d)
    ch: dict = {}
    if info.get("song"):
        ch.update(title=str(info["song"])[:120], title_locked=True)
    if info.get("artist"):
        ch["artist"] = str(info["artist"])[:80]
    if info.get("key") is not None:
        k = P.parse_key(info["key"])
        if k is not None and k != (meta.get("key") or 0):
            ch.update(key=k, key_set_at=time.time())
    if info.get("lang") in ("zh", "ja", "en", "ko", "yue"):
        ch["lyrics_language"] = info["lang"]
    cat = batch_cat or (info.get("category") if not meta.get("category") else None)
    if cat:
        with _SETTINGS_LOCK:
            cats = P.load_categories()
            if cat not in cats:
                P.save_categories(cats + [cat])
        ch["category"] = cat
    if ch:
        P.update_meta(d, **ch)
        if meta.get("dl_state"):   # 還沒下載完：歌名後面繼續標（排隊下載）等狀態
            P.set_dl_state(d, meta["dl_state"])


def _downloading(sid: str) -> bool:
    return any(j.get("song") == sid and j.get("status") in ("queued", "running") for j in jobs.active())


@app.post("/api/sheet-template")
def sheet_template():
    """批次加入的「下載範本」：把建議格式的歌單 .csv 存到「下載\雷虎練唱台」並在檔案總管裡顯示
    （視窗程式裡的網頁不能直接下載檔案）。Excel 開啟不會亂碼。"""
    out = P.downloads_dir() / P.APP_NAME / "歌單範本.csv"
    out.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(P.ROOT / "static" / "song-list-template.csv", out)
    if sys.platform == "win32":
        import subprocess
        subprocess.Popen(["explorer", "/select,", str(out)])
    return jsonify(path=str(out))


@app.post("/api/youtube/resolve")
def youtube_resolve():
    """批次匯入：把多行輸入（影片網址、歌單網址、歌手＋歌名）解析成影片清單，讓使用者確認。"""
    body = request.get_json(force=True) or {}
    lines = body.get("lines") or []
    if not isinstance(lines, list):
        raise P.UserError("格式不正確")
    if isinstance(body.get("sheet"), list):   # 匯入的表單：每一列直接對應，不經過文字框
        return jsonify(items=P.resolve_lines([], body["sheet"]))
    return jsonify(items=P.resolve_lines([str(x) for x in lines]))


@app.post("/api/youtube/batch")
def youtube_batch():
    """把確認好的影片依順序加入下載佇列。"""
    body = request.get_json(force=True) or {}
    cat = body.get("category") or None
    if cat not in P.load_categories():
        cat = None
    songs = [m for m in P.list_songs() if m.get("source_url")]
    existing = {m["source_url"] for m in songs
                if m.get("steps", {}).get("import") or m.get("dl_state") == "queued" or _downloading(m["id"])}
    retry = {m["source_url"]: m["id"] for m in songs if m["source_url"] not in existing}   # 失敗／取消過的
    added, skipped = [], 0
    updated = 0
    for it in (body.get("items") or [])[:P.BATCH_MAX]:
        sheet = it.get("sheet") if isinstance(it.get("sheet"), dict) else None
        if it.get("update") and sheet:   # 歌曲庫已經有的歌：只更新資訊，不重新下載
            try:
                apply_sheet(str(it["update"]), sheet, cat)
                prerender_key(str(it["update"]))
                updated += 1
            except Exception as e:
                P.log_error("batch update", e)
            continue
        try:
            url = P.clean_youtube_url(it.get("url", ""))
        except P.UserError:
            skipped += 1
            continue
        if url in existing:
            skipped += 1
            continue
        existing.add(url)
        if url in retry:   # 之前下載失敗或取消的同一首：用原本那一項重新下載
            sid = retry[url]
            if sheet:
                apply_sheet(sid, sheet, cat)
            P.set_dl_state(P.song_dir(sid), "queued")
            yt_submit(sid, url)
            added.append(sid)
            continue
        sid = P.new_youtube_song(url, str((sheet or {}).get("song") or it.get("title") or "")[:100])
        if sheet:
            apply_sheet(sid, sheet, cat)
        elif cat:
            P.update_meta(P.song_dir(sid), category=cat)
        yt_submit(sid, url)
        added.append(sid)
    return jsonify(added=len(added), skipped=skipped, updated=updated)


@app.post("/api/youtube/sheet")
def youtube_sheet():
    f = request.files.get("file")
    if not f:
        raise P.UserError("沒有收到檔案")
    data = f.read()
    if len(data) > 10_000_000:
        raise P.UserError("檔案太大")
    rows = P.read_sheet(data, f.filename or "")
    return jsonify(lines=[r["line"] for r in rows if r.get("line")], rows=rows)


@app.post("/api/songs/<sid>/mixdown")
def mixdown(sid):
    """隱藏功能：依目前的 KEY、速度、各軌音量（含音量標準化）匯出混音，例如去掉主唱的伴奏。"""
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    key, speed = _key_speed()
    if not P.variant_ready(d, key, speed):
        raise P.UserError("這個 KEY／速度的版本還沒準備好，請先播放一次再匯出")
    import numpy as np
    import soundfile as sf
    vol = body.get("vol") or {}
    gains = {k: min(2.0, max(0.0, float(vol.get(k, 1.0) or 0))) for k in P.STEMS}
    if not any(gains.values()):
        raise P.UserError("所有音軌都是靜音，沒有東西可以匯出")
    fmt = "wav" if body.get("fmt") == "wav" else "mp3"
    meta = P.read_meta(d)
    norm = P.norm_gain_db(meta, gains) if body.get("norm") else 0.0
    kname = f"KEY{key:+d}" if key else "原調"
    sname = f"_{int(round(speed * 100))}%" if abs(speed - 1) > 1e-3 else ""
    vname = "伴奏" if gains["lead"] == 0 else "混音"
    out = P.unique_path(P.downloads_dir() / P.APP_NAME / f"{_safe_name(meta.get('title', '歌曲'))[:50]}_{vname}_{kname}{sname}.{fmt}")

    def run(report):
        report("混音中", 0.2)
        vd = P.variant_dir(d, key, speed)
        parts, sr = [], P.SR
        for k, g in gains.items():
            if g <= 0:
                continue
            y, sr = sf.read(str(P.stem_path(vd, k)), dtype="float32", always_2d=True)
            y = y.T if y.shape[1] == 2 else np.repeat(y.T, 2, 0)
            parts.append(y * g)
        n = min(p.shape[1] for p in parts)
        mix = sum(p[:, :n] for p in parts) * (10 ** (norm / 20))
        mix = SH.peak_limit(mix, sr)
        report("輸出檔案", 0.7)
        out.parent.mkdir(parents=True, exist_ok=True)
        SH.export_audio(mix.astype(np.float32), sr, out)
    jid = jobs.submit("export", sid, run, label="mixdown")
    return jsonify(job=jid, file=str(out))


@app.post("/api/jobs/<jid>/move")
def job_move(jid):
    """調整排隊順序（往前／往後一個）。"""
    delta = int((request.get_json(force=True) or {}).get("delta") or 0)
    if not jobs.move(jid, delta):
        raise P.UserError("無法移動（可能已經開始處理）")
    return jsonify(ok=True)


@app.post("/api/jobs/<jid>/top")
def job_top(jid):
    """移到佇列最前面。"""
    if not jobs.to_front(jid):
        raise P.UserError("無法移動（可能已經開始處理）")
    return jsonify(ok=True)


_LOUD_BUSY: set = set()


def _refresh_loudness(sid: str) -> bool:
    """分軌改寫過、響度還是舊的：在背景重算。回傳是不是正在重算。"""
    d = P.song_dir(sid)
    if sid in _LOUD_BUSY:
        return True
    if P.read_meta(d).get("combo_lufs_sig") == P._stems_sig(d):
        return False
    _LOUD_BUSY.add(sid)

    def run():
        try:
            P.measure_stem_loudness(d)
        finally:
            _LOUD_BUSY.discard(sid)
    threading.Thread(target=run, daemon=True, name="loudness-refresh").start()
    return True


@app.get("/api/songs/<sid>/loudness")
def song_loudness(sid):
    """開歌時響度正在重算（loudness_stale）：畫面用這個問算好了沒，好了就換成新的音量。"""
    d = P.song_dir(sid)
    return jsonify(busy=sid in _LOUD_BUSY, combo_lufs=P.read_meta(d).get("combo_lufs"))


@app.get("/api/songs/<sid>")
def song(sid):
    d = P.song_dir(sid)
    meta = P.read_meta(d)
    if time.time() - (meta.get("last_opened") or 0) > 3600:   # 記下最近開過的時間（大量重新處理時常唱的先做）
        meta = P.update_meta(d, last_opened=time.time())
    if any(P.is_info_note(x) for x in meta.get("notes", [])):   # 2.4.1：打開練唱後，「已自動…」的說明就收掉
        P.dismiss_notes(d, info_only=True)
        meta = P.read_meta(d)
    if "acapella" not in meta and P.stem_path(d, "inst").exists() and P.stem_path(d, "lead").exists():
        meta = P.update_meta(d, acapella=P.is_acapella(d))   # 舊歌曲補上清唱判斷
    if meta.get("lufs") is None and meta.get("steps", {}).get("import"):
        meta = P.measure_loudness(d)   # 舊歌曲第一次開啟時補量響度（約 1 秒）
    if meta.get("steps", {}).get("separate"):
        if not meta.get("combo_lufs"):
            meta = P.measure_stem_loudness(d)   # 各音軌組合的響度（只算一次）
        else:
            meta["loudness_stale"] = _refresh_loudness(sid)   # 分軌後來變過：先用原本的數字開歌，在背景重算，不讓使用者等
    meta["norm_gain_db"] = P.norm_gain_db(meta)
    meta["norm_target"] = P.TARGET_LUFS
    meta["norm_range"] = [P.NORM_MIN_DB, P.NORM_MAX_DB]
    meta["takes"] = P.list_takes(d)
    return jsonify(meta)


@app.post("/api/songs/<sid>/notes/dismiss")
def dismiss_note(sid):
    """2.4.1：歌曲下方的說明按 ✕ 收掉。"""
    body = request.get_json(force=True) or {}
    n = P.dismiss_notes(P.song_dir(sid), texts=body.get("texts"))
    return jsonify(ok=True, removed=n)


@app.post("/api/notes/dismiss-all")
def dismiss_all_notes():
    """2.4.1：歌曲庫「⋯ › 清除所有歌曲的說明」：全部歌曲的說明一次收掉。"""
    n = 0
    for s in P.list_songs():
        try:
            n += P.dismiss_notes(P.song_dir(s["id"]))
        except Exception as e:
            P.log_error("dismiss_all_notes", e)
    return jsonify(ok=True, removed=n)


@app.patch("/api/songs/<sid>")
def rename(sid):
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    changes = {}
    if "title" in body:
        title = (body.get("title") or "").strip()
        if not title:
            raise P.UserError("歌名不能是空的")
        changes["title"] = title[:120]
    if "category" in body:
        cat = body.get("category") or None
        if cat and cat not in P.load_categories():
            raise P.UserError("找不到這個分類")
        changes["category"] = cat
    if "artist" in body:
        changes["artist"] = (body.get("artist") or "").strip()[:80]
    if "title" in body:
        changes["title_locked"] = True
    if "key" in body:   # 預設 KEY：打開這首歌時自動切到這個 KEY，並先做好移調版本
        k = P.parse_key(body.get("key"))
        changes.update(key=k or 0, key_set_at=time.time())
    if "lyrics_flag" in body:   # 歌詞待修標記（直播中發現不準先標起來，下播再處理）
        changes["lyrics_flag"] = bool(body.get("lyrics_flag"))
    if "lyrics_language" in body:   # 這首歌的辨識語言；null＝依設定
        v = body.get("lyrics_language")
        changes["lyrics_language"] = v if v in ("", "zh", "ja", "en", "ko", "yue") else None
    if isinstance(body.get("duet_parts"), list):   # 2.5.0 合唱：哪一句誰唱（0 一起、1 房主、2 對方），依歌詞文字記
        changes["duet_parts"] = [[str(x[0])[:200], int(x[1])] for x in body["duet_parts"][:600]
                                 if isinstance(x, list) and len(x) == 2 and x[1] in (0, 1, 2)]
    meta = P.update_meta(d, **changes)
    if "key" in changes:
        prerender_key(sid)
    return jsonify(meta)


@app.delete("/api/songs/<sid>")
def delete_song(sid):
    d = P.song_dir(sid)
    shutil.rmtree(d)
    return jsonify(ok=True)


@app.post("/api/songs/<sid>/process")
def reprocess(sid):
    P.song_dir(sid)
    steps = (request.get_json(force=True) or {}).get("steps") or ["separate", "pitch", "lyrics"]
    steps = [s for s in steps if s in ("import", "separate", "pitch", "lyrics")]
    body = request.get_json(force=True) or {}
    if "vocal_mode" in body:   # 合唱模式：旋律與辨識改用主唱＋合音（多人輪流唱的歌）
        P.update_meta(P.song_dir(sid), vocal_mode="all" if body["vocal_mode"] == "all" else None,
                      vocal_mode_user=True, vocal_mode_auto=None)   # 使用者自己選的：之後不再自動切換
    if body.get("max_quality"):
        return jsonify(job=queue_max(sid))
    label = ",".join(steps)
    jid = jobs.find("process", sid, label) or jobs.submit("process", sid, P.process_song(sid, steps), label=label)
    return jsonify(job=jid)


def queue_max(sid: str) -> str:
    """1.6.5：用最高品質重新分離人聲（高品質模型＋最精細設定），再重新分析旋律、重新辨識歌詞。
    合唱、合音多的歌，標準處理常把合音算進主唱，旋律線和辨識都會亂；這個選項最慢但最乾淨。
    目前使用的線上／匯入歌詞不會被覆蓋（辨識結果另外保存，可以在歌詞面板切換）。"""
    if not P.hq_ready():
        P.start_hq_download()
        raise P.UserError("最高品質的分離模型（約 900 MB）還在下載，進度顯示在歌曲庫上方，下載完成後再按一次")
    jid = jobs.find("process", sid, "max")
    if jid:
        return jid
    proc = P.process_song(sid, ["separate", "pitch", "lyrics"],
                          cfg_override={"karaoke_quality": "high", "karaoke_overlap": 4})

    def run(report):
        proc(report)
        P.update_meta(P.song_dir(sid), fine_suggest=False, fine_done=True, fine_queued=False)
        try:
            prerender_key(sid)   # 重新分軌會清掉舊的移調版本，重做預設 KEY 的版本
        except Exception as e:
            P.log_error("queue_max prerender", e)
    return jobs.submit("process", sid, run, label="max")


@app.post("/api/songs/<sid>/sheet")
def export_sheet(sid):
    """1.7：把旋律＋歌詞畫成一頁頁的圖片（旋律譜），存到下載資料夾。"""
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    meta = P.read_meta(d)
    body.setdefault("title", meta.get("title", ""))
    layout = "A4" if body.get("layout") == "a4" else "手機"
    folder = P.unique_path(P.downloads_dir() / P.APP_NAME / f"{SS.safe_name(meta.get('title', '旋律譜'))} 旋律譜（{layout}）")
    files, tonic = SS.render(d, body, folder)
    return jsonify(files=[str(f) for f in files], folder=str(folder), tonic=tonic)


@app.get("/api/songs/<sid>/pitch")
def pitch(sid):
    d = P.song_dir(sid)
    p = d / "pitch.json"
    if not p.exists():
        raise P.UserError("這首歌還沒分析旋律")
    return send_file(p, mimetype="application/json", max_age=0)


@app.get("/api/songs/<sid>/lyrics")
def get_lyrics(sid):
    d = P.song_dir(sid)

    meta = P.read_meta(d)

    def rd(n):
        if not (d / n).exists():
            return ""
        t = (d / n).read_text("utf-8")
        if n == "lyrics_auto.lrc" or (n == "lyrics.lrc" and meta.get("lyrics_source") in (None, "whisper")):
            c = P.strip_hallucinations(t)   # 辨識結果裡「優優獨播劇場」之類的幻覺句子
            if c != t:
                P.atomic_write_text(d / n, c)
                t = c
        if P.is_japanese(t):   # 1.5 以前把日文歌詞轉成了台灣繁體（来→來）：改回日文字形並存回去
            j = P.tw_to_ja(t)
            if j != t:
                P.atomic_write_text(d / n, j)
                t = j
        return t
    lrc = rd("lyrics.lrc")
    lang = P.lyrics_language(lrc, meta.get("language"))
    if lang != meta.get("language"):
        P.update_meta(d, language=lang)
    meta = P.read_meta(d)
    return jsonify(lrc=lrc, auto=rd("lyrics_auto.lrc"), online=rd("lyrics_online.lrc"),
                   source=meta.get("lyrics_source"), online_info=meta.get("lyrics_online"),
                   unreliable=not P.recognition_reliable(meta),
                   recognized=meta.get("lyrics_recognized") is not False or (d / "lyrics_auto.lrc").exists(),
                   reasons=(meta.get("lyrics_quality") or {}).get("reasons", []),
                   language=meta.get("language"), song_language=meta.get("lyrics_language"),
                   align_method=meta.get("align_method"), aligned_at=meta.get("aligned_at"),
                   kana_fix=meta.get("kana_fix") or {}, kana_at=meta.get("kana_at") or {})


@app.post("/api/furigana")
def furigana():
    """日文歌詞的假名標音。字典還沒裝好時先在背景安裝，回傳安裝狀態。"""
    lines = [str(x)[:300] for x in ((request.get_json(force=True) or {}).get("lines") or [])][:500]
    if not P.kana_ready():
        P.start_kana_install()
        return jsonify(state=P.kana_status())
    out = {}
    for t in dict.fromkeys(lines):
        try:
            out[t] = P.furigana(t)
        except Exception as e:
            P.log_error("furigana", e)
            out[t] = None
    return jsonify(state={"state": "ready"}, ruby=out)


@app.post("/api/songs/<sid>/kana")
def set_kana(sid):
    """修改這首歌某個漢字的讀音（每首歌各自記住）；讀音空白＝恢復。
    at：只改這一處（那句歌詞＋第幾次出現＋第幾個字，2.3.3）；沒有 at＝整首歌同字都套用。
    clear_keys：整首套用時，把這個字先前「只改這一處」的設定一起清掉，整首才會一致。"""
    b = request.get_json(force=True) or {}
    base, reading = str(b.get("base") or "").strip()[:40], str(b.get("reading") or "").strip()[:80]
    at = str(b.get("at") or "")[:600]
    if not base and not at:
        raise P.UserError("缺少要修改的字")
    d = P.song_dir(sid)
    with P._META_LOCK:   # 讀出到寫回之間不讓別的執行緒改這首歌的資料
        meta = P.read_meta(d)
        fix = meta.get("kana_fix") or {}
        pos = meta.get("kana_at") or {}
        if at:
            if reading:
                pos[at] = reading
            else:
                pos.pop(at, None)
        else:
            if reading:
                fix[base] = reading
            else:
                fix.pop(base, None)
            for k in b.get("clear_keys") or []:   # 這個字先前「只改這一處」的設定（前端算好位置）
                pos.pop(str(k), None)
        meta["kana_fix"], meta["kana_at"] = fix, pos
        P.write_meta(d, meta)
    return jsonify(kana_fix=fix, kana_at=pos)


@app.post("/api/songs/<sid>/lyrics/use")
def use_lyrics(sid):
    """切換目前使用的歌詞：辨識結果或線上歌詞（兩份各自保存，切換不會互相覆蓋）。"""
    d = P.song_dir(sid)
    which = (request.get_json(force=True) or {}).get("which")
    src = {"auto": "lyrics_auto.lrc", "online": "lyrics_online.lrc"}.get(which)
    if not src or not (d / src).exists():
        raise P.UserError("沒有這份歌詞")
    lrc = (d / src).read_text("utf-8")
    P.atomic_write_text(d / "lyrics.lrc", lrc)
    with P._META_LOCK:   # 讀出到寫回之間不讓別的執行緒改這首歌的資料
        meta = P.read_meta(d)
        meta["lyrics_source"] = "online" if which == "online" else "whisper"
        meta["lyrics_pending"] = False
        meta["steps"]["lyrics"] = True
        P.write_meta(d, meta)
    return jsonify(lrc=lrc, source=meta["lyrics_source"])


@app.put("/api/songs/<sid>/lyrics")
def put_lyrics(sid):
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    lrc = body.get("lrc", "")
    P.atomic_write_text(d / "lyrics.lrc", lrc)
    with P._META_LOCK:   # 讀出到寫回之間不讓別的執行緒改這首歌的資料
        meta = P.read_meta(d)
        meta["steps"]["lyrics"] = bool(lrc.strip())
        if meta.get("lyrics_source") == "online" and lrc.strip():
            P.atomic_write_text(d / "lyrics_online.lrc", lrc)   # 調整線上歌詞的時間：存回線上歌詞那一份
        elif not (body.get("aligned") and meta.get("lyrics_source") in ("aligned", "claude")):
            # aligned＝自動對齊完成後畫面自己存的那一次，不算手動改過
            if meta.get("lyrics_source") not in ("aligned", "claude", "manual") or not lrc.strip():
                meta.pop("align_method", None)   # 換過別的歌詞：以前的對齊紀錄不算數
                meta.pop("aligned_at", None)
            meta["lyrics_source"] = "manual"
        if lrc.strip():
            meta["notes"] = [x for x in meta.get("notes", []) if "歌詞辨識沒有完成" not in x]
        P.write_meta(d, meta)
    return jsonify(ok=True)


# ---------------------------------------------------------------- 音訊與移調

def _key_speed():
    try:
        key = int(request.args.get("key", request.json.get("key", 0) if request.is_json else 0))
        speed = float(request.args.get("speed", request.json.get("speed", 1) if request.is_json else 1))
    except (TypeError, ValueError):
        raise P.UserError("KEY 或速度格式不正確")
    if not -6 <= key <= 6 or not 0.5 <= speed <= 1.5:
        raise P.UserError("KEY 範圍是 ±6，速度範圍是 50%–150%")
    return key, round(speed, 2)


_VARIANT_USED: dict[str, float] = {}   # 歌曲編號 → 最近一次用到移調／變速版本的時間（清理時不刪正在用的）


def _no_store(resp):
    """音檔本來就在這台電腦上：不要讓內建瀏覽器再存一份到自己的快取（每開一首歌會多寫幾十 MB）。"""
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/api/songs/<sid>/variant")
def variant(sid):
    d = P.song_dir(sid)
    key, speed = _key_speed()
    _VARIANT_USED[sid] = time.time()
    if P.variant_ready(d, key, speed):
        return jsonify(ready=True)
    label = f"{key}:{speed}"
    vjobs.cancel_queued("variant", sid, label)   # 連按時，中間不要的 KEY 不用再算
    jid = vjobs.find("variant", sid, label) or vjobs.submit(
        "variant", sid, lambda report: P.step_variant(d, key, speed, report), label=label)
    return jsonify(ready=False, job=jid)


@app.post("/api/songs/<sid>/fine")
def song_fine(sid):
    """手動排一次精細處理（最精細的主唱分離＋重新分析旋律）。"""
    P.song_dir(sid)
    return jsonify(job=queue_fine(sid))


@app.get("/api/storage")
def storage():
    return jsonify(P.storage_report())


@app.post("/api/storage/compact")
def storage_compact():
    """把舊歌曲的 WAV 分軌轉成 FLAC（無損）、刪掉不需要的原始檔。排進處理佇列，和處理歌曲不會同時進行。"""
    j = jobs.find("process", "", "compact")
    if j:
        return jsonify(job=j)
    busy = lambda sid: any(x.get("song") == sid and x.get("status") in ("queued", "running") for x in vjobs.active())
    jid = jobs.submit("process", "", lambda report: P.compact_library(report, busy), label="compact")
    return jsonify(job=jid)


@app.get("/api/songs/<sid>/audio/<stem>")
def audio(sid, stem):
    d = P.song_dir(sid)
    if stem not in P.STEMS + ("mix",):
        abort(404)
    key, speed = _key_speed()
    base = d if stem == "mix" else P.variant_dir(d, key, speed)
    p = P.stem_path(base, stem)
    if not p.exists():
        abort(404)
    _VARIANT_USED[sid] = time.time()
    return _no_store(send_file(p, mimetype="audio/flac" if p.suffix == ".flac" else "audio/wav", conditional=True, max_age=0))


@app.get("/api/debug/stacks")
def debug_stacks():
    """疑難排解用：列出每個執行緒目前停在哪一行。"""
    import traceback as tb
    names = {t.ident: t.name for t in threading.enumerate()}
    out = []
    for tid, frame in sys._current_frames().items():
        out.append(f"--- {names.get(tid, tid)}\n" + "".join(tb.format_stack(frame)[-12:]))
    return app.response_class("\n".join(out), mimetype="text/plain; charset=utf-8")


@app.post("/api/jobs/<jid>/cancel")
def job_cancel(jid):
    """停止處理（例如歌詞辨識卡很久）。已經完成的步驟會保留。"""
    q = jobs if jobs.get(jid) else vjobs
    if not q.cancel(jid):
        raise P.UserError("這個工作已經結束了")
    j = q.get(jid) or {}
    if j.get("label") == "youtube":   # 還在排隊的 YouTube 下載被取消：歌名標成「已取消下載」，之後可以重新下載
        try:
            d = P.song_dir(j["song"])
            if not P.read_meta(d).get("steps", {}).get("import"):
                P.set_dl_state(d, "cancelled")
        except Exception:
            pass
    return jsonify(ok=True)


def submit_unfinished(sid: str, steps: list[str], label: str = "") -> str:
    """2.3.5：補做沒處理完的歌（分離、旋律），做完如果還沒有歌詞，就上網找歌詞並套用最相符的版本。
    以前重開練唱台時佇列不會保存，匯入到一半的歌會一直停在「旋律未完成」「無歌詞」。"""
    proc = P.process_song(sid, steps)

    def run(report, sid=sid, proc=proc):
        proc(report)
        d = P.song_dir(sid)
        meta = P.read_meta(d)
        if not (d / "lyrics.lrc").exists() and not meta.get("lyrics_source") and not meta.get("lyrics_pending"):
            try:
                P.search_lyrics_later(d, P.load_config(), apply_first=True)
            except Exception as e:
                P.log_error("search_lyrics_later", e)
        prerender_key(sid)
    return jobs.submit("process", sid, run, label=label or ",".join(steps))


@app.post("/api/songs/<sid>/prioritize")
def prioritize(sid):
    """2.1.1「優先處理」：這首歌排到處理佇列最前面。
    已經在排隊 → 移到最前面；還沒排（沒下載完、沒分離完、旋律沒分析完、還沒升級高品質）→ 補排並放最前面。"""
    d = P.song_dir(sid)
    meta = P.read_meta(d)
    mine = [j for j in jobs.active() if j.get("song") == sid and j.get("kind") == "process"]
    if any(j["status"] == "running" for j in mine):
        raise P.UserError("這首正在處理中")
    for j in mine:
        if j["status"] == "queued" and jobs.to_front(j["id"]):
            return jsonify(job=j["id"], what="moved")
    st = meta.get("steps") or {}
    if not st.get("import"):
        url = meta.get("source_url")
        if not url:
            raise P.UserError("這首歌沒有音檔，請重新匯入")
        P.YT_PAUSE.update(on=False, reason="")
        P.set_dl_state(d, "queued")
        jid = yt_submit(sid, url)
        what = "download"
    elif not st.get("separate") or not st.get("pitch"):
        steps = [s for s in ("separate", "pitch") if not st.get(s)]
        if not st.get("separate"):
            steps = ["separate", "pitch"]
        jid = submit_unfinished(sid, steps)
        what = "process"
    elif meta.get("separation") == "uvr" and meta.get("vocal_model") != "bs_roformer" \
            and P.hqv_ready() and P.vocal_model(P.load_config()) == P.HQ_VOCAL:
        jid = jobs.submit("process", sid, P.process_song(sid, ["separate", "pitch"]), label="upgrade")
        what = "upgrade"
    else:
        raise P.UserError("這首已經處理完成，不需要再處理")
    jobs.to_front(jid)
    return jsonify(job=jid, what=what)


@app.post("/api/songs/<sid>/redownload")
def redownload(sid):
    """下載失敗或取消的 YouTube 歌曲，重新排隊下載。"""
    d = P.song_dir(sid)
    meta = P.read_meta(d)
    url = meta.get("source_url")
    if not url or meta.get("steps", {}).get("import"):
        raise P.UserError("這首歌不需要重新下載")
    P.YT_PAUSE.update(on=False, reason="")   # 使用者手動重試：解除暫停
    if any(j.get("song") == sid and j.get("status") in ("queued", "running") for j in jobs.active()):
        raise P.UserError("這首歌已經在下載佇列裡")
    P.set_dl_state(d, "queued")
    jid = yt_submit(sid, url)
    return jsonify(job=jid)


def resume_downloads() -> None:
    """程式關掉時還在排隊的 YouTube 下載，重新開啟後自動接著排隊（失敗、取消的不會自動重試）。"""
    try:
        for m in sorted(P.pending_downloads(), key=lambda m: m.get("created") or 0):
            if m["dl_state"] == "queued":
                yt_submit(m["id"], m["source_url"])
    except Exception as e:
        P.log_error("resume_downloads", e)


@app.get("/api/jobs/<jid>")
def job(jid):
    q = jobs if jobs.get(jid) else vjobs
    j = q.get(jid)
    if not j:
        abort(404)
    j["ahead"] = q.position(jid)
    return jsonify(j)


# ---------------------------------------------------------------- 錄音

@app.post("/api/songs/<sid>/takes")
def add_take(sid):
    d = P.song_dir(sid)
    f = request.files.get("file")
    if not f:
        raise P.UserError("沒有收到錄音")
    td = d / "takes"
    td.mkdir(exist_ok=True)
    tid = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
    f.save(td / f"{tid}.wav")
    info = {
        "id": tid, "created": time.time(), "status": "scoring",
        "start": float(request.form.get("start", 0)),
        "key": int(request.form.get("key", 0)),
        "speed": float(request.form.get("speed", 1)),
        "duration": float(request.form.get("duration", 0)),
    }
    P.atomic_write_text(td / f"{tid}.json", json.dumps(info, ensure_ascii=False))
    jid = jobs.submit("take", sid, lambda report: _score(d, tid, report), label=tid)
    return jsonify(id=tid, job=jid)


def _score(d, tid, report):
    """評分；失敗時把原因寫回錄音資料，畫面才不會一直停在「評分中」。"""
    try:
        P.score_take(d, tid, report)
    except Exception as e:
        j = d / "takes" / f"{tid}.json"
        try:
            info = json.loads(j.read_text("utf-8"))
            info.update(status="error", error=f"評分失敗：{e}")
            P.atomic_write_text(j, json.dumps(info, ensure_ascii=False))
        except Exception:
            pass
        raise


def _take_paths(sid, tid):
    d = P.song_dir(sid)
    if not all(c.isalnum() or c == "-" for c in tid):
        abort(404)
    return d, d / "takes" / f"{tid}.json", d / "takes" / f"{tid}.wav"


@app.get("/api/songs/<sid>/takes/<tid>")
def get_take(sid, tid):
    _, j, _ = _take_paths(sid, tid)
    if not j.exists():
        abort(404)
    return send_file(j, mimetype="application/json", max_age=0)


@app.post("/api/songs/<sid>/takes/<tid>/rescore")
def rescore_take(sid, tid):
    d, j, w = _take_paths(sid, tid)
    if not (j.exists() and w.exists()):
        abort(404)
    jid = jobs.find("take", sid, tid) or jobs.submit("take", sid, lambda report: _score(d, tid, report), label=tid)
    return jsonify(job=jid)


# ---------------------------------------------------------------- 匯出／分享錄音（1.4）

def _share_opts():
    b = request.get_json(force=True) or {}
    def num(k, lo, hi):
        try:
            return max(lo, min(hi, float(b.get(k, 0))))
        except (TypeError, ValueError):
            return 0.0
    return {"vocal_db": num("vocal_db", -40, 12), "back_db": num("back_db", -40, 6), "inst_db": num("inst_db", -40, 6),
            "reverb": b.get("reverb") if b.get("reverb") in SH.REVERB else "light", "polish": bool(b.get("polish", True)),
            "formats": [f for f in (b.get("formats") or ["mp3"]) if f in ("mp3", "wav", "mp4", "png")] or ["mp3"],
            "range": "take" if b.get("range") == "take" else "full"}


def _need_variant(d, sid, tid):
    """匯出要用錄音當時的 KEY／速度版本；還沒有就先排隊產生。"""
    info = SH.load_take(d, tid)
    key, speed = SH.variant_needed(d, info)
    _VARIANT_USED[sid] = time.time()
    if P.variant_ready(d, key, speed):
        return None
    label = f"{key}:{speed}"
    return vjobs.find("variant", sid, label) or vjobs.submit(
        "variant", sid, lambda report: P.step_variant(d, key, speed, report), label=label)


@app.post("/api/songs/<sid>/takes/<tid>/mixprep")
def take_mixprep(sid, tid):
    """即時試聽用：回傳處理好的人聲（和伴奏一樣長）、合音／伴奏的網址，以及自動平衡的建議音量。"""
    d, _, _ = _take_paths(sid, tid)
    need = _need_variant(d, sid, tid)
    if need:
        return jsonify(need_job=need)
    opts = _share_opts()
    info = SH.load_take(d, tid)
    key, speed = SH.variant_needed(d, info)
    back = P.stem_path(P.variant_dir(d, key, speed), "back")
    sr, n = sf_info(back)
    tag = f"v2_{int(opts['polish'])}_{opts['reverb']}"   # v2：1.4.9 改了人聲處理，舊的暫存要重做
    vp = d / "takes" / f"{tid}.vocal_{tag}.wav"
    if not vp.exists():
        for old in (d / "takes").glob(f"{tid}.vocal_*.wav"):
            old.unlink(missing_ok=True)
        P.write_wav(vp, SH.vocal_track(d, tid, opts, sr, n), sr)
    q = f"key={key}&speed={speed}"
    start = (float(info.get("start", 0)) + float(info.get("offset", 0))) / speed
    return jsonify(vocal=f"/api/songs/{sid}/takes/{tid}/vocal/{tag}?t={int(vp.stat().st_mtime)}",
                   back=f"/api/songs/{sid}/audio/back?{q}", inst=f"/api/songs/{sid}/audio/inst?{q}",
                   start=round(start, 3), key=key, speed=speed, master_db=SH.master_db(d, key, speed),
                   balance=SH.suggest_balance(d, tid, opts) if request.args.get("balance") else None)


def sf_info(path):
    import soundfile as sf
    i = sf.info(str(path))
    return i.samplerate, i.frames


@app.get("/api/songs/<sid>/takes/<tid>/vocal/<tag>")
def take_vocal(sid, tid, tag):
    d, _, _ = _take_paths(sid, tid)
    p = d / "takes" / f"{tid}.vocal_{tag}.wav"
    if not all(c.isalnum() or c == "_" for c in tag) or not p.exists():
        abort(404)
    return _no_store(send_file(p, mimetype="audio/wav", max_age=0))


@app.post("/api/songs/<sid>/takes/delete")
def delete_takes(sid):
    """批次刪除錄音。"""
    ids = (request.get_json(force=True) or {}).get("ids") or []
    n = 0
    for tid in ids:
        _, j, w = _take_paths(sid, str(tid))
        for f in [j, w, *w.parent.glob(f"{tid}.*.wav")]:
            f.unlink(missing_ok=True)
        n += 1
    return jsonify(deleted=n)


@app.post("/api/songs/<sid>/takes/<tid>/preview")
def take_preview(sid, tid):
    d, j, w = _take_paths(sid, tid)
    need = _need_variant(d, sid, tid)
    if need:
        return jsonify(need_job=need)
    y, sr, _ = SH.mix_take(d, tid, _share_opts())
    P.write_wav(d / "takes" / f"{tid}.preview.wav", y, sr)
    return jsonify(url=f"/api/songs/{sid}/takes/{tid}/preview.wav?t={int(time.time() * 1000)}")


@app.get("/api/songs/<sid>/takes/<tid>/preview.wav")
def take_preview_file(sid, tid):
    d, _, _ = _take_paths(sid, tid)
    p = d / "takes" / f"{tid}.preview.wav"
    if not p.exists():
        abort(404)
    return _no_store(send_file(p, mimetype="audio/wav", max_age=0))


@app.post("/api/songs/<sid>/takes/<tid>/export")
def take_export(sid, tid):
    d, _, _ = _take_paths(sid, tid)
    opts = _share_opts()
    if opts["formats"] != ["png"]:   # 只匯出成績卡不需要伴奏
        need = _need_variant(d, sid, tid)
        if need:
            return jsonify(need_job=need)
    SH.load_take(d, tid)
    title = P.read_meta(d).get("title", "我的演唱")
    base = P.downloads_dir() / P.APP_NAME / f"{_safe_name(title)[:50]}_我的演唱_{tid[:13]}"
    sib = ["." + f for f in ("wav", "mp3", "mp4") if f in opts["formats"]] + (["_成績卡.png"] if "png" in opts["formats"] else [])
    stem, n = base.name, 2   # 副檔名直接接在後面：歌名可能有「.」（No.1），用 with_suffix 會被切掉
    while any(base.with_name(base.name + s).exists() for s in sib):   # 同一次錄音匯出過：加上編號，不覆蓋上次的
        base = base.with_name(f"{stem} ({n})")
        n += 1
    files = [str(base.with_name(base.name + s)) for s in reversed(sib)]
    jid = jobs.submit("export", sid, lambda report: SH.export_take(d, tid, opts, base, report), label=tid)
    return jsonify(job=jid, files=files)


@app.get("/api/songs/<sid>/takes/<tid>/audio")
def take_audio(sid, tid):
    _, _, w = _take_paths(sid, tid)
    if not w.exists():
        abort(404)
    return send_file(w, mimetype="audio/wav", conditional=True, max_age=0)


@app.delete("/api/songs/<sid>/takes/<tid>")
def delete_take(sid, tid):
    _, j, w = _take_paths(sid, tid)
    j.unlink(missing_ok=True)
    w.unlink(missing_ok=True)
    for f in w.parent.glob(f"{tid}.*.wav"):   # 試聽用的暫存人聲
        f.unlink(missing_ok=True)
    return jsonify(ok=True)


# ---------------------------------------------------------------- Claude（需要連線）

def _ref_lines(body) -> list[str]:
    ref = ((body or {}).get("text") or "").strip()
    lines = [l.strip() for l in ref.splitlines() if l.strip()]
    if not lines:
        raise P.UserError("先貼上正確的歌詞")
    return lines


@app.post("/api/songs/<sid>/claude/align")
def claude_align(sid):
    """把使用者貼的正確歌詞對到歌聲上。
    2.4.3 精準版：Claude 直接逐字配對——正確歌詞的每個字對到辨識結果的第幾個字
    （同音錯字、漏聽、斷句不同、這個版本沒唱的句子都由 Claude 判斷），程式再用那個字的時間、對準主唱開口。
    用比較強的模型並讓它先想清楚：比較貴（一首約台幣十元上下）也比較久（一兩分鐘），但不用再花時間手動修。"""
    d = P.song_dir(sid)
    ref_lines = _ref_lines(request.get_json(force=True))
    meta = P.read_meta(d)
    words = P.load_words(d)
    if not words:
        raise P.UserError("這首還沒有逐字的辨識結果：先按一次「本機對齊」（會順便重新聽一次），再用 Claude 校正")
    stream, stimes = P.word_stream(words)
    n = len(ref_lines)
    # 辨識結果：照停頓分段，每個字都有編號和秒數
    rec, cur, last = [], [], None
    for j, (ch, t) in enumerate(zip(stream, stimes)):
        if cur and t - last > 0.8:
            rec.append(cur); cur = []
        cur.append(f"{j + 1}{ch}@{t:.2f}")
        last = t
    if cur:
        rec.append(cur)
    # 正確歌詞：每句的字也編號（標點、空白不算）
    lyr = []
    for i, line in enumerate(ref_lines):
        us = P._unit_spans(line)
        lyr.append(f"第{i + 1}句：{line}\n　字：" + " ".join(f"{k + 1}{line[pos:pos + max(1, len(u))]}" for k, (pos, u) in enumerate(us)))
    online = ""
    f = d / "lyrics_online.lrc"
    if f.exists():
        try:
            rows = [l for l in P.parse_lrc(f.read_text("utf-8")) if l.get("t") is not None]
            if rows:
                online = ("\n\n資料三：網路上找到的歌詞時間（可能是別的版本、時間也可能不準，只能參考）：\n"
                          + "\n".join(f"{l['t']:.2f}\t{l['text']}" for l in rows))
        except Exception:
            pass
    tool = {
        "name": "align_chars",
        "description": "回傳正確歌詞每一句的逐字配對。lines 的數量和順序必須和正確歌詞相同。",
        "input_schema": {
            "type": "object",
            "properties": {
                "lines": {"type": "array", "minItems": n, "maxItems": n, "items": {
                    "type": "object",
                    "properties": {
                        "sung": {"type": "boolean", "description": "這個錄音裡有沒有唱這句（別的版本才有、這版沒唱的句子填 false）"},
                        "anchors": {"type": "array", "items": {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 2},
                                    "description": "[這句的第幾個字, 辨識結果的編號]，照順序，能確定的字都要給"},
                        "start": {"type": ["number", "null"], "description": "沒有任何配對時，這句大概從幾秒開始唱（推估）；有配對就填 null"},
                    },
                    "required": ["sung", "anchors", "start"],
                }},
                "notes": {"type": "string", "description": "給使用者看的簡短說明（例如哪幾句這版沒唱、哪裡聽不清楚），繁體中文，沒有就空字串"},
            },
            "required": ["lines", "notes"],
        },
    }
    prompt = (
        "你在幫歌曲練唱工具，把正確歌詞「逐字」對到歌聲上。\n"
        "資料一是語音辨識從主唱人聲聽到的字，照停頓分成一段一段，每個字寫成「編號+字@秒數」。"
        "辨識常見的錯：同音或近音錯字（例如「與」聽成「雨」、「醉」聽成「嘴」）、簡體字、漏聽、"
        "把前奏或間奏的雜音聽成字、合音很重的副歌聽不清楚。\n"
        "資料二是正確歌詞，每句的字也有編號。\n\n"
        "請為正確歌詞的每一句，找出每個字是辨識結果的哪一個字，回傳 [這句的第幾個字, 辨識結果的編號]：\n"
        "1. 完全一樣、簡繁不同、同音近音的錯字，只要位置合理都算配對；能配的字盡量都配，尤其是每句的第一個字。\n"
        "2. 整首要照演唱順序：辨識編號只能越來越大；副歌重複時要對到各自那一次，不要都對到第一次。\n"
        "3. 前奏、間奏裡零星聽到的字（例如歌還沒開始就出現的「那個」）不要拿來配。\n"
        "4. 一句唱到一半停很久是正常的（兩句被寫成一句），不要因此把前半句丟掉。\n"
        "5. 這個錄音沒唱的句子（歌詞來自別的版本）sung 填 false、anchors 留空；"
        "有唱但完全聽不到的句子 sung 填 true、anchors 留空，start 用前後句和資料三推估開始秒數。\n"
        "6. 不確定的字就不要配，程式會用前後的字推算；配錯比不配更糟。\n\n"
        "資料一（辨識結果）：\n" + "\n".join(" ".join(seg) for seg in rec)
        + f"\n\n資料二（正確歌詞，共 {n} 句）：\n" + "\n".join(lyr) + online
    )
    model = P.load_config().get("claude_align_model") or "claude-opus-5-5"
    data, usage = C.ask_tool(prompt, tool, 48000, "align", meta.get("title", ""), think=True, model=model)
    res = data.get("lines") or []
    if len(res) != n:
        raise P.UserError(f"Claude 回傳了 {len(res)} 句，但歌詞有 {n} 句。再試一次。")
    anchors, hints, unsung = [], [], []
    for i, r in enumerate(res):
        r = r or {}
        al = []
        for a in r.get("anchors") or []:
            try:
                al.append((int(a[0]) - 1, int(a[1]) - 1))
            except (TypeError, ValueError, IndexError):
                pass
        anchors.append(al)
        st = r.get("start")
        hints.append(float(st) if isinstance(st, (int, float)) and not al else None)
        if r.get("sung") is False:
            unsung.append(i + 1)
    out, ratio = P.align_lines_to_words(ref_lines, d, words=words, hints=hints, anchors=anchors)
    if not out:
        raise P.UserError("對齊失敗：辨識結果裡找不到可以對齊的字")
    # 2.5.0：Claude 判斷哪些句子這版有唱，實際時間用強制對齊（最準）；沒唱的句子沿用上面推算的時間
    method = "claude"
    try:
        mout, check = P.mms_align_lines(d, ref_lines, skip=[i - 1 for i in unsung])
        for i in range(len(out)):
            if (i + 1) not in unsung:
                out[i] = mout[i]
        P.save_check(d, check, ref_lines)
        method = "claude+mms"
    except P.UserError:
        pass
    except Exception as e:
        P.log_error("mms align (claude)", e)
    lrc = P.lines_to_lrc(out)
    P.atomic_write_text(d / "lyrics.lrc", lrc)
    steps = dict(P.read_meta(d).get("steps") or {}, lyrics=True)
    P.update_meta(d, steps=steps, lyrics_source="claude", align_ratio=round(ratio, 2), align_method=method, aligned_at=time.time())   # Claude 回應要等一陣子，不能整段鎖住
    note = (data.get("notes") or "").strip()
    if unsung:
        note = (f"第 {'、'.join(map(str, unsung))} 句這個版本好像沒有唱，可以考慮刪掉。" + (" " + note if note else "")).strip()
    return jsonify(lrc=lrc, usage=usage, ratio=ratio, note=note)


@app.get("/api/songs/<sid>/align/check")
def align_check(sid):
    """2.5.0：強制對齊後沒把握的句子（逐字微調視窗標出來）。"""
    f = P.song_dir(sid) / P.CHECK_FILE
    try:
        data = json.loads(f.read_text("utf-8")) if f.exists() else {"lines": [], "texts": []}
        if data.get("v", 1) < 2 and data.get("lines"):
            import mms_align as M   # 2.4.3 對的歌（標準比較嚴）：用 2.4.4 的標準重新篩一次
            data["lines"] = [c for c in data["lines"] if M.still_flagged(c.get("reasons"))]
        return jsonify(data)
    except Exception:
        return jsonify({"lines": [], "texts": []})


@app.post("/api/songs/<sid>/align/check/resolve")
def align_check_resolve(sid):
    """這句已經看過、調整過：從需檢查清單拿掉。"""
    f = P.song_dir(sid) / P.CHECK_FILE
    text = (request.get_json(force=True) or {}).get("text", "")
    if f.exists():
        data = json.loads(f.read_text("utf-8"))
        texts = data.get("texts") or []
        data["lines"] = [c for c in data.get("lines", []) if not (c["line"] < len(texts) and texts[c["line"]] == text)]
        P.atomic_write_text(f, json.dumps(data, ensure_ascii=False))
    return jsonify(ok=True)


@app.post("/api/songs/<sid>/back-ranges")
def set_back_ranges(sid):
    """2.4.3：指定哪幾段整段當合音（例如男聲 RAP），馬上套用到目前的分軌並重新分析旋律；之後重新分離也會自動套用。"""
    d = P.song_dir(sid)
    rs = (request.get_json(force=True) or {}).get("ranges") or []
    rs = [[round(float(a), 2), round(float(b), 2)] for a, b in rs if float(b) > float(a)]
    P.update_meta(d, back_ranges=rs)

    jid = jobs.submit("process", sid, P.back_ranges_job(sid, after=prerender_key), label="pitch")
    return jsonify(job=jid, ranges=rs)


@app.post("/api/songs/<sid>/align/local")
def local_align(sid):
    """2.4.2：本機對齊（不用 Claude、不花錢）。舊歌第一次要重新聽一次取得逐字時間，所以排進處理佇列。"""
    body = request.get_json(force=True)
    lines = _ref_lines(body)
    d = P.song_dir(sid)
    if body.get("dry"):   # 只算不存：檢查對齊品質用
        out, check = P.mms_align_lines(d, lines)
        return jsonify(lines=out, check=check, hints=P.align_hints(d, lines))
    jid = jobs.submit("process", sid, P.local_align_job(sid, lines), label="align")
    return jsonify(job=jid)


@app.post("/api/songs/<sid>/claude/coach")
def claude_coach(sid):
    d = P.song_dir(sid)
    tid = (request.get_json(force=True) or {}).get("take")
    _, j, _ = _take_paths(sid, tid or "")
    if not j.exists():
        raise P.UserError("找不到這次錄音")
    t = json.loads(j.read_text("utf-8"))
    if t.get("acc") is None:
        raise P.UserError("這次錄音還沒評分完成")
    title = P.read_meta(d).get("title", "")
    rows = "\n".join(f"{l['t']:.1f}s\t{l['text']}\t命中 {l['acc'] * 100:.0f}%\t平均偏差 {l['mean']:+.0f} 音分"
                     for l in t.get("lines", []))
    prompt = (
        f"你是聲樂老師。學生用練唱工具唱了〈{title}〉，以下是音準分析結果。\n"
        f"移調 {t['key']:+d} 半音，速度 {t['speed'] * 100:.0f}%，"
        f"{'比原唱低一個八度' if t.get('octave', 0) < 0 else '比原唱高一個八度' if t.get('octave', 0) > 0 else '與原唱同八度'}。\n"
        f"整體：音準命中率 {t['acc'] * 100:.0f}%（±50 音分內），平均偏差 {t['mean']:+.0f} 音分（正值偏高、負值偏低），"
        f"平均絕對偏差 {t['spread']:.0f} 音分。\n"
        "逐句：\n" + (rows or "（沒有歌詞時間，無逐句資料）") + "\n\n"
        "請用台灣繁體中文，寫 200 字以內的練習建議：先講整體傾向，再挑最需要練的 2–3 句，"
        "說明可能原因（例如起音偏低、高音撐不住、尾音下墜）和具體練法。不要用條列以外的格式，不要客套。"
    )
    text, usage = C.ask_text(prompt, 3000, "coach", title)
    t["coach"] = text
    P.atomic_write_text(j, json.dumps(t, ensure_ascii=False))
    return jsonify(text=text, usage=usage)


@app.get("/api/songs/<sid>/lyrics/search")
def lyrics_search(sid):
    """手動搜尋：LRCLIB＋網易雲＋酷狗（原文與簡體各搜一次），依和辨識結果的相似度排序。"""
    d = P.song_dir(sid)
    q = (request.args.get("q") or "").strip()
    if not q and not P.lyric_queries(P.read_meta(d)):
        raise P.UserError("請輸入歌名或歌手再搜尋")
    tried, results = P.find_candidates(d, P.load_config(), q)
    return jsonify(query=q or (tried[0] if tried else ""), queries=tried, results=results)


@app.get("/api/songs/<sid>/lyrics/candidates")
def lyrics_candidates(sid):
    d = P.song_dir(sid)
    p = d / "lyrics_candidates.json"
    meta = P.read_meta(d)
    if not p.exists() and meta.get("lyrics_source") in (None, "whisper") and (d / "lyrics_auto.lrc").exists():
        try:   # 1.1 之前匯入的歌：第一次開啟時補做線上歌詞比對
            P.find_and_store_candidates(d, P.load_config())
            meta = P.read_meta(d)
        except Exception:
            pass
    cands = json.loads(p.read_text("utf-8")) if p.exists() else []
    return jsonify(pending=bool(meta.get("lyrics_pending")), results=cands,
                   recognized=P.recognized_text(d)[:300])


@app.post("/api/songs/<sid>/lyrics/autoshift")
def lyrics_autoshift(sid):
    """1.6.8：依主唱開口位置，算出目前歌詞整體要移多少秒（由畫面套用）。"""
    times = (request.get_json(force=True) or {}).get("times") or []
    sc, off = P.lyrics_shift(P.song_dir(sid), times[:2000])
    return jsonify(scale=sc, offset=off)


@app.post("/api/songs/<sid>/lyrics/apply")
def lyrics_apply(sid):
    d = P.song_dir(sid)
    cand = (request.get_json(force=True) or {}).get("candidate") or {}
    if not (cand.get("synced") or cand.get("plain")):
        raise P.UserError("這筆歌詞沒有內容")
    lrc, how = P.apply_candidate(d, cand)
    return jsonify(lrc=lrc, how=how)


@app.post("/api/songs/<sid>/lyrics/import")
def lyrics_import(sid):
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    lrc, how = P.import_lyrics(d, body.get("text", ""), P.load_config(), body.get("name", ""))
    return jsonify(lrc=lrc, how=how)


@app.post("/api/songs/<sid>/lyrics/keep")
def lyrics_keep(sid):
    d = P.song_dir(sid)
    P.update_meta(d, lyrics_pending=False)
    return jsonify(ok=True)


# ---------------------------------------------------------------- 分類

@app.get("/api/categories")
def categories():
    return jsonify(P.load_categories())


@app.post("/api/categories")
@_locked
def edit_categories():
    body = request.get_json(force=True) or {}
    act, name, new = body.get("action"), (body.get("name") or "").strip(), (body.get("new") or "").strip()
    cats = P.load_categories()
    if act == "add":
        if not name:
            raise P.UserError("分類名稱不能是空的")
        if name in cats:
            raise P.UserError("已經有這個分類")
        cats.append(name[:30])
    elif act == "rename":
        if name not in cats or not new:
            raise P.UserError("找不到這個分類")
        if new in cats:
            raise P.UserError("已經有這個分類")
        cats[cats.index(name)] = new[:30]
        for m in P.list_songs():
            if m.get("category") == name:
                P.update_meta(P.song_dir(m["id"]), category=new[:30])
    elif act == "delete":
        if name in cats:
            cats.remove(name)
        for m in P.list_songs():   # 歌曲不會刪掉，只是變成未分類
            if m.get("category") == name:
                P.update_meta(P.song_dir(m["id"]), category=None)
    elif act == "order":
        order = [c for c in body.get("order") or [] if c in cats]
        cats = order + [c for c in cats if c not in order]
    else:
        raise P.UserError("不支援的操作")
    P.save_categories(cats)
    return jsonify(cats)


@app.get("/api/usage")
def usage():
    return jsonify(C.summary())


# ---------------------------------------------------------------- 匯出歌詞

def _srt_time(t: float) -> str:
    ms = int(round(max(0.0, t) * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def _safe_name(name: str) -> str:
    import re
    name = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", name).strip(" .") or "歌詞"
    return name[:80]


@app.post("/api/songs/<sid>/lyrics/export")
def export_lyrics(sid):
    d = P.song_dir(sid)
    body = request.get_json(force=True) or {}
    fmt = (body.get("fmt") or "lrc").lower()
    if fmt not in ("lrc", "txt", "srt"):
        raise P.UserError("格式只支援 LRC、TXT、SRT")
    text = body.get("lrc")
    if text is None:
        p = d / "lyrics.lrc"
        text = p.read_text("utf-8") if p.exists() else ""
    lines = P.parse_lrc(text)
    if not any(l["text"] for l in lines):
        raise P.UserError("這首歌還沒有歌詞可以匯出")
    meta = P.read_meta(d)
    if fmt == "lrc":
        head = f"[ti:{meta.get('title', '')}]\n[re:{P.APP_NAME} {VERSION}]\n"
        body = "\n".join(l for l in text.splitlines() if not __import__("re").match(r"^\[(ti|ar|al|re|by|offset|length):", l))
        out = head + body.strip() + "\n"   # 保留逐字時間標記
    elif fmt == "txt":
        out = "\n".join(l["text"] for l in lines) + "\n"
    else:
        timed = [l for l in lines if l["t"] is not None]
        if not timed:
            raise P.UserError("SRT 需要有時間的歌詞")
        dur = float(meta.get("duration") or 0)
        rows = []
        for i, l in enumerate(timed):
            end = timed[i + 1]["t"] if i + 1 < len(timed) else (min(l["t"] + 5, dur) if dur else l["t"] + 5)
            end = max(end - 0.05, l["t"] + 0.5)
            rows.append(f"{i + 1}\n{_srt_time(l['t'])} --> {_srt_time(end)}\n{l['text']}\n")
        out = "\n".join(rows)
    folder = P.downloads_dir() / P.APP_NAME
    folder.mkdir(parents=True, exist_ok=True)
    path = P.unique_path(folder / f"{_safe_name(meta.get('title', '歌詞'))}.{fmt}")
    path.write_text(out, encoding="utf-8-sig" if fmt in ("txt", "srt") else "utf-8")
    return jsonify(path=str(path))


RELEASES_URL = "https://github.com/LeihuTW/Leihu-singsing/releases/latest"
EXTERNAL_URLS = ("https://www.twitch.tv/leihustore", "https://github.com/LeihuTW/Leihu-singsing", RELEASES_URL,
                 # 分享錄音：各平台的發文／上傳頁
                 "https://www.facebook.com", "https://www.instagram.com", "https://x.com/compose/post",
                 "https://www.threads.com")


# 1.4.3：直播歌詞（去背）。練唱畫面把目前狀態送來，/overlay 頁面再來讀
OVERLAY = {"sid": None, "title": "", "t": 0.0, "playing": False, "rate": 1.0, "color": True,
           "lines": [], "ver": 0, "at": 0.0}
_ov_lock = threading.Lock()


@app.get("/overlay")
def overlay_page():
    return send_from_directory(app.static_folder, "overlay.html", max_age=0)


@app.post("/api/overlay")
def overlay_set():
    d = request.get_json(force=True) or {}
    with _ov_lock:
        if d.get("sid") != OVERLAY["sid"] and "lines" not in d:
            OVERLAY["lines"] = []
        if "lines" in d:
            OVERLAY["lines"] = d["lines"] if isinstance(d["lines"], list) else []
        if "lines" in d or d.get("sid") != OVERLAY["sid"]:
            OVERLAY["ver"] += 1
        OVERLAY.update(sid=d.get("sid"), title=str(d.get("title") or ""), artist=str(d.get("artist") or ""),
                       key=int(d.get("key") or 0), t=float(d.get("t") or 0),
                       playing=bool(d.get("playing")), rate=float(d.get("rate") or 1),
                       color=bool(d.get("color", True)), at=time.time())
    return jsonify(ok=True)


@app.get("/api/overlay")
def overlay_get():
    with _ov_lock:
        o = dict(OVERLAY)
    t = o["t"] + ((time.time() - o["at"]) * o["rate"] if o["playing"] else 0)
    out = {"sid": o["sid"], "title": o["title"], "artist": o.get("artist", ""), "key": o.get("key", 0),
           "t": t, "playing": o["playing"], "rate": o["rate"],
           "color": o["color"], "ver": o["ver"]}
    if request.args.get("ver") != str(o["ver"]):
        out["lines"] = o["lines"]
    return jsonify(out)


# ---------------------------------------------------------------- 2.5.0 合唱
# 兩台練唱台直接互連，聲音不經過這裡；這裡只做兩件事：
#   1. 把目前 KEY／速度的分軌壓小，讓畫面傳給對方（對方只放在記憶體，離開就沒了）
#   2. 把畫面混好的直播聲音轉給 OBS 的「瀏覽器」來源（/duet-live）
DUET_TMP = Path(tempfile.gettempdir()) / "LeihuLiantai-duet"
DUET_RATE = {"inst": "160k", "lead": "64k", "back": "64k"}   # 一首約 6 MB
_duet_lock = threading.Lock()
_duet_cv = threading.Condition()
DUET_LIVE = {"q": [], "seq": 0, "n": 0}   # q：最近幾秒的聲音；n：有幾個 OBS 來源在聽


@app.get("/api/songs/<sid>/duet/<stem>")
def duet_stem(sid, stem):
    d = P.song_dir(sid)
    if stem not in P.STEMS:
        abort(404)
    key, speed = _key_speed()
    src = P.stem_path(P.variant_dir(d, key, speed), stem)
    if not src.exists():
        abort(404)
    _VARIANT_USED[sid] = time.time()
    out = DUET_TMP / f"{sid}_{key}_{round(speed * 100)}_{stem}_{int(src.stat().st_mtime)}.ogg"
    if not out.exists():
        DUET_TMP.mkdir(parents=True, exist_ok=True)
        tmp = out.with_name(f"{out.stem}.{uuid.uuid4().hex[:6]}.tmp.ogg")
        try:
            SH._run([SH._ffmpeg(), "-y", "-loglevel", "error", "-i", str(src), "-c:a", "libopus", "-b:a", DUET_RATE[stem],
                     "-compression_level", "5", str(tmp)])
            tmp.replace(out)
        except Exception as e:   # 壓縮不了就傳原檔，只是比較慢
            P.log_error("duet_stem", e)
            tmp.unlink(missing_ok=True)
            return _no_store(send_file(src, mimetype="audio/flac" if src.suffix == ".flac" else "audio/wav", max_age=0))
    return _no_store(send_file(out, mimetype="audio/ogg", max_age=0))


@app.post("/api/duet/clear")
def duet_clear():
    """離開合唱房：清掉傳給對方用的暫存檔。"""
    with _duet_lock:
        shutil.rmtree(DUET_TMP, ignore_errors=True)
    return jsonify(ok=True)


@app.get("/duet-live")
def duet_live_page():
    return send_from_directory(app.static_folder, "duet-live.html", max_age=0)


@app.post("/api/duet/live")
def duet_live_put():
    data = request.get_data(cache=False)
    with _duet_cv:
        n = DUET_LIVE["n"]
        if data and n:
            DUET_LIVE["seq"] += 1
            DUET_LIVE["q"].append((DUET_LIVE["seq"], data))
            del DUET_LIVE["q"][:-80]
            _duet_cv.notify_all()
    return jsonify(n=n)


@app.get("/api/duet/live/stream")
def duet_live_stream():
    idle = (0x4C445432).to_bytes(4, "little") + bytes(28)   # 沒有聲音的空包：讓 OBS 那邊關掉時這裡馬上知道

    def gen():
        with _duet_cv:
            DUET_LIVE["n"] += 1
            last = DUET_LIVE["seq"]
        try:
            yield idle
            while True:
                with _duet_cv:
                    if DUET_LIVE["seq"] == last:
                        _duet_cv.wait(1.0)
                    out = [b for s, b in DUET_LIVE["q"] if s > last]
                    last = DUET_LIVE["seq"]
                yield b"".join(out) or idle
        finally:
            with _duet_cv:
                DUET_LIVE["n"] -= 1
                if not DUET_LIVE["n"]:
                    DUET_LIVE["q"].clear()
    return _no_store(app.response_class(gen(), mimetype="application/octet-stream"))


# ---------------------------------------------------------------- 2.3.0 歌曲庫／模型搬移
@app.get("/api/storage/location")
def storage_location():
    return jsonify(P.storage_info())


@app.post("/api/storage/move")
def storage_move():
    """把歌曲庫（和可選的模型）搬到新位置。排進處理佇列：等手上的工作停下來才開始；
    搬移中處理佇列暫停、會寫進歌曲庫的操作先擋住，搬完恢復原本的暫停狀態。"""
    b = request.get_json(force=True) or {}
    target = str(b.get("target") or "").strip()
    what = [k for k in ("library", "models") if b.get(k)]
    if not target:
        raise P.UserError("請選擇或輸入新的位置")
    if not what:
        raise P.UserError("請至少選一項要搬移的東西")
    if P.STORAGE["moving"] or jobs.find("storage", "", "move"):
        raise P.UserError("已經在搬移中")
    if "models" in what and (P.HQ_DL.get("state") == "downloading" or P.HQV_DL.get("state") == "downloading"):
        raise P.UserError("模型還在下載中，下載完成後再搬移")
    was_paused = jobs.paused
    jobs.set_paused(True)   # 處理中的歌先停下、讓出歌曲庫

    def run(report):
        P.STORAGE["moving"] = True
        try:
            t0 = time.time()
            while vjobs.active() and any(j["status"] == "running" for j in vjobs.active()):
                report("等待 KEY 轉換完成", 0.0)   # 移調版本寫在歌曲庫裡，等它寫完
                time.sleep(1)
                if time.time() - t0 > 600:
                    break
            out = P.move_storage(target, what, report)
            try:
                import gpu_worker as G
                G.POOL.shutdown(); G.CPU_POOL.shutdown()   # 顯示卡處理程式重開，才會用新的模型位置
            except Exception:
                pass
            print(f"[storage] 搬移完成：{out}", flush=True)
        finally:
            P.STORAGE["moving"] = False
            jobs.set_paused(was_paused)
    jid = jobs.submit("storage", "", run, label="move")
    return jsonify(job=jid)


@app.post("/api/storage/adopt")
def storage_adopt():
    """改用已經有歌曲庫的資料夾（換電腦、外接硬碟），不複製檔案。"""
    if P.STORAGE["moving"] or jobs.running:
        raise P.UserError("還有工作在處理，請先按「全部暫停」等它停下來，或等處理完再切換")
    b = request.get_json(force=True) or {}
    out = P.adopt_storage(str(b.get("path") or ""))
    try:
        import gpu_worker as G
        G.POOL.shutdown(); G.CPU_POOL.shutdown()
    except Exception:
        pass
    return jsonify(out)


@app.post("/api/storage/delete-old")
def storage_delete_old():
    b = request.get_json(force=True) or {}
    P.delete_old_storage(str(b.get("path") or ""))
    return jsonify(ok=True)


@app.post("/api/yt-unlock")
def yt_unlock():
    """開啟 YouTube 下載與歌單批次匯入（存在設定檔裡，之後更新版本也維持開啟）。"""
    cfg = P.load_config()
    cfg["yt_enabled"] = True
    P.save_config(cfg)
    return jsonify(ok=True)


@app.post("/api/jobs/pause-all")
def jobs_pause_all():
    """2.1.1「全部暫停」：處理歌曲的工作都先停（處理中的那首在下一個進度點停下、讓出顯示卡）。
    on 省略時切換。錄音評分、匯出、KEY 轉換照常。"""
    body = request.get_json(force=True, silent=True) or {}
    on = body.get("on")
    on = (not jobs.paused) if on is None else bool(on)
    jobs.set_paused(on)
    return jsonify(paused=on)


@app.post("/api/live/override")
def live_override():
    """「直播中也照常處理」：接下來一小時不管直播偵測。"""
    P.live_override(3600)
    return jsonify(ok=True)


@app.post("/api/upgrade-separation")
def upgrade_separation():
    """2.1.0：把還沒用新的人聲模型（BS-Roformer）處理過的歌，排進佇列重新分離＋分析旋律（歌詞、錄音不動）。
    排在佇列最後、直播中會暫停，所以可以放著慢慢跑。"""
    if not P.hqv_ready():
        P.start_hqv_download()
        raise P.UserError("高品質人聲模型（約 640 MB）還在下載，下載完成後再按一次")
    if P.vocal_model(P.load_config()) != P.HQ_VOCAL:
        raise P.UserError("目前「人聲分離品質」設定不會用高品質模型（標準，或沒有顯示卡），升級不會有差別")
    n = 0
    with _SETLIST_LOCK:
        sl = {i.get("id") for i in _setlist_read()["items"]}
    songs = sorted(P.list_songs(), key=lambda m: (-P.usage_score(m, sl), -(m.get("created") or 0)))   # 常唱的先做
    unfinished = 0
    busy = {j.get("song") for j in jobs.active() if j.get("kind") == "process"}
    for s in songs:
        stp = s.get("steps") or {}
        if s["id"] in busy:
            continue   # 已經在排或正在做
        if not stp.get("import"):
            continue   # 音檔還沒下載好（要先下載）
        if not stp.get("separate") or not stp.get("pitch") or s.get("separation") != "uvr":
            # 2.3.5：從來沒分離完（匯入到一半被中斷）、只分析到一半、或 AI 分離失敗改用聲像分離的：也一起補做
            submit_unfinished(s["id"], ["separate", "pitch"])
            n += 1
            unfinished += 1
            continue
        if s.get("vocal_model") == "bs_roformer":
            continue
        jobs.submit("process", s["id"], P.process_song(s["id"], ["separate", "pitch"]), label="upgrade")
        n += 1
    return jsonify(queued=n, unfinished=unfinished)


# ---------------------------------------------------------------- 全域快捷鍵設定（2.0）
@app.get("/api/hotkeys")
def hotkeys_get():
    cfg = P.load_config()
    try:
        status = json.loads((P.ROOT / "hotkeys_status.json").read_text("utf-8"))
    except (OSError, ValueError):
        status = None   # 不是用桌面版開的（瀏覽器），或還沒註冊過
    return jsonify(actions=[{"id": a, "label": l, "default": d} for a, l, d in HK.ACTIONS],
                   current=HK.current(cfg), enabled=cfg.get("global_hotkeys") is not False, status=status)


@app.post("/api/hotkeys")
@_locked
def hotkeys_set():
    combos = (request.get_json(force=True) or {}).get("combos") or {}
    cfg = P.load_config()
    cur = HK.current(cfg)
    for a, v in combos.items():
        if a not in HK.ACTION_IDS:
            continue
        v = str(v or "").strip()
        if v and not HK.parse(v):
            raise P.UserError(f"「{v}」不能當快捷鍵：要加 Ctrl、Alt、Shift 或 Win（F13～F24 可以單獨使用）")
        cur[a] = v
    used = [v for v in cur.values() if v]
    if len(used) != len(set(used)):
        dup = next(v for v in used if used.count(v) > 1)
        raise P.UserError(f"「{dup}」設定給了兩個功能，請換一個")
    cfg["hotkeys"] = cur
    P.save_config(cfg)
    return jsonify(current=cur)


@app.post("/api/hotkeys/pause")
def hotkeys_pause():
    """設定畫面錄新按鍵時，請桌面程式暫時放開全部快捷鍵（不然按下去會直接觸發，畫面收不到）。"""
    f = P.ROOT / ".hotkeys_pause"
    if (request.get_json(force=True) or {}).get("on"):
        f.write_text("1", "utf-8")
    else:
        f.unlink(missing_ok=True)
    return jsonify(ok=True)


# ---------------------------------------------------------------- 本場歌單（1.7）
SETLIST_PATH = P.ROOT / "setlist.json"
SETLIST_DIR = P.ROOT / "setlists"   # 2.3.0：過去場次的歌單（開始新的一場時把上一場存起來）
_SETLIST_LOCK = threading.Lock()
SETLIST_GAP = 6 * 3600   # 距離上一首超過 6 小時就當成新的一場


def _setlist_read() -> dict:
    try:
        d = json.loads(SETLIST_PATH.read_text("utf-8"))
        if isinstance(d.get("items"), list):
            return d
    except (OSError, ValueError):
        pass
    return {"started": None, "items": []}


def _setlist_archive(d: dict) -> None:
    """把一場歌單存進 setlists\（檔名是開始時間），之後還能回顧、匯出。"""
    if not d.get("items"):
        return
    SETLIST_DIR.mkdir(exist_ok=True)
    t = d.get("started") or d["items"][0]["t"]
    P.atomic_write_text(SETLIST_DIR / (time.strftime("%Y%m%d-%H%M%S", time.localtime(t)) + ".json"),
                        json.dumps(d, ensure_ascii=False))


def _setlist_load(name: str | None) -> dict:
    if not name:
        return _setlist_read()
    import re
    if not re.fullmatch(r"\d{8}-\d{6}\.json", name or ""):
        raise P.UserError("找不到這一場")
    try:
        return json.loads((SETLIST_DIR / name).read_text("utf-8"))
    except (OSError, ValueError):
        raise P.UserError("找不到這一場")


@app.get("/api/setlist")
def setlist_get():
    with _SETLIST_LOCK:
        return jsonify(_setlist_load(request.args.get("file")))


def _setlist_write(name: str | None, d: dict) -> None:
    if name:
        _setlist_load(name)   # 檢查檔名
        P.atomic_write_text(SETLIST_DIR / name, json.dumps(d, ensure_ascii=False))
    else:
        P.atomic_write_text(SETLIST_PATH, json.dumps(d, ensure_ascii=False))


@app.post("/api/setlist/remove")
def setlist_remove():
    """刪除一場裡勾選的歌（idx：第幾首，從 0 開始）。刪光了就連這一場一起刪。"""
    b = request.get_json(force=True) or {}
    name = b.get("file") or None
    idx = {int(i) for i in (b.get("idx") or []) if str(i).lstrip("-").isdigit()}
    if not idx:
        raise P.UserError("請先勾選要刪除的歌")
    with _SETLIST_LOCK:
        d = _setlist_load(name)
        d["items"] = [it for i, it in enumerate(d["items"]) if i not in idx]
        if name and not d["items"]:
            (SETLIST_DIR / name).unlink(missing_ok=True)
        else:
            if not d["items"]:
                d["started"] = None
            _setlist_write(name, d)
    return jsonify(left=len(d["items"]))


@app.post("/api/setlist/delete")
def setlist_delete():
    """刪除整場（本場：清空、不保存；過去的場次：刪掉那個檔案）。"""
    b = request.get_json(force=True) or {}
    name = b.get("file") or None
    with _SETLIST_LOCK:
        if name:
            _setlist_load(name)
            (SETLIST_DIR / name).unlink(missing_ok=True)
        else:
            P.atomic_write_text(SETLIST_PATH, json.dumps({"started": None, "items": []}))
    return jsonify(ok=True)


@app.get("/api/setlist/history")
def setlist_history():
    """本場＋過去的場次（新的在前），最多 60 場。"""
    out = []
    with _SETLIST_LOCK:
        cur = _setlist_read()
        if cur["items"]:
            out.append({"file": "", "started": cur.get("started") or cur["items"][0]["t"], "count": len(cur["items"]), "current": True})
        if SETLIST_DIR.exists():
            for p in sorted(SETLIST_DIR.glob("*.json"), reverse=True)[:60]:
                try:
                    d = json.loads(p.read_text("utf-8"))
                    out.append({"file": p.name, "started": d.get("started") or d["items"][0]["t"], "count": len(d["items"])})
                except (OSError, ValueError, KeyError, IndexError):
                    continue
    return jsonify(out)


@app.post("/api/export/setlist")
def export_setlist():
    """直播歌單回顧：存成文字檔（YouTube 章節或歌單文字，內容由畫面產生）或 Excel。"""
    b = request.get_json(force=True) or {}
    with _SETLIST_LOCK:
        d = _setlist_load(b.get("file") or None)
    if not d.get("items"):
        raise P.UserError("這一場沒有唱過的歌")
    day = time.strftime("%Y%m%d", time.localtime(d.get("started") or d["items"][0]["t"]))
    if b.get("format") == "xlsx":
        start = float(b["start"]) if b.get("start") else None
        p = EX.save_download(f"歌單回顧_{day}.xlsx", EX.setlist_xlsx(d["items"], start))
    else:
        text = str(b.get("text") or "")[:200000]
        if not text.strip():
            raise P.UserError("沒有內容可以存")
        p = EX.save_download(f"{'YouTube章節' if b.get('kind') == 'chapters' else '歌單'}_{day}.txt", text)
    _reveal(p)
    return jsonify(path=str(p))


@app.post("/api/export/songlist")
def export_songlist():
    """匯出歌單：網頁（給觀眾看）、Excel，或可以用「批次加入」再匯回的 CSV。存到「下載\雷虎練唱台」並在檔案總管裡顯示。"""
    b = request.get_json(force=True) or {}
    fmt = b.get("format", "html")
    cat = b.get("category")
    scope = None if not cat or cat == "__all__" else ("" if cat == "__none__" else str(cat))
    rows = EX.song_rows(scope, ready_only=bool(b.get("ready_only", True)))
    if not rows:
        raise P.UserError("沒有符合條件的歌可以匯出")
    title = str(b.get("title") or "點歌清單").strip()[:60] or "點歌清單"
    day = time.strftime("%Y%m%d")
    if fmt == "xlsx":
        p = EX.save_download(f"{title}_{day}.xlsx", EX.songlist_xlsx(rows, bool(b.get("show_key", True))))
    elif fmt == "csv":
        p = EX.save_download(f"練唱台歌單_{day}.csv", EX.songlist_csv(rows))
    else:
        p = EX.save_download(f"{title}_{day}.html", EX.songlist_html(rows, title, bool(b.get("show_key", True))))
    _reveal(p)
    return jsonify(path=str(p), count=len(rows))


def _reveal(p: Path) -> None:
    if sys.platform == "win32":
        import subprocess
        subprocess.Popen(["explorer", "/select,", str(p)])


@app.post("/api/setlist/add")
def setlist_add():
    b = request.get_json(force=True) or {}
    now = time.time()
    item = {"t": now, "id": str(b.get("id", ""))[:20], "title": str(b.get("title", ""))[:200],
            "artist": str(b.get("artist", ""))[:120], "key": int(b.get("key") or 0)}
    try:   # 2.3.0：這首開始唱的時間（畫面送來的是累積播放了幾秒），給 YouTube 章節用
        item["s"] = now - max(0.0, min(600.0, float(b.get("played") or 30)))
    except (TypeError, ValueError):
        item["s"] = now - 30
    with _SETLIST_LOCK:
        d = _setlist_read()
        if not d["items"] or now - d["items"][-1]["t"] > SETLIST_GAP:
            _setlist_archive(d)   # 上一場存起來
            d = {"started": item["s"], "items": []}
        last = d["items"][-1] if d["items"] else None
        if not (last and last["id"] == item["id"] and now - last["t"] < 600):   # 同一首十分鐘內不重複記
            d["items"].append(item)
            try:
                sd = P.song_dir(item["id"])
                with P._META_LOCK:
                    m = P.read_meta(sd)
                    m["sung"] = (m.get("sung") or 0) + 1
                    m["last_sung"] = now
                    P.write_meta(sd, m)
            except Exception:
                pass   # 歌曲已刪除或編號不對：只記在歌單裡
        P.atomic_write_text(SETLIST_PATH, json.dumps(d, ensure_ascii=False))
    return jsonify(ok=True)


@app.post("/api/setlist/clear")
def setlist_clear():
    with _SETLIST_LOCK:
        _setlist_archive(_setlist_read())   # 清空前先存起來，之後還能回顧
        P.atomic_write_text(SETLIST_PATH, json.dumps({"started": None, "items": []}))
    return jsonify(ok=True)


@app.post("/api/open-overlay")
def open_overlay():
    """用預設瀏覽器開啟直播歌詞預覽（只允許本機的 /overlay）。"""
    q = (request.get_json(force=True) or {}).get("query", "")
    import re
    import webbrowser
    if not re.fullmatch(r"[A-Za-z0-9=&%._-]*", q):
        raise P.UserError("網址格式不正確")
    webbrowser.open(f"http://{HOST}:{PORT}/overlay?{q}")
    return jsonify(ok=True)


def _app_browser() -> str | None:
    """找 Edge 或 Chrome（Windows 內建 Edge，通常一定找得到）。"""
    if sys.platform != "win32":
        return None
    for env, rel in (("ProgramFiles(x86)", r"Microsoft\Edge\Application\msedge.exe"),
                     ("ProgramFiles", r"Microsoft\Edge\Application\msedge.exe"),
                     ("ProgramFiles", r"Google\Chrome\Application\chrome.exe"),
                     ("ProgramFiles(x86)", r"Google\Chrome\Application\chrome.exe"),
                     ("LOCALAPPDATA", r"Google\Chrome\Application\chrome.exe")):
        base = os.environ.get(env)
        if base and (Path(base) / rel).is_file():
            return str(Path(base) / rel)
    return None


@app.post("/api/open-app")
def open_app():
    """開一個獨立的練唱台視窗（Edge 應用程式模式，沒有網址列）。
    桌面版視窗的聲音由 WebView2 的背景程式播出，Discord「分享應用程式」抓不到；
    這個視窗是一般瀏覽器程式，分享它時畫面和音樂會一起送出。
    用獨立的設定資料夾，所以是自己一個程式，不會混到其他分頁的聲音。"""
    url = f"http://{HOST}:{PORT}/"
    exe = _app_browser()
    if exe:
        prof = P.ROOT / ".appwin"
        prof.mkdir(exist_ok=True)
        subprocess.Popen([exe, f"--app={url}", f"--user-data-dir={prof}", "--window-size=1380,920",
                          "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
                          "--autoplay-policy=no-user-gesture-required"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        import webbrowser
        webbrowser.open(url)
    return jsonify(ok=True, app=bool(exe))


# ---------------------------------------------------------------- 逐句調整的獨立視窗（1.6.5）
# 獨立視窗（/timing）和練唱畫面可能在不同的程式裡（桌面版視窗、Edge 視窗），所以透過伺服器轉送：
# 練唱畫面把歌詞與播放時間送上來，獨立視窗用長輪詢讀；獨立視窗按的按鈕變成指令，練唱畫面用長輪詢收。
# owner 是練唱畫面開視窗時產生的代號，指令只送給開它的那個畫面。
TIMING: dict = {"state": {}, "sseq": 0, "cmds": [], "cseq": 0, "seen": {}}
_TCOND = threading.Condition()


@app.post("/api/timing/state")
def timing_state_put():
    body = request.get_json(force=True) or {}
    owner = str(body.pop("owner", ""))[:20]
    if not owner:
        raise P.UserError("缺少 owner")
    with _TCOND:
        for o in [o for o, t in TIMING["seen"].items() if time.time() - t > 3600 and o != owner]:   # 很久沒開的調整視窗
            TIMING["seen"].pop(o, None); TIMING["state"].pop(o, None)
        st = TIMING["state"].setdefault(owner, {})
        st.update(body)
        TIMING["sseq"] += 1
        st["seq"] = TIMING["sseq"]
        _TCOND.notify_all()
    return jsonify(ok=True)


@app.get("/api/timing/state")
def timing_state_get():
    owner = request.args.get("owner", "")[:20]
    after = int(request.args.get("after", 0) or 0)
    with _TCOND:
        TIMING["seen"][owner] = time.time()
        _TCOND.wait_for(lambda: TIMING["state"].get(owner, {}).get("seq", 0) > after, timeout=15)
        st = dict(TIMING["state"].get(owner, {}))
    return jsonify(st)


@app.post("/api/timing/cmd")
def timing_cmd_put():
    body = request.get_json(force=True) or {}
    owner = str(body.get("owner", ""))[:20]
    with _TCOND:
        TIMING["seen"][owner] = time.time()
        TIMING["cseq"] += 1
        TIMING["cmds"] = TIMING["cmds"][-200:] + [{"seq": TIMING["cseq"], "owner": owner, "cmd": body.get("cmd") or {}}]
        _TCOND.notify_all()
    return jsonify(ok=True)


@app.get("/api/timing/cmds")
def timing_cmds_get():
    owner = request.args.get("owner", "")[:20]
    after = int(request.args.get("after", -1) or 0)

    def mine():
        return [c for c in TIMING["cmds"] if c["owner"] == owner and c["seq"] > after]
    with _TCOND:
        if after < 0:   # 第一次：從現在開始收
            return jsonify(seq=TIMING["cseq"], cmds=[], alive=False)
        _TCOND.wait_for(lambda: bool(mine()), timeout=20)
        out = mine()
        alive = time.time() - TIMING["seen"].get(owner, 0) < 40
        return jsonify(seq=max([after] + [c["seq"] for c in out]), cmds=[c["cmd"] for c in out], alive=alive)


@app.get("/timing")
def timing_page():
    return send_from_directory(P.ROOT / "static", "timing.html", max_age=0)


@app.post("/api/open-url")
def open_url():
    """用系統預設瀏覽器開啟開發者頁面（只允許固定的幾個網址）。"""
    url = (request.get_json(force=True) or {}).get("url", "").rstrip("/")
    if url not in EXTERNAL_URLS:
        raise P.UserError("不允許開啟這個網址")
    import webbrowser
    webbrowser.open(url)
    return jsonify(ok=True)


@app.post("/api/reveal")
def reveal():
    """在檔案總管裡顯示匯出的檔案（只允許下載資料夾裡的練唱台資料夾）。"""
    path = Path((request.get_json(force=True) or {}).get("path", "")).resolve()
    base = (P.downloads_dir() / P.APP_NAME).resolve()
    if base not in path.parents or not path.exists():
        raise P.UserError("找不到這個檔案")
    import subprocess
    if sys.platform == "win32":
        subprocess.Popen(["explorer", "/select,", str(path)])
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path.parent)])
    return jsonify(ok=True)


# ---------------------------------------------------------------- 啟動

def watch_parent() -> None:
    """桌面版啟動時帶 --parent-pid：視窗程式結束（包含被強制關閉）時，伺服器跟著結束。"""
    if "--parent-pid" not in sys.argv:
        return
    pid = int(sys.argv[sys.argv.index("--parent-pid") + 1])

    def wait():
        if sys.platform == "win32":
            import ctypes
            k = ctypes.windll.kernel32
            h = k.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
            if h:
                k.WaitForSingleObject(h, 0xFFFFFFFF)
        else:
            while True:
                try:
                    os.kill(pid, 0)
                except OSError:
                    break
                time.sleep(2)
        os._exit(0)

    threading.Thread(target=wait, daemon=True).start()


def fix_hui_library() -> None:
    """2.3.6：舊版把歌詞轉繁體時，會把「回」誤改成「迴」（例如「擠回路邊」→「擠迴路邊」）。
    已經存下來的歌詞和線上歌詞候選改回「回」（「輪迴」「巡迴」這類慣用「迴」的詞不動），做一次就留記號。"""
    flag = P.ROOT / ".hui_fixed"
    if flag.exists():
        return
    n = 0
    try:
        dirs = [d for d in P.LIB.iterdir() if d.is_dir()]
    except OSError:
        return
    for d in dirs:
        try:
            changed = False
            for f in d.glob("lyrics*.lrc"):
                t = f.read_text("utf-8")
                if "迴" in t and not P.is_japanese(t):
                    t2 = P.fix_hui_text(t)
                    if t2 != t:
                        P.atomic_write_text(f, t2)
                        changed = True
            cf = d / "lyrics_candidates.json"
            if cf.exists():
                raw = cf.read_text("utf-8")
                c = json.loads(raw)
                hit = False
                for x in c if isinstance(c, list) else []:
                    for k in ("synced", "plain", "preview"):
                        v = x.get(k)
                        if isinstance(v, str) and "迴" in v and not P.is_japanese(v):
                            v2 = P.fix_hui_text(v)
                            if v2 != v:
                                x[k] = v2
                                hit = True
                if hit:
                    P.atomic_write_text(cf, json.dumps(c, ensure_ascii=False))
            n += changed
        except Exception as e:
            P.log_error("fix_hui_library", e)
    if n:
        print(f"[lyrics] {n} 首歌的歌詞把誤轉的「迴」改回「回」", flush=True)
    try:
        flag.write_text("1", "utf-8")
    except OSError:
        pass


def twp_fix_library() -> None:
    """2.3.6：11/13 以前抓的線上歌詞，轉繁體時被換成台灣電腦用語（窗口→視窗、打開→開啟、循環→迴圈…）。
    在背景一首一首重新抓當初那份歌詞的原文，只把被改壞的詞改回來。直播中暫停；做完留記號，之後不再跑。
    中途關掉程式，下次從沒做完的繼續。"""
    flag = P.ROOT / ".twp_fixed.json"
    try:
        st = json.loads(flag.read_text("utf-8")) if flag.exists() else {}
    except Exception:
        st = {}
    if st.get("done"):
        return
    seen = set(st.get("seen") or [])
    _QUEUE_READY.wait()
    time.sleep(60)
    fixed = int(st.get("fixed") or 0)
    try:
        dirs = sorted(d for d in P.LIB.iterdir() if d.is_dir())
    except OSError:
        return
    for i, d in enumerate(dirs):
        if d.name in seen:
            continue
        while P.live_status()["hold"]:
            time.sleep(60)
        try:
            if (d / "lyrics_candidates.json").exists() and P.twp_fix_song(d):
                fixed += 1
                print(f"[lyrics] 修正舊版轉繁體改壞的用詞：{d.name}", flush=True)
            seen.add(d.name)
        except OSError as e:
            P.log_error(f"twp_fix {d.name}", e)   # 網路問題：下次開程式再試這首
            if getattr(e, "code", None) in (400, 404, 410):
                seen.add(d.name)    # 網站上已經沒有這份歌詞
        except Exception as e:
            P.log_error(f"twp_fix {d.name}", e)
            seen.add(d.name)        # 資料有問題的就跳過，不要每次重試
        if i % 20 == 0:
            try:
                P.atomic_write_text(flag, json.dumps({"seen": sorted(seen), "fixed": fixed}))
            except OSError:
                pass
        time.sleep(0.3)
    try:
        P.atomic_write_text(flag, json.dumps({"done": True, "fixed": fixed}))
    except OSError:
        pass
    if fixed:
        print(f"[lyrics] 共 {fixed} 首歌修正了舊版轉繁體改壞的用詞", flush=True)


def remove_duet_leftovers() -> None:
    """1.7.0 測試版的「男女對唱」已經拿掉：清掉它留下的模型（約 530 MB）、每首歌的男聲／女聲軌與聲部標記。
    只需要做一次，做完留一個記號，之後啟動不用再掃整個歌曲庫。"""
    import shutil
    flag = P.ROOT / ".duet_cleaned"
    if flag.exists():
        return
    for pat in ("model_chorus_bs_roformer_ep_267_sdr_24.1275.ckpt*", "config_chorus_male_female_bs_roformer.yaml*"):
        for f in P.MODELS.glob(pat):
            try:
                f.unlink()
            except OSError:
                pass
    try:
        dirs = [d for d in P.LIB.iterdir() if d.is_dir()]
    except OSError:
        return
    for d in dirs:
        found = False
        for f in [*d.glob("male.*"), *d.glob("female.*"), *d.glob("parts.json"), *d.glob("v*/male.*"), *d.glob("v*/female.*")]:
            try:
                f.unlink() if f.is_file() else shutil.rmtree(f, ignore_errors=True)
                found = True
            except OSError:
                pass
        if found and (d / "meta.json").exists():
            try:
                with P._META_LOCK:
                    m = P.read_meta(d)
                    if "parts_stems" in m:
                        m.pop("parts_stems", None)
                        P.write_meta(d, m)
            except Exception as e:
                P.log_error("remove_duet_leftovers", e)
    try:
        flag.write_text("1", "utf-8")
    except OSError:
        pass


def lead_fix_sweep() -> None:
    """2.3.2：檢查「主唱被分到合音」（疊錄的副歌、對唱、多人輪流唱）。舊歌檢查一次；
    之後每 5 分鐘看一次有沒有新處理好、或歌詞換過的歌（逐句檢查要等歌詞套用後才準）。
    只讀檔判斷，沒有問題的歌直接記下已檢查；有問題的排一個背景工作搬回主唱並重新分析旋律（直播中暫停）。"""
    time.sleep(60)
    while True:
        _lead_fix_scan()
        time.sleep(300)


_LEAD_TRIED: set = set()   # 這次開程式已經檢查過的（歌, 歌詞時間）：失敗的不要每 5 分鐘重讀一次音檔


def _lead_fix_scan() -> None:
    try:
        with _SETLIST_LOCK:
            sl = {i.get("id") for i in _setlist_read()["items"]}
        songs = sorted(P.list_songs(), key=lambda m: (-P.usage_score(m, sl), -(m.get("created") or 0)))
        for s in songs:
            # 2.4.4：指定為合音的段落（例如男聲 RAP）以前可能被下面的檢查搬回主唱：重新套用一次
            if s.get("back_ranges") and s.get("back_ranges_v") != P.BACK_RANGES_V and s.get("steps", {}).get("separate") \
                    and ("ranges", s["id"]) not in _LEAD_TRIED:
                while P.live_status()["hold"] or P.STORAGE.get("moving"):
                    time.sleep(30)
                if any(j.get("song") == s["id"] and j["status"] in ("queued", "running") for j in jobs.active()):
                    continue
                _LEAD_TRIED.add(("ranges", s["id"]))
                jobs.submit("process", s["id"], P.back_ranges_job(s["id"], after=prerender_key), label="leadfix")
                continue
            # 2.3.7：以前只留「可以開合唱模式」提醒的歌，直接改用合唱模式重新分析旋律（背景、直播中暫停）
            if (s.get("split_suspect") or 0) >= 3 and s.get("vocal_mode") != "all" and not s.get("vocal_mode_user") \
                    and s.get("steps", {}).get("pitch") and not P.lead_fix_needed(s):
                while P.live_status()["hold"] or P.STORAGE.get("moving"):
                    time.sleep(30)
                if not any(jobs.find("process", s["id"], lb) for lb in ("upgrade", "max", "fine", "all", "youtube", "leadfix", "resume")) \
                        and P.auto_group_old(P.song_dir(s["id"])):
                    jobs.submit("process", s["id"], P.process_song(s["id"], ["pitch"]), label="leadfix")
                    time.sleep(0.5)
                continue
            if not P.lead_fix_needed(s):
                continue
            while P.live_status()["hold"] or P.STORAGE.get("moving"):
                time.sleep(30)
            sid = s["id"]
            if any(jobs.find("process", sid, lb) for lb in ("upgrade", "max", "fine", "all", "youtube", "leadfix", "resume")):
                continue
            d = P.song_dir(sid)
            try:   # 歌詞還在調整中（10 分鐘內改過）：等改完再檢查一次就好，不要每改一次就重讀整首音檔
                if s.get("lead_fix") == P.LEAD_FIX_V and time.time() - (d / "lyrics.lrc").stat().st_mtime < 600:
                    continue
            except OSError:
                pass
            mark = (sid, P._lrc_stamp(d))
            if mark in _LEAD_TRIED:
                continue
            _LEAD_TRIED.add(mark)
            try:
                lead = P.read_audio(P.stem_path(d, "lead"), sr=P.PITCH_SR, mono=True)
                back = P.read_audio(P.stem_path(d, "back"), sr=P.PITCH_SR, mono=True)
                g, sec, stats = P.lead_gap_check(d, lead, back, P.PITCH_SR)
            except Exception as e:
                P.log_error("lead_fix_sweep", e)
                continue
            if g is None:
                switched = P._split_note(d, stats)
                P.update_meta(d, lead_fix=P.LEAD_FIX_V, lead_fix_sec=0, lead_fix_lrc=P._lrc_stamp(d), block_fix=P.BLOCK_FIX_V)
                if switched and s.get("steps", {}).get("pitch"):
                    jobs.submit("process", sid, P.process_song(sid, ["pitch"]), label="leadfix")
            else:
                print(f"[separate] {s.get('title') or sid}：主唱約 {sec:.0f} 秒被分到合音，排入背景修正", flush=True)
                jobs.submit("process", sid, P.lead_fix_job(sid, after=prerender_key), label="leadfix")
            time.sleep(0.5)
    except Exception as e:
        P.log_error("lead_fix_sweep", e)


def storage_cleaner() -> None:
    """2.4.4：自動清掉歌曲庫裡用不到的檔案（規則見 P.clean_song）。開程式 1 分鐘後清一次，之後每 10 分鐘看一次。
    移調版本：平常閒置 30 分鐘就清；直播中放寬到 12 小時，同一場再唱到不用重算。正在處理的歌不碰。"""
    time.sleep(60)
    while True:
        try:
            _clean_library()
            P.list_songs()
            P.save_song_cache()
        except Exception as e:
            P.log_error("storage_cleaner", e)
        time.sleep(600)


def _clean_library() -> int:
    idle = 12 * 3600 if P.live_status()["hold"] else 1800
    freed = n = 0
    for d in list(P.LIB.iterdir()):
        if P.STORAGE.get("moving"):
            break
        if not d.is_dir() or not (d / "meta.json").exists():
            continue
        busy = {j.get("song") for j in jobs.active() + vjobs.active() if j["status"] in ("queued", "running")}
        if d.name in busy:
            continue
        try:
            got = P.clean_song(d, _VARIANT_USED.get(d.name, 0.0), idle)
        except Exception as e:
            P.log_error(f"clean {d.name}", e)
            continue
        if got:
            freed += got
            n += 1
    if freed:
        print(f"[storage] 清掉 {n} 首歌用不到的移調版本與暫存，釋放 {freed / 1e6:.0f} MB", flush=True)
    return freed


def unfinished_sweep() -> None:
    """2.3.6：音檔已經下載好、卻沒分離完／沒分析完旋律，而且也不在佇列裡的歌（舊版關掉時佇列沒保存、
    處理到一半被中斷留下來的），開程式後自動補排到佇列最後；之後每 5 分鐘再看一次。
    以前要按「用高品質人聲模型重做全部歌曲」才會補做。排成背景工作：直播中暫停，不搶直播的 CPU／顯示卡。被取消下載的不排；
    這次開程式已經補排過一次的（例如失敗了）不會一直重排，重開程式才會再試一次。"""
    _QUEUE_READY.wait()
    time.sleep(20)
    tried: set[str] = set()
    while True:
        try:
            _unfinished_scan(tried)
        except Exception as e:
            P.log_error("unfinished_sweep", e)
        time.sleep(300)


def _unfinished_scan(tried: set) -> int:
    with jobs.lock:   # 排隊中、處理中，或這次開程式被按過停止的：不自動排
        busy = {j.get("song") for j in jobs.state.values()
                if j.get("status") in ("queued", "running", "cancelled") or j.get("cancel")}
    todo = []
    for s in P.list_songs():
        sid = s["id"]
        st = s.get("steps") or {}
        if sid in tried or sid in busy or not st.get("import"):
            continue
        if st.get("separate") and st.get("pitch"):
            continue
        if s.get("dl_state") or s.get("dl_cancelled"):
            continue   # 下載排隊中、失敗、被取消的：照原本的下載流程
        todo.append(s)
    todo.sort(key=lambda m: m.get("created") or 0)
    for s in todo:
        tried.add(s["id"])
        submit_unfinished(s["id"], ["separate", "pitch"], label="resume")   # 背景工作：直播中暫停
    if todo:
        print(f"[job] {len(todo)} 首音檔已下載但還沒處理完的歌，已自動排進佇列："
              + "、".join((m.get("title") or m["id"]) for m in todo[:10])
              + ("…" if len(todo) > 10 else ""), flush=True)
    return len(todo)


def live_light_upgrade() -> None:
    """直播中匯入、先用輕量模型處理的歌：直播結束後自動用高品質模型重新分離＋分析旋律（歌詞、錄音不動）。
    upgrade 是背景工作，萬一又開播會自動暫停。"""
    time.sleep(90)
    tried: set[str] = set()   # 這次開程式已經排過的（失敗或被按停止就不再自動排）
    while True:
        try:
            cfg = P.load_config()
            if not P.live_status(cfg)["hold"] and P.hq_models_ready(cfg):
                for s in P.list_songs():
                    sid = s["id"]
                    if not s.get("live_light") or sid in tried:
                        continue
                    if any(jobs.find("process", sid, lb) for lb in ("upgrade", "max", "fine", "all", "youtube")):
                        continue
                    proc = P.process_song(sid, ["separate", "pitch"])

                    def run(report, sid=sid, proc=proc):
                        proc(report)
                        try:
                            prerender_key(sid)   # 重新分軌會清掉舊的移調版本
                        except Exception as e:
                            P.log_error("live_light_upgrade prerender", e)
                    jobs.submit("process", sid, run, label="upgrade")
                    tried.add(sid)
        except Exception as e:
            P.log_error("live_light_upgrade", e)
        time.sleep(120)


def loudness_backfill() -> None:
    """在背景補量各音軌組合的響度（每首約 2～3 秒）：還沒量過的，還有
    2.4.5：量過之後分軌又改寫過的（主唱搬回、精細處理…），不然播放時照舊的數字調音量，會比別首大聲或小聲。
    平常只看檔案時間，很快；直播中、有處理工作在跑時暫停。"""
    time.sleep(60)
    while True:
        try:
            dirs = [d for d in P.LIB.iterdir() if d.is_dir() and (d / "meta.json").exists()]
        except OSError:
            dirs = []
        n = 0
        for d in dirs:
            try:
                meta = P.read_meta(d)
                if not meta.get("steps", {}).get("separate") or not P._stems_sig(d) \
                        or (meta.get("combo_lufs") and meta.get("combo_lufs_sig") == P._stems_sig(d)):
                    continue
                while P.live_status()["hold"] or P.STORAGE.get("moving") \
                        or any(j["status"] == "running" for j in jobs.active() + vjobs.active()):
                    time.sleep(15)
                if d.name not in _LOUD_BUSY:
                    P.measure_stem_loudness(d)
                    n += 1
                    time.sleep(1)
            except Exception as e:
                P.log_error("loudness_backfill", e)
        if n:
            print(f"[loudness] 重新量了 {n} 首歌的音量", flush=True)
        time.sleep(600)


# GitHub 上有比較新的版本時，latest 是新版的版本號。can_install＝可以在程式裡一鍵更新；
# state：""、downloading（下載安裝檔中，progress 0～1）、installing（已啟動安裝檔）、error
UPDATE = {"latest": None, "url": RELEASES_URL, "can_install": False, "state": "", "progress": 0.0, "error": ""}
_UPDATE_ASSET: dict = {}   # 新版安裝檔：name、url、size、digest
_update_lock = threading.Lock()
ASSET_PREFIX = "https://github.com/LeihuTW/Leihu-singsing/releases/download/"


def _ver(s: str) -> tuple:
    """版本比較用。測試版（2.5.0-test1）算比同號的正式版舊，正式版出來時才會提醒更新。"""
    return tuple((*(int(x) for x in re.findall(r"\d+", s)[:3]), 0 if "test" in s.lower() else 1))


def _installed_copy() -> bool:
    """是用安裝檔裝的（有內建的 Python 和解除安裝程式）。開發用的原始碼資料夾不做自動更新。"""
    return sys.platform == "win32" and (P.ROOT / "python" / "pythonw.exe").exists() \
        and (P.ROOT / "uninstall.exe").exists()


def check_update() -> None:
    """啟動時到 GitHub 查一次最新版本，有新版就在畫面上方提示。沒網路或查不到就什麼都不顯示。"""
    time.sleep(5)
    try:
        r = P._http_json("https://api.github.com/repos/LeihuTW/Leihu-singsing/releases/latest",
                         {"Accept": "application/vnd.github+json"})
        tag = str(r.get("tag_name") or "")
        if _ver(tag) <= _ver(VERSION):
            return
        # 安裝檔要有 GitHub 提供的 SHA-256 檢查碼，下載完才能確認檔案完整、沒被換掉
        asset = next((a for a in r.get("assets") or [] if str(a.get("name", "")).endswith("-Setup.exe")
                      and str(a.get("browser_download_url", "")).startswith(ASSET_PREFIX)
                      and str(a.get("digest") or "").startswith("sha256:")), None)
        if asset:
            _UPDATE_ASSET.update(name=asset["name"], url=asset["browser_download_url"],
                                 size=int(asset.get("size") or 0), digest=asset["digest"])
        UPDATE.update(latest=tag.lstrip("vV"),   # 下載頁連結固定用 releases/latest（開啟網址有白名單）
                      can_install=bool(asset) and _installed_copy())
        print(f"[update] 有新版本 {tag}（目前 {VERSION}，一鍵更新：{UPDATE['can_install']}）", flush=True)
    except Exception as e:
        P.log_error("check_update", e)


def _download_and_install() -> None:
    """下載新版安裝檔、核對檢查碼，再用安靜模式執行。安裝檔會先關閉程式，裝完自動重新開啟。"""
    import hashlib
    import urllib.request
    a = _UPDATE_ASSET
    try:
        folder = Path(tempfile.gettempdir()) / "LeihuLiantai-update"
        folder.mkdir(exist_ok=True)
        exe, part = folder / a["name"], folder / (a["name"] + ".part")
        h, got = hashlib.sha256(), 0
        req = urllib.request.Request(a["url"], headers={"User-Agent": P.USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as r, open(part, "wb") as f:
            while chunk := r.read(1 << 16):
                f.write(chunk)
                h.update(chunk)
                got += len(chunk)
                UPDATE["progress"] = round(min(got / a["size"], 1.0), 3) if a["size"] else 0.0
        if f"sha256:{h.hexdigest()}" != a["digest"]:
            part.unlink(missing_ok=True)
            raise P.UserError("下載的安裝檔不完整（檢查碼不符），請再試一次或到下載頁手動下載")
        part.replace(exe)
        UPDATE.update(state="installing", progress=1.0)
        print(f"[update] 啟動安裝檔 {exe}", flush=True)
        # /S＝安靜模式（沿用已下載的套件與模型，只更新需要的部分）；/D 一定要放最後、不能加引號
        cmd = f'"{exe}" /S /D={P.ROOT}'
        flags = 0x00000008 | 0x00000200   # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP：程式關閉時安裝檔不會跟著結束
        try:
            subprocess.Popen(cmd, creationflags=flags | 0x01000000, close_fds=True)   # CREATE_BREAKAWAY_FROM_JOB
        except OSError:
            subprocess.Popen(cmd, creationflags=flags, close_fds=True)
    except Exception as e:
        UPDATE.update(state="error", error=str(e) if isinstance(e, P.UserError) else f"更新失敗：{e}")
        P.log_error("update", e)


@app.post("/api/update/install")
def update_install():
    """畫面上按「更新」：在背景下載並執行新版安裝檔。"""
    if not UPDATE["can_install"]:
        raise P.UserError("這個版本沒辦法在程式裡更新，請到下載頁下載新版安裝檔")
    with _update_lock:
        if UPDATE["state"] in ("downloading", "installing"):
            return jsonify(ok=True)
        UPDATE.update(state="downloading", progress=0.0, error="")
    threading.Thread(target=_download_and_install, daemon=True, name="update").start()
    return jsonify(ok=True)


def main():
    P.LIB.mkdir(exist_ok=True)
    watch_parent()
    P.load_song_cache()
    threading.Thread(target=prefetcher, daemon=True, name="prefetch").start()
    threading.Thread(target=loudness_backfill, daemon=True, name="loudness").start()
    threading.Thread(target=live_light_upgrade, daemon=True, name="live-light").start()
    threading.Thread(target=lead_fix_sweep, daemon=True, name="lead-fix").start()

    def restore():   # 要讀整個歌曲庫，放背景做，畫面不用等它
        resume_downloads()
        restore_queue()   # 先排回上次的佇列，queue_saver 才開始存新的
    threading.Thread(target=restore, daemon=True, name="restore").start()
    threading.Thread(target=queue_saver, daemon=True, name="queue-saver").start()
    threading.Thread(target=unfinished_sweep, daemon=True, name="unfinished").start()
    threading.Thread(target=storage_cleaner, daemon=True, name="storage-cleaner").start()
    threading.Thread(target=remove_duet_leftovers, daemon=True, name="cleanup").start()
    threading.Thread(target=fix_hui_library, daemon=True, name="fix-hui").start()
    threading.Thread(target=twp_fix_library, daemon=True, name="fix-twp").start()
    threading.Thread(target=P.clear_false_recheck, daemon=True, name="recheck").start()
    threading.Thread(target=check_update, daemon=True, name="update").start()
    url = f"http://{HOST}:{PORT}"
    print(f"\n  {P.APP_NAME} {VERSION} 已啟動：{url}\n  關閉這個視窗就會結束程式。\n")
    if "--no-browser" not in sys.argv:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    app.run(host=HOST, port=PORT, debug=False, threaded=True)


if __name__ == "__main__":
    main()
