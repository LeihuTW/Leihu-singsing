"""雷虎練唱台：用顯示卡的工作（人聲分離、音高分析、歌詞辨識）在獨立的子程式裡執行（2.1.1）。

為什麼要分出來：
  PyTorch、ONNX Runtime、faster-whisper（CTranslate2）各有自己的顯示卡記憶體快取，
  torchcrepe 還會把模型存在全域變數裡，CUDA 執行環境本身也要 0.5～1 GB。
  這些在同一個程式裡就算清了也還不乾淨，只有程式結束才會全部還給系統。
  所以主程式（介面、播放、KEY 轉換）完全不載入 CUDA；要用顯示卡時才開子程式，
  子程式閒置 30 秒就結束，顯示卡記憶體回到開練唱台之前的水準，直播和 VTube Studio 不會被擠到。

做法：主程式用 subprocess 開 `python -c "import gpu_worker; gpu_worker.serve(...)"`，
  再用 multiprocessing.connection 互傳工作與結果。不用 multiprocessing.Process(spawn) 是因為
  spawn 會在子程式裡重新執行主程式的模組（介面、伺服器），又慢又容易出錯。
  按「停止」或「全部暫停」時直接結束子程式，顯示卡馬上釋放。
"""
from __future__ import annotations

import atexit
import gc
import os
import secrets
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

IDLE_EXIT = 30.0      # 子程式閒置幾秒後結束（把顯示卡記憶體全部還回去）
SPAWN_TIMEOUT = 90.0  # 子程式這麼久還沒連上就放棄，改在主程式裡做
# 子程式多久沒有任何回報就當作卡住（結束它，改在主程式裡做）。分離每一小段都會回報進度；
# 旋律分析中途沒有進度，用整體時間判斷
STALL = {"separate": 120.0, "whisper": 900.0, "pitch": 600.0, "probe": 180.0}
CURRENT = threading.local()   # 目前這個執行緒的工作：check() 會在按停止／暫停時丟出例外
MAX_WORKERS = 3       # 最多同時幾個子程式（兩首同時分離＋一首分析旋律）
ROOT = Path(__file__).resolve().parent

BELOW_NORMAL, NORMAL = 0x00004000, 0x00000020   # Windows 程式優先順序


# ================================================================ 子程式

def _set_priority(low: bool) -> None:
    if sys.platform == "win32":
        try:
            import ctypes
            k = ctypes.windll.kernel32
            k.SetPriorityClass(k.GetCurrentProcess(), BELOW_NORMAL if low else NORMAL)
        except Exception:
            pass
    else:
        try:
            cur = os.getpriority(os.PRIO_PROCESS, 0)
            if low and cur < 10:
                os.setpriority(os.PRIO_PROCESS, 0, 10)
        except Exception:
            pass


def _parent_alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
        if not h:
            return False
        try:
            return k.WaitForSingleObject(h, 0) != 0   # 0 = 已結束
        finally:
            k.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _watch_parent(pid: int) -> None:
    """主程式被強制關掉時，子程式也跟著結束（不要留著佔顯示卡）。"""
    while True:
        time.sleep(3)
        if not _parent_alive(pid):
            os._exit(0)


def _cleanup() -> None:
    """每個工作做完：清掉 torchcrepe 的全域模型、PyTorch 的暫存。分離器、ONNX session、Whisper 模型
    在各工作裡已經刪掉；CUDA 執行環境本身要等子程式結束才會還。"""
    tc = sys.modules.get("torchcrepe.infer") or sys.modules.get("torchcrepe")
    if tc is not None:
        try:
            import torchcrepe
            torchcrepe.infer.model = None
            torchcrepe.infer.capacity = None
        except Exception:
            pass
    gc.collect()
    if "torch" in sys.modules:
        try:
            import torch
            if torch.cuda.is_available() and torch.cuda.is_initialized():
                torch.cuda.synchronize()
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
        except Exception:
            pass


def _vram(tag: str) -> None:
    """記下顯示卡記憶體剩多少（logs/app.log）。其他程式把顯示卡記憶體用滿時，Windows 會改用很慢的
    共用記憶體，分離看起來就像卡住；有這行才分得出來。"""
    try:
        import torch
        if torch.cuda.is_available():
            free, total = torch.cuda.mem_get_info()
            warn = "（不足：其他程式佔用太多，處理會非常慢）" if free < 1.5e9 else ""
            print(f"[gpu] {tag}：顯示卡記憶體可用 {free / 1e9:.1f}／{total / 1e9:.1f} GB{warn}", flush=True)
    except Exception:
        pass


def t_probe(P, progress):
    ok = P.cuda_ok()
    info = {"ok": bool(ok), "note": P.CUDA_NOTE, "cc": None, "name": ""}
    if ok:
        try:
            import torch
            info["cc"] = torch.cuda.get_device_capability(0)[0]
            info["name"] = torch.cuda.get_device_name(0)
            info["vram"] = int(torch.cuda.get_device_properties(0).total_memory)   # 顯示卡記憶體總量（位元組）
        except Exception:
            pass
    return info


def t_separate(P, progress, model: str, inp: str, out: str, overlap: int, autocast: bool,
               label: str, start: float, span: float) -> list[str]:
    try:
        import torch  # noqa: F401  先載入 PyTorch 的 CUDA 函式庫，ONNX 會沿用同一份
    except Exception:
        pass
    from audio_separator.separator import Separator
    sep = Separator(output_dir=out, model_file_dir=str(P.MODELS / "uvr"),
                    output_format="WAV", sample_rate=P.SR, use_autocast=autocast,
                    # 高品質模型（Roformer）每一段音訊預設重複算 4 次再平均；2 次的結果幾乎一樣，時間約省一半
                    mdxc_params={"segment_size": 256, "override_model_segment_size": False, "batch_size": None,
                                 "overlap": overlap, "pitch_shift": 0})
    # 2.3.5：audio-separator 模型載入失敗時會直接 sys.exit(1)，錯誤只剩「SystemExit: 1」看不出原因。
    # 把它的錯誤訊息收起來，改丟一般的錯誤，主程式才能改用標準模型、也能在歌曲清單上顯示真正的原因
    import logging
    errs: list[str] = []

    class _Grab(logging.Handler):
        def emit(self, rec):
            if rec.levelno >= logging.ERROR:
                errs.append(rec.getMessage())
    grab = _Grab()
    logging.getLogger("audio_separator").addHandler(grab)
    try:
        try:
            sep.load_model(model_filename=model)
        except SystemExit:
            why = next((e for e in errs if e.startswith("Error:") or "Failed" in e), errs[0] if errs else "")
            raise RuntimeError(f"模型載入失敗（{model}）：{why[:300] or '原因不明'}") from None
        with P._sep_progress(label, progress, start, span):
            outs = sep.separate(inp)
        return [str(p) for p in P._outputs(outs, Path(out))]
    finally:
        logging.getLogger("audio_separator").removeHandler(grab)
        # 確實刪掉模型與 ONNX session（ONNX Runtime 的顯示卡記憶體池要 session 被刪掉才會還）
        mi = getattr(sep, "model_instance", None)
        if mi is not None:
            for a in ("model_run", "model", "model_instance"):
                try:
                    setattr(mi, a, None)
                except Exception:
                    pass
        sep.model_instance = None
        del sep, mi


def t_pitch(P, progress, y16, cfg: dict, strict: bool):
    return P._track_pitch_local(y16, cfg, strict)


def t_whisper(P, progress, y16, cfg: dict, want: str, per_song: bool) -> dict:
    progress("載入語音辨識模型（第一次會下載）", 0.7)
    model = P._whisper_model(cfg)
    try:
        progress("判斷歌詞語言", 0.74)
        lang, lang_note = P.pick_language(model, y16, want, per_song)
        progress("辨識歌詞", 0.75)
        stats: list = []
        try:
            segs, info = model.transcribe(
                y16, language=lang, vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500},
                word_timestamps=True, condition_on_previous_text=False, beam_size=5)
            words = P._collect_words(segs, len(y16) / P.PITCH_SR, progress, stats)
        except RuntimeError:
            # 例如有顯示卡但缺 CUDA 函式庫：改用 CPU 重跑
            traceback.print_exc()
            from faster_whisper import WhisperModel
            try:
                model.model.unload_model()
            except Exception:
                pass
            model = WhisperModel(cfg.get("whisper_model") or "large-v3-turbo", device="cpu",
                                 compute_type="int8", download_root=str(P.MODELS / "whisper"))
            segs, info = model.transcribe(y16, language=lang, vad_filter=True,
                                          word_timestamps=True, condition_on_previous_text=False)
            stats = []
            words = P._collect_words(segs, len(y16) / P.PITCH_SR, progress, stats)
        return {"words": [{"word": w.word, "start": w.start, "end": w.end,
                           "probability": getattr(w, "probability", None)} for w in words],
                "stats": stats, "language": getattr(info, "language", lang) or "",
                "lang": lang, "lang_note": lang_note}
    finally:
        try:
            model.model.unload_model()   # CTranslate2：模型與它的顯示卡記憶體一起放掉
        except Exception:
            pass
        del model


def t_mms(P, progress, song_dir: str, lines: list, skip: list, hints=None, cpu: bool = False) -> list:
    """2.5.0 歌詞逐字強制對齊（MMS）。"""
    import mms_align as M
    d = Path(song_dir)
    notes = []
    try:
        import json
        pj = json.loads((d / "pitch.json").read_text("utf-8"))
        notes = [(float(a), float(b), float(m)) for a, b, m in pj.get("notes", [])]
    except Exception:
        pass
    import faulthandler
    try:   # 平常 5～40 秒；卡住時把停在哪一行寫進 app.log，才查得到原因
        faulthandler.dump_traceback_later(45, repeat=True, file=sys.stdout)
    except Exception:
        pass
    try:
        return M.align(d, lines, P.MODELS, notes, skip=skip, progress=progress,
                       device="cpu" if cpu else None, hints=hints)
    finally:
        faulthandler.cancel_dump_traceback_later()


TASKS = {"probe": t_probe, "separate": t_separate, "pitch": t_pitch, "whisper": t_whisper, "mms": t_mms}


def serve(address, authkey_hex: str, parent_pid: int) -> None:
    """子程式進入點。"""
    # CTranslate2 預設會把用過的顯示卡記憶體留著重複用；改成用完就還（要在載入 ctranslate2 之前設定）
    os.environ.setdefault("CT2_CUDA_ALLOCATOR", "cuda_malloc_async")
    from multiprocessing.connection import Client
    conn = Client(address, authkey=bytes.fromhex(authkey_hex))
    conn.send(("hello", os.getpid()))
    threading.Thread(target=_watch_parent, args=(parent_pid,), daemon=True).start()
    sys.path.insert(0, str(ROOT))
    import pipeline as P
    P.IN_WORKER = True
    if os.environ.get("LEIHU_CPU_WORKER"):
        try:
            import torch
            torch.set_num_threads(max(1, (os.cpu_count() or 2) // 2))
        except Exception:
            pass
        _set_priority(True)
    print(f"[gpu] 子程式 {os.getpid()} 啟動" + ("（只用 CPU）" if os.environ.get("LEIHU_CPU_WORKER") else ""), flush=True)
    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError):
            break
        if not msg or msg[0] == "exit":
            break
        _, name, args, kw, low = msg
        _set_priority(low)

        def progress(step, p):
            conn.send(("p", step, p))
        try:
            if name != "mms" and "mms_align" in sys.modules:   # 對齊模型佔約 1.4 GB：換做別的工作時先放掉
                sys.modules["mms_align"]._MODEL.clear()
                _cleanup()
            if name != "probe":
                _vram(f"{name} 開始")
            res = TASKS[name](P, progress, *args, **kw)
            out = ("ok", res)
        except BaseException as e:   # noqa: BLE001  任何錯誤都要回報給主程式
            traceback.print_exc()
            out = ("err", type(e).__name__, str(e))
        finally:
            _cleanup()
            if name != "probe":
                _vram(f"{name} 結束、清理後")
        try:
            conn.send(out)
        except Exception as e:
            conn.send(("err", type(e).__name__, f"結果傳不回主程式：{e}"))
    print(f"[gpu] 子程式 {os.getpid()} 閒置結束，顯示卡記憶體已釋放", flush=True)
    os._exit(0)


# ================================================================ 主程式這一端

class WorkerFailed(RuntimeError):
    """子程式開不起來或卡住：改在主程式裡做（顯示卡記憶體會留到程式關閉，但工作不會卡住）。"""


class GpuStalled(WorkerFailed):
    """顯示卡處理程式做到一半沒有進度：幾乎都是顯示卡被其他程式（直播軟體、VTube Studio、遊戲）佔滿。
    這時改在主程式裡用顯示卡做只會一樣卡、還會拖慢整台電腦，所以不改到主程式，交給呼叫的人改用 CPU。"""


class RemoteError(RuntimeError):
    def __init__(self, kind: str, msg: str):
        super().__init__(f"{kind}: {msg}" if kind not in ("RuntimeError",) else msg)
        self.kind, self.msg = kind, msg


class _Worker:
    def __init__(self, proc, conn, pid):
        self.proc, self.conn, self.pid = proc, conn, pid
        self.busy = True
        self.last = time.time()

    def alive(self) -> bool:
        return self.proc.poll() is None

    def kill(self) -> None:
        for fn in (lambda: os.kill(self.pid, 9) if sys.platform != "win32" else _win_kill(self.pid),
                   lambda: _kill_tree(self.proc), self.proc.kill):
            try:
                fn()
            except Exception:
                pass
        try:
            self.conn.close()
        except Exception:
            pass
        try:
            self.proc.wait(5)
        except Exception:
            pass


_JOB = {"h": None}


def _bind_to_job(proc) -> None:
    """Windows：把子程式放進「練唱台關掉就一起結束」的工作物件（Job Object）。
    就算子程式卡在顯示卡運算裡、自己的檢查跑不動，練唱台一關，系統也會把它（和它開的 Python）一起結束。"""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.windll.kernel32
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        if _JOB["h"] is None:
            class BASIC(ctypes.Structure):
                _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                            ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                            ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                            ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                            ("SchedulingClass", wintypes.DWORD)]

            class IO(ctypes.Structure):
                _fields_ = [(n, ctypes.c_uint64) for n in ("r", "w", "o", "rb", "wb", "ob")]

            class EXT(ctypes.Structure):
                _fields_ = [("Basic", BASIC), ("Io", IO), ("ProcessMemoryLimit", ctypes.c_size_t),
                            ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                            ("PeakJobMemoryUsed", ctypes.c_size_t)]
            h = k.CreateJobObjectW(None, None)
            info = EXT()
            info.Basic.LimitFlags = 0x2000   # KILL_ON_JOB_CLOSE
            if not k.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info)):
                print(f"[gpu] 無法設定工作物件（{k.GetLastError()}）", flush=True)
            _JOB["h"] = h
        if not k.AssignProcessToJobObject(_JOB["h"], int(proc._handle)):
            print(f"[gpu] 無法把處理程式放進工作物件（{k.GetLastError()}）", flush=True)
    except Exception as e:
        print(f"[gpu] 工作物件設定失敗：{e}", flush=True)


def _kill_tree(proc) -> None:
    """Windows 虛擬環境的 python.exe 只是啟動器，真正的 Python 是它開出來的：要連同它開的程式一起結束，
    不然真正在用顯示卡的那個會留在背景。"""
    if sys.platform == "win32" and proc.poll() is None:
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True,
                       creationflags=0x08000000, timeout=15)


def _win_kill(pid: int) -> None:
    import ctypes
    k = ctypes.windll.kernel32
    h = k.OpenProcess(0x0001, False, pid)   # PROCESS_TERMINATE
    if h:
        k.TerminateProcess(h, 1)
        k.CloseHandle(h)


class Pool:
    def __init__(self, cpu: bool = False):
        self.cpu = cpu   # True：只用 CPU 的處理程式（直播中用，完全不碰顯示卡）
        self.cv = threading.Condition()
        self.workers: list[_Worker] = []
        self.starting = 0
        self.listener = None
        self.hello: dict[int, object] = {}
        self.authkey = secrets.token_bytes(16)
        self.started = False

    # -- 子程式管理
    def _start(self) -> None:
        if self.started:
            return
        from multiprocessing.connection import Listener
        self.listener = Listener(authkey=self.authkey)
        threading.Thread(target=self._accept, daemon=True, name="gpu-accept").start()
        threading.Thread(target=self._reaper, daemon=True, name="gpu-reaper").start()
        atexit.register(self.shutdown)
        self.started = True

    def _accept(self) -> None:
        while True:
            try:
                c = self.listener.accept()
                msg = c.recv()
                if msg and msg[0] == "hello":
                    with self.cv:
                        self.hello[msg[1]] = c
                        self.cv.notify_all()
            except Exception:
                time.sleep(0.5)

    def _spawn(self) -> _Worker:
        cmd = [sys.executable, "-c",
               f"import gpu_worker; gpu_worker.serve({self.listener.address!r}, {self.authkey.hex()!r}, {os.getpid()})"]
        flags = 0x08000000 if sys.platform == "win32" else 0   # CREATE_NO_WINDOW
        env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1")
        if self.cpu:   # 看不到顯示卡：PyTorch、ONNX 都改用 CPU；只用一半的核心，留給直播軟體
            half = str(max(1, (os.cpu_count() or 2) // 2))
            env.update(CUDA_VISIBLE_DEVICES="-1", OMP_NUM_THREADS=half, MKL_NUM_THREADS=half, LEIHU_CPU_WORKER="1")
        out = None
        try:
            sys.stdout.flush()
            sys.stdout.fileno()
            out = sys.stdout   # 子程式的訊息也寫進 logs/app.log（沒指定的話 Windows 會寫到看不見的主控台）
        except Exception:
            out = None
        t0 = time.time()
        print("[gpu] 開啟顯示卡處理程式…", flush=True)
        if sys.platform == "win32":
            flags |= 0x00000004   # CREATE_SUSPENDED：先放進工作物件再開始跑，它開出的 Python 才會一起被管到
        proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, creationflags=flags,
                                stdout=out, stderr=subprocess.STDOUT if out else None)
        _bind_to_job(proc)
        if sys.platform == "win32":
            try:
                import ctypes
                ctypes.windll.ntdll.NtResumeProcess(ctypes.c_void_p(int(proc._handle)))
            except Exception as e:
                print(f"[gpu] 無法啟動處理程式：{e}", flush=True)
        end = time.time() + SPAWN_TIMEOUT
        with self.cv:
            while True:
                # Windows 的虛擬環境 python.exe 會再開一個真正的 Python，回報的 pid 是那一個
                got = None
                for pid, c in list(self.hello.items()):
                    if pid == proc.pid or _is_child(pid, proc.pid):
                        got = (pid, self.hello.pop(pid))
                        break
                if got is None and len(self.hello) == 1 and self.starting == 1 and sys.platform == "win32":
                    pid = next(iter(self.hello))
                    got = (pid, self.hello.pop(pid))
                if got:
                    print(f"[gpu] 顯示卡處理程式 {got[0]} 已連上（{time.time() - t0:.1f} 秒）", flush=True)
                    return _Worker(proc, got[1], got[0])
                if proc.poll() is not None:
                    raise WorkerFailed(f"顯示卡處理程式啟動失敗（代碼 {proc.returncode}），詳細原因在 logs/app.log")
                if time.time() > end:
                    try:
                        _kill_tree(proc)
                    except Exception:
                        pass
                    proc.kill()
                    raise WorkerFailed("顯示卡處理程式啟動逾時")
                self.cv.wait(0.5)

    def _acquire(self) -> _Worker:
        with self.cv:
            self._start()
            while True:
                for w in self.workers:
                    if not w.busy and w.alive():
                        w.busy = True
                        return w
                if len(self.workers) + self.starting < MAX_WORKERS:
                    self.starting += 1
                    break
                self.cv.wait(1)
        try:
            w = self._spawn()
        finally:
            with self.cv:
                self.starting -= 1
        with self.cv:
            self.workers.append(w)
        return w

    def _release(self, w: _Worker) -> None:
        with self.cv:
            w.busy = False
            w.last = time.time()
            self.cv.notify_all()

    def _drop(self, w: _Worker) -> None:
        w.kill()
        with self.cv:
            if w in self.workers:
                self.workers.remove(w)
            self.cv.notify_all()

    def _reaper(self) -> None:
        while True:
            time.sleep(3)
            old = []
            with self.cv:
                for w in list(self.workers):
                    if not w.alive():
                        self.workers.remove(w)
                    elif not w.busy and time.time() - w.last > IDLE_EXIT:
                        self.workers.remove(w)
                        old.append(w)
            for w in old:
                try:
                    w.conn.send(("exit",))
                    w.proc.wait(10)
                except Exception:
                    pass
                if w.alive():
                    w.kill()

    def shutdown(self) -> None:
        with self.cv:
            ws, self.workers = list(self.workers), []
        for w in ws:
            w.kill()

    def count(self) -> int:
        with self.cv:
            return len(self.workers)

    # -- 呼叫
    def call(self, name: str, *args, progress=None, low: bool = False, **kw):
        """在子程式裡執行 TASKS[name]。progress(step, p) 由主程式這邊呼叫；它或 CURRENT.check() 丟出例外
        （停止、暫停）時直接結束子程式，顯示卡馬上釋放。子程式太久沒回報就當作卡住（WorkerFailed）。"""
        w = self._acquire()
        ok = False
        check = getattr(CURRENT, "check", None)
        stall = STALL.get(name, 600.0)
        t0 = last = time.time()
        print(f"[gpu] {name} 交給處理程式 {w.pid}" + ("（直播中，低優先順序）" if low else ""), flush=True)
        try:
            w.conn.send(("task", name, args, kw, low))
            while True:
                if w.conn.poll(0.5):
                    msg = w.conn.recv()
                    last = time.time()
                    if msg[0] == "p":
                        if progress:
                            progress(msg[1], msg[2])
                        continue
                    ok = True   # 子程式正常回覆（成功或一般錯誤）：可以繼續用
                    print(f"[gpu] {name} {'完成' if msg[0] == 'ok' else '失敗'}（{time.time() - t0:.1f} 秒）", flush=True)
                    if msg[0] == "ok":
                        return msg[1]
                    if msg[1] == "UserError":
                        import pipeline as P
                        raise P.UserError(msg[2])
                    raise RemoteError(msg[1], msg[2])
                if check:
                    check()
                if not w.alive():
                    raise RuntimeError(f"顯示卡處理程式意外結束（代碼 {w.proc.returncode}），詳細原因在 logs/app.log")
                if time.time() - last > stall:
                    raise GpuStalled(f"顯示卡處理程式 {stall:.0f} 秒沒有回應（{name}）")
        finally:
            if ok and w.alive():
                self._release(w)
            else:
                self._drop(w)


def _is_child(pid: int, parent: int) -> bool:
    """pid 是不是 parent 開出來的（Windows 虛擬環境的 python.exe 會再開一個真正的 Python）。"""
    if sys.platform != "win32":
        try:
            with open(f"/proc/{pid}/stat") as f:
                return int(f.read().rsplit(")", 1)[1].split()[1]) == parent
        except Exception:
            return False
    try:
        import ctypes
        from ctypes import wintypes

        class PE(ctypes.Structure):
            _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                        ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_void_p),
                        ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                        ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long),
                        ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_char * 260)]
        k = ctypes.windll.kernel32
        snap = k.CreateToolhelp32Snapshot(0x2, 0)
        e = PE()
        e.dwSize = ctypes.sizeof(PE)
        try:
            ok = k.Process32First(snap, ctypes.byref(e))
            while ok:
                if e.th32ProcessID == pid:
                    return e.th32ParentProcessID == parent
                ok = k.Process32Next(snap, ctypes.byref(e))
        finally:
            k.CloseHandle(snap)
    except Exception:
        pass
    return False


POOL = Pool()
CPU_POOL = Pool(cpu=True)   # 2.3.2：直播中用的 CPU 處理程式


_BROKEN = {"until": 0.0, "why": ""}
# 2.3.2：顯示卡記憶體不到 10 GB 時，一次只讓一個工作用顯示卡。
# 實測 8 GB 卡上「分離（BS-Roformer）」和「上一首的音高分析」同時跑，分離會卡在 2% 不動。
_GPU_GATE = threading.Lock()


class _gate:
    def __init__(self, progress):
        self.on, self.progress = False, progress

    def __enter__(self):
        try:
            import pipeline as P
            if P.parallel_ok():
                return self
        except Exception:
            pass
        check = getattr(CURRENT, "check", None)
        waited = False
        while not _GPU_GATE.acquire(timeout=0.5):
            if not waited:
                waited = True
                print("[gpu] 顯示卡正在處理另一個工作，等它做完", flush=True)
            if check:
                check()   # 等的時候也能停止、暫停
        self.on = True
        return self

    def __exit__(self, *exc):
        if self.on:
            _GPU_GATE.release()
        return False


def _local(name: str, *args, progress=None, **kw):
    """備援：在主程式裡直接做（會載入 CUDA，顯示卡記憶體要等練唱台關掉才會完全還）。"""
    import pipeline as P
    print(f"[gpu] {name} 改在主程式裡執行（{_BROKEN['why']}）", flush=True)
    return TASKS[name](P, progress or (lambda s, p: None), *args, **kw)


def call(name: str, *args, progress=None, cpu: bool = False, **kw):
    """主程式呼叫：直播中（偵測到直播軟體）子程式用較低的優先順序跑。
    cpu=True：在完全不碰顯示卡的處理程式裡跑（直播中用：直播軟體和 VTube Studio 佔著顯示卡時，
    顯示卡運算會被擠到幾乎停住，實測分離一首卡在 2% 好幾分鐘）。
    子程式開不起來或卡住時，這次改在主程式裡做，接下來 10 分鐘也先不開子程式，避免每首都卡一次。"""
    if cpu:
        return CPU_POOL.call(name, *args, progress=progress, low=True, **kw)
    low = False
    try:
        import pipeline as P
        low = bool(P.live_status()["hold"])
    except Exception:
        pass
    if time.time() < _BROKEN["until"]:
        return _local(name, *args, progress=progress, **kw)
    try:
        with _gate(progress):
            return POOL.call(name, *args, progress=progress, low=low, **kw)
    except GpuStalled as e:
        print(f"[gpu] {e}", flush=True)
        try:
            import pipeline as P
            P.gpu_stalled_mark()   # 接下來一段時間先當作顯示卡很忙：新工作直接用 CPU
        except Exception:
            pass
        if name == "pitch":
            print("[gpu] 顯示卡太忙，音高分析改用 CPU 處理", flush=True)
            return CPU_POOL.call(name, *args, progress=progress, low=True, **kw)
        raise   # separate：由 pipeline 改用 CPU＋標準模型重做；其他工作直接回報失敗
    except WorkerFailed as e:   # 子程式根本開不起來：才改在主程式裡做
        print(f"[gpu] {e}", flush=True)
        _BROKEN.update(until=time.time() + 600, why=str(e))
        return _local(name, *args, progress=progress, **kw)
