"use strict";
/* 練唱台 前端 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const noteName = m => NAMES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);
const fmt = (t, dec = 1) => { t = Math.max(0, t); const m = Math.floor(t / 60); const s = t - m * 60; return `${m}:${s.toFixed(dec).padStart(dec ? dec + 3 : 2, "0")}`; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
/* 2.3.4：音量類設定另外存在練唱台資料夾（ui_prefs.json）。瀏覽器的儲存空間跟著連接埠走，
   連接埠一換（例如 8765 被別的程式占用）或用獨立視窗開，就會回到預設音量。 */
const SERVER_PREFS = ["masterVol", "micGain", "lastVol"];
(() => {
  try {
    const x = new XMLHttpRequest();
    x.open("GET", "/api/ui-prefs", false);   // 開頁面時同步讀一次：後面的程式一開始就讀得到
    x.send();
    if (x.status === 200) {
      const p = JSON.parse(x.responseText) || {};
      for (const k of SERVER_PREFS) if (p[k] != null) localStorage.setItem(k, JSON.stringify(p[k]));
    }
  } catch {}
})();
const _prefQ = {};
let _prefT = 0;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
    if (SERVER_PREFS.includes(k)) {   // 拉音量時不用每一下都寫檔：停 0.5 秒再存
      _prefQ[k] = v; clearTimeout(_prefT);
      _prefT = setTimeout(() => {
        const body = JSON.stringify(_prefQ);
        for (const q of Object.keys(_prefQ)) delete _prefQ[q];
        fetch("/api/ui-prefs", { method: "POST", headers: { "Content-Type": "application/json" }, body }).catch(() => {});
      }, 500);
    }
  },
};

/* 字體：粉圓（內建）／楷書／黑體。先套用上次的設定避免閃一下，再跟伺服器的設定同步 */
function applyFont(f) {
  f = ["huninn", "kai", "sans"].includes(f) ? f : "huninn";
  document.documentElement.dataset.font = f;
  store.set("font", f);
  if (f === "huninn" && document.fonts) document.fonts.load('20px "jf open huninn"').catch(() => {});
}
applyFont(store.get("font", "huninn"));
fetch("/api/config").then(r => r.json()).then(c => { applyFont(c.font); OUT_LABEL = c.audio_out || ""; MON_LABEL = c.monitor_out || ""; applySink(); }).catch(() => {});

async function api(path, opts = {}) {
  if (window.DUET) { const v = DUET.vfs(path, opts); if (v !== undefined) return v; }   // 2.5.0 合唱：對方傳來的歌只在記憶體裡
  const o = { ...opts };
  if (o.json !== undefined) { o.body = JSON.stringify(o.json); o.headers = { "Content-Type": "application/json" }; o.method = o.method || "POST"; delete o.json; }
  const r = await fetch(path, o);
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.error) || `請求失敗（${r.status}）`);
  return data;
}
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ------------------------------------------------------------ 狀態 */
const S = {
  song: null, pitch: null, notes: [], lines: [], range: [55, 79],
  key: 0, speed: 1, bufs: {}, guide: null,
  vol: Object.assign({ lead: 1, back: 1, inst: 1, guide: 0, take: 0.9 }, store.get("lastVol", {})),   // 2.3.4：沿用上次關閉時的音量
  playing: false, t: 0, startCtx: 0, nodes: {}, loopA: null, loopB: null, zoom: 8,
  mic: null, live: [], liveNow: null, rec: null,
  takes: [], take: null, takeBuf: null,
  tap: null, dirty: true, loadingAudio: false,
};
let ctx = null, micCtx = null;
const ac = () => { if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); applySink(); } return ctx; };
/* 音樂輸出裝置。記住裝置名稱（裝置 ID 換瀏覽器就會變），找不到時用系統預設 */
let OUT_LABEL = "";
async function outDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  let list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audiooutput");
  if (list.length && !list.some(d => d.label)) {   // 還沒允許麥克風時看不到裝置名稱
    try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop()); } catch {}
    list = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audiooutput");
  }
  return list.filter(d => d.label && d.deviceId !== "default" && d.deviceId !== "communications");
}
async function applySink() {
  if (!ctx || typeof ctx.setSinkId !== "function") return;
  try {
    const d = OUT_LABEL ? (await outDevices()).find(x => x.label === OUT_LABEL) : null;
    if (OUT_LABEL && !d) toast(`找不到輸出裝置「${OUT_LABEL}」，先用系統預設播放`, 4000);
    const id = d ? d.deviceId : "";
    if ((ctx.sinkId || "") !== id) await ctx.setSinkId(id);
  } catch (e) { toast("切換輸出裝置失敗：" + e.message); }
}
/* 1.4.6：麥克風用另一個獨立的 AudioContext。
   麥克風和耳機是不同裝置時（例如 USB 麥克風），兩邊的時脈不同步；放在播放音樂的同一個 context 裡，
   Windows 上會讓音樂週期性斷音、破音。分開之後，麥克風只負責收音、音高和錄音，不會影響音樂播放。 */
const mc = () => (micCtx ||= new (window.AudioContext || window.webkitAudioContext)());

/* ------------------------------------------------------------ 導覽 */
function show(view) {
  if (window.LIVE && LIVE.on && view !== "about") { liveLayout(); if (view === "practice") renderSongs(); return; }   // 直播模式：歌曲庫和歌詞一起顯示
  $("#view-lib").hidden = view !== "lib";
  $("#view-practice").hidden = view !== "practice";
  $("#view-about").hidden = view !== "about";
  $("#nav-lib").classList.toggle("cur", view === "lib");
  $("#nav-practice").classList.toggle("cur", view === "practice");
  $("#nav-about").classList.toggle("cur", view === "about");
  if (view === "about") pause();
  if (view === "lib") { pause(); loadSongs(); }
  S.dirty = true;
}
$("#nav-lib").onclick = () => show("lib");
$("#back").onclick = () => show("lib");
$("#nav-practice").onclick = () => S.song && show("practice");
$("#nav-about").onclick = () => show("about");
$("#cfg-about").onclick = () => { $("#settings").hidden = true; show("about"); };
// 外部網站連結用系統的瀏覽器開啟（桌面程式視窗裡不能直接開別的網站）
document.addEventListener("click", e => {
  const a = e.target.closest("a[data-ext]");
  if (!a) return;
  e.preventDefault();
  api("/api/open-url", { json: { url: a.href } }).catch(() => window.open(a.href, "_blank"));
});

/* ------------------------------------------------------------ 歌曲庫 */
/* 歌曲庫：分類（自訂）＋關鍵字搜尋 */
const LIB = { songs: [], cats: [], cur: store.get("libCat", "__all__"), q: "" };
async function loadSongs() {
  const [songs, cats] = await Promise.all([api("/api/songs"), api("/api/categories")]);
  LIB.songs = songs; LIB.cats = cats;
  if (!["__all__", "__none__", "__flag__"].includes(LIB.cur) && !cats.includes(LIB.cur)) LIB.cur = "__all__";
  songs.forEach(s => (titles[s.id] = s.title));
  renderCats(); renderSongs();
  if (LIB.q) libSearch();
}
// 歌詞待修：直播中手動標記的，或重新分離後歌詞和歌聲對不太上的（2.1.0）
const lyrNeedsFix = s => !!(s.lyrics_flag || s.lyrics_recheck);
function renderCats() {
  const box = $("#cats"); box.innerHTML = "";
  const count = c => LIB.songs.filter(s => c === "__all__" || (c === "__flag__" ? lyrNeedsFix(s) : c === "__none__" ? !s.category : s.category === c)).length;
  const items = [["__all__", "全部"], ...LIB.cats.map(c => [c, c]), ["__none__", "未分類"]];
  if (LIB.songs.some(lyrNeedsFix) || LIB.cur === "__flag__") items.push(["__flag__", "歌詞待修"]);
  for (const [key, label] of items) {
    if (key === "__none__" && !LIB.cats.length) continue;
    const b = document.createElement("button");
    b.className = "cat" + (LIB.cur === key ? " cur" : "");
    b.innerHTML = `<span></span><span class="n">${count(key)}</span>`;
    $("span", b).textContent = label;
    b.onclick = () => { LIB.cur = key; store.set("libCat", key); renderCats(); renderSongs(); };
    box.appendChild(b);
  }
  const add = document.createElement("button");
  add.className = "cat add"; add.textContent = "＋ 新增分類";
  add.onclick = () => {
    const inp = document.createElement("input");
    inp.className = "cat-input"; inp.placeholder = "例如：日文歌";
    add.replaceWith(inp); inp.focus();
    const done = async ok => {
      const v = inp.value.trim();
      if (ok && v) {
        try { LIB.cats = await api("/api/categories", { json: { action: "add", name: v } }); LIB.cur = v; store.set("libCat", v); }
        catch (e) { toast(e.message); }
      }
      renderCats(); renderSongs();
    };
    inp.onkeydown = e => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
    inp.onblur = () => done(true);
  };
  box.appendChild(add);
  const real = LIB.cats.includes(LIB.cur);
  $("#cat-tools").hidden = !real;
  if (real) $("#cat-hint").textContent = `匯入的歌會放進「${LIB.cur}」`;
}
/* 搜尋：伺服器端把繁體、簡體統一後比對（輸入繁體也找得到簡體歌名），另外推薦歌名相近的歌 */
LIB.hits = null; LIB.similar = []; LIB.kind = {}; LIB.snip = {}; LIB.rank = new Map();
// 2.2.1 搜尋範圍：歌名歌手／歌詞／全部（記住上次的選擇）
LIB.scope = store.get("libScope", "name");
const SCOPE_PH = { name: "搜尋曲名、歌手", lyrics: "搜尋歌詞（輸入記得的一句）", all: "搜尋曲名、歌手、歌詞" };
$("#lib-scope").value = LIB.scope;
$("#lib-q").placeholder = SCOPE_PH[LIB.scope] || SCOPE_PH.name;
$("#lib-scope").onchange = e => {
  LIB.scope = e.target.value; store.set("libScope", LIB.scope);
  $("#lib-q").placeholder = SCOPE_PH[LIB.scope] || SCOPE_PH.name;
  libSearch();
};
let libSearchTimer = 0, libSearchSeq = 0;
function libSearch() {
  clearTimeout(libSearchTimer);
  if (!LIB.q) { LIB.hits = null; LIB.similar = []; renderSongs(); return; }
  libSearchTimer = setTimeout(async () => {
    const seq = ++libSearchSeq, q = LIB.q;
    try {
      const r = await api(`/api/songs/search?q=${encodeURIComponent(q)}&scope=${LIB.scope}`);
      if (seq !== libSearchSeq) return;
      LIB.hits = new Set(r.match); LIB.similar = LIB.scope === "lyrics" ? [] : (r.similar || []);
      LIB.kind = r.kind || {}; LIB.snip = r.snip || {};
      LIB.rank = new Map(r.match.map((id, i) => [id, i]));
    } catch { LIB.hits = null; LIB.similar = []; LIB.kind = {}; LIB.snip = {}; LIB.rank = new Map(); }
    renderSongs();
  }, 180);
}
$("#lib-q").addEventListener("compositionend", e => { LIB.q = e.target.value.trim().toLowerCase(); libSearch(); });
$("#lib-q").addEventListener("input", e => {
  if (e.isComposing) return;   // 注音還沒選字：先不搜尋
  LIB.q = e.target.value.trim().toLowerCase(); libSearch();
});
LIB.sort = store.get("libSort", "new");
$("#lib-sort").value = LIB.sort;
$("#lib-sort").onchange = e => { LIB.sort = e.target.value; store.set("libSort", LIB.sort); renderSongs(); };

/* 編輯歌曲資訊：曲名、歌手、預設 KEY */
let EDIT = null;
for (let k = 6; k >= -6; k--) { const o = document.createElement("option"); o.value = k; o.textContent = k ? `${k > 0 ? "+" : ""}${k}` : "0（原調）"; $("#ed-key").append(o); }
function openEdit(s) {
  EDIT = s;
  $("#ed-title").value = s.title || ""; $("#ed-artist").value = s.artist || ""; $("#ed-key").value = s.key || 0;
  $("#ed-yt").textContent = s.yt_title ? `YouTube 標題：${s.yt_title}` : "";
  $("#edit-dlg").hidden = false; $("#ed-title").focus();
}
$("#ed-close").onclick = () => ($("#edit-dlg").hidden = true);
$("#ed-save").onclick = async () => {
  if (!EDIT) return;
  const title = $("#ed-title").value.trim(), artist = $("#ed-artist").value.trim(), key = +$("#ed-key").value;
  if (!title) return toast("曲名不能是空的");
  const body = {};
  if (title !== EDIT.title) body.title = title;
  if (artist !== (EDIT.artist || "")) body.artist = artist;
  if (key !== (EDIT.key || 0)) body.key = key;
  try {
    if (Object.keys(body).length) await api(`/api/songs/${EDIT.id}`, { method: "PATCH", json: body });
    $("#edit-dlg").hidden = true;
    if (body.key !== undefined && key) toast(`預設 KEY 改成 ${key > 0 ? "+" : ""}${key}，正在準備移調版本`, 2500);
    loadSongs(); pollJobs();
  } catch (e) { toast(e.message); }
};
$("#cat-rename").onclick = async () => {
  const name = LIB.cur;
  const btn = [...$$(".cat", $("#cats"))].find(b => $("span", b)?.textContent === name);
  if (!btn) return;
  const inp = document.createElement("input");
  inp.className = "cat-input"; inp.value = name;
  btn.replaceWith(inp); inp.focus(); inp.select();
  const done = async ok => {
    const nv = inp.value.trim();
    if (ok && nv && nv !== name) {
      try { LIB.cats = await api("/api/categories", { json: { action: "rename", name, new: nv } }); LIB.cur = nv; store.set("libCat", nv); }
      catch (e) { toast(e.message); }
    }
    loadSongs();
  };
  inp.onkeydown = e => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
  inp.onblur = () => done(true);
};
$("#cat-del").onclick = async () => {
  const b = $("#cat-del");
  if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "確定刪除？歌曲會移到未分類"; setTimeout(() => { delete b.dataset.armed; b.textContent = "刪除分類"; }, 3500); return; }
  delete b.dataset.armed; b.textContent = "刪除分類";
  try { await api("/api/categories", { json: { action: "delete", name: LIB.cur } }); LIB.cur = "__all__"; store.set("libCat", "__all__"); }
  catch (e) { toast(e.message); }
  loadSongs();
};
function inCurCat(s) {
  if (LIB.cur === "__flag__") return lyrNeedsFix(s);
  if (LIB.cur === "__none__") return !s.category;
  return LIB.cur === "__all__" || s.category === LIB.cur;
}
// 2.2.1：有輸入搜尋字時找全部分類（目前分類的排前面），不會因為停在別的分類就「找不到」
function songMatches(s) {
  if (!LIB.q) return inCurCat(s);
  if (LIB.hits) return LIB.hits.has(s.id);
  const lyr = LIB.scope !== "name" ? s.lyrics_text : "";
  const hay = (LIB.scope === "lyrics" ? [s.lyrics_text] : [s.title, s.artist, s.yt_artist, s.yt_track, s.yt_uploader, s.category, lyr,
    s.lyrics_online && s.lyrics_online.artist]).filter(Boolean).join(" ").toLowerCase();
  return LIB.q.split(/\s+/).every(w => hay.includes(w));
}
/* ------------------------------------------------------------ 直播模式（精簡版面）
   左邊歌曲清單（搜尋、分類、抽歌），右邊大字歌詞＋播放列＋原曲／卡拉OK、音量、歌詞即時調整。
   只是同一個畫面換版面，所有功能（KEY、背景處理、直播歌詞）照常運作 */
var LIVE = { on: store.get("liveMode", false) };
function liveLayout() {
  document.body.classList.toggle("live", LIVE.on);
  resetLyrNodes();
  $("#live-toggle").classList.toggle("cur", LIVE.on);
  if (LIVE.on) { $("#view-lib").hidden = false; $("#view-practice").hidden = false; $("#view-about").hidden = true; }
  if (!S.song) { $("#p-title").textContent = LIVE.on ? "從左邊選一首歌" : ""; }
  S.dirty = true;
  setTimeout(fitLyrNow, 50);
}
function setLive(on) {
  LIVE.on = on; store.set("liveMode", on);
  if (on) { liveLayout(); renderSongs(); }
  else { document.body.classList.remove("live"); $("#live-toggle").classList.remove("cur"); show(S.song ? "practice" : "lib"); renderSongs(); }
}
$("#live-toggle").onclick = () => setLive(!LIVE.on);
/* 2.3.7：播放列的「顯示 ▾」「⋯」小選單；點外面或按 Esc 關掉 */
const POPS = [["#disp-btn", "#disp-pop"], ["#more-btn", "#more-pop"], ["#lib-more-btn", "#lib-more-pop"]];
function closePops(except) {
  for (const [btn, pop] of POPS) {
    if (pop === except) continue;
    $(pop).hidden = true; $(btn).setAttribute("aria-expanded", "false");
  }
}
for (const [btn, pop] of POPS) {
  $(btn).onclick = e => {
    e.stopPropagation();
    const open = $(pop).hidden;
    closePops(pop);
    $(pop).hidden = !open; $(btn).setAttribute("aria-expanded", String(open));
  };
  $(pop).addEventListener("click", e => e.stopPropagation());
  $(pop).addEventListener("keydown", e => { if (e.key === "Escape") { closePops(); $(btn).focus(); } });
}
document.addEventListener("click", () => closePops());
$("#more-pop").addEventListener("click", e => { if (e.target.closest("button") && !e.target.closest("#lyr-flag")) closePops(); });
$("#lib-more-pop").addEventListener("click", e => { if (e.target.closest("button")) closePops(); });
/* 2.4.1：全部歌曲下方的說明一次收掉（3 秒內按兩次） */
let notesArmed = 0;
$("#notes-clear").onclick = async () => {
  if (Date.now() - notesArmed > 3000) { notesArmed = Date.now(); toast("要把所有歌曲下方的說明都收掉嗎？3 秒內再按一次「清除所有說明」", 3000); return; }
  notesArmed = 0;
  try { const r = await api("/api/notes/dismiss-all", { json: {} }); toast(`已收掉 ${r.removed} 則說明`, 2500); loadSongs(); }
  catch (e) { toast(e.message); }
};
/* 2.3.7：「調整歌詞」打開才出現歌詞微調列（直播模式一直顯示） */
S.adjRow = store.get("adjRow", false);
function syncAdj() {
  document.body.classList.toggle("adj", S.adjRow);
  $("#adj-btn").classList.toggle("on", S.adjRow);
  $("#adj-btn").setAttribute("aria-pressed", String(S.adjRow));
}
$("#adj-btn").onclick = () => {
  S.adjRow = !S.adjRow; store.set("adjRow", S.adjRow);
  if (!S.adjRow && S.editLyr) { S.editLyr = false; syncLyrButtons(); }
  syncAdj();
};
syncAdj();
/* 2.3.7：重新處理只留兩種：高品質、合唱歌 */
function openReprocess(s) {
  if (!s) return;
  const group = s.vocal_mode === "all";
  $("#rp-song").textContent = s.artist ? `${s.title} · ${s.artist}` : s.title;
  $("#rp-group-t").textContent = group ? "改回一般歌（只用主唱分析）" : "合唱歌";
  $("#rp-group-d").textContent = group
    ? "這首目前是合唱歌模式。改回只用主唱分析旋律和歌詞（不用重新分軌，很快）"
    : "好幾個人輪流唱的歌（例如 S.H.E）：旋律和歌詞改用主唱＋合音一起分析，旋律線不會斷斷續續。不用重新分軌，很快";
  $('#rp-dlg input[value="max"]').checked = true;
  $("#rp-dlg").hidden = false;
  $("#rp-go").onclick = async () => {
    const v = $('#rp-dlg input[name="rp"]:checked').value;
    $("#rp-dlg").hidden = true;
    try {
      if (v === "max") await reprocessMax(s.id);
      else { await setVocalMode(s.id, !group); s.vocal_mode = group ? null : "all"; }
      pollJobs();
    } catch (e) { toast(e.message); }
  };
}
$("#rp-close").onclick = () => ($("#rp-dlg").hidden = true);
$("#more-reprocess").onclick = () => openReprocess(S.song);
$$("[data-live-preset]").forEach(b => (b.onclick = () => $(`[data-preset="${b.dataset.livePreset}"]`).click()));
/* 音量：只影響歌曲（主唱／合音／伴奏），導引音和麥克風不受影響 */
S.masterVol = store.get("masterVol", 1);
function syncLiveVol() { $("#live-vol").value = String(S.masterVol); $("#live-vol-v").textContent = Math.round(S.masterVol * 100); if (S.master) S.master.gain.value = S.masterVol; syncMonGain(); }
$("#live-vol").oninput = e => { S.masterVol = +e.target.value; store.set("masterVol", S.masterVol); syncLiveVol(); };
syncLiveVol();
function liveAdjust(which, d, alone) {
  if (!S.song || !S.lines.length) return toast("這首歌還沒有含時間的歌詞");
  const t = cur(), from = !alone && $("#lv-from").checked;
  let k = Math.max(0, lineIndexAt(t));
  if (which === "next") { k = lineIndexAt(t) + 1; if (k >= S.lines.length) return toast("後面沒有歌詞了"); }
  if (which === "prev") { k = lineIndexAt(t) - 1; if (k < 0) return toast("前面沒有歌詞了"); }
  const l = S.lines[k];
  const nt = d == null ? t - 0.08 * S.speed : l.t + d;
  if (from) shiftFrom(k, nt);
  else { shiftLine(l, nt); saveLyricsSoon(); toast(`「${l.text.slice(0, 14)}」→ ${fmt(l.t)}`, 1800); }
}
/* 2.4.2：單一個字對準目前位置（只有已經用對齊分析出逐字時間的句子才能用）：
   找出離現在最近的字（這句或下一句），把它移到現在；勾「後面的句子一起移動」時，這句後面的字一起平移 */
function charAdjust(d) {
  if (!S.song || !S.lines.length) return toast("這首歌還沒有含時間的歌詞");
  const t = cur(), from = $("#lv-from").checked;
  const k0 = Math.max(0, lineIndexAt(t));
  let best = null;
  for (const k of [k0, k0 + 1]) {
    const l = S.lines[k];
    if (!l || !l.chars || l.autoChars) continue;
    l.chars.forEach((u, i) => {
      if (isPunct(u.c) || u.t == null) return;
      const dist = Math.abs(u.t - t);
      if (dist <= 2 && (!best || dist < best.dist)) best = { l, k, i, dist };
    });
  }
  if (!best) {
    const l = S.lines[k0];
    return toast(l && l.chars && !l.autoChars ? "附近 2 秒內沒有字可以對準" : "這句還沒有逐字時間：先用「本機對齊」或「逐字調整」排好每個字，才能單字對準", 3000);
  }
  const { l, k, i } = best, cs = l.chars, u = cs[i];
  const prevT = i > 0 ? cs[i - 1].t : (S.lines[k - 1] ? S.lines[k - 1].t : -1);
  const nextLine = S.lines[k + 1] ? S.lines[k + 1].t : Infinity;
  let nt = d == null ? t - 0.08 * S.speed : u.t + d;
  nt = Math.max(nt, prevT + 0.05);
  const delta = nt - u.t;
  u.t = Math.round(nt * 100) / 100;
  for (let j = i + 1; j < cs.length; j++) {   // 後面的字：一起平移，或只在被超過時推開
    if (cs[j].t == null) continue;
    if (from) cs[j].t += delta;
    cs[j].t = Math.round(Math.min(Math.max(cs[j].t, cs[j - 1].t + 0.05), nextLine - 0.05) * 100) / 100;
  }
  if (i === 0 || u.t < l.t) l.t = u.t;   // 第一個字就是這句的開頭
  setLineEnds(); commitLines(true);
  toast(`「${u.c}」→ ${fmt(u.t)}`, 1500);
}
$("#lv-char").onclick = () => charAdjust();
/* ------------------------------------------------------------ 2.4.2 歌詞逐字微調視窗（一次看三句） */
const FT = { k: 0, sel: null, loop: true, drag: null, raf: 0, env: null, envSpeed: 0, saved: null };
const ftCv = $("#ft-cv");
function ftLines() { return [FT.k - 1, FT.k, FT.k + 1].filter(i => i >= 0 && i < S.lines.length); }
function ftEnsureChars(i) {   // 沒有逐字時間的句子：先照旋律放好（只用來顯示，拖過才算數）
  const l = S.lines[i];
  if (!l.chars || !l.chars.length || l.chars.some(u => u.t == null && !isPunct(u.c))) { l.chars = distributeChars({ ...l, chars: null }, lineLimit(i)); l.autoChars = true; }
}
function ftRange() {
  const ks = ftLines(), a = S.lines[ks[0]], z = S.lines[ks[ks.length - 1]];
  const after = S.lines[ks[ks.length - 1] + 1];
  const end = after ? Math.min(after.t, (z.end || z.t + 5) + 1.2) : (z.end || z.t + 5) + 1;
  return [Math.max(0, a.t - 0.8), Math.max(end, a.t + 3)];
}
function ftEnv() {   // 主唱的音量包絡（每 0.02 秒），畫「歌聲音量」用
  const b = S.bufs && S.bufs.lead;
  if (!b) return null;
  if (FT.env && FT.envBuf === b) return FT.env;   // 換歌、換 KEY 後要重算
  const d = b.getChannelData(0), hop = Math.round(b.sampleRate * 0.02), n = Math.floor(d.length / hop), env = new Float32Array(n);
  let mx = 1e-6;
  for (let i = 0; i < n; i++) { let s2 = 0; for (let j = i * hop; j < (i + 1) * hop; j += 4) s2 += d[j] * d[j]; env[i] = Math.sqrt(s2 / (hop / 4)); mx = Math.max(mx, env[i]); }
  for (let i = 0; i < n; i++) env[i] /= mx;
  FT.env = env; FT.envBuf = b;
  return env;
}
const FT_RULER = 24, FT_LINES = 56;
function ftGeom() {
  const W = ftCv.clientWidth, H = ftCv.clientHeight, [t0, t1] = ftRange();
  const L = 16, R = W - 16, px = (R - L) / (t1 - t0);
  const chipY = H - 104, waveTop = H - 182, waveBot = H - 120, melTop = FT_LINES + 10, melBot = waveTop - 12;
  const ks = ftLines();
  let lo = 127, hi = 0;
  for (const n of S.notes) if (n.e > t0 && n.s < t1) { lo = Math.min(lo, n.m); hi = Math.max(hi, n.m); }
  if (lo > hi) { lo = 55; hi = 72; }
  lo -= 2; hi += 2;
  return { W, H, t0, t1, L, px, ks, chipY, waveTop, waveBot, melTop, melBot, lo, hi,
           x: t => L + (t - t0) * px, tx: x => t0 + (x - L) / px,
           y: m => melTop + (hi - m) / Math.max(1, hi - lo) * (melBot - melTop) };
}
function ftRole(i) { return i < FT.k ? "prev" : i > FT.k ? "next" : "cur"; }
function ftColor(i) { const r = ftRole(i); return r === "prev" ? colors.muted : r === "cur" ? colors.melody : colors.accent; }
function ftDraw() {
  if ($("#ft").hidden) return;
  const dpr = window.devicePixelRatio || 1, W = ftCv.clientWidth, H = ftCv.clientHeight;
  if (ftCv.width !== Math.round(W * dpr) || ftCv.height !== Math.round(H * dpr)) { ftCv.width = Math.round(W * dpr); ftCv.height = Math.round(H * dpr); }
  const g = ftCv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const G = ftGeom(), C = colors;
  g.font = "11px system-ui, sans-serif"; g.textBaseline = "top";
  for (let t = Math.ceil(G.t0); t <= G.t1; t++) {   // 每秒一條線
    g.fillStyle = C.line; g.fillRect(G.x(t), 0, 1, H);
    g.fillStyle = C.muted; g.fillText(fmt(t, 0), G.x(t) + 3, 6);
  }
  // 句子開頭標記
  for (const i of G.ks) {
    const l = S.lines[i], x = G.x(l.t);
    g.fillStyle = ftColor(i); g.fillRect(x, FT_RULER, 3, 26);
    g.font = "13px system-ui, sans-serif"; g.fillText(l.text.slice(0, 40), x + 7, FT_RULER + 6);
  }
  // 旋律
  g.font = "11px system-ui, sans-serif"; g.fillStyle = C.muted; g.fillText("旋律", 8, G.melTop - 4);
  for (const n of S.notes) {
    if (n.e < G.t0 || n.s > G.t1) continue;
    const owner = G.ks.slice().reverse().find(i => S.lines[i].t <= n.s + 0.05);
    g.fillStyle = owner == null ? C.line : ftColor(owner);
    g.globalAlpha = 0.85; g.fillRect(G.x(n.s), G.y(n.m + S.key) - 4, Math.max(3, (n.e - n.s) * G.px), 8); g.globalAlpha = 1;
  }
  // 歌聲音量
  g.fillStyle = C.line; g.fillRect(0, G.waveTop - 6, W, 1); g.fillStyle = C.muted; g.fillText("歌聲音量", 8, G.waveTop - 2);
  const env = ftEnv();
  if (env) {
    const mid = (G.waveTop + G.waveBot) / 2 + 6, hh = (G.waveBot - G.waveTop) / 2;
    g.fillStyle = C.voice || C.muted; g.globalAlpha = 0.55;
    for (let x = G.L; x < W - 16; x += 3) {
      const t = G.tx(x), k = Math.floor(t / S.speed / 0.02);
      const v = env[k] || 0, h = Math.max(1, v * hh);
      g.fillRect(x, mid - h, 2, h * 2);
    }
    g.globalAlpha = 1;
  }
  // 字
  g.fillStyle = C.line; g.fillRect(0, G.chipY - 14, W, 1); g.fillStyle = C.muted; g.fillText("字（拖曳調整時間）", 8, G.chipY - 12);
  FT.hits = []; FT.posCache = new Map(G.ks.map(i => [S.lines[i], ftCharPos(S.lines[i])]));
  g.font = "bold 20px system-ui, sans-serif"; g.textBaseline = "middle"; g.textAlign = "center";
  const rowEnd = [-1e9, -1e9];   // 字靠太近時改排第二排，不會互相蓋住
  for (const i of G.ks) {
    const l = S.lines[i];
    l.chars.forEach((u, j) => {
      if (isPunct(u.c) || u.t == null) return;
      const x = G.x(u.t), w = Math.max(30, g.measureText(u.c).width + 14), sel = FT.sel && FT.sel.li === i && FT.sel.i === j;
      const row = x >= rowEnd[0] + 2 ? 0 : x >= rowEnd[1] + 2 ? 1 : (rowEnd[0] <= rowEnd[1] ? 0 : 1);
      rowEnd[row] = x + w;
      const y = G.chipY + row * 46;
      g.fillStyle = sel ? C.ink : ftColor(i); g.globalAlpha = l.autoChars && !sel ? 0.55 : 1;
      g.fillRect(x, y + 2, w, 40); g.globalAlpha = 1;
      g.fillRect(x, G.chipY - 6, 2, 8 + row * 46);
      const fl = FT.flags && FT.flags.get(l);
      if (fl && fl.low && fl.low.includes((FT.posCache.get(l) || [])[j])) { g.fillStyle = "#e05050"; g.fillRect(x, y + 43, w, 3); }
      g.fillStyle = sel ? C.panel : (ftRole(i) === "prev" ? C.panel : C.bg); g.fillText(u.c, x + w / 2, y + 22);
      FT.hits.push({ x0: x, x1: x + w, y0: y, y1: y + 44, li: i, i: j });
    });
  }
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  // 播放位置
  const px = G.x(cur());
  if (px >= 0 && px <= W) { g.fillStyle = C.ink; g.fillRect(px - 1, FT_RULER, 2, H - FT_RULER); }
  ftSyncSel();
}
function ftLoopFrame() { ftDraw(); if (!$("#ft").hidden) FT.raf = requestAnimationFrame(ftLoopFrame); }
function ftSetLoop() {
  if (!FT.loop) { S.loopA = S.loopB = null; syncLoopBtn(); return; }
  const [t0, t1] = ftRange(); S.loopA = t0; S.loopB = t1; syncLoopBtn();
}
function ftGo(k) {
  FT.k = clamp(k, 0, S.lines.length - 1);
  ftLines().forEach(ftEnsureChars);
  const l = S.lines[FT.k];
  FT.sel = l.chars.findIndex(u => !isPunct(u.c)) >= 0 ? { li: FT.k, i: l.chars.findIndex(u => !isPunct(u.c)) } : null;
  $("#ft-pos").textContent = `第 ${FT.k + 1} / ${S.lines.length} 句`;
  ftSetLoop();
  if (!S.playing) seek(ftRange()[0]);
}
// 2.5.0：強制對齊沒把握的句子（lyrics_check.json）。用句子文字對回目前的歌詞，改過字的句子就不再標
async function ftLoadCheck() {
  FT.flags = new Map();
  try {
    const r = await api(`/api/songs/${S.song.id}/align/check`);
    for (const c of r.lines || []) {
      const text = (r.texts || [])[c.line];
      let best = -1;
      S.lines.forEach((l, i) => { if (l.text === text && (best < 0 || Math.abs(i - c.line) < Math.abs(best - c.line))) best = i; });
      if (best >= 0) FT.flags.set(S.lines[best], c);
    }
  } catch (e) { /* 沒有就算了 */ }
  ftSyncCheck();
}
function ftSyncCheck() {
  const n = FT.flags ? FT.flags.size : 0;
  $("#ft-check").hidden = !n; $("#ft-check-n").textContent = n ? `（剩 ${n} 句）` : "";
}
function ftNextCheck() {
  if (!FT.flags || !FT.flags.size) return toast("沒有需要檢查的句子了", 1500);
  const idx = [...FT.flags.keys()].map(l => S.lines.indexOf(l)).filter(i => i >= 0).sort((a, b) => a - b);
  const nx = idx.find(i => i > FT.k) ?? idx[0];
  ftGo(nx);
  if (!S.playing) { seek(ftRange()[0]); play(); }
}
function ftResolve(l) {   // 這句調整過：不再標需檢查
  if (!FT.flags || !FT.flags.has(l)) return;
  FT.flags.delete(l); ftSyncCheck();
  api(`/api/songs/${S.song.id}/align/check/resolve`, { json: { text: l.text } }).catch(() => {});
}
function ftCharPos(l) {   // 每個字在句子文字裡的位置（對應需檢查清單裡沒把握的字）
  const out = []; let cur = 0;
  for (const u of l.chars) { const p = l.text.indexOf(u.c, cur); out.push(p); if (p >= 0) cur = p + u.c.length; }
  return out;
}
function openFineTune() {
  if (!S.song || !S.lines.length) return toast("這首歌還沒有含時間的歌詞");
  ftLoadCheck();
  FT.saved = [S.loopA, S.loopB];
  $("#ft-song").textContent = `${S.song.title}${S.song.artist ? " · " + S.song.artist : ""}`;
  $("#ft").hidden = false;
  ftSyncSpeed();
  ftGo(Math.max(0, lineIndexAt(cur())));
  cancelAnimationFrame(FT.raf); FT.raf = requestAnimationFrame(ftLoopFrame);
}
function closeFineTune() {
  $("#ft").hidden = true; cancelAnimationFrame(FT.raf);
  [S.loopA, S.loopB] = FT.saved || [null, null]; syncLoopBtn();
  S.dirty = true;
}
function ftChanged(li) {
  const l = S.lines[li]; l.autoChars = false; ftResolve(l);
  const first = l.chars.find(u => !isPunct(u.c) && u.t != null);
  if (first) l.t = first.t;
  setLineEnds(); commitLines(true);
  FT.k = S.lines.indexOf(S.lines[FT.k]) >= 0 ? FT.k : FT.k;
}
function ftFlat() {   // 三句的字照時間順序排成一列（選字、拖曳的上下限用）
  const out = [];
  for (const li of ftLines()) S.lines[li].chars.forEach((u, i) => { if (!isPunct(u.c) && u.t != null) out.push({ li, i, u }); });
  return out;
}
function ftMove(li, i, nt) {
  const flat = ftFlat(), k = flat.findIndex(f => f.li === li && f.i === i);
  if (k < 0) return;
  const lo = k > 0 ? flat[k - 1].u.t + 0.03 : (S.lines[ftLines()[0] - 1]?.t ?? -1) + 0.1;
  const hi = k + 1 < flat.length ? flat[k + 1].u.t - 0.03 : (S.lines[ftLines().slice(-1)[0] + 1]?.t ?? 1e9) - 0.05;
  flat[k].u.t = Math.round(clamp(nt, Math.max(0, lo), hi) * 100) / 100;
}
function ftSyncSel() {
  const f = FT.sel && S.lines[FT.sel.li] && S.lines[FT.sel.li].chars[FT.sel.i];
  $("#ft-sel-c").textContent = f ? f.c : "—";
  $("#ft-sel-t").textContent = f && f.t != null ? fmt(f.t, 2) : "";
  $("#ft-sel-o").textContent = f ? `屬於：${{ prev: "上一句", cur: "這一句", next: "下一句" }[ftRole(FT.sel.li)]}` : "點一個字來選取";
  { const fl = f && FT.flags && FT.flags.get(S.lines[FT.sel.li]);
    const low = fl && fl.low && fl.low.includes(ftCharPos(S.lines[FT.sel.li])[FT.sel.i]);
    $("#ft-sel-why").textContent = fl ? (low ? "這個字沒把握：" : "這句需檢查：") + (fl.reasons || []).join("、") : ""; }
  const l = f && S.lines[FT.sel.li], first = l && l.chars.findIndex(u => !isPunct(u.c)), last = l && l.chars.length - 1 - [...l.chars].reverse().findIndex(u => !isPunct(u.c));
  $("#ft-to-prev").disabled = !f || FT.sel.i !== first || FT.sel.li === 0 || l.chars.filter(u => !isPunct(u.c)).length < 2;
  $("#ft-to-next").disabled = !f || FT.sel.i !== last || FT.sel.li >= S.lines.length - 1 || l.chars.filter(u => !isPunct(u.c)).length < 2;
}
function ftNudge(d) {
  if (!FT.sel) return;
  const u = S.lines[FT.sel.li].chars[FT.sel.i];
  ftMove(FT.sel.li, FT.sel.i, (u.t ?? cur()) + d); ftChanged(FT.sel.li);
}
function ftSelStep(dir) {
  const flat = ftFlat(); if (!flat.length) return;
  let k = FT.sel ? flat.findIndex(f => f.li === FT.sel.li && f.i === FT.sel.i) : -1;
  k = clamp(k + dir, 0, flat.length - 1);
  FT.sel = { li: flat[k].li, i: flat[k].i };
}
function ftMoveAcross(dir) {   // 句首的字移到上一句結尾／句尾的字移到下一句開頭
  if (!FT.sel) return;
  const li = FT.sel.li, l = S.lines[li], u = l.chars[FT.sel.i], o = S.lines[li + dir];
  if (!o) return;
  ftEnsureChars(li + dir);
  l.chars.splice(FT.sel.i, 1);
  if (dir < 0) { const lastU = o.chars[o.chars.length - 1]; if (lastU) lastU.sp = false; o.chars.push({ ...u, sp: false }); }
  else { o.chars.unshift({ ...u, sp: false }); }
  l.text = unitsText(l.chars); o.text = unitsText(o.chars);
  l.autoChars = false; o.autoChars = false;
  const f1 = l.chars.find(x => !isPunct(x.c)); if (f1) l.t = f1.t;
  const f2 = o.chars.find(x => !isPunct(x.c)); if (f2) o.t = f2.t;
  FT.sel = { li: li + dir, i: dir < 0 ? o.chars.length - 1 : 0 };
  setLineEnds(); commitLines(true);
  toast(`「${u.c}」改屬於${dir < 0 ? "上一句" : "下一句"}`, 1500);
}
function ftSyncSpeed() { $$("[data-ft-speed]").forEach(b => b.classList.toggle("on", Math.abs(+b.dataset.ftSpeed - S.speed) < 0.01)); }
ftCv.addEventListener("pointerdown", e => {
  const x = e.offsetX, y = e.offsetY;
  const h = (FT.hits || []).find(h => x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1);
  ftCv.setPointerCapture(e.pointerId);
  if (h) { FT.sel = { li: h.li, i: h.i }; FT.drag = { li: h.li, i: h.i, dx: x - h.x0, moved: false }; return; }
  FT.drag = null;
  if (y <= FT_RULER + 30) { FT.drag = { seek: true }; seek(ftGeom().tx(x)); }   // 只有上方的時間／句子列能跳播放位置
});
ftCv.addEventListener("pointermove", e => {
  const x = e.offsetX, y = e.offsetY;
  if (!FT.drag) { ftCv.style.cursor = (FT.hits || []).some(h => x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) ? "ew-resize" : y <= FT_RULER + 30 ? "pointer" : ""; return; }
  if (FT.drag.seek) { if (!S.playing) seek(ftGeom().tx(x)); return; }
  FT.drag.moved = true; ftMove(FT.drag.li, FT.drag.i, ftGeom().tx(x - FT.drag.dx));
});
ftCv.addEventListener("pointerup", () => { const d = FT.drag; FT.drag = null; if (d && !d.seek && d.moved) ftChanged(d.li); });
$("#ft-open").onclick = openFineTune;
$("#ft-check").onclick = ftNextCheck;
$("#ft-done").onclick = closeFineTune;
$("#ft-prev").onclick = () => ftGo(FT.k - 1);
$("#ft-next").onclick = () => ftGo(FT.k + 1);
$("#ft-play").onclick = () => { if (S.playing) pause(); else { if (cur() < ftRange()[0] || cur() > ftRange()[1]) seek(ftRange()[0]); play(); } };
$("#ft-loop").onclick = () => { FT.loop = !FT.loop; $("#ft-loop").classList.toggle("on", FT.loop); $("#ft-loop").setAttribute("aria-pressed", String(FT.loop)); ftSetLoop(); };
$$("[data-ft-speed]").forEach(b => (b.onclick = async () => { $("#speed").value = b.dataset.ftSpeed; await changeVariant(S.key, +b.dataset.ftSpeed); ftSyncSpeed(); }));
$("#ft-minus").onclick = () => ftNudge(-0.05);
$("#ft-plus").onclick = () => ftNudge(0.05);
$("#ft-now").onclick = () => { if (FT.sel) { ftMove(FT.sel.li, FT.sel.i, cur() - 0.08 * S.speed); ftChanged(FT.sel.li); } };
$("#ft-to-prev").onclick = () => ftMoveAcross(-1);
$("#ft-to-next").onclick = () => ftMoveAcross(1);
$("#ft-redist").onclick = () => { const l = S.lines[FT.k]; l.chars = distributeChars({ ...l, chars: null }, lineLimit(FT.k)); ftChanged(FT.k); };
document.addEventListener("keydown", e => {   // 視窗開著時，鍵盤只給這個視窗用
  if ($("#ft").hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
  const k = e.code;
  let used = true;
  if (k === "Escape") closeFineTune();
  else if (k === "Space") $("#ft-play").click();
  else if (k === "ArrowLeft" || k === "ArrowRight") { const d = k === "ArrowLeft" ? -1 : 1; if (e.shiftKey) ftNudge(0.05 * d); else ftSelStep(d); }
  else if (k === "Numpad5" || k === "Digit5") $("#ft-now").click();
  else if (k === "Numpad2" || k === "Digit2") { liveAdjust("cur", null, true); ftLines().forEach(ftEnsureChars); }
  else if (k === "KeyN") ftNextCheck();
  else if (k === "PageUp") ftGo(FT.k - 1);
  else if (k === "PageDown") ftGo(FT.k + 1);
  else used = false;
  if (used) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);

$("#lv-now").onclick = () => liveAdjust("cur");
$("#lv-next").onclick = () => liveAdjust("next");
$("#lv-minus").onclick = () => liveAdjust("cur", -0.1);
$("#lv-plus").onclick = () => liveAdjust("cur", 0.1);
/* 自訂全域快捷鍵（設定視窗） */
const HK_NAMES = { Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]",
  Backslash: "\\", Minus: "-", Equal: "=", Backquote: "`", Space: "空白鍵", Up: "↑", Down: "↓", Left: "←", Right: "→" };
function hkLabel(c) { return c ? c.split("+").map(p => HK_NAMES[p] || p).join(" + ") : "（不使用）"; }
function hkFromEvent(e) {   // 把按下的鍵轉成 hotkeys.py 用的名稱
  const c = e.code;
  let k = null;
  if (/^Key[A-Z]$/.test(c)) k = c.slice(3);
  else if (/^Digit\d$/.test(c)) k = c.slice(5);
  else if (/^F\d{1,2}$/.test(c)) k = c;
  else if (/^Numpad\d$/.test(c)) k = "Num" + c.slice(6);
  else k = { Space: "Space", Enter: "Enter", NumpadEnter: "Enter", PageUp: "PageUp", PageDown: "PageDown", End: "End", Home: "Home",
    ArrowLeft: "Left", ArrowUp: "Up", ArrowRight: "Right", ArrowDown: "Down", Insert: "Insert", Delete: "Delete",
    NumpadMultiply: "NumMultiply", NumpadAdd: "NumAdd", NumpadSubtract: "NumSubtract", NumpadDecimal: "NumDecimal", NumpadDivide: "NumDivide",
    Semicolon: "Semicolon", Equal: "Equal", Comma: "Comma", Minus: "Minus", Period: "Period", Slash: "Slash", Backquote: "Backquote",
    BracketLeft: "BracketLeft", Backslash: "Backslash", BracketRight: "BracketRight", Quote: "Quote", Pause: "Pause", ScrollLock: "ScrollLock" }[c] || null;
  if (!k) return null;
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean);
  return [...mods, k].join("+");
}
let HK = null, hkCapture = null;
async function renderHotkeys() {
  try { HK = await api("/api/hotkeys"); } catch (e) { $("#hk-msg").textContent = e.message; return; }
  const box = $("#hk-list");
  box.innerHTML = "";
  const failed = new Set(HK.status?.failed || []);
  for (const a of HK.actions) {
    const row = document.createElement("div");
    row.className = "hk-row";
    const combo = HK.current[a.id];
    row.innerHTML = `<span class="lb"></span><button class="hk-key"></button><button class="ghost hk-def" title="改回預設">預設</button><button class="ghost hk-clr" title="不使用這個快捷鍵">清除</button><span class="hk-st"></span>`;
    $(".lb", row).textContent = a.label;
    $(".hk-key", row).textContent = hkLabel(combo);
    $(".hk-st", row).textContent = failed.has(a.id) ? "被其他程式佔用" : "";
    $(".hk-key", row).onclick = () => hkStart(a.id, $(".hk-key", row));
    $(".hk-def", row).onclick = () => hkSave(a.id, a.default);
    $(".hk-clr", row).onclick = () => hkSave(a.id, "");
    box.appendChild(row);
  }
}
async function hkSave(id, combo) {
  try {
    await api("/api/hotkeys", { json: { combos: { [id]: combo } } });
    $("#hk-msg").textContent = "已儲存，馬上生效。";
    setTimeout(renderHotkeys, 900);   // 等桌面程式重新註冊後再顯示有沒有被佔用
  } catch (e) { $("#hk-msg").textContent = e.message; renderHotkeys(); }
}
function hkStop() {
  if (!hkCapture) return;
  document.removeEventListener("keydown", hkCapture.fn, true);
  hkCapture = null;
  api("/api/hotkeys/pause", { json: { on: false } }).catch(() => {});
}
function hkStart(id, btn) {
  hkStop();
  api("/api/hotkeys/pause", { json: { on: true } }).catch(() => {});   // 錄按鍵時先放開全域快捷鍵
  btn.textContent = "請按下組合鍵…（Esc 取消）"; btn.classList.add("rec");
  const fn = e => {
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;   // 等真正的按鍵
    e.preventDefault(); e.stopPropagation();
    hkStop(); btn.classList.remove("rec");
    if (e.key === "Escape") return renderHotkeys();
    const c = hkFromEvent(e);
    if (!c) { $("#hk-msg").textContent = "這個鍵不能當快捷鍵，請換一個"; return renderHotkeys(); }
    hkSave(id, c);
  };
  hkCapture = { fn };
  document.addEventListener("keydown", fn, true);
}
/* 直播模式的線上歌詞搜尋：把「歌詞」面板裡的搜尋區暫時搬進對話框，關掉再搬回去（功能完全一樣） */
let lsHome = null;
$("#lv-search").onclick = () => {
  if (!S.song) return toast("還沒選歌");
  const box = $("#ls-box");
  if (!lsHome) { lsHome = document.createComment("ls-box"); box.before(lsHome); }
  $("#lsd-body").appendChild(box);
  box.open = true;
  $("#ls-dlg").hidden = false;
  if (!$("#ls-results").children.length) searchLyrics("");
};
/* 歌詞待修標記：直播中發現不準，按一下先標起來；歌曲庫多一個「歌詞待修」分類可以篩出來 */
function syncFlagBtns() {
  const on = !!(S.song && S.song.lyrics_flag);
  for (const id of ["#lyr-flag", "#lv-flag"]) { const b = $(id); b.classList.toggle("on", on); b.textContent = on ? "已標待修" : "歌詞待修"; }
}
async function toggleLyricsFlag() {
  if (!S.song) return toast("還沒選歌");
  const on = !S.song.lyrics_flag;
  try {
    await api(`/api/songs/${S.song.id}`, { method: "PATCH", json: { lyrics_flag: on } });
    S.song.lyrics_flag = on;
    const s = LIB.songs.find(x => x.id === S.song.id); if (s) s.lyrics_flag = on;
    syncFlagBtns(); renderCats();
    toast(on ? "已標記「歌詞待修」，下播後在歌曲庫的「歌詞待修」分類找得到" : "已取消歌詞待修標記", 3000);
  } catch (e) { toast(e.message); }
}
$("#lyr-flag").onclick = toggleLyricsFlag;
$("#lv-flag").onclick = toggleLyricsFlag;
$("#lsd-close").onclick = () => {
  $("#ls-dlg").hidden = true;
  if (lsHome) lsHome.after($("#ls-box"));
};
$("#ls-dlg").addEventListener("click", e => { if (e.target.id === "ls-dlg") $("#lsd-close").click(); });

/* 直播模式的操作（畫面按鈕和 Ctrl+Alt 全域快捷鍵共用） */
function liveAction(act) {
  if (act === "next-song") return queueNext();
  if (act === "pause-all") return togglePauseAll();
  if (!S.song) return toast("還沒選歌");
  if (act === "play") return togglePlay();
  if (act === "now") return liveAdjust("cur");
  if (act === "next-line") return liveAdjust("next");
  if (act === "prev-line") return liveAdjust("prev");
  if (act === "flag") return toggleLyricsFlag();
  if (act === "minus") return liveAdjust("cur", -0.1);
  if (act === "plus") return liveAdjust("cur", 0.1);
  if (act === "mode") {
    const k = (S.vol.lead ?? 1) >= 0.5 ? "karaoke" : "orig";
    $(`[data-preset="${k}"]`).click();
    return toast(k === "karaoke" ? "卡拉OK（關掉原唱）" : "原曲", 1500);
  }
  if (act === "key-up" || act === "key-down") {
    const sel = $("#key-sel"), v = clamp(S.key + (act === "key-up" ? 1 : -1), -6, 6);
    if (v === S.key) return;
    sel.value = String(v); sel.dispatchEvent(new Event("change"));
    return toast(`KEY ${v > 0 ? "+" : ""}${v}`, 1500);
  }
}
window.liveHotkey = act => { try { liveAction(act); } catch (e) { console.error(e); } };

/* 待唱清單：存在這台電腦的瀏覽器資料裡 */
LIVE.queue = store.get("liveQueue", []);
function saveQueue() { store.set("liveQueue", LIVE.queue); renderQueue(); }
function songById(id) { return LIB.songs.find(s => s.id === id); }
function renderQueue() {
  LIVE.queue = LIVE.queue.filter(id => songById(id) || !LIB.songs.length);
  const box = $("#lq-list");
  box.innerHTML = "";
  LIVE.queue.forEach((id, i) => {
    const s = songById(id); if (!s) return;
    const row = document.createElement("div");
    row.className = "lq-item";
    row.innerHTML = `<span class="n">${i + 1}</span><span class="t"></span><button class="ghost" title="從清單移除">×</button>`;
    $(".t", row).textContent = s.title + (s.artist ? ` － ${s.artist}` : "");
    $("button", row).onclick = () => { LIVE.queue.splice(i, 1); saveQueue(); };
    box.appendChild(row);
  });
  $("#lq-n").textContent = LIVE.queue.length ? `${LIVE.queue.length} 首` : "";
  $("#lq-hint").hidden = LIVE.queue.length > 0;
  $("#lq-next").disabled = !LIVE.queue.length;
}
function queueAdd(id) {
  if (LIVE.queue.includes(id)) return toast("已經在待唱清單裡了", 1500);
  LIVE.queue.push(id); saveQueue();
  toast(`已加入待唱清單（第 ${LIVE.queue.length} 首）`, 1500);
}
async function queueNext() {
  const id = LIVE.queue[0];
  if (!id) return toast("待唱清單是空的");
  pause();
  try { await openSong(id); }
  catch (e) { return toast("載入失敗，這首還留在待唱清單：" + e.message, 4000); }
  LIVE.queue = LIVE.queue.filter(x => x !== id);   // 載入成功才從清單拿掉
  saveQueue();
  renderSongs();
  if (S.song && S.song.id === id) toast(`已載入：${S.song.title}，按播放開始`, 3000);
}
$("#lq-next").onclick = () => queueNext();
$("#lq-clear").onclick = () => { if (LIVE.queue.length && confirm("清空待唱清單？")) { LIVE.queue = []; saveQueue(); } };
/* 快唱完時先在背景準備下一首的 KEY 版本，切歌不用等轉換 */
function songKeyFor(s) {
  const saved = store.get(`song:${s.id}`, {});
  const useDefault = s.key_set_at && !(saved.at > s.key_set_at * 1000);
  return { key: clamp((useDefault ? s.key : saved.key) || 0, -6, 6), speed: useDefault ? 1 : saved.speed || 1 };
}
function queuePrefetch(t) {
  const id = LIVE.queue[0];
  if (!LIVE.on || !id || LIVE.prefetched === id || !S.dur || S.dur - t > 45) return;
  LIVE.prefetched = id;
  const s = songById(id); if (!s) return;
  api(`/api/songs/${id}/variant`, { json: songKeyFor(s) }).catch(() => {});
}
function queueAtEnd() {   // 一首唱完：自動載入清單的下一首（不自動播放）
  if (!LIVE.on || !LIVE.queue.length || (window.DUET && DUET.guest)) return;
  const req = S.openReq;   // 這段時間自己點了別首：不要再切走
  setTimeout(() => { if (!S.playing && !S.wantPlay && req === S.openReq) queueNext(); }, 1500);
}

/* 前奏倒數：第一句前、或長間奏之後，下一句開口前 3 秒顯示 3、2、1 */
function updateCountdown(t) {
  const el = $("#lyr-count");
  let show = "";
  if (S.playing && S.lines.length) {
    const k = lineIndexAt(t) + 1;
    if (k < S.lines.length) {
      const prevEnd = k > 0 ? (S.lines[k - 1].end || S.lines[k - 1].t) : 0;
      const dt = (S.lines[k].t - t) / (S.speed || 1);
      if (dt > 0 && dt <= 3 && (k === 0 || S.lines[k].t - prevEnd >= 5)) show = String(Math.ceil(dt));
    }
  }
  if (el.textContent !== show) { el.textContent = show; el.hidden = !show; if (show) { el.classList.remove("pulse"); void el.offsetWidth; el.classList.add("pulse"); } }
}

/* 直播歌單：不管是不是直播模式，一首歌播放超過 30 秒就記一筆（2.3.0；之前只記直播模式）。
   距離上一首超過 6 小時就當成新的一場，所以同一段時間裡唱的歌都會在同一場 */
LIVE.played = 0; LIVE.logged = null; LIVE.lastTick = 0;
function setlistTick(t) {
  const now = performance.now();
  const dt = LIVE.lastTick ? Math.min(0.5, (now - LIVE.lastTick) / 1000) : 0;
  LIVE.lastTick = now;
  if (!S.playing || !S.song) return;
  if (LIVE.logged === S.song.id) return;
  LIVE.played += dt;
  if (LIVE.played < 30) return;
  LIVE.logged = S.song.id;
  api("/api/setlist/add", { json: { id: S.song.id, title: S.song.title, artist: S.song.artist || "", key: S.key, played: LIVE.played } }).catch(() => {});
}
/* 2.3.0 直播歌單回顧：本場＋過去場次，可產生 YouTube 章節時間戳、存成文字檔或 Excel */
const SL = { file: "", data: null };
const pad2 = n => String(n).padStart(2, "0");
const hhmm = t => { const d = new Date(t * 1000); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const songStart = x => x.s || (x.t - 30);
function hms(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, ss = sec % 60;
  return h ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
}
function slStart() {   // 開台時間（epoch 秒）：同一天的時:分:秒
  const v = $("#sl-start").value, it = SL.data && SL.data.items[0];
  if (!v || !it) return it ? songStart(it) : 0;
  const [h, m, ss] = v.split(":").map(Number);
  const d = new Date(songStart(it) * 1000); d.setHours(h, m, ss || 0, 0);
  let t = d.getTime() / 1000;
  if (t > songStart(it) + 3600) t -= 86400;   // 跨午夜：開台在前一天
  return t;
}
function slItems() {   // 每首歌一列，可以勾選刪除
  const box = $("#sl-items"); box.innerHTML = "";
  const items = (SL.data && SL.data.items) || [];
  items.forEach((x, i) => {
    const l = document.createElement("label");
    l.innerHTML = `<input type="checkbox" data-i="${i}"><span class="num"></span><span></span>`;
    $(".num", l).textContent = `${i + 1}. ${hhmm(songStart(x))}`;
    $$("span", l)[1].textContent = `${x.title}${x.artist ? ` － ${x.artist}` : ""}${x.key ? `（KEY ${x.key > 0 ? "+" : ""}${x.key}）` : ""}`;
    box.append(l);
  });
  $("#sl-all").checked = false;
  $("#sl-del").disabled = $("#sl-drop").disabled = $("#sl-all").disabled = !items.length;
}
function slRender() {
  const r = SL.data, mode = $("#sl-mode").value;
  $("#sl-start-f").hidden = $("#sl-hint").hidden = mode !== "chapters";
  if (!r || !r.items.length) { $("#sl-text").value = "這場還沒有唱過的歌。"; return; }
  const name = x => `${x.title}${x.artist ? ` － ${x.artist}` : ""}`;
  if (mode === "chapters") {
    const st = slStart(), lines = ["00:00 開場"];
    let last = 0;
    for (const x of r.items) {
      const off = songStart(x) - st;
      if (off < 10 || off - last < 10) continue;   // YouTube：第一段 00:00、每段至少 10 秒
      lines.push(`${hms(off)} ${name(x)}`); last = off;
    }
    $("#sl-text").value = lines.join("\n");
  } else {
    const d = new Date((r.started || r.items[0].t) * 1000);
    const head = `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} 歌單`;
    $("#sl-text").value = [head, ...r.items.map((x, i) => `${i + 1}. ${hhmm(songStart(x))} ${name(x)}${x.key ? `（KEY ${x.key > 0 ? "+" : ""}${x.key}）` : ""}`)].join("\n");
  }
}
async function slLoad(file) {
  SL.file = file || "";
  SL.data = await api(`/api/setlist${SL.file ? `?file=${encodeURIComponent(SL.file)}` : ""}`);
  const it = SL.data.items[0];
  if (it) { const d = new Date(songStart(it) * 1000); $("#sl-start").value = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`; }
  slItems(); slRender();
}
async function openSetlist() {
  try {
    const hist = await api("/api/setlist/history");
    const sel = $("#sl-session"); sel.innerHTML = "";
    if (!hist.some(h => h.current)) hist.unshift({ file: "", started: Date.now() / 1000, count: 0, current: true });
    for (const h of hist) {
      const o = document.createElement("option"); o.value = h.file;
      const d = new Date(h.started * 1000);
      o.textContent = `${h.current ? "本場" : `${d.getMonth() + 1}/${d.getDate()} ${hhmm(h.started)}`}（${h.count} 首）`;
      sel.append(o);
    }
    sel.value = "";
    await slLoad("");
    $("#setlist-dlg").hidden = false;
  } catch (e) { toast(e.message); }
}
$("#lv-setlist").onclick = openSetlist;
$("#more-setlist").onclick = openSetlist;
$("#lib-setlist").onclick = openSetlist;
$("#sl-session").onchange = e => slLoad(e.target.value).catch(err => toast(err.message));
$("#sl-mode").onchange = slRender;
$("#sl-all").onchange = e => $$("#sl-items input").forEach(c => (c.checked = e.target.checked));
$("#sl-del").onclick = async () => {
  const idx = $$("#sl-items input:checked").map(c => +c.dataset.i);
  if (!idx.length) return toast("請先勾選要刪除的歌");
  if (!confirm(`刪除勾選的 ${idx.length} 首？刪除後無法復原。`)) return;
  try {
    const r = await api("/api/setlist/remove", { json: { file: SL.file, idx } });
    toast(`已刪除 ${idx.length} 首`, 2000);
    if (!r.left && SL.file) return openSetlist();   // 過去的場次刪光了：整場一起刪掉
    await slLoad(SL.file);
  } catch (e) { toast(e.message); }
};
$("#sl-drop").onclick = async () => {
  if (!confirm(SL.file ? "刪除這一場的紀錄？刪除後無法復原。" : "清空本場的紀錄（不保存）？刪除後無法復原。")) return;
  try { await api("/api/setlist/delete", { json: { file: SL.file } }); toast("已刪除", 2000); LIVE.logged = null; openSetlist(); }
  catch (e) { toast(e.message); }
};
$("#sl-start").oninput = slRender;
$("#sl-copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("#sl-text").value); toast("已複製", 1500); }
  catch { $("#sl-text").select(); document.execCommand("copy"); toast("已複製", 1500); }
};
$("#sl-save").onclick = async () => {
  try { await api("/api/export/setlist", { json: { file: SL.file, text: $("#sl-text").value, kind: $("#sl-mode").value } }); toast("已存到「下載\\雷虎練唱台」", 3000); }
  catch (e) { toast(e.message); }
};
$("#sl-xlsx").onclick = async () => {
  try { await api("/api/export/setlist", { json: { file: SL.file, format: "xlsx", start: slStart() } }); toast("已存到「下載\\雷虎練唱台」", 3000); }
  catch (e) { toast(e.message); }
};
$("#sl-new").onclick = async () => {
  if (!confirm("結束這一場，開始新的一場？（這一場會保存起來，之後還能回顧）")) return;
  await api("/api/setlist/clear", { json: {} }).catch(e => toast(e.message));
  LIVE.logged = null; openSetlist();
};

/* 2.3.0 匯出歌單：網頁（給觀眾看）、Excel、可以再匯回的 CSV */
const exFmt = () => document.querySelector('input[name="ex-fmt"]:checked').value;
function exSync() {
  const f = exFmt();
  $("#ex-title-f").hidden = f === "csv";
  $("#ex-key-f").hidden = f === "csv";
}
$("#export-open").onclick = () => {
  const named = LIB.cur === "__all__" ? "全部" : LIB.cur === "__none__" ? "未分類" : LIB.cur === "__flag__" ? "全部" : LIB.cur;
  $("#ex-cur").textContent = named;
  document.querySelector('input[name="ex-scope"][value="cur"]').disabled = LIB.cur === "__all__" || LIB.cur === "__flag__";
  if (LIB.cur === "__all__" || LIB.cur === "__flag__") document.querySelector('input[name="ex-scope"][value="all"]').checked = true;
  $("#ex-title").value = store.get("exportTitle", "");
  exSync();
  $("#export-dlg").hidden = false;
};
document.querySelectorAll('input[name="ex-fmt"]').forEach(r => (r.onchange = exSync));
$("#ex-close").onclick = () => ($("#export-dlg").hidden = true);
$("#ex-go").onclick = async () => {
  const scope = document.querySelector('input[name="ex-scope"]:checked').value;
  const title = $("#ex-title").value.trim();
  store.set("exportTitle", title);
  try {
    const r = await api("/api/export/songlist", { json: {
      format: exFmt(), category: scope === "cur" ? LIB.cur : "__all__", ready_only: $("#ex-ready").checked,
      show_key: $("#ex-key").checked, title } });
    toast(`已匯出 ${r.count} 首，存到「下載\\雷虎練唱台」`, 4000);
    $("#export-dlg").hidden = true;
  } catch (e) { toast(e.message); }
};
$("#sl-close").onclick = () => { $("#setlist-dlg").hidden = true; };
$("#setlist-dlg").addEventListener("click", e => { if (e.target.id === "setlist-dlg") $("#sl-close").click(); });

/* 抽歌：從目前分類／搜尋結果裡、處理好（有旋律）的歌隨機抽一首，轉一下名字再進練唱 */
let drawLast = null, drawing = false;
$("#lib-draw").onclick = () => {
  if (drawing) return;
  let pool = LIB.songs.filter(s => songMatches(s) && (s.steps || {}).pitch);
  if (!pool.length) return toast(LIB.q || LIB.cur !== "__all__" ? "目前顯示的歌裡沒有處理好的歌可以抽" : "歌曲庫裡還沒有處理好的歌");
  if (pool.length > 1) pool = pool.filter(s => s.id !== drawLast);   // 不連續抽到同一首
  const pick = pool[Math.floor(Math.random() * pool.length)];
  const name = s => s.title + (s.artist ? ` － ${s.artist}` : "");
  drawing = true; $("#lib-draw").disabled = true;
  const t = $("#toast"); t.hidden = false; clearTimeout(toastTimer);
  let n = 0;
  const spin = () => {   // 越轉越慢，最後停在抽到的歌
    if (n < 14 && pool.length > 1) {
      t.textContent = "抽歌中… " + name(pool[Math.floor(Math.random() * pool.length)]);
      setTimeout(spin, 40 + n++ * 12);
      return;
    }
    t.textContent = "抽到：" + name(pick);
    drawLast = pick.id;
    setTimeout(() => {
      drawing = false; $("#lib-draw").disabled = false;
      toastTimer = setTimeout(() => (t.hidden = true), 2500);
      openSong(pick.id);
    }, 700);
  };
  spin();
};

/* 2.2.1 搜尋結果的排列：歌名歌手符合的（依符合程度；目前分類的排前面）→「歌詞裡有」的 → 歌名相近的。
   回傳歌曲和 {head: "標題"} 混在一起的陣列；沒有搜尋時依排序方式排列 */
function libItems(list) {
  const sortBy = LIB.sort || "new";
  const cmp = (a, b) => (a || "").localeCompare(b || "", "zh-Hant");
  if (!LIB.q) {
    if (sortBy === "title") list.sort((a, b) => cmp(a.title, b.title));
    if (sortBy === "artist") list.sort((a, b) => (!a.artist - !b.artist) || cmp(a.artist, b.artist) || cmp(a.title, b.title));
    return list;
  }
  const rk = s => LIB.rank.has(s.id) ? LIB.rank.get(s.id) : 1e9;
  const byRank = arr => arr.sort((a, b) => (inCurCat(b) - inCurCat(a)) || rk(a) - rk(b));
  const names = list.filter(s => LIB.kind[s.id] !== "lyrics"), lyr = list.filter(s => LIB.kind[s.id] === "lyrics");
  const out = [];
  if (names.length) {
    const mine = byRank(names.filter(inCurCat)), others = byRank(names.filter(s => !inCurCat(s)));
    out.push(...mine);
    if (others.length && LIB.cur !== "__all__") out.push({ head: mine.length ? "其他分類的歌" : "這個分類沒有符合的歌，以下是其他分類找到的：" });
    out.push(...others);
  }
  if (lyr.length) {
    if (names.length || LIB.scope !== "lyrics") out.push({ head: `歌詞裡有「${LIB.q}」的歌` });
    out.push(...byRank(lyr));
  }
  const sim = LIB.similar.map(id => LIB.songs.find(s => s.id === id)).filter(s => s && !list.includes(s));
  if (sim.length) out.push({ head: list.length ? "歌名相近的歌" : "找不到完全符合的歌曲，以下是歌名相近的歌：" }, ...sim);
  return out;
}
function libHead(t) { const h = document.createElement("div"); h.className = "sim-head"; h.textContent = t; return h; }

function renderLiveSongs(box, list) {
  const items = libItems(list);
  if (!items.length) { box.innerHTML = `<div class="empty">${LIB.q ? "找不到符合的歌曲。" : "這個分類還沒有歌。"}</div>`; return; }
  const frag = document.createDocumentFragment();
  for (const s of items) {
    if (s.head) { frag.appendChild(libHead(s.head)); continue; }
    const ok = !!(s.steps || {}).pitch;
    const el = document.createElement("button");
    el.className = "live-song" + (S.song && S.song.id === s.id ? " cur" : "");
    el.disabled = !ok;
    el.title = ok ? "開始這首" : "還沒處理好";
    el.innerHTML = `<span class="t"></span><span class="a"></span>${ok ? `<span class="add" role="button" title="加進待唱清單">＋</span>` : ""}`;
    $(".t", el).textContent = (lyrNeedsFix(s) ? "⚑ " : "") + s.title;
    $(".a", el).textContent = LIB.q && LIB.snip[s.id] ? `「${LIB.snip[s.id]}」`
      : [s.artist, s.key ? `KEY ${s.key > 0 ? "+" : ""}${s.key}` : ""].filter(Boolean).join("・");
    el.onclick = e => {
      if (e.target.classList.contains("add")) { e.stopPropagation(); return queueAdd(s.id); }
      openSong(s.id).then(() => renderSongs());
    };
    frag.appendChild(el);
  }
  box.appendChild(frag);
}

/* 刪除：3 秒內再按一次才真的刪 */
const delArmed = {};
async function delSong(s) {
  if (!delArmed[s.id]) {
    delArmed[s.id] = setTimeout(() => delete delArmed[s.id], 3000);
    toast(`要刪除「${s.title}」嗎？3 秒內再按一次「刪除」就會刪除`, 3000);
    return;
  }
  clearTimeout(delArmed[s.id]); delete delArmed[s.id];
  try {
    await api(`/api/songs/${s.id}`, { method: "DELETE" });
    if (S.song && S.song.id === s.id) { S.song = null; $("#nav-practice").disabled = true; }
    toast(`已刪除「${s.title}」`, 2500);
    loadSongs();
  } catch (e) { toast(e.message); }
}
function renderSongs() {
  const box = $("#songs");
  const keepTop = box.scrollTop;
  box.innerHTML = "";
  if (!LIB.songs.length) {
    box.innerHTML = `<div class="empty">歌曲庫是空的。匯入第一首歌，處理完就能開始練。</div>`;
    return;
  }
  const list = LIB.songs.filter(songMatches);
  if (window.LIVE && LIVE.on) {   // 背景工作完成時會重畫清單：保留捲動位置，不會突然跳回最上面
    renderQueue(); renderLiveSongs(box, list);
    box.scrollTop = keepTop;
    return;
  }
  const items = libItems(list);
  if (!items.length) {
    box.innerHTML = `<div class="empty">${LIB.q ? "找不到符合的歌曲。" : "這個分類還沒有歌。匯入歌曲，或在其他歌的「分類」選單把歌放進來。"}</div>`;
    return;
  }
  const byArtist = (LIB.sort || "new") === "artist" && !LIB.q;
  let lastArtist = null;
  for (const s of items) {
    if (s.head) { box.appendChild(libHead(s.head)); continue; }
    if (byArtist && (s.artist || "") !== lastArtist) {
      lastArtist = s.artist || "";
      const h = document.createElement("div");
      h.className = "artist-head";
      h.textContent = lastArtist || "（未填歌手）";
      box.appendChild(h);
    }
    const el = document.createElement("div");
    el.className = "song";
    const st = s.steps || {};
    const chips = [];
    if (s.duration) chips.push(`<span class="num">${fmt(s.duration, 0)}</span>`);
    if (st.separate) chips.push(`<span class="chip ${s.separation === "uvr" ? "ok" : "warn"}">${s.separation === "uvr" ? "AI 分軌" : "聲像分軌"}</span>`);
    if (s.acapella) chips.push(`<span class="chip acap">清唱</span>`);
    if (s.dl_state === "failed" || s.dl_state === "cancelled" || s.dl_state === "paused")
      chips.push(`<button class="chip warn chip-btn" data-a="redl" title="重新排隊從 YouTube 下載">重新下載</button>`);
    chips.push(`<span class="chip ${st.pitch ? "ok" : ""}">${st.pitch ? "旋律" : "旋律未完成"}</span>`);
    if (st.separate && s.separation === "uvr" && ST.hq && ST.hq.state === "ready" && (s.karaoke || "") !== ST.hqModel)
      chips.push(`<button class="chip warn chip-btn" data-a="hqsep" title="用高品質模型重新分離主唱與合音，並重新分析旋律（歌詞不變）">用高品質重新分軌</button>`);
    if (s.fine_queued) chips.push(`<span class="chip" title="用最精細的方式重新分主唱與合音，排在佇列最後">精細處理排隊中</span>`);
    else if (s.fine_suggest && !s.fine_done && st.separate)
      chips.push(`<button class="chip warn chip-btn" data-a="fine" title="這首合音比較多（合音約是主唱的 ${Math.round((s.harmony || 0) * 100)}%），用最精細的方式重新分主唱與合音，旋律會更準（歌詞不變）">建議精細處理</button>`);
    else if (s.fine_done) chips.push(`<span class="chip ok" title="已用最精細的方式分離主唱與合音">精細處理</span>`);
    if (st.pitch && !(s.pitch_algo >= 2)) chips.push(`<button class="chip warn chip-btn" data-a="repitch" title="用 1.4.2 改良的方式重新分析旋律（約 1 分鐘，不影響歌詞與錄音）">更新旋律分析</button>`);
    if (s.lyrics_unreliable && !["online", "import", "manual", "claude", "aligned"].includes(s.lyrics_source))
      chips.push(`<span class="chip warn" title="自動辨識不夠準確，已先留白">建議找線上歌詞</span>`);
    else chips.push(`<span class="chip ${st.lyrics ? "ok" : ""}">${st.lyrics ? "歌詞" : "無歌詞"}</span>`);
    if (s.lyrics_pending) chips.push(`<span class="chip warn">有線上歌詞可選</span>`);
    if (s.lyrics_flag) chips.push(`<span class="chip warn" title="直播中標記的：歌詞不準，待處理">⚑ 歌詞待修</span>`);
    if (s.lyrics_recheck) chips.push(`<span class="chip warn" title="重新分離後，目前歌詞和歌聲的位置對不太上（吻合度 ${Math.round((s.lyrics_recheck.fit || 0) * 100)}%）。重新搜尋線上歌詞或重新貼上後，這個提醒會自動消失">⚑ 建議重新匯入歌詞</span>`);
    if (s.takes) chips.push(`<span>${s.takes} 次錄音</span>`);
    if (s.best != null) chips.push(`<span>最佳 <b class="num">${Math.round(s.best * 100)}%</b></span>`);
    el.innerHTML = `
      <div><div class="t"></div><div class="sub"></div><div class="m">${chips.join("")}</div></div>
      <div class="acts">
        ${st.pitch ? "" : `<button data-a="prio" title="把這首排到處理佇列最前面，下一首就處理它">優先處理</button>`}
        <button class="primary" data-a="open" ${st.pitch ? "" : "disabled"}>練唱</button>
        <select class="catsel" data-a="cat" aria-label="分類"></select>
        <button data-a="rename">編輯資訊</button>
        <select data-a="redo" aria-label="重新分離">
          <option value="">重新分離…</option>
          <option value="max">高品質分離</option>
          ${s.vocal_mode === "all"
            ? `<option value="solo">改回一般歌（只用主唱分析）</option>`
            : `<option value="group">合唱歌分離（多人輪流唱）</option>`}
        </select>
        <button class="ghost danger" data-a="del">刪除</button>
      </div>
      ${(s.notes || []).map(n => `<div class="note"><span></span><button type="button" class="note-x" aria-label="關閉這則說明" title="關閉這則說明">✕</button></div>`).join("")}`;
    $(".t", el).textContent = s.title;
    if (s.yt_title && s.yt_title !== s.title) $(".t", el).title = `YouTube 標題：${s.yt_title}`;
    const sub = $(".sub", el);
    if (s.artist) sub.append(s.artist);
    if (s.key) { const k = document.createElement("span"); k.className = "k"; k.textContent = `KEY ${s.key > 0 ? "+" : ""}${s.key}`; sub.append(k); }
    sub.hidden = !s.artist && !s.key;
    $$(".note", el).forEach((n, i) => {
      const text = s.notes[i];
      $("span", n).textContent = text
        .replace(/，?或用(練唱畫面歌詞面板的「重新辨識歌詞」|(歌曲庫)?「(重新處理|更多…) → 只重新辨識歌詞」)(自動辨識|再試一次)?/g, "後按「本機對齊」")   // 2.4.5：這個按鈕拿掉了
        .replace(/和逐句調整微調/g, "或「調整歌詞」微調");
      n.classList.toggle("info", /^已自動|已自動改用合唱模式/.test(text));   // 只是說明做了什麼，不用紅字
      $(".note-x", n).onclick = async () => {   // 2.4.1：說明可以按 ✕ 收掉
        try {
          await api(`/api/songs/${s.id}/notes/dismiss`, { json: { texts: [text] } });
          s.notes = s.notes.filter(x => x !== text); n.remove();
        } catch (e) { toast(e.message); }
      };
    });
    if (LIB.q && LIB.snip[s.id]) {   // 搜歌詞：顯示符合的那一句
      const sn = document.createElement("div"); sn.className = "lyr-snip"; sn.textContent = `歌詞：「${LIB.snip[s.id]}」`;
      $(".sub", el).after(sn);
    }
    const sel = $('[data-a="cat"]', el);
    sel.innerHTML = `<option value="">未分類</option>` + LIB.cats.map(() => `<option></option>`).join("");
    LIB.cats.forEach((c, i) => { sel.options[i + 1].value = c; sel.options[i + 1].textContent = c; });
    sel.value = s.category || "";
    sel.hidden = !LIB.cats.length;
    sel.onchange = async () => {
      try { await api(`/api/songs/${s.id}`, { method: "PATCH", json: { category: sel.value || null } }); s.category = sel.value || null; renderCats(); renderSongs(); }
      catch (e) { toast(e.message); }
    };
    $('[data-a="open"]', el).onclick = () => openSong(s.id);
    const hs = $('[data-a="hqsep"]', el);
    if (hs) hs.onclick = async () => {
      try { await api(`/api/songs/${s.id}/process`, { json: { steps: ["separate", "pitch"] } }); toast("已加入處理佇列"); pollJobs(); }
      catch (e) { toast(e.message); }
    };
    const rd = $('[data-a="redl"]', el);
    if (rd) rd.onclick = async () => {
      try { await api(`/api/songs/${s.id}/redownload`, { method: "POST", json: {} }); toast("已重新加入下載佇列"); loadSongs(); pollJobs(); }
      catch (e) { toast(e.message); }
    };
    const fn = $('[data-a="fine"]', el);
    if (fn) fn.onclick = async () => {
      try { await api(`/api/songs/${s.id}/fine`, { method: "POST", json: {} }); toast("已排入精細處理（排在佇列最後）"); loadSongs(); pollJobs(); }
      catch (e) { toast(e.message); }
    };
    const pr = $('[data-a="prio"]', el);
    if (pr) pr.onclick = () => prioritize(s.id);
    const rp = $('[data-a="repitch"]', el);
    if (rp) rp.onclick = () => repitch(s.id);
    $('[data-a="redo"]', el).onchange = async e => {
      const v = e.target.value; e.target.value = "";
      if (!v) return;
      try {
        if (v === "prio") return prioritize(s.id);
        if (v === "rp") return openReprocess(s);
        if (v === "max") await reprocessMax(s.id);
        else if (v === "group" || v === "solo") await setVocalMode(s.id, v === "group");
        else { await api(`/api/songs/${s.id}/process`, { json: { steps: v.split(",") } }); toast("已加入處理佇列"); }
        pollJobs();
      }
      catch (err) { toast(err.message); }
    };
    $('[data-a="rename"]', el).onclick = () => openEdit(s);
    $('[data-a="del"]', el).onclick = () => delSong(s);
    if (LIB.q && !(LIB.hits ? LIB.hits.has(s.id) : true)) el.classList.add("similar");
    box.appendChild(el);
  }
}
const importCategory = () => (LIB.cats.includes(LIB.cur) ? LIB.cur : "");

const AUDIO_EXT = ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma"];
async function importFiles(files) {
  for (const f of files) {
    if (!AUDIO_EXT.includes((f.name.split(".").pop() || "").toLowerCase())) {
      toast(`${f.name}：不支援的格式（支援 ${AUDIO_EXT.join("、").toUpperCase()}）`, 5000);
      continue;
    }
    const fd = new FormData();
    fd.append("file", f);
    fd.append("category", importCategory());
    toast(`上傳 ${f.name}…`);
    try { await api("/api/songs", { method: "POST", body: fd }); }
    catch (e) { toast(`${f.name}：${e.message}`); }
  }
  loadSongs(); pollJobs();
}
$("#yt-form").addEventListener("submit", async e => {
  e.preventDefault();
  const inp = $("#yt-url"), msg = $("#yt-msg"), btn = $("#yt-go");
  const url = inp.value.trim();
  msg.classList.remove("err");
  if (!url) { msg.textContent = "先貼上 YouTube 影片網址"; msg.classList.add("err"); return; }
  // 歌單網址或不是網址（歌手＋歌名）：交給批次加入
  if (/[?&]list=(?!RD)/.test(url) || !/youtu\.?be/i.test(url)) {
    $("#batch-text").value = url; inp.value = "";
    $("#batch-dlg").hidden = false; $("#batch-resolve").click(); return;
  }
  btn.disabled = true; msg.textContent = "加入佇列…";
  try {
    const r = await api("/api/youtube", { json: { url, category: importCategory() } });
    inp.value = ""; msg.textContent = r.retried ? "這首之前下載失敗或取消過，已用原本那一項重新下載。" : "已開始下載，完成後會自動分離、分析旋律並辨識歌詞。";
    loadSongs(); pollJobs();
  } catch (err) { msg.textContent = err.message; msg.classList.add("err"); }
  finally { btn.disabled = false; }
});
/* 1.4.8：批次加入（多個網址、歌單、歌手＋歌名、Excel） */
const BATCH = { items: [] };
function fmtDur(v) { return v ? `${Math.floor(v / 60)}:${String(Math.round(v % 60)).padStart(2, "0")}` : ""; }
function renderBatch() {
  const box = $("#batch-list"); box.innerHTML = "";
  BATCH.items.forEach((it, i) => {
    const el = document.createElement("div");
    el.className = "batch-item" + (it.error ? " bad" : "");
    el.innerHTML = `<input type="checkbox" ${it.on ? "checked" : ""} ${it.error ? "disabled" : ""} aria-label="加入這首">
      <span class="mv"><button class="ghost" data-d="-1" aria-label="往前">▲</button><button class="ghost" data-d="1" aria-label="往後">▼</button></span>
      <div><div class="t"></div><div class="s"></div></div><span class="num hint"></span>`;
    const sh = it.sheet || {};
    $(".t", el).textContent = it.error ? it.input : (sh.song ? `${sh.song}${sh.artist ? " — " + sh.artist : ""}` : (it.title || it.url));
    $(".s", el).textContent = (it.row ? `第 ${it.row} 列・` : "") + (it.error ? it.error
      : [sh.song && it.title !== sh.song ? `YouTube：${it.title}` : it.channel,
        it.from === "表單網址" ? `網址 ${(it.url || "").replace("https://www.youtube.com/watch?v=", "youtu.be/")}` : it.from,
        sh.song ? (sh.key ? `KEY ${sh.key > 0 ? "+" : ""}${sh.key}` : "KEY 原調") : "", sh.category || "",
        it.update ? `已在歌曲庫（${it.update.title}）：只更新曲名、歌手、KEY，不重新下載` : "",
        it.dup ? (it.dup === "（清單裡重複）" ? "和清單裡另一首的網址相同" : `已在歌曲庫：${it.dup}`) : ""].filter(Boolean).join("・"));
    $(".num", el).textContent = fmtDur(it.duration);
    $("input", el).onchange = e => { it.on = e.target.checked; syncBatch(); };
    $$(".mv button", el).forEach(b => (b.onclick = () => {
      const k = i + +b.dataset.d;
      if (k < 0 || k >= BATCH.items.length) return;
      [BATCH.items[i], BATCH.items[k]] = [BATCH.items[k], BATCH.items[i]]; renderBatch();
    }));
    box.appendChild(el);
  });
  syncBatch();
}
function syncBatch() {
  const sel = BATCH.items.filter(it => it.on && !it.error), n = sel.length, up = sel.filter(it => it.update).length;
  $("#batch-actions").hidden = !BATCH.items.length;
  $("#batch-add").textContent = up ? `確定（下載 ${n - up} 首、更新 ${up} 首）` : `加入下載佇列（${n} 首）`;
  $("#batch-add").disabled = !n;
}
$("#batch-open").onclick = () => { $("#batch-dlg").hidden = false; $("#batch-text").focus(); };
$("#batch-close").onclick = () => { $("#batch-dlg").hidden = true; };
$("#batch-all").onchange = e => { BATCH.items.forEach(it => { if (!it.error) it.on = e.target.checked; }); renderBatch(); };
$("#batch-resolve").onclick = async () => {
  const lines = $("#batch-text").value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (!lines.length) return toast("先輸入網址或歌名");
  const btn = $("#batch-resolve"); btn.disabled = true;
  $("#batch-msg").textContent = `查詢 ${lines.length} 行中，歌單和搜尋需要一點時間…`;
  try {
    const r = await api("/api/youtube/resolve", { json: { lines } });
    BATCH.items = r.items.map(it => ({ ...it, on: !it.error && !it.dup }));
    const bad = r.items.filter(it => it.error).length, dup = r.items.filter(it => it.dup).length;
    $("#batch-msg").textContent = `找到 ${r.items.length - bad} 首` + (dup ? `，${dup} 首已經有了（預設不勾）` : "") + (bad ? `，${bad} 行找不到` : "") + "。搜尋到的歌請確認標題是不是你要的版本。";
    renderBatch();
  } catch (e) { $("#batch-msg").textContent = e.message; }
  finally { btn.disabled = false; }
};
$("#batch-file").onchange = async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  const fd = new FormData(); fd.append("file", f);
  try {
    const r = await api("/api/youtube/sheet", { method: "POST", body: fd });
    if (!r.lines.length) return toast("檔案裡沒有讀到歌曲");
    const rows = r.rows || [];
    if (!rows.some(x => x.artist || x.song)) {   // 沒有「歌手」「曲名」欄：當成一般文字，放進文字框
      const cur = $("#batch-text").value.trim();
      $("#batch-text").value = (cur ? cur + "\n" : "") + r.lines.join("\n");
      $("#batch-msg").textContent = `從「${f.name}」讀到 ${r.lines.length} 行，按「查詢」到 YouTube 找對應的影片。`;
      return;
    }
    // 有欄位的表單：直接列出確認清單（有網址的不用查詢），每一列都顯示讀到的 KEY 和網址
    const noUrl = rows.filter(x => !x.url).length, withKey = rows.filter(x => x.key != null).length;
    $("#batch-msg").textContent = `從「${f.name}」讀到 ${rows.length} 首` + (noUrl ? `，其中 ${noUrl} 首沒有網址，正在 YouTube 搜尋…` : "，整理中…");
    const res = await api("/api/youtube/resolve", { json: { sheet: rows } });
    BATCH.items = res.items.map(it => ({ ...it, on: !it.error && !it.dup }));
    const bad = res.items.filter(it => it.error).length, dup = res.items.filter(it => it.dup).length, up = res.items.filter(it => it.update).length;
    $("#batch-msg").textContent = `「${f.name}」共 ${rows.length} 首：${rows.length - noUrl} 首用表單的網址` + (noUrl ? `、${noUrl} 首用搜尋` : "")
      + `，${withKey} 首有升降 KEY` + (up ? `，${up} 首已在歌曲庫（只更新資訊）` : "") + (dup ? `，${dup} 首重複（預設不勾）` : "")
      + (bad ? `，${bad} 首找不到` : "") + "。每一列下方會顯示讀到的 KEY 和網址，確認後按下方按鈕。";
    renderBatch();
  } catch (err) { toast(err.message); }
};
$("#batch-template").onclick = async () => {
  try { const r = await api("/api/sheet-template", { method: "POST", json: {} }); toast(`範本已存到 ${r.path}`, 5000); }
  catch (e) { toast(e.message); }
};
$("#batch-add").onclick = async () => {
  const items = BATCH.items.filter(it => it.on && !it.error).map(it => ({ url: it.url, title: it.title, sheet: it.sheet || null, update: it.update ? it.update.id : null }));
  try {
    const r = await api("/api/youtube/batch", { json: { items, category: importCategory() } });
    toast(`已加入 ${r.added} 首到下載佇列` + (r.updated ? `，更新 ${r.updated} 首舊歌的資訊` : "") + (r.skipped ? `（${r.skipped} 首已經有了，略過）` : ""), 4000);
    BATCH.items = []; renderBatch(); $("#batch-text").value = ""; $("#batch-msg").textContent = "";
    $("#batch-dlg").hidden = true; loadSongs(); pollJobs();
  } catch (e) { toast(e.message); }
};

$("#yt-url").addEventListener("input", () => { $("#yt-msg").textContent = ""; $("#yt-msg").classList.remove("err"); });
$("#import").onchange = e => { importFiles([...e.target.files]); e.target.value = ""; };
const drop = $("#drop");
drop.onclick = () => $("#import").click();
drop.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#import").click(); } };

/* 2.3.1：YouTube 下載與歌單批次匯入預設隱藏。3 秒內點左上標題五下開啟，開啟時跳一次提醒；
   開啟狀態存在設定檔，之後更新版本也維持開啟 */
let ytOn = false;
function applyYt(on) {
  ytOn = !!on;
  document.body.classList.toggle("yt-on", ytOn);
  store.set("ytOn", ytOn);   // 下次開啟時馬上套用，不用等伺服器回應
  if (!ytOn && exFmt() === "csv") document.querySelector('input[name="ex-fmt"][value="html"]').checked = true;
}
applyYt(store.get("ytOn", false));
{
  let clicks = [];
  $("#logo").addEventListener("click", async () => {
    const now = Date.now();
    clicks = clicks.filter(t => now - t < 3000); clicks.push(now);
    if (clicks.length < 5 || ytOn) return;
    clicks = [];
    try { await api("/api/yt-unlock", { json: {} }); applyYt(true); $("#yt-notice").hidden = false; $("#ytn-ok").focus(); }
    catch (e) { toast(e.message); }
  });
  $("#ytn-ok").onclick = () => ($("#yt-notice").hidden = true);
}
["dragenter", "dragover"].forEach(ev => document.addEventListener(ev, e => {
  if (!$("#view-lib").hidden && e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); drop.classList.add("over"); }
}));
["dragleave", "drop"].forEach(ev => document.addEventListener(ev, () => drop.classList.remove("over")));
document.addEventListener("drop", e => {
  if ($("#view-lib").hidden || !e.dataTransfer?.files?.length) return;
  e.preventDefault(); importFiles([...e.dataTransfer.files]);
});

/* ------------------------------------------------------------ 背景工作 */
const jobSeen = {};
let jobTimer = null;
const jobHidden = new Set();   // 使用者按掉的失敗訊息
const ST = {};                  // 伺服器狀態（高品質模型等）
async function pollJobs() {
  clearTimeout(jobTimer);
  let st;
  try { st = await api(`/api/status${window.LIVE && LIVE.on ? "?live=1" : ""}`); } catch { jobTimer = setTimeout(pollJobs, 3000); return; }
  syncLiveHold(st.live);
  syncPauseBar(st);
  if (!!st.yt !== ytOn) applyYt(st.yt);
  updateClaudeChip(st.claude_ready, st.session_cost);
  remoteOpen(st.remote);
  syncYtPause(st.yt_pause);
  if (st.version) { $("#ver").textContent = st.version; document.title = `雷虎練唱台 ${st.version}`; }
  renderUpdate(st.update, st.jobs.some(j => j.status === "queued" || j.status === "running"));
  const box = $("#jobs");
  box.innerHTML = "";
  let busy = false, finished = false;
  // 同一首歌後來又有新的工作（例如重試成功）時，舊的失敗訊息就不用再顯示
  const newest = {};
  for (const j of st.jobs) newest[j.song] = Math.max(newest[j.song] || 0, j.created || 0);
  for (const j of st.jobs) {
    if (j.status === "queued" || j.status === "running") busy = true;
    if (j.status === "done" && jobSeen[j.id] && jobSeen[j.id] !== "done") {
      finished = true;
      if (j.kind === "take" && S.song && j.song === S.song.id) refreshTakes(j.label);
    }
    jobSeen[j.id] = j.status;
    if (j.kind === "storage" && j.status !== "running" && jobSeen["_st" + j.id] !== j.status) {   // 搬移結束：通知、更新畫面
      jobSeen["_st" + j.id] = j.status;
      if (j.status === "done") { toast("歌曲庫搬移完成，已經改用新的位置", 6000); loadSongs(); if (!$("#settings").hidden) loadStorage(); }
      if (j.status === "error") toast("搬移失敗：" + (j.error || ""), 8000);
    }
    if ((j.kind !== "process" && j.kind !== "storage") || j.status === "done" || j.status === "cancelled") continue;
    if (j.status === "error" && (jobHidden.has(j.id) || (newest[j.song] || 0) > (j.created || 0))) continue;
    if (j.status === "queued" && !JOBQ.open) continue;   // 2.3.7：排隊的歌平常收起來，按「展開排隊清單」才列出
    const el = document.createElement("div");
    el.className = "job" + (j.status === "error" ? " error" : "");
    el.innerHTML = `<span class="lbl"></span><span class="num">${j.status === "error" ? "" : Math.round(j.progress * 100) + "%"}</span>
      <span class="acts">${j.status === "error" ? `<button class="ghost job-x" title="關閉這則訊息" aria-label="關閉這則訊息">✕</button>`
        : (j.status === "queued" ? `<button class="ghost job-top" title="移到最前面，下一首就處理" aria-label="移到最前面">⤒</button><button class="ghost job-mv" data-d="-1" title="往前移" aria-label="往前移">▲</button><button class="ghost job-mv" data-d="1" title="往後移" aria-label="往後移">▼</button>` : "")
          + `<button class="ghost job-stop" title="停止處理這首歌；已經完成的步驟會保留">${j.status === "queued" ? "取消" : "停止"}</button>`}</span>
      <div class="meter"><i style="width:${Math.round(j.progress * 100)}%"></i></div>${j.error ? `<div class="err"></div>` : ""}`;
    $$(".job-mv", el).forEach(b => (b.onclick = async () => {
      try { await api(`/api/jobs/${j.id}/move`, { json: { delta: +b.dataset.d } }); } catch (e) { toast(e.message); }
      pollJobs();
    }));
    const top = $(".job-top", el);
    if (top) top.onclick = async () => {
      try { await api(`/api/jobs/${j.id}/top`, { method: "POST", json: {} }); toast("已移到最前面", 2000); } catch (e) { toast(e.message); }
      pollJobs();
    };
    const x = $(".job-x", el);
    if (x) x.onclick = () => { jobHidden.add(j.id); el.remove(); };
    const stop = $(".job-stop", el);
    if (stop) {
      stop.disabled = /停止中/.test(j.step || "");
      stop.onclick = async () => {
        stop.disabled = true;
        try { await api(`/api/jobs/${j.id}/cancel`, { method: "POST" }); toast(j.status === "queued" ? "已取消" : "正在停止，目前這一小段處理完就會停下", 3000); }
        catch (e) { toast(e.message); }
        pollJobs();
      };
    }
    $(".lbl", el).textContent = `${j.status === "queued" && j.order != null ? `#${j.order + 1} ` : ""}${j.label === "compact" ? "整理歌曲檔案" : j.kind === "storage" ? "搬移歌曲庫" : songTitle(j.song)}：${j.status === "queued" ? "排隊中" : j.step}`;
    if (j.error) $(".err", el).textContent = j.error;
    box.appendChild(el);
  }
  if (st.queued_total > 30 && JOBQ.open) {   // 排隊很多首時只列出前 30 首
    const more = document.createElement("div");
    more.className = "job hint";
    more.textContent = `……還有 ${st.queued_total - 30} 首排隊中（共 ${st.queued_total} 首）`;
    box.appendChild(more);
  }
  // 高品質模型在背景下載時，顯示下載進度（主唱／合音模型、人聲／伴奏模型）
  ST.hq = st.hq; ST.hqModel = st.hq_model;
  for (const [dl, name] of [[st.hq, "高品質主唱分離模型"], [st.hqv, "高品質人聲分離模型"]]) {
    if (!dl || !(dl.state === "downloading" || dl.state === "error")) continue;
    const el = document.createElement("div");
    const mb = v => Math.round(v / 1e6);
    const p = dl.total ? dl.got / dl.total : 0;
    el.className = "job" + (dl.state === "error" ? " error" : "");
    el.innerHTML = `<span class="lbl"></span><span class="num">${Math.round(p * 100)}%</span><span></span>
      <div class="meter"><i style="width:${Math.round(p * 100)}%"></i></div><div class="err"></div>`;
    $(".lbl", el).textContent = dl.state === "error" ? `${name}下載失敗，下次處理歌曲時會再試`
      : `背景下載${name} ${mb(dl.got)} / ${mb(dl.total)} MB（期間的歌會先用標準模型）`;
    $(".err", el).textContent = dl.state === "error" ? dl.error : "";
    box.appendChild(el);
    busy = true;
  }
  if (ST.hqvWas === "downloading" && st.hqv && st.hqv.state === "ready") toast("高品質人聲分離模型下載完成，之後匯入的歌會自動使用；舊歌可以在設定裡一鍵重做", 6000);
  ST.hqvWas = st.hqv ? st.hqv.state : null;
  if (ST.hqWas === "downloading" && st.hq && st.hq.state === "ready" && !$("#view-lib").hidden) {
    toast("高品質主唱分離模型下載完成，之後匯入的歌會自動使用", 4000); loadSongs();
  }
  if (ST.hqWas === undefined && st.hq && st.hq.state === "ready" && LIB.songs) renderSongs();
  ST.hqWas = st.hq ? st.hq.state : null;
  if (finished && !$("#view-lib").hidden) loadSongs();
  const updating = st.update && ["downloading", "installing"].includes(st.update.state);   // 更新時每秒更新進度
  jobTimer = setTimeout(pollJobs, busy || updating ? 1000 : 5000);
}
/* YouTube 限制下載時的暫停提示 */
let ytPauseOn = false;
/* 有新版本：上方顯示提示。用安裝檔裝的可以一鍵更新（按兩次確認），其他情況連到下載頁 */
let updBusy = false, updErr = "";
function renderUpdate(u, busy) {
  const c = $("#update-chip");
  updBusy = busy;
  c.hidden = !(u && u.latest);
  if (c.hidden) return;
  if (u.state === "error" && u.error !== updErr) { updErr = u.error; toast(u.error, 8000); }
  const auto = u.can_install && u.state !== "error";
  c.toggleAttribute("data-ext", !auto);   // 不能一鍵更新時，點了用瀏覽器開下載頁
  if (u.state === "downloading") c.textContent = `下載更新 ${Math.round(u.progress * 100)}%…`;
  else if (u.state === "installing") c.textContent = "正在安裝更新，程式會自動重新開啟…";
  else if (u.state === "error") c.textContent = `更新失敗，點這裡到下載頁下載 ${u.latest}`;
  else if (!c.dataset.armed) c.textContent = auto ? `有新版 ${u.latest}，點這裡更新` : `有新版 ${u.latest}，點這裡下載`;
}
$("#update-chip").addEventListener("click", async e => {
  const c = e.currentTarget;
  if (c.hasAttribute("data-ext")) return;   // 交給外部連結的處理
  e.preventDefault();
  if (/下載更新|正在安裝/.test(c.textContent)) return;
  if (!c.dataset.armed) {
    c.dataset.armed = "1";
    c.textContent = updBusy ? "確定更新？進行中的處理會中斷，程式會關閉後自動重新開啟" : "確定更新？程式會關閉，裝好後自動重新開啟";
    setTimeout(() => { delete c.dataset.armed; pollJobs(); }, 5000);
    return;
  }
  delete c.dataset.armed;
  try { await api("/api/update/install", { method: "POST", json: {} }); c.textContent = "下載更新 0%…"; pollJobs(); }
  catch (err) { toast(err.message); }
});
// 2.1.1 優先處理：排到處理佇列最前面
const PRIO_MSG = { moved: "已移到佇列最前面", download: "已排到最前面下載並處理", process: "已排到最前面處理",
  upgrade: "已排到最前面，用高品質模型重新分離" };
async function prioritize(id) {
  try {
    const r = await api(`/api/songs/${id}/prioritize`, { method: "POST", json: {} });
    toast((PRIO_MSG[r.what] || "已排到最前面") + (pausedNow ? "（目前全部暫停中，按「繼續處理」後開始）" : ""), 3500);
    loadSongs(); pollJobs();
  } catch (e) { toast(e.message); }
}
let pausedNow = false;
async function togglePauseAll(on) {
  try {
    const r = await api("/api/jobs/pause-all", { json: on === undefined ? {} : { on } });
    pausedNow = r.paused;
    toast(r.paused ? "處理已全部暫停（錄音評分、KEY 轉換照常）" : "繼續處理", 3000);
    pollJobs();
  } catch (e) { toast(e.message); }
}
$("#jobs-pause").onclick = () => togglePauseAll(true);
$("#jobs-resume").onclick = () => togglePauseAll(false);
var JOBQ = { open: store.get("jobsOpen", false) };
$("#jobs-toggle").onclick = () => { JOBQ.open = !JOBQ.open; store.set("jobsOpen", JOBQ.open); pollJobs(); };
function syncPauseBar(st) {
  const paused = !!(st.live && st.live.paused);
  pausedNow = paused;
  const proc = st.jobs.filter(j => j.kind === "process" && (j.status === "queued" || j.status === "running"));
  $("#jobs-paused").hidden = !paused;
  $("#jobs-bar").hidden = paused || !proc.length;
  const run = proc.filter(j => j.status === "running").length;
  $("#jobs-sum").textContent = proc.length ? `處理中 ${run} 首、排隊 ${proc.length - run} 首` : "";
  const q = proc.length - run;
  $("#jobs-toggle").hidden = !q;
  $("#jobs-toggle").textContent = JOBQ.open ? "收起排隊清單 ▴" : `展開排隊清單（${q} 首）▾`;
  $("#jobs-toggle").setAttribute("aria-expanded", String(JOBQ.open));
}
let liveHoldWas = null;
function syncLiveHold(l) {
  const on = !!(l && l.hold);
  const held = on && !!l.holding;   // 真的有背景工作在等才顯示橫幅
  $("#live-hold").hidden = !held;
  if (held) $("#live-hold-why").textContent = (l.reason ? `原因：${l.reason}。` : "");
  if (on && liveHoldWas === false) toast(l.gpu ? `${l.reason}：背景工作暫停，新的分離改用 CPU` : `直播中（${l.reason}）：背景工作暫停，匯入改用 CPU 輕量處理`, 4000);
  liveHoldWas = on;
}
$("#live-hold-go").onclick = async () => {
  if (!confirm("接下來一小時，直播中也照常做分離、分析、辨識？直播畫面和 VTube Studio 可能會掉格。")) return;
  try { await api("/api/live/override", { json: {} }); toast("一小時內照常處理", 3000); pollJobs(); } catch (e) { toast(e.message); }
};
function syncYtPause(p) {
  const on = !!(p && p.on);
  const paused = LIB.songs.filter(s => s.dl_state === "paused").length;
  $("#yt-pause").hidden = !on && !paused;
  $("#yt-pause-n").textContent = paused ? `目前暫停 ${paused} 首。` : "";
  if (on && !ytPauseOn) { toast("YouTube 暫時限制了下載，已暫停後面的下載", 6000); loadSongs(); }
  ytPauseOn = on;
}
$("#yt-resume").onclick = async () => {
  try { const r = await api("/api/youtube/resume", { method: "POST", json: {} }); toast(`已繼續下載 ${r.resumed} 首`); ytPauseOn = false; loadSongs(); pollJobs(); }
  catch (e) { toast(e.message); }
};
/* 遠端開歌（/api/remote/open）：seq 變了就打開那首歌、切到指定 KEY（速度回到 100%） */
let remoteSeq = null;
async function remoteOpen(r) {
  if (!r) return;
  if (remoteSeq === null) { remoteSeq = r.seq; return; }   // 視窗剛開啟時，不重做之前的請求
  if (r.seq === remoteSeq) return;
  remoteSeq = r.seq;
  if (!r.id) return;
  store.set(`song:${r.id}`, { ...store.get(`song:${r.id}`, {}), key: r.key, speed: 1, at: Date.now() });
  try { await openSong(r.id); }
  catch (e) { toast(e.message); }
}
const titles = {};
let titleFetch = 0;
function songTitle(id) {
  if (!titles[id] || /下載中/.test(titles[id])) {
    if (Date.now() - titleFetch > 1500) { titleFetch = Date.now(); api("/api/songs").then(l => l.forEach(s => (titles[s.id] = s.title))); }
  }
  return titles[id] || "歌曲";
}
async function waitJob(jid, onStep) {
  for (;;) {
    const j = await api(`/api/jobs/${jid}`);
    onStep && onStep(j);
    if (j.status === "done") return j;
    if (j.status === "error") throw new Error(j.error || "處理失敗");
    if (j.status === "cancelled") throw Object.assign(new Error("已取消"), { cancelled: true });
    await new Promise(r => setTimeout(r, 700));
  }
}
const usd = v => v == null ? "—" : "US$" + (v < 0.01 ? v.toFixed(4) : v.toFixed(2));
const num = v => (v || 0).toLocaleString("en-US");
const usageLine = u => u ? `這次用了 ${num(u.input_tokens + u.output_tokens)} tokens（輸入 ${num(u.input_tokens)}、輸出 ${num(u.output_tokens)}），約 ${usd(u.cost_usd)}` : "";
function updateClaudeChip(ready, cost) {
  const c = $("#claude-chip");
  c.textContent = !ready ? "Claude：未設定" : cost ? `Claude：本次 ${usd(cost)}` : "Claude：可用（需連網）";
  c.className = "chip" + (ready ? " ok" : "");
  c.hidden = !ready;   // 2.3.7：沒設定 Claude 就不佔位置（設定 › Claude 可以設定）
}
$("#claude-chip").onclick = () => openSettings(true);
async function renderUsage() {
  let u;
  try { u = await api("/api/usage"); } catch { return; }
  const purpose = { align: "歌詞對齊", coach: "練習建議" };
  const cells = [
    ["本次開啟", u.session.cost_usd, `${num(u.session.input_tokens + u.session.output_tokens)} tokens・${u.session.calls} 次`],
    ["累計", u.total.cost_usd, `${num(u.total.input_tokens + u.total.output_tokens)} tokens・${u.total.calls} 次`],
  ];
  if (u.last) cells.unshift(["最近一次", u.last.cost_usd, `${num(u.last.input_tokens + u.last.output_tokens)} tokens・${purpose[u.last.purpose] || ""}`]);
  if (u.balance) cells.push(["估計剩餘餘額", u.balance.estimated_usd, `填入 ${usd(u.balance.entered_usd)} 後用了 ${usd(u.balance.spent_since_usd)}`]);
  const grid = $("#usage-grid"); grid.innerHTML = "";
  for (const [label, v, sub] of cells) {
    const el = document.createElement("div");
    el.innerHTML = `<span></span><b></b><span></span>`;
    const sp = $$("span", el); sp[0].textContent = label; sp[1].textContent = sub; $("b", el).textContent = usd(v);
    grid.appendChild(el);
  }
  const rec = $("#usage-recent"); rec.innerHTML = "";
  for (const c of u.recent || []) {
    const d = new Date(c.time * 1000), el = document.createElement("div");
    el.innerHTML = "<span></span><span></span>";
    const sp = $$("span", el);
    sp[0].textContent = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}　${purpose[c.purpose] || c.purpose}　${c.song || ""}`;
    sp[1].textContent = `${num(c.input_tokens + c.output_tokens)} tok・${usd(c.cost_usd)}`;
    rec.appendChild(el);
  }
  if (!u.total.calls) rec.textContent = "還沒有使用過 Claude。";
}

/* ------------------------------------------------------------ 開啟歌曲 */
/* 用新版方式只重新分析旋律（歌詞、錄音不受影響） */
async function repitch(id) {
  try { await api(`/api/songs/${id}/process`, { json: { steps: ["pitch"] } }); toast("已加入處理佇列，完成後重新開啟這首歌即可看到新的旋律"); pollJobs(); }
  catch (e) { toast(e.message); }
}

// 「貼上正確歌詞」框：換歌時自動帶入這首目前的歌詞（只有文字、每行一句），不會留著上一首貼的
function fillRefLyrics(lrc) {
  const el = $("#ref-lyrics"); if (!el) return;
  el.value = String(lrc || "").split(/\r?\n/)
    .map(x => x.replace(/^\s*(\[[^\]]*\])+/, "").replace(/<[^>]*>/g, "").trim())
    .filter(Boolean).join("\n");
}
async function openSong(id) {
  if (window.DUET && DUET.blocks(id)) return;   // 合唱時由房主選歌
  pause();
  stopTap();
  const req = (S.openReq = (S.openReq || 0) + 1);   // 連點兩首時只有最後一次有效，不會歌詞和音樂對不上
  const [song, pitch, lyr] = await Promise.all([
    api(`/api/songs/${id}`), api(`/api/songs/${id}/pitch`), api(`/api/songs/${id}/lyrics`),
  ]);
  if (req !== S.openReq) return;
  pause();
  S.varPlay = false; S.audioReq = (S.audioReq || 0) + 1;
  S.bufs = {}; S.dur = 0;   // 上一首的音訊先清掉：新的這首還沒載好（或載入失敗）時按播放，不會播到上一首
  S.song = song; titles[id] = song.title; syncFlagBtns();
  if (song.loudness_stale) waitLoudness(id);
  { const e = LIB.songs.find(x => x.id === id);
    if (e && e.lyrics_recheck && !LIVE.on) toast("這首重新分離後，歌詞和歌聲對不太上，建議重新匯入歌詞（搜尋線上歌詞或重新貼上）", 6000); }
  if (window.LIVE) { LIVE.played = 0; LIVE.logged = null; }
  S.pitch = { hop: pitch.hop, midi: Float32Array.from(pitch.midi, v => (v == null ? NaN : v)) };
  S.notes = pitch.notes.map(([s, e, m]) => ({ s, e, m }));
  S.autoLrc = lyr.auto;
  applyLyrState(lyr);
  $("#lrc").value = lyr.lrc;
  setLines(lyr.lrc);
  fillRefLyrics(lyr.lrc); $("#align-state").textContent = ""; $("#align-cost").textContent = "";
  const saved = store.get(`song:${id}`, {});
  // 歌曲資料裡的預設 KEY 比這台電腦上次記住的新（例如剛從表單匯入或改了預設 KEY）就用預設 KEY
  const useDefault = song.key_set_at && !(saved.at > song.key_set_at * 1000);
  S.key = clamp((useDefault ? song.key : saved.key) || 0, -6, 6); S.speed = useDefault ? 1 : saved.speed || 1;
  if (song.duet) { S.key = song.duet.key; S.speed = song.duet.speed; }   // 對方傳來的分軌已經是這個 KEY、速度
  if (window.DUET) DUET.loadParts(song);
  // 2.3.4：音量不再每首各自記，一律沿用上次調的（開程式時也是上次關閉時的音量）
  S.t = 0; S.loopA = S.loopB = null; S.live = []; S.take = null; S.takeBuf = null; judgeReset(); syncLoopBtn();
  keyHintReset();
  computeRange();
  $("#p-title").textContent = song.title + (song.artist ? ` — ${song.artist}` : "");
  $("#p-chips").innerHTML = `<span class="chip ${song.separation === "uvr" ? "ok" : "warn"}">${song.separation === "uvr" ? "AI 分軌" : "聲像分軌"}</span>`
    + (song.acapella ? `<span class="chip acap">清唱／純人聲</span>` : "")
    + (song.steps?.pitch && !(song.pitch_algo >= 2) ? `<button class="chip warn chip-btn" id="p-repitch" title="這首歌的旋律是舊版分析的，重新分析可以補上斷掉的旋律、修正句尾忽然跳高的音">更新旋律分析</button>` : "");
  if ($("#p-repitch")) $("#p-repitch").onclick = () => repitch(id);
  $("#ls-results").innerHTML = ""; $("#ls-msg").textContent = ""; $("#ls-q").value = "";
  S.editLyr = false; syncLyrButtons();
  checkCandidates(id);

  $("#speed").value = String(S.speed);
  $("#key-sel").value = String(S.key);
  $("#nav-practice").disabled = false;
  renderFaders();
  syncNormUi();
  renderTakes(song.takes);
  $("#take-detail").innerHTML = "";
  $("#exp-msg").textContent = ""; $("#exp-show").hidden = true; $("#align-cost").textContent = ""; $("#align-state").textContent = "";
  show("practice");
  await loadAudio();
}

/* 整首歌的音域：用音高曲線的分布（不只音符），避免短促的高音被排除在外 */
function computeRange() {
  const vals = [];
  // 低於 D2 的多半是貝斯殘留，不算人聲；高音完整保留，低音去掉最低 1% 的雜訊
  if (S.pitch) for (const v of S.pitch.midi) if (!isNaN(v) && v >= 38) vals.push(v);
  for (const n of S.notes) if (n.m >= 38) vals.push(n.m);
  if (!vals.length) { S.range = [55 + S.key, 79 + S.key]; return; }
  vals.sort((a, b) => a - b);
  const q = p => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(p * (vals.length - 1))))];
  S.range = fitSpan(q(0.01) + S.key - 2, q(0.998) + S.key + 2, 18);
}
function fitSpan(lo, hi, min) {
  lo = Math.floor(lo); hi = Math.ceil(hi);
  if (hi - lo < min) { const c = (hi + lo) / 2; lo = Math.floor(c - min / 2); hi = lo + min; }
  return [lo, hi];
}
async function loadAudio() {
  const id = S.song.id;
  const q = `key=${S.key}&speed=${S.speed}`;
  const busy = $("#loading");
  S.loadingAudio = true;
  busy.hidden = false; busy.textContent = "載入分軌…";
  const req = (S.audioReq = (S.audioReq || 0) + 1);   // 連續切換時，只有最後一次有效
  try {
    const v = await api(`/api/songs/${id}/variant`, { json: { key: S.key, speed: S.speed } });
    if (!v.ready) {
      const label = `KEY ${S.key > 0 ? "+" : ""}${S.key}、速度 ${Math.round(S.speed * 100)}%`;
      await waitJob(v.job, j => {
        if (req !== S.audioReq) throw Object.assign(new Error("已切換"), { cancelled: true });
        busy.textContent = j.status === "queued"
          ? `準備 ${label}：等待前面 ${j.ahead || 1} 個工作完成…`
          : `${j.step}（${Math.round(j.progress * 100)}%）　轉換這個 KEY 需要一點時間；設成預設 KEY 就會一直留著`;
      });
    }
    if (req !== S.audioReq) return;
    busy.textContent = "解碼音訊…";
    const ctx = ac();
    const stems = await Promise.all(["lead", "back", "inst"].map(async s => {
      const got = window.DUET && DUET.stem(id, s); if (got) return ctx.decodeAudioData(got);
      const r = await fetch(`/api/songs/${id}/audio/${s}?${q}`);
      if (!r.ok) throw new Error("讀不到分軌檔");
      return ctx.decodeAudioData(await r.arrayBuffer());
    }));
    if (!S.song || S.song.id !== id || req !== S.audioReq) return;
    S.bufs = { lead: stems[0], back: stems[1], inst: stems[2] };
    S.dur = S.song.duration || stems[2].duration * S.speed;
    S.guide = renderGuide();
    $("#seek").max = String(S.dur);
    busy.hidden = true;
  } catch (e) {
    if (e.cancelled) return;   // 被新的切換取代：交給最新的那次處理
    busy.textContent = e.message;
    if (S.wantPlay) { S.wantPlay = false; $("#play").textContent = "播放"; toast(e.message); }
  } finally {
    if (req === S.audioReq) {
      S.loadingAudio = false; S.dirty = true;
      if (window.DUET && S.bufs.inst) DUET.songLoaded();   // 合唱：把這首傳給對方（對方這邊則是回報載好了）
      if (S.wantPlay && S.bufs.inst) play();   // 載入期間按過播放：現在開始
    }
  }
}

/* 旋律導引音：依音符合成，跟著 KEY 與速度 */
let GUIDE_WAVE = null;
function renderGuide() {
  if (!S.notes.length) return null;
  // 2.4.4：直接算出波形，不再替每個音符各開一個振盪器（以前開一首歌大半時間在等這個）
  const sr = 22050, W = 4096;
  if (!GUIDE_WAVE) {   // 三角波的一個週期（只留前幾個泛音，不會有雜音）
    GUIDE_WAVE = new Float32Array(W);
    for (let i = 0; i < W; i++) for (let k = 0; k < 5; k++) {
      const h = 2 * k + 1; GUIDE_WAVE[i] += 8 / (Math.PI * Math.PI) * (k % 2 ? -1 : 1) / (h * h) * Math.sin(2 * Math.PI * h * i / W);
    }
  }
  const buf = ac().createBuffer(1, Math.ceil((S.dur / S.speed + 1) * sr), sr), out = buf.getChannelData(0);
  for (const n of S.notes) {
    const s = n.s / S.speed, e = n.e / S.speed;
    if (e - s < 0.06) continue;
    const a = Math.max(0, Math.round(s * sr)), len = Math.round((e - s) * sr), b = Math.min(out.length, a + len);
    const step = 440 * Math.pow(2, (n.m + S.key - 69) / 12) / sr * W, up = 0.02 * sr, down = 0.04 * sr;
    for (let i = a, ph = 0; i < b; i++, ph += step) {
      const p = i - a, env = Math.min(1, p / up, (len - p) / down);
      out[i] += 0.175 * env * GUIDE_WAVE[ph & (W - 1)];
    }
  }
  return buf;
}

/* ------------------------------------------------------------ 播放 */
const TRACKS = [
  { k: "lead", label: "主唱", color: "--melody" },
  { k: "back", label: "合音", color: "--muted" },
  { k: "inst", label: "伴奏", color: "--accent" },
  { k: "guide", label: "導引音", color: "--melody" },
  { k: "take", label: "我的錄音", color: "--voice" },
];
function cur() {
  if (!S.playing) return S.t;
  return S.t + Math.max(0, ac().currentTime - S.startCtx) * S.speed;
}
function stopNodes() {
  for (const n of Object.values(S.nodes)) { try { n.src.stop(); } catch {} n.src.disconnect(); }
  S.nodes = {};
}
function play(o) {
  if (window.DUET && DUET.asks(o, "play")) return;
  if (S.loadingAudio || !S.bufs.inst) {
    // 1.4.9：剛開歌或換 KEY 時分軌還在載入，以前按了沒反應；現在先記下來，載入完自動開始播放
    S.wantPlay = true;
    $("#play").textContent = "載入中…";
    toast("音訊載入中，好了會自動開始播放", 2000);
    return;
  }
  S.wantPlay = false;
  const c = ac(); c.resume();
  stopNodes();
  if (S.t >= S.dur - 0.05) S.t = 0;
  if (S.autoSkip && S.t < 0.05 && S.loopA == null && !(o && o.duet)) {   // 從頭播放時自動跳過前奏
    const t = introSkipTime();
    if (t != null && t >= 0.5) S.t = t;
  }
  let now = c.currentTime + 0.06;
  if (o && o.when) now = o.when;
  else if (window.DUET && DUET.linked) {   // 2.5.0 合唱：由合唱房決定兩邊一起開始的時間
    const b = DUET.begin();
    if (b === null) { S.playing = false; return; }
    if (b) now = b.when;
  }
  const pos = S.t / S.speed;
  const srcs = { lead: S.bufs.lead, back: S.bufs.back, inst: S.bufs.inst, guide: S.guide };
  for (const [k, buf] of Object.entries(srcs)) {
    if (!buf || pos >= buf.duration) continue;
    startNode(k, buf, now, pos);
  }
  if (S.take && S.takeBuf && S.take.pitch) {
    if (Math.abs(S.take.speed - S.speed) < 1e-3) {
      const tau = (S.t - S.take.pitch.t0) / S.speed;
      if (tau < S.takeBuf.duration) startNode("take", S.takeBuf, now + Math.max(0, -tau), Math.max(0, tau));
    }
  }
  S.startCtx = now; S.playing = true;
  $("#play").textContent = "暫停";
}
/* 1.4.5：音量標準化。主唱／合音／伴奏先經過這條「歌曲」線路：依整首歌的響度加減音量，
   再過一個只在快爆音時才作用的限幅器。導引音和我的錄音不受影響。 */
S.normVol = store.get("normVol", true);
function songBus() {
  const c = ac();
  if (!S.bus) {
    const g = c.createGain();
    const lim = c.createDynamicsCompressor();
    lim.threshold.value = -1; lim.knee.value = 0; lim.ratio.value = 20;
    lim.attack.value = 0.002; lim.release.value = 0.15;
    S.master = c.createGain(); S.master.gain.value = S.masterVol ?? 1;   // 直播模式的音量
    g.connect(lim).connect(S.master).connect(c.destination);
    S.bus = g;
  }
  S.bus.gain.value = Math.pow(10, normGain() / 20);
  syncMonGain();
  return S.bus;
}
/* 1.6.5：依開著的音軌（音量 ≥ 50%）那一種組合的實際響度計算要加減多少，
   卡拉OK（關掉原唱）時伴奏也會調到和其他歌一致；和伺服器端 norm_gain_db 的算法相同 */
function songNormDb() {
  const m = S.song;
  if (!m) return 0;
  // 「原唱只給我聽」時觀眾聽不到原唱：音量標準化以沒有原唱的組合為準
  const key = ["lead", "back", "inst"].map(k => ((S.vol[k] ?? 1) >= 0.5 && !(k === "lead" && S.leadPrivate) ? "1" : "0")).join("");
  const lufs = (m.combo_lufs || {})[key];
  if (lufs == null || m.norm_target == null) return m.norm_gain_db || 0;
  const [lo, hi] = m.norm_range || [-15, 24];
  return Math.min(hi, Math.max(lo, m.norm_target - lufs));
}
function normGain() { return S.normVol && S.song ? songNormDb() : 0; }
/* 2.4.5：這首的分軌改過、響度正在重算：算好就換成新的音量（通常在按播放前就好了） */
async function waitLoudness(id) {
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 700));
    if (!S.song || S.song.id !== id) return;
    try {
      const r = await api(`/api/songs/${id}/loudness`);
      if (r.busy) continue;
      if (S.song && S.song.id === id && r.combo_lufs) { S.song.combo_lufs = r.combo_lufs; syncNormUi(); }
    } catch {}
    return;
  }
}
function syncNormUi() {
  $("#norm-vol").checked = S.normVol;
  const db = songNormDb();
  const key = ["lead", "back", "inst"].map(k => ((S.vol[k] ?? 1) >= 0.5 && !(k === "lead" && S.leadPrivate) ? "1" : "0")).join("");
  const lufs = S.song ? ((S.song.combo_lufs || {})[key] ?? S.song.lufs) : null;
  $("#norm-db").textContent = lufs != null
    ? `這首 ${lufs.toFixed(1)} LUFS，${S.normVol ? (db >= 0 ? "+" : "") + db.toFixed(1) + " dB" : "未調整"}` : "";
  if (S.bus) S.bus.gain.setTargetAtTime(Math.pow(10, normGain() / 20), S.bus.context.currentTime, 0.12);   // 平滑變化，不會突然跳
}
/* 隱藏功能：在「關於開發者」點 LINE Pay 圖片 10 下開啟／關閉「匯出調整後的音訊」 */
S.mixExport = store.get("mixExport", false);
function syncMixExport() { $("#mix-export").hidden = !S.mixExport; }
syncMixExport();
(() => {
  const img = document.querySelector(".about-pay");
  if (!img) return;
  let n = 0, last = 0;
  img.addEventListener("click", () => {
    const now = Date.now();
    n = now - last > 2000 ? 1 : n + 1;   // 兩下之間超過 2 秒就重新計算
    last = now;
    if (n >= 10) {
      n = 0;
      S.mixExport = !S.mixExport; store.set("mixExport", S.mixExport); syncMixExport();
      toast(S.mixExport ? "已開啟隱藏功能：「分軌與混音」下方可以匯出調整後的音訊" : "已關閉隱藏功能", 4000);
    }
  });
})();
let mixPath = "";
$("#mx-go").onclick = async () => {
  if (!S.song) return;
  const btn = $("#mx-go"), msg = $("#mx-msg");
  btn.disabled = true; $("#mx-show").hidden = true; msg.textContent = "匯出中…";
  try {
    const r = await api(`/api/songs/${S.song.id}/mixdown`, { json: {
      key: S.key, speed: S.speed, fmt: $("#mx-fmt").value, norm: S.normVol,
      vol: { lead: S.vol.lead, back: S.vol.back, inst: S.vol.inst } } });
    await waitJob(r.job);
    mixPath = r.file; msg.textContent = `已存到：${r.file}`; $("#mx-show").hidden = false;
  } catch (e) { msg.textContent = e.message; }
  finally { btn.disabled = false; }
};
$("#mx-show").onclick = () => mixPath && api("/api/reveal", { json: { path: mixPath } }).catch(e => toast(e.message));
$("#norm-vol").onchange = e => { S.normVol = e.target.checked; store.set("normVol", S.normVol); syncNormUi(); };
function startNode(k, buf, when, pos) {
  const c = ac();
  const src = c.createBufferSource(); src.buffer = buf;
  const g = c.createGain(); g.gain.value = S.vol[k] ?? 1;
  src.connect(g);
  const bus = songBus();
  const mon = monActive() ? S.mon : null;
  if (S.leadPrivate && k === "lead") {                             // 原唱：只進自己聽的那一路
    if (mon) g.connect(mon.lead);
    else ensureMonitor();   // 自己聽的那一路還沒接好（剛開程式）：原唱先不出聲，絕不送到觀眾那邊
  }
  else if (["lead", "back", "inst"].includes(k)) g.connect(bus);   // 觀眾聽的混音（自己那一路也會收到一份）
  else if (mon && k === "guide") g.connect(mon.dest);              // 導引音：只給自己
  else { g.connect(c.destination); if (mon) g.connect(mon.dest); }
  src.start(when, pos);
  S.nodes[k] = { src, g };
}

/* ------------------------------------------------------------ 原唱只給我聽
   觀眾：伴奏＋合音，走原本的「音樂輸出裝置」。自己：同一份混音再加上原唱和導引音，
   經由另一個輸出裝置（耳機）播出。兩路在耳機裡是同一條路徑，所以原唱和伴奏不會有時間差 */
let MON_LABEL = "";
S.leadPrivate = store.get("leadPrivate", false);
function monActive() { return !!(S.leadPrivate && S.mon && S.mon.ok); }
function syncMonGain() {
  if (S.mon && S.bus) S.mon.lead.gain.value = S.bus.gain.value * (S.masterVol ?? 1);   // 原唱跟著音量標準化和音量拉桿
}
async function setupMonitor() {
  if (!S.leadPrivate) { if (S.mon) { S.mon.ok = false; S.mon.el.pause(); } return false; }
  if (!MON_LABEL) throw new Error("還沒選「自己聽的裝置」：請到設定選你的耳機");
  if (MON_LABEL === OUT_LABEL) throw new Error("「自己聽的裝置」和「音樂輸出裝置」是同一個，觀眾也會聽到原唱；請到設定選不同的裝置");
  const d = (await outDevices()).find(x => x.label === MON_LABEL);
  if (!d) throw new Error(`找不到自己聽的裝置「${MON_LABEL}」，請確認耳機有接上`);
  const c = ac();
  songBus();
  if (!S.mon) {
    const dest = c.createMediaStreamDestination(), lead = c.createGain(), el = new Audio();
    lead.connect(dest); S.master.connect(dest);
    el.srcObject = dest.stream;
    S.mon = { dest, lead, el, ok: false };
  }
  if (typeof S.mon.el.setSinkId !== "function") throw new Error("這個視窗不支援指定第二個輸出裝置");
  await S.mon.el.setSinkId(d.deviceId);
  await S.mon.el.play();
  S.mon.ok = true;
  if (window.DUET) DUET.monitor();
  syncMonGain();
  return true;
}
let monPending = false;
function ensureMonitor() {
  if (monPending) return;
  monPending = true;
  setupMonitor().then(() => { if (S.playing) { pause(); play(); } })
    .catch(e => toast(e.message + "。原唱目前靜音（沒有送給觀眾）", 7000))
    .finally(() => { monPending = false; $("#lead-private").classList.toggle("on", S.leadPrivate); });
}
async function setLeadPrivate(on, quiet) {
  S.leadPrivate = on; store.set("leadPrivate", on);
  try { await setupMonitor(); }
  catch (e) { S.leadPrivate = false; store.set("leadPrivate", false); if (S.mon) S.mon.ok = false; if (!quiet) toast(e.message, 6000); }
  $("#lead-private").classList.toggle("on", S.leadPrivate);
  syncNormUi();
  if (S.playing) { pause(); play(); }   // 重新接線
  if (!quiet && S.leadPrivate) toast(`原唱只從「${MON_LABEL}」播出，觀眾那邊只有伴奏和合音`, 4000);
}
$("#lead-private").onclick = () => setLeadPrivate(!S.leadPrivate);
$("#lead-private").classList.toggle("on", S.leadPrivate);
/* ------------------------------------------------------------ 1.7：旋律譜圖片 */
(() => {
  const sel = $("#sd-tonic");
  NAMES.forEach((n, i) => { const o = document.createElement("option"); o.value = String(i); o.textContent = n; sel.appendChild(o); });
})();
let sheetFirst = "";
$("#sheet-open").onclick = () => {
  if (!S.song) return;
  $("#sd-key-v").textContent = S.key ? `KEY ${S.key > 0 ? "+" : ""}${S.key}` : "原調";
  $("#sd-msg").textContent = ""; $("#sd-show").hidden = true;
  $("#sheet-dlg").hidden = false;
};
$("#sd-go").onclick = async () => {
  if (!S.song) return;
  const btn = $("#sd-go"), msg = $("#sd-msg");
  btn.disabled = true; msg.textContent = "產生中…"; $("#sd-show").hidden = true;
  try {
    const lines = S.lines.map(l => ({ t: l.t, end: l.end, text: l.text,
      chars: (l.chars || []).filter(u => !isPunct(u.c)).map(u => ({ c: u.c, t: u.t })) }));
    const r = await api(`/api/songs/${S.song.id}/sheet`, { json: {
      title: S.song.title, artist: S.song.artist || "", key: $("#sd-key").checked ? S.key : 0,
      layout: $("#sd-layout").value, notation: $("#sd-notation").value, tonic: $("#sd-tonic").value, lines } });
    sheetFirst = r.files[0] || "";
    msg.textContent = `已存 ${r.files.length} 張圖片${r.tonic ? `（1 = ${r.tonic}）` : ""}到「下載」資料夾：${r.folder}`;
    $("#sd-show").hidden = !sheetFirst;
    if (sheetFirst) api("/api/reveal", { json: { path: sheetFirst } }).catch(() => {});   // 直接打開資料夾，不用自己找
  } catch (e) { msg.textContent = e.message; }
  finally { btn.disabled = false; }
};
$("#sheet-open2").onclick = () => $("#sheet-open").click();   // 旋律下方工具列的捷徑
$("#sd-show").onclick = () => sheetFirst && api("/api/reveal", { json: { path: sheetFirst } }).catch(e => toast(e.message));
$("#sd-close").onclick = () => { $("#sheet-dlg").hidden = true; };
$("#sheet-dlg").addEventListener("click", e => { if (e.target.id === "sheet-dlg") $("#sd-close").click(); });

function pause(o) {
  if (S.wantPlay) { S.wantPlay = false; $("#play").textContent = "播放"; }
  const was = S.playing;
  if (S.playing) S.t = cur();
  stopNodes(); S.playing = false;
  if (window.DUET) DUET.paused(was, o);
  $("#play").textContent = "播放";
  if (S.rec) stopRecording();
  S.dirty = true;
}
function togglePlay() {
  if (window.DUET && DUET.toggle()) return;   // 合唱時對方按的：交給房主，兩邊一起動
  if (S.playing || S.wantPlay) pause(); else play();
}
function seek(t) {
  if (window.DUET && DUET.asks(null, "seek", clamp(t, 0, S.dur || 0))) return;
  S.t = clamp(t, 0, S.dur || 0);
  S.live = []; JG.done.clear(); JG.combo = 0;
  if (S.playing) play();
  if (S.rec) splitRecording();   // 錄音中跳轉：從新位置重新對齊
  S.dirty = true;
}
$("#play").onclick = () => togglePlay();

/* 2.3.5：歌詞開頭的「歌名 - 歌手」標題行、作詞作曲這類資訊行（線上歌詞常有，例如「五天幾年 - 林凡」在 0:02） */
const CREDIT_RE = /^\s*(作词|作曲|编曲|作詞|編曲|制作人|製作人|制作|製作|监制|監製|演唱|原唱|词|詞|曲|混音|录音|錄音|和声|和聲|吉他|贝斯|貝斯|鼓|弦乐|弦樂|出品|发行|發行|OP|SP|Lyrics|Composer|Arranger|Producer)\s*[:：]/i;
function isInfoLine(text) {
  const t = (text || "").trim();
  if (!t) return true;
  if (CREDIT_RE.test(t)) return true;
  const sides = t.split(/\s+[-–—]\s+/);
  if (sides.length !== 2 || !S.song) return false;
  const n = s => (s || "").replace(/\(.*?\)|（.*?）/g, "").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const T = n(S.song.title), A = n(S.song.artist);
  const hit = q => !!q && ((T && (T.includes(q) || q.includes(T))) || (A && (A.includes(q) || q.includes(A))));
  return sides.some(p => hit(n(p)));
}
/* 跳過前奏：跳到第一句歌詞（沒有歌詞就用第一個旋律音）前 5 秒 */
function introSkipTime() {
  const first = S.lines.find(l => l.t != null && l.text && !isInfoLine(l.text));
  const t = first ? first.t : (S.notes.length ? S.notes[0].s : null);
  return t == null ? null : Math.max(0, t - 5);
}
$("#skip-intro").onclick = () => {
  const t = introSkipTime();
  if (t == null) return toast("找不到第一句歌詞或旋律");
  if (t < 0.5) return toast("這首歌的前奏不到 5 秒，不用跳");
  seek(t);
  if (S.loopA == null) toast(`已跳到 ${fmt(t, 0)}（第一句前 5 秒）`, 2000);
};
S.autoSkip = store.get("autoSkip", false);
$("#auto-skip").checked = S.autoSkip;
$("#auto-skip").onchange = e => { S.autoSkip = e.target.checked; store.set("autoSkip", S.autoSkip); };
$("#seek").oninput = e => seek(+e.target.value);
$("#zoom").oninput = e => { S.zoom = +e.target.value; S.dirty = true; };
/* 2.3.7：A、B、取消循環合成一顆：按一下設 A，再按設 B，第三下取消 */
function syncLoopBtn() {
  const b = $("#loop-btn");
  if (S.loopA == null) { b.textContent = "循環 A–B"; b.classList.remove("on"); }
  else if (S.loopB == null) { b.textContent = `A ${fmt(S.loopA, 1)} → 按一下設 B`; b.classList.add("on"); }
  else { b.textContent = `循環 ${fmt(S.loopA, 1)}–${fmt(S.loopB, 1)} ✕`; b.classList.add("on"); }
}
$("#loop-btn").onclick = () => {
  const t = cur();
  if (S.loopA == null) S.loopA = t;
  else if (S.loopB == null) {
    if (t > S.loopA + 0.5) S.loopB = t;
    else { toast("B 要比 A 晚，往後播一點再按；要重設請再按一次"); S.loopA = null; }
  } else S.loopA = S.loopB = null;
  S.dirty = true; syncLoopBtn();
};

async function changeVariant(key, speed) {
  if (window.DUET && DUET.asks(null, "variant", { key, speed })) { $("#key-sel").value = String(S.key); $("#speed").value = String(S.speed); return; }
  const wasPlaying = S.playing || S.varPlay;   // 連續換兩次 KEY：第一次還沒載好，也算正在播
  const songT = cur();
  pause();
  S.varPlay = wasPlaying;
  if (S.key !== clamp(key, -6, 6)) keyHintReset();
  S.key = clamp(key, -6, 6); S.speed = speed;
  $("#key-sel").value = String(S.key);
  $("#speed").value = String(S.speed);
  saveSongPrefs();
  computeRange();
  const p = loadAudio(), req = S.audioReq;
  await p;
  if (req !== S.audioReq) return;   // 途中換了歌或又換 KEY：交給最新的那次
  S.varPlay = false;
  S.t = songT;
  if (wasPlaying) play();
}
// KEY 下拉選單：-12～+12，選了才轉換，一次到位
(() => {
  const sel = $("#key-sel");
  for (let k = 6; k >= -6; k--) {   // ±6 就涵蓋所有調；再多就等於換八度，評分本來就不計八度差
    const o = document.createElement("option");
    o.value = String(k);
    o.textContent = k === 0 ? "0（原調）" : (k > 0 ? "+" : "−") + Math.abs(k);
    sel.appendChild(o);
  }
  sel.onchange = () => changeVariant(+sel.value, S.speed);
})();
$("#speed").onchange = e => changeVariant(S.key, +e.target.value);
function saveSongPrefs() {
  if (typeof syncPresetSeg === "function") syncPresetSeg();
  store.set("lastVol", { lead: S.vol.lead, back: S.vol.back, inst: S.vol.inst, guide: S.vol.guide, take: S.vol.take });
  if (S.song && !S.song.duet) store.set(`song:${S.song.id}`, { key: S.key, speed: S.speed, at: Date.now() });
}

/* 混音 */
const PRESETS = {
  orig: { lead: 1, back: 1, inst: 1, guide: 0 },
  karaoke: { lead: 0, back: 1, inst: 1, guide: 0 },
  practice: { lead: 0.25, back: 0.9, inst: 1, guide: 0.45 },
  solo: { lead: 1, back: 0, inst: 0, guide: 0 },
};
function renderFaders() {
  setTimeout(syncPresetSeg, 0);
  const box = $("#faders"); box.innerHTML = "";
  for (const tr of TRACKS) {
    const row = document.createElement("label");
    row.className = "fader";
    row.innerHTML = `<span><i class="sw" style="background:var(${tr.color})"></i>${tr.label}</span>
      <input type="range" min="0" max="1.5" step="0.05" id="vol-${tr.k}"><span class="num"></span>`;
    const inp = $("input", row), out = $("span.num", row);
    inp.value = S.vol[tr.k]; out.textContent = Math.round(S.vol[tr.k] * 100);
    inp.oninput = () => {
      S.vol[tr.k] = +inp.value; out.textContent = Math.round(S.vol[tr.k] * 100);
      if (S.nodes[tr.k]) S.nodes[tr.k].g.gain.value = S.vol[tr.k];
      syncNormUi();
      saveSongPrefs();
    };
    box.appendChild(row);
  }
}
$$("[data-preset]").forEach(b => (b.onclick = () => {
  Object.assign(S.vol, PRESETS[b.dataset.preset]);
  for (const k of Object.keys(S.vol)) if (S.nodes[k]) S.nodes[k].g.gain.value = S.vol[k];
  syncNormUi();
  renderFaders(); saveSongPrefs();
}));
/* 2.3.7：播放列上的聲音模式（原曲／卡拉OK／練唱），目前的音量剛好是哪一種就亮哪一顆 */
function syncPresetSeg() {
  const near = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) < 0.02;
  for (const b of $$("[data-preset-seg]")) {
    const p = PRESETS[b.dataset.presetSeg];
    b.classList.toggle("on", ["lead", "back", "inst", "guide"].every(k => near(S.vol[k], p[k])));
  }
}
$$("[data-preset-seg]").forEach(b => (b.onclick = () => { $(`[data-preset="${b.dataset.presetSeg}"]`).click(); syncPresetSeg(); }));

/* ------------------------------------------------------------ 歌詞 */
/* 歌詞格式：LRC，每句 [分:秒]；逐字時間用 Enhanced LRC 的 <分:秒> 標記（例如 [00:12.00]<00:12.00>是<00:12.40>我） */
const CJK = "぀-ヿ㐀-鿿豈-﫿가-힯";
const UNIT_RE = new RegExp(`[${CJK}]|[^\\s${CJK}]+`, "g");
const isPunct = c => /^[\p{P}\p{S}]+$/u.test(c);
function splitUnits(text) {
  const out = []; let m; UNIT_RE.lastIndex = 0;
  while ((m = UNIT_RE.exec(text))) {
    const after = text[m.index + m[0].length];
    out.push({ c: m[0], sp: after !== undefined && /\s/.test(after), t: null });
  }
  return out;
}
const unitsText = units => units.map(u => u.c + (u.sp ? " " : "")).join("").trim();
function parseLrc(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^\[(ti|ar|al|re|by|offset|length):/i.test(raw)) continue;
    const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const body = raw.replace(/\[[^\]]*\]/g, "");
    let chars = null;
    if (/<\d+:\d+(?:\.\d+)?>/.test(body)) {
      chars = []; let curT = null;
      for (const part of body.split(/(<\d+:\d+(?:\.\d+)?>)/)) {
        const tm = part.match(/^<(\d+):(\d+(?:\.\d+)?)>$/);
        if (tm) { curT = +tm[1] * 60 + +tm[2]; continue; }
        const us = splitUnits(part);
        us.forEach((u, i) => { u.t = i === 0 ? curT : null; });
        if (us.length && /\s$/.test(part)) us[us.length - 1].sp = true;
        chars.push(...us);
      }
      if (!chars.length) chars = null;
    }
    const plain = body.replace(/<\d+:\d+(?:\.\d+)?>/g, "").trim();
    if (!tags.length) { if (plain) out.push({ t: null, text: plain, chars: null }); continue; }
    for (const m of tags) out.push({ t: +m[1] * 60 + +m[2], text: chars ? unitsText(chars) : plain, chars: chars ? chars.map(u => ({ ...u })) : null });
  }
  return out;
}
const lrcTime = t => { t = Math.max(0, t); const m = Math.floor(t / 60); return `${String(m).padStart(2, "0")}:${(t - m * 60).toFixed(2).padStart(5, "0")}`; };
function lineToLrc(l) {
  const head = l.t != null ? `[${lrcTime(l.t)}]` : "";
  if (l.chars && !l.autoChars && l.chars.every(u => u.t != null || isPunct(u.c)))
    return head + l.chars.map(u => (isPunct(u.c) ? "" : `<${lrcTime(u.t)}>`) + u.c + (u.sp ? " " : "")).join("").trimEnd();
  return head + l.text;
}
const toLrc = lines => lines.map(lineToLrc).join("\n") + "\n";

/* 依旋律音符把一句的每個字放到音上（動態規劃：字的分界盡量落在音符之間的空隙） */
function distributeChars(line, limit) {
  const units = line.chars ? line.chars.map(u => ({ ...u })) : splitUnits(line.text);
  const idx = units.map((u, i) => (isPunct(u.c) ? -1 : i)).filter(i => i >= 0);
  const U = idx.length;
  if (!U) return units;
  // 只用這句開始之後才開始的音符：前一句拉長的尾音不算（以前會把下一句的字畫到上一句裡）
  const notes = S.notes.filter(n => n.s > line.t - 0.15 && n.s < limit);
  const N = notes.length;
  const assign = [];
  if (N >= U) {
    const gap = k => (k === 0 ? 1 : Math.min(0.4, Math.max(0, notes[k].s - notes[k - 1].e)));
    const INF = 1e9, dp = [], from = [];
    for (let i = 0; i <= U; i++) { dp.push(new Array(N + 1).fill(INF)); from.push(new Array(N + 1).fill(-1)); }
    dp[0][0] = 0;
    for (let i = 1; i <= U; i++)
      for (let j = i; j <= N - (U - i); j++)
        for (let k = i - 1; k < j; k++) {
          if (dp[i - 1][k] >= INF) continue;
          const c = dp[i - 1][k] + 0.3 * (j - k - 1) - 2 * gap(k);
          if (c < dp[i][j]) { dp[i][j] = c; from[i][j] = k; }
        }
    let j = N;
    for (let i = U; i >= 1; i--) { const k = from[i][j]; assign[i - 1] = notes[Math.max(0, k)].s; j = k; }
  } else {
    // 音符比字少：沿著有聲音的時間平均分配
    const segs = N ? notes.map(n => [Math.max(n.s, line.t - 0.15), n.e]) : [[line.t, Math.max(line.t + 0.5, Math.min(limit, line.end || line.t + 3))]];
    const total = segs.reduce((a, [s0, e0]) => a + (e0 - s0), 0);
    for (let i = 0; i < U; i++) {
      let pos = (i / U) * total;
      for (const [s0, e0] of segs) { if (pos <= e0 - s0) { assign[i] = s0 + pos; break; } pos -= e0 - s0; }
      if (assign[i] == null) assign[i] = segs[segs.length - 1][1];
    }
  }
  idx.forEach((ui, k) => (units[ui].t = Math.round(assign[k] * 100) / 100));
  let last = assign[0];
  units.forEach(u => { if (u.t == null) u.t = last; else last = u.t; });
  return units;
}
// 2.4.3：照旋律自動放字。句子時間後面 1.5 秒以上都沒有歌聲（手動打的時間太早，〈醉清風〉3:08 那句其實 3:13 才唱），
// 句子開頭就跟著移到第一個字，不然句子標記和字會離很遠
function autoChars(l, i) {
  l.chars = distributeChars({ ...l, chars: null }, lineLimit(i)); l.autoChars = true;
  const f = l.chars.find(u => !isPunct(u.c) && u.t != null);
  if (f && f.t - l.t > 1.5) l.t = f.t;
}
function fillCharTimes(l) {
  const u = l.chars;
  if (u[0].t == null) u[0].t = l.t;
  for (let i = 1; i < u.length; i++) {
    if (u[i].t != null) continue;
    let j = i; while (j < u.length && u[j].t == null) j++;
    const a = u[i - 1].t, b = j < u.length ? u[j].t : a + 0.25 * (j - i + 1);
    for (let k = i; k < j; k++) u[k].t = Math.round((a + ((b - a) * (k - i + 1)) / (j - i + 1)) * 100) / 100;
  }
}
function lineLimit(i) {
  const l = S.lines[i], next = S.lines[i + 1];
  return next ? next.t : (l.end || l.t + 6) + 0.5;
}
function setLines(text) {
  const timed = parseLrc(text).filter(l => l.t != null && l.text).sort((a, b) => a.t - b.t);
  for (let i = 0; i < timed.length; i++) {
    const next = i + 1 < timed.length ? timed[i + 1].t : timed[i].t + 6;
    let end = timed[i].t;
    for (const n of S.notes) if (n.s >= timed[i].t - 0.1 && n.s < next) end = Math.max(end, n.e);
    timed[i].end = end > timed[i].t + 0.3 ? end : Math.min(next, timed[i].t + 4);
  }
  for (const l of timed) if (l.chars) {
    fillCharTimes(l);
    const f = l.chars.find(u => !isPunct(u.c) && u.t != null);
    if (f && f.t - l.t > 1.5) l.t = f.t;   // 句子時間比第一個字早很多：跟著第一個字
  }
  S.lines = timed;
  // 沒有逐字時間的句子先自動分配（只用於顯示，不寫回歌詞，除非使用者調整或按「自動分配」）
  S.lines.forEach((l, i) => { if (!l.chars) autoChars(l, i); });
  S.dirty = true;
  syncFirstLine();
  requestFuri();
}
/* 把畫面上的歌詞（含逐字時間）寫回文字框；沒有時間的句子保留在最後 */
function commitLines(save, aligned) {
  const untimed = parseLrc($("#lrc").value).filter(l => l.t == null);
  S.lines.sort((a, b) => a.t - b.t);
  $("#lrc").value = toLrc(S.lines.concat(untimed));
  syncFirstLine(); S.dirty = true;
  if (save) saveLyricsSoon(aligned);
}
let saveTimer = null;
function saveLyricsSoon(aligned) {
  clearTimeout(saveTimer);
  const id = S.song.id, lrc = $("#lrc").value;   // 先記下是哪一首：0.7 秒內換歌時不會存到別首
  saveTimer = setTimeout(async () => {
    try {
      await api(`/api/songs/${id}/lyrics`, { method: "PUT", json: { lrc, aligned: !!aligned } });
      if (S.song && S.song.id === id) reloadLyrState().catch(() => {});
      toast("歌詞已儲存", 1500);
    }
    catch (e) { toast(e.message); }
  }, 700);
}
/* 2.4.2：歌詞文字框平常不顯示逐字時間標記（<01:23.45>），比較好讀、好找；改字或改句子時間時逐字時間自動保留。
   真正的歌詞存在隱藏的 #lrc，畫面上編輯的是 #lrc-view */
const LRC_TAG = /<\d+:\d+(?:\.\d+)?>/g;
const lrcClean = text => text.split(/\r?\n/).map(r => r.replace(LRC_TAG, "")).join("\n");
const tagT = (m, s) => +m * 60 + +s;
function lrcMerge(viewText, oldText) {
  // 文字框改過以後，把舊的逐字時間接回去：同一句（文字一樣）就沿用，句子時間改了就一起平移；文字改了的句子不保留
  const pool = [];
  for (const raw of oldText.split(/\r?\n/)) {
    const m = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (m && LRC_TAG.test(m[3])) { LRC_TAG.lastIndex = 0; pool.push({ t: tagT(m[1], m[2]), body: m[3], text: m[3].replace(LRC_TAG, "").trim(), used: false }); }
    LRC_TAG.lastIndex = 0;
  }
  return viewText.split(/\r?\n/).map(raw => {
    const m = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (!m || LRC_TAG.test(m[3])) { LRC_TAG.lastIndex = 0; return raw; }
    const t = tagT(m[1], m[2]), text = m[3].trim();
    let best = null;
    for (const p of pool) if (!p.used && p.text === text && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
    if (!best) return raw;
    best.used = true;
    const d = t - best.t;
    const body = best.body.replace(/<(\d+):(\d+(?:\.\d+)?)>/g, (_, a, b) => `<${lrcTime(tagT(a, b) + d)}>`);
    return `[${m[1]}:${m[2]}]${body}`;
  }).join("\n");
}
let lrcFromView = false;
function renderLrcView() {
  const v = $("#lrc").value;
  const show = $("#lrc-raw").checked ? v : lrcClean(v);
  if ($("#lrc-view").value !== show) $("#lrc-view").value = show;
  findLrc(0, true);
}
{
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  Object.defineProperty($("#lrc"), "value", {
    get() { return desc.get.call(this); },
    set(v) { desc.set.call(this, v); if (!lrcFromView) renderLrcView(); },
  });
}
$("#lrc-view").oninput = e => {
  const v = e.target.value;
  const lrc = $("#lrc-raw").checked ? v : lrcMerge(v, $("#lrc").value);
  lrcFromView = true;
  try { $("#lrc").value = lrc; } finally { lrcFromView = false; }
  setLines(lrc);
  findLrc(0, true);
};
$("#lrc-raw").checked = store.get("lrcRaw", false);
$("#lrc-raw").onchange = () => { store.set("lrcRaw", $("#lrc-raw").checked); renderLrcView(); };
/* 搜尋歌詞：Enter 下一個、Shift+Enter 上一個，找到的地方選起來並捲到看得到的位置 */
let findAt = -1;
function findLrc(dir, quiet) {
  const q = $("#lrc-find").value.trim(), box = $("#lrc-view"), text = box.value;
  if (!q) { $("#lrc-find-n").textContent = ""; findAt = -1; return; }
  const hits = [];
  const low = text.toLowerCase(), ql = q.toLowerCase();
  for (let i = low.indexOf(ql); i >= 0; i = low.indexOf(ql, i + 1)) hits.push(i);
  if (!hits.length) { $("#lrc-find-n").textContent = "找不到"; findAt = -1; return; }
  if (quiet) { $("#lrc-find-n").textContent = `共 ${hits.length} 處`; return; }
  let k = hits.findIndex(h => h > findAt);
  if (dir < 0) { k = -1; for (let i = hits.length - 1; i >= 0; i--) if (hits[i] < findAt) { k = i; break; } if (k < 0) k = hits.length - 1; }
  else if (k < 0) k = 0;
  findAt = hits[k];
  $("#lrc-find-n").textContent = `${k + 1} / ${hits.length}`;
  box.focus(); box.setSelectionRange(findAt, findAt + q.length);
  const line = text.slice(0, findAt).split("\n").length - 1;
  const lh = parseFloat(getComputedStyle(box).lineHeight) || 20;
  box.scrollTop = Math.max(0, line * lh - box.clientHeight / 3);
  $("#lrc-find").focus();
}
$("#lrc-find").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); findLrc(e.shiftKey ? -1 : 1); } e.stopPropagation(); });
$("#lrc-find").addEventListener("input", () => { findAt = -1; findLrc(1); });
$("#lrc-find-next").onclick = () => findLrc(1);
$("#lrc-find-prev").onclick = () => findLrc(-1);
$("#lrc-save").onclick = async () => {
  try { await api(`/api/songs/${S.song.id}/lyrics`, { method: "PUT", json: { lrc: $("#lrc").value } }); reloadLyrState().catch(() => {}); toast("歌詞已儲存"); }
  catch (e) { toast(e.message); }
};
/* 1.4.7：辨識結果和線上歌詞各自保存，可以切換；辨識不可靠時留白並建議找線上歌詞 */
const SRC_NAMES = { whisper: "自動辨識結果", online: "線上歌詞", import: "匯入的歌詞檔", manual: "手動編輯的歌詞", claude: "Claude 對齊的歌詞", aligned: "本機對齊的歌詞" };
function applyLyrState(lyr) {
  S.lyr = lyr;
  S.lyrLangUser = lyr.song_language || null; S.lyrLang = lyr.song_language || lyr.language || null;
  S.kanaFix = lyr.kana_fix || {};
  S.kanaAt = lyr.kana_at || {};
  const empty = !(lyr.lrc || "").trim();
  let name = SRC_NAMES[lyr.source] || (empty ? "（沒有歌詞）" : "歌詞");
  if (lyr.source === "online" && lyr.online_info) name += `（${[lyr.online_info.track, lyr.online_info.artist].filter(Boolean).join(" - ")}）`;
  $("#lyr-src-name").textContent = name;
  $("#use-auto").hidden = !lyr.auto || lyr.source === "whisper";
  $("#use-auto").textContent = lyr.unreliable ? "改用辨識結果（不準確）" : "改用辨識結果";
  $("#use-online").hidden = !lyr.online || lyr.source === "online";
  $("#lyr-warn").hidden = !(lyr.unreliable && empty);
  $("#lyr-warn-why").textContent = (lyr.reasons || []).length ? `原因：${lyr.reasons.join("、")}。建議用線上歌詞或匯入歌詞檔。` : "";
  syncAlignDone(lyr, empty);
  const rec = lyr.recognized !== false;   // 1.6.5：匯入時沒有自動辨識的歌
  $("#lyr-warn-title").textContent = rec ? "自動辨識的歌詞不夠準確，已先留白" : "還沒有歌詞（線上沒有找到相符的版本，或還在背景搜尋）";
  $("#lyr-warn-show").hidden = !rec || !lyr.auto;
  requestFuri();
  $("#cand-hint").textContent = lyr.unreliable || !lyr.auto
    ? (rec ? "辨識結果不可靠，依歌名和歌曲長度排序；選有「時間軸」的版本最省事。" : "依歌名和歌曲長度排序；選有「時間軸」的版本最省事。")
    : "相似度是和自動辨識結果比對的程度，越高越可能是同一首歌、同一個版本。";
}
/* 2.4.5：這首已經自動對齊過就在「貼上正確歌詞」那塊提醒，不用再對一次 */
function syncAlignDone(lyr, empty) {
  const el = $("#align-done");
  const done = !empty && (lyr.source === "claude" || lyr.source === "aligned" || (lyr.source === "manual" && lyr.align_method));
  el.hidden = !done;
  if (!done) return;
  const how = lyr.source === "claude" || String(lyr.align_method || "").startsWith("claude") ? "Claude 對齊" : "本機對齊";
  const d = lyr.aligned_at ? new Date(lyr.aligned_at * 1000) : null;
  const when = d ? `（${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}）` : "";
  const edited = lyr.source !== "manual" ? "" : d ? "，之後手動調整過" : "";   // 舊的對齊紀錄分不出有沒有手動改過
  $("#align-done-text").textContent = `這首已經用「${how}」對齊過${when}${edited}`;
  $("#align-done-hint").textContent = lyr.source === "manual" ? "再對齊一次會蓋掉手動調整的時間" : "不用再對齊，除非要換歌詞";
}
async function reloadLyrState() {
  const lyr = await api(`/api/songs/${S.song.id}/lyrics`);
  S.autoLrc = lyr.auto; applyLyrState(lyr);
  return lyr;
}
async function useLyrics(which) {
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/use`, { json: { which } });
    $("#lrc").value = r.lrc; setLines(r.lrc);
    await reloadLyrState();
    toast(which === "online" ? "已改用線上歌詞" : "已改用辨識結果", 2000);
  } catch (e) { toast(e.message); }
}
$("#use-auto").onclick = () => useLyrics("auto");
$("#use-online").onclick = () => useLyrics("online");
$("#lyr-warn-show").onclick = () => useLyrics("auto");
$("#lyr-warn-import").onclick = () => $("#lrc-import").click();
$("#lyr-warn-search").onclick = () => {
  $("#ls-box").open = true;
  $("#ls-box").scrollIntoView({ behavior: "smooth", block: "center" });
  searchLyrics("");
};
async function setVocalMode(id, group) {
  await api(`/api/songs/${id}/process`, { json: { steps: ["pitch", "lyrics"], vocal_mode: group ? "all" : "lead" } });
  toast(group ? "已設為合唱模式，正在用主唱＋合音重新分析旋律、重新辨識歌詞（不用重新分軌，很快）。目前用的線上或匯入歌詞不會被覆蓋"
              : "已改回只用主唱，正在重新分析旋律、重新辨識歌詞", 6000);
  loadSongs();
}
async function reprocessMax(id) {
  const st = await api("/api/status").catch(() => ({}));
  await api(`/api/songs/${id}/process`, { json: { steps: ["separate", "pitch", "lyrics"], max_quality: true } });
  toast(st.modules && !st.modules.cuda
    ? "已加入處理佇列。沒有顯示卡加速，最高品質分離一首可能要十幾分鐘"
    : "已加入處理佇列：最高品質分離人聲 → 重新分析旋律 → 重新辨識歌詞。目前用的線上或匯入歌詞不會被覆蓋", 6000);
}
/* 匯入歌詞檔（LRC／SRT／TXT），自動判斷 UTF-8、Big5、GBK 編碼 */
$("#lrc-import").onclick = () => { if (!S.song) return; $("#lrc-file").value = ""; $("#lrc-file").click(); };
$("#lrc-file").onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  if (f.size > 2e6) return toast("檔案太大，不像是歌詞檔");
  const buf = await f.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.includes("\ufffd")) {
    // 不是 UTF-8：試繁體（Big5）和簡體（GBK），取亂碼最少的
    const tries = ["big5", "gbk"].map(enc => { try { return new TextDecoder(enc).decode(buf); } catch { return ""; } });
    const bad = t => (t ? (t.match(/\ufffd/g) || []).length + (t.match(/[\u4e00-\u9fff]/g) ? 0 : 50) : 1e9);
    text = [text, ...tries].sort((a, b) => bad(a) - bad(b))[0];
  }
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/import`, { json: { text, name: f.name } });
    $("#lrc").value = r.lrc; setLines(r.lrc); S.dirty = true;
    $("#cand-box").hidden = true; reloadLyrState().catch(() => {});
    toast(`已匯入「${f.name}」：${r.how}`, 5000);
  } catch (err) { toast(err.message); }
};

/* 旋律與歌詞區的高度比例（拖曳分隔條，記在這台電腦） */
(() => {
  const wrap = $(".roll-wrap"), bar = $("#split");
  const apply = h => { if (h) wrap.style.height = clamp(h, 160, window.innerHeight * 0.8) + "px"; else wrap.style.height = ""; S.dirty = true; };
  apply(store.get("rollH", 0));
  let drag = null;
  bar.addEventListener("pointerdown", e => { drag = { y: e.clientY, h: wrap.getBoundingClientRect().height }; bar.setPointerCapture(e.pointerId); bar.classList.add("drag"); });
  bar.addEventListener("pointermove", e => { if (drag) apply(drag.h + e.clientY - drag.y); });
  const end = () => { if (!drag) return; drag = null; bar.classList.remove("drag"); store.set("rollH", Math.round(wrap.getBoundingClientRect().height)); };
  bar.addEventListener("pointerup", end); bar.addEventListener("pointercancel", end);
  bar.addEventListener("dblclick", () => { apply(0); store.set("rollH", 0); });
  bar.addEventListener("keydown", e => {
    const d = e.key === "ArrowUp" ? -20 : e.key === "ArrowDown" ? 20 : 0;
    if (!d) return;
    e.preventDefault(); apply(wrap.getBoundingClientRect().height + d); store.set("rollH", Math.round(wrap.getBoundingClientRect().height));
  });
})();

/* 旋律顯示方式、歌詞字級（記在這台電腦） */
S.melMode = store.get("melMode", "both");
S.lyrSize = store.get("lyrSize", 18);
S.lyrScale = store.get("lyrScale", 1);
$("#mel-mode").value = S.melMode;
$("#mel-mode").onchange = e => { S.melMode = e.target.value; store.set("melMode", S.melMode); S.dirty = true; };
/* 1.4.3：旋律顯示開關。關掉時只顯示歌詞，並增加到五行 */
S.showMel = store.get("showMel", true);
function setShowMel(on) {
  S.showMel = on; store.set("showMel", on);
  $(".stage").classList.toggle("nomel", !on);
  $("#mel-toggle").classList.toggle("on", on);
  $("#mel-toggle").textContent = on ? "顯示" : "隱藏";
  $("#mel-mode").disabled = !on;
  if (on) window.dispatchEvent(new Event("resize"));   // 畫布重新量尺寸
  S.dirty = true;
}
$("#mel-toggle").onclick = () => setShowMel(!S.showMel);
setShowMel(S.showMel);
$("#lyr-size").value = S.lyrSize;
$("#lyr-size").oninput = e => { S.lyrSize = +e.target.value; store.set("lyrSize", S.lyrSize); if (!S.showLyr) { S.showLyr = true; store.set("showLyr", true); syncLyrButtons(); } S.dirty = true; };
function applyLyrScale() { $("#lyr").style.setProperty("--ls", S.lyrScale); store.set("lyrScale", S.lyrScale); fitLyrNow(); }
$("#lyr-smaller").onclick = () => { S.lyrScale = Math.max(0.7, +(S.lyrScale - 0.1).toFixed(1)); applyLyrScale(); };
$("#lyr-bigger").onclick = () => { S.lyrScale = Math.min(2, +(S.lyrScale + 0.1).toFixed(1)); applyLyrScale(); };
applyLyrScale();

/* 歌詞顯示／調整開關（記在這台電腦） */
S.showLyr = store.get("showLyr", true);
S.editLyr = false;
S.dragLyr = store.get("dragLyr", false);
S.numLyr = store.get("numLyr", true);   // 2.3.3：九宮格 1／2／3 對準歌詞
$("#cfg-numlyr").checked = S.numLyr;
$("#cfg-numlyr").onchange = e => { S.numLyr = e.target.checked; store.set("numLyr", S.numLyr); };   // 2.3.2：播放中也能拖曳上方的句子標記
function syncLyrButtons() {
  if (!S.editLyr && S._lyrBefore != null) { S.showLyr = S._lyrBefore; S._lyrBefore = null; S.dirty = true; }   // 逐字調整結束：回到原本的顯示方式
  $("#lyr-drag").classList.toggle("on", S.dragLyr);
  $("#lyr-show").classList.toggle("on", S.showLyr);
  $("#lyr-edit").classList.toggle("on", S.editLyr);
  // 2.4.2：提示只出現幾秒就收起來（點一下也會收），不要一直擋住旋律
  if (S.editLyr !== window._editHintOn) {   // 剛打開逐字調整時才出現
    window._editHintOn = S.editLyr;
    clearTimeout(window._editHintT);
    $("#edit-hint").hidden = !S.editLyr;
    if (S.editLyr) window._editHintT = setTimeout(() => ($("#edit-hint").hidden = true), 6000);
  }
  $("#roll").classList.toggle("editing", S.editLyr);
  S.dirty = true;
}
S.charColor = store.get("charColor", true);
const syncColorBtn = () => { $("#lyr-color").classList.toggle("on", S.charColor); $("#lyr").classList.toggle("nocolor", !S.charColor); S.dirty = true; };
/* 日文歌詞讀音：漢字上方標平假名，或每個詞上方標羅馬拼音。讀音由本機的 SudachiPy 字典判斷，
   判斷錯的可以點一下修改（每首歌各自記住，存在歌曲資料夾的 meta.json） */
const FURI = { map: new Map(), timer: 0, busy: false, warned: false };
S.kanaMode = store.get("kanaMode", store.get("furigana", true) ? "hira" : "off");   // hira／romaji／off
S.furiOn = false;
S.kanaFix = {};
S.kanaAt = {};   // 2.3.3：只改某一處的讀音（key＝那句歌詞＋第幾次出現＋第幾個字），優先於整首套用的 kanaFix
const escH = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const JA_RE = /[぀-ヿ㐀-鿿々]/, KANJI_RE = /[㐀-鿿々〆ヶ]/;
const toHira = s => s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
function jaSong() {
  if (S.lyrLangUser && S.lyrLangUser !== "ja") return false;
  let k = 0, n = 0;
  for (const l of S.lines || []) for (const c of l.text) { if (/[぀-ヿ]/.test(c)) { k++; n++; } else if (/[㐀-鿿]/.test(c)) n++; }
  // 2.5.0：以畫面上的歌詞為準。以前只看歌曲記錄的語言，中文歌先抓到日文歌詞、換回中文後還是一直標拼音
  return n >= 10 ? k / n >= (S.lyrLang === "ja" ? 0.05 : 0.15) : S.lyrLang === "ja";
}

/* 平假名 → 羅馬拼音（平文式／Hepburn） */
const ROMA = Object.fromEntries(("あa いi うu えe おo かka きki くku けke こko さsa しshi すsu せse そso たta ちchi つtsu てte とto "
  + "なna にni ぬnu ねne のno はha ひhi ふfu へhe ほho まma みmi むmu めme もmo やya ゆyu よyo らra りri るru れre ろro "
  + "わwa ゐi ゑe をo んn がga ぎgi ぐgu げge ごgo ざza じji ずzu ぜze ぞzo だda ぢji づzu でde どdo ばba びbi ぶbu べbe ぼbo "
  + "ぱpa ぴpi ぷpu ぺpe ぽpo ぁa ぃi ぅu ぇe ぉo ゔvu ゃya ゅyu ょyo ゎwa").split(" ").map(x => [x[0], x.slice(1)]));
function romaji(h, particle) {
  h = toHira(h);
  if (particle && ({ "は": "wa", "へ": "e", "を": "o" })[h]) return ({ "は": "wa", "へ": "e", "を": "o" })[h];
  const out = [];
  for (let i = 0; i < h.length; i++) {
    const c = h[i], nx = h[i + 1];
    if (c === "っ") { out.push("\u0000"); continue; }   // 下一個音的子音重複
    if (c === "ー") { const m = (out.join("").match(/[aeiou](?=[^aeiou]*$)/) || [""])[0]; out.push(m); continue; }
    let r = ROMA[c];
    if (r == null) { out.push(c); continue; }
    if (nx && "ゃゅょ".includes(nx) && r.endsWith("i") && r.length > 1) {   // きゃ kya、しゃ sha、ちゃ cha、じゃ ja
      const v = ROMA[nx][1];
      r = /^(sh|ch|j)/.test(r) ? r.slice(0, -1) + v : r.slice(0, -1) + "y" + v; i++;
    } else if (nx && "ぁぃぅぇぉ".includes(nx) && "うふてでゔしちじつ".includes(c)) {   // ふぁ fa、てぃ ti、しぇ she
      const base = { "う": "w", "ふ": "f", "て": "t", "で": "d", "ゔ": "v", "し": "sh", "ち": "ch", "じ": "j", "つ": "ts" }[c];
      r = base + ROMA[nx]; i++;
    } else if (c === "ん" && nx && /^[aeiouy]/.test(ROMA[nx] || "")) r = "n'";
    out.push(r);
  }
  let s = "";
  for (let i = 0; i < out.length; i++) {
    if (out[i] === "\u0000") { const n = out[i + 1] || ""; s += n.startsWith("ch") ? "t" : (n[0] && !/[aeiou]/.test(n[0]) ? n[0] : ""); }
    else s += out[i];
  }
  return s;
}

/* 羅馬拼音 → 平假名（2.3.5：羅馬拼音模式直接打 kaze 修改讀音）。也接受 si/ti/tu/hu/zi 這類寫法、ō 長音 */
const KANA_OF = (() => {
  const m = {};
  for (const [k, v] of Object.entries(ROMA)) if (!"ぁぃぅぇぉゃゅょゎゐゑをゔ".includes(k) && !m[v]) m[v] = k;
  Object.assign(m, { si: "し", ti: "ち", tu: "つ", hu: "ふ", zi: "じ", di: "ぢ", du: "づ", wo: "を", vu: "ゔ", la: "ぁ", li: "ぃ", lu: "ぅ", le: "ぇ", lo: "ぉ",
    xa: "ぁ", xi: "ぃ", xu: "ぅ", xe: "ぇ", xo: "ぉ", xtu: "っ", ltu: "っ", xya: "ゃ", xyu: "ゅ", xyo: "ょ",
    fa: "ふぁ", fi: "ふぃ", fe: "ふぇ", fo: "ふぉ", ti_: "てぃ", di_: "でぃ", she: "しぇ", che: "ちぇ", je: "じぇ", wi: "うぃ", we: "うぇ" });
  for (const b of "きしちにひみりぎじびぴぢ") {
    const r = ROMA[b], stem = /^(sh|ch|j)/.test(r) ? r.slice(0, -1) : r.slice(0, -1) + "y";
    for (const [s, v] of [["a", "ゃ"], ["u", "ゅ"], ["o", "ょ"]]) if (!m[stem + s]) m[stem + s] = b + v;
  }
  Object.assign(m, { sya: "しゃ", syu: "しゅ", syo: "しょ", tya: "ちゃ", tyu: "ちゅ", tyo: "ちょ", cya: "ちゃ", cyu: "ちゅ", cyo: "ちょ",
    zya: "じゃ", zyu: "じゅ", zyo: "じょ", jya: "じゃ", jyu: "じゅ", jyo: "じょ" });
  return m;
})();
function roma2hira(s) {
  s = s.toLowerCase().replace(/ā/g, "aa").replace(/ī/g, "ii").replace(/ū/g, "uu").replace(/ē/g, "ee").replace(/ō/g, "ou").replace(/[\s'’-]/g, (c) => c === "'" || c === "’" ? "'" : "");
  let out = "", i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") { i++; continue; }
    if (c === "n" && (s[i + 1] === "n" || s[i + 1] === "'")) { out += "ん"; i += 2; continue; }
    if (c === "n" && (i + 1 >= s.length || !/[aiueoy]/.test(s[i + 1]))) { out += "ん"; i++; continue; }
    if (/[bcdfghjkmpqrstvwxyz]/.test(c) && s[i + 1] === c) { out += "っ"; i++; continue; }   // kk → っk
    if (c === "t" && s[i + 1] === "c" && s[i + 2] === "h") { out += "っ"; i++; continue; }   // tch → っch
    let hit = "";
    for (let L = 3; L >= 1; L--) { const seg = s.slice(i, i + L); if (KANA_OF[seg]) { hit = seg; break; } }
    if (!hit) { out += c; i++; continue; }   // 不認得的字母原樣留下（會提示讀音對不上）
    out += KANA_OF[hit]; i += hit.length;
  }
  return out;
}

/* 這句是整首歌裡第幾次出現同樣的歌詞（副歌重複時，每一次可以各自改讀音） */
function lineRep(li) {
  if (li == null || li < 0 || !S.lines[li]) return 0;
  const tx = S.lines[li].text;
  let n = 0;
  for (let k = 0; k < li; k++) if (S.lines[k].text === tx) n++;
  return n;
}
const kanaKey = (text, rep, k) => `${text}\u241f${rep}\u241f${k}`;
/* 套用這首歌修改過的讀音：先看「只改這一處」，再看「整首歌同字都套用」，最後才是字典判斷 */
function fixedParts(tok, text, rep, ctr) {
  return tok.p.map(([b, r]) => {
    const k = ctr.n++;
    if (!KANJI_RE.test(b)) return [b, r, null];
    const key = text != null ? kanaKey(text, rep, k) : null;
    if (key && S.kanaAt[key] != null) return [b, S.kanaAt[key], key];
    return [b, S.kanaFix[b] != null ? S.kanaFix[b] : r, key];
  });
}
/* 一句歌詞要顯示的 [字, 標註, 位置 key] 清單（直播歌詞也用這份）。li：第幾句（知道是哪一句才能套用「只改這一處」） */
function kanaSegs(text, li) {
  const toks = S.furiOn && text ? FURI.map.get(text) : null;
  if (!toks) return null;
  const rep = lineRep(li), ctr = { n: 0 }, txt = li == null ? null : text;
  if (S.kanaMode === "romaji") {
    return toks.map(t => {
      const parts = fixedParts(t, txt, rep, ctr), surf = parts.map(p => p[0]).join("");
      if (!JA_RE.test(surf)) return [surf, ""];
      const ro = romaji(parts.map(([b, r]) => r || b).join(""), t.pt);
      // 2.3.5：含漢字的詞帶上每個部分（字、讀音、位置 key），羅馬拼音模式也能點一下修改
      const info = KANJI_RE.test(surf) ? parts : null;
      return [surf, KANJI_RE.test(ro) ? "" : ro, info];   // 字典查不到讀音的字：不標（可以點一下輸入）
    });
  }
  return toks.flatMap(t => fixedParts(t, txt, rep, ctr)).map(([b, r]) => [b, r]);
}
function romaSegsKeyed(text, li) { return kanaSegs(text, li); }
function kanaSegsKeyed(text, li) {   // 平假名模式：多帶每個字的位置 key，給點一下修改用
  const toks = S.furiOn && text ? FURI.map.get(text) : null;
  if (!toks) return null;
  const rep = lineRep(li), ctr = { n: 0 };
  return toks.flatMap(t => fixedParts(t, li == null ? null : text, rep, ctr));
}
function furiHTML(text, li) {
  const edit = S.kanaMode === "hira";
  if (S.kanaMode === "romaji") {   // 2.3.5：羅馬拼音模式也能點一下修改（整個詞的讀音）
    const segs = kanaSegs(text, li);
    if (!segs) return null;
    return segs.map(([b, t, info]) => (t || info)
      ? `<ruby${info ? ` data-b="${escH(b)}" data-parts="${escH(JSON.stringify(info))}" title="${t ? "點一下修改讀音" : "查不到讀音，點一下輸入"}"` : ""}>${escH(b)}<rt>${escH(t)}</rt></ruby>`
      : escH(b)).join("");
  }
  const segs = edit ? kanaSegsKeyed(text, li) : kanaSegs(text, li);
  if (!segs) return null;
  return segs.map(([b, t, key]) => (t || (edit && KANJI_RE.test(b)))
    ? `<ruby${edit && KANJI_RE.test(b) ? ` data-b="${escH(b)}"${key ? ` data-k="${escH(key)}"` : ""} title="${t ? "點一下修改讀音" : "查不到讀音，點一下輸入"}"` : ""}>${escH(b)}<rt>${escH(t)}</rt></ruby>`
    : escH(b)).join("");
}
const kanaSig = () => S.kanaMode + JSON.stringify(S.kanaFix) + JSON.stringify(S.kanaAt);
function setLyrNode(node, text, li) {
  const h = furiHTML(text, li), key = (h ? kanaSig() + "|" + li : "T") + text;
  if (node._t === key) return;
  node._t = key;
  if (h) node.innerHTML = h; else node.textContent = text;
}
/* 1.6.5：正在唱的那句太長、超出歌詞區寬度時自動縮小字體（視窗變窄、放大字體時也會重算） */
function fitLyrNow() {
  const el = $("#lyr-now"), box = $("#lyr");
  el.style.fontSize = "";
  const cs = getComputedStyle(box);
  const avail = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 4;
  const w = el.scrollWidth;
  if (avail > 40 && w > avail) el.style.fontSize = (parseFloat(getComputedStyle(el).fontSize) * avail / w).toFixed(2) + "px";
}
if (window.ResizeObserver) new ResizeObserver(() => fitLyrNow()).observe($("#lyr"));
function resetLyrNodes() { for (const id of ["#lyr-now", "#lyr-prev", "#lyr-next", "#lyr-next2", "#lyr-next3"]) $(id)._t = null; S.dirty = true; }
function syncFuriBtn() {
  const ja = !!S.song && jaSong();
  S.furiOn = S.kanaMode !== "off" && ja;
  $("#kana-row").hidden = !ja;
  $("#lyr-kana").value = S.kanaMode;
  $("#lyr").classList.toggle("furi", S.furiOn);
  $("#lyr").classList.toggle("romaji", S.furiOn && S.kanaMode === "romaji");
  resetLyrNodes();
}
function requestFuri() {
  syncFuriBtn();
  if (!S.furiOn) return;
  clearTimeout(FURI.timer);
  FURI.timer = setTimeout(async () => {
    if (FURI.busy) return;
    const need = [...new Set(S.lines.map(l => l.text))].filter(t => t && !FURI.map.has(t) && JA_RE.test(t));
    if (!need.length) return;
    FURI.busy = true;
    let retry = false;
    try {
      const r = await api("/api/furigana", { json: { lines: need } });
      if (r.ruby) { for (const [t, v] of Object.entries(r.ruby)) FURI.map.set(t, v); resetLyrNodes(); }
      else if ((r.state || {}).state === "error") { if (!FURI.warned) toast("日文讀音字典安裝失敗：" + r.state.error, 6000); FURI.warned = true; }
      else { if (!FURI.warned) toast("第一次使用讀音標註：正在下載日文讀音字典（約 45 MB），好了會自動顯示", 5000); FURI.warned = true; retry = true; }
    } catch { }
    FURI.busy = false;
    if (retry) setTimeout(requestFuri, 4000);
  }, 250);
}
$("#lyr-kana").onchange = e => {
  S.kanaMode = e.target.value; store.set("kanaMode", S.kanaMode); requestFuri();
  toast({ hira: "漢字上方標平假名；讀音不對可以點一下修改", romaji: "每個詞上方標羅馬拼音", off: "不標讀音" }[S.kanaMode], 2200);
};

/* 點讀音修改（2.3.3）：預設只改點的這一個字，同一首歌其他相同的漢字不受影響；
   勾「整首歌的同字都套用」才會全部一起改。清空＝恢復（這一處回到整首設定或字典判斷） */
$("#lyr").addEventListener("click", e => {
  const rb = e.target.closest("ruby[data-b]");
  if (!rb || !S.song || (S.kanaMode !== "hira" && !rb.dataset.parts)) return;
  e.stopPropagation();
  if (rb.dataset.parts) return romaEdit(rb);
  const base = rb.dataset.b, at = rb.dataset.k || "", cur = rb.querySelector("rt")?.textContent || "";
  document.querySelector(".kana-pop")?.remove();
  const pop = document.createElement("div");
  pop.className = "kana-pop";
  pop.innerHTML = `<input class="kana-edit" placeholder="輸入讀音（平假名）"><label><input type="checkbox"> 整首歌的「${escH(base)}」都套用</label>`;
  const box = pop.querySelector("input.kana-edit"), all = pop.querySelector("input[type=checkbox]");
  box.value = cur; box.setAttribute("aria-label", `「${base}」的讀音`);
  if (!at) { all.checked = true; all.disabled = true; }   // 不知道是哪一句（例如舊畫面）：只能整首套用
  const rc = rb.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(innerWidth - 228, rc.left + rc.width / 2 - 110)) + "px";
  pop.style.top = Math.max(8, rc.top - 64) + "px";
  document.body.appendChild(pop); box.focus(); box.select();
  let done = false;
  const finish = async save => {
    if (done) return; done = true; pop.remove();
    const v = toHira(box.value.trim());
    const whole = all.checked;
    if (!save || (v === cur && !whole)) return;
    try {
      const clear = [];
      if (whole) S.lines.forEach((l, li) => (kanaSegsKeyed(l.text, li) || []).forEach(([b, , k]) => { if (b === base && k && S.kanaAt[k] != null) clear.push(k); }));
      const r = await api(`/api/songs/${S.song.id}/kana`, { json: whole ? { base, reading: v, clear_keys: clear } : { at, base, reading: v } });
      S.kanaFix = r.kana_fix || {}; S.kanaAt = r.kana_at || {}; resetLyrNodes();
      toast(whole ? (v ? `「${base}」改唸「${v}」，整首歌都會套用` : `「${base}」恢復自動判斷的讀音`)
        : (v ? `這個「${base}」改唸「${v}」（只改這一處）` : `這個「${base}」恢復原本的讀音`), 2500);
    } catch (err) { toast(err.message); }
  };
  box.onkeydown = ev => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); else if (ev.key === "Escape") finish(false); };
  pop.addEventListener("focusout", () => setTimeout(() => { if (!pop.contains(document.activeElement)) finish(true); }, 0));
  all.onkeydown = ev => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); else if (ev.key === "Escape") finish(false); };
}, true);
/* 羅馬拼音模式修改一個詞的讀音：打羅馬拼音（或平假名），依送假名拆回每個漢字，存成「只改這一處」或整首套用 */
function romaEdit(rb) {
  const parts = JSON.parse(rb.dataset.parts), word = rb.dataset.b, cur = rb.querySelector("rt")?.textContent || "";
  const kanjiParts = parts.filter(p => KANJI_RE.test(p[0]));
  const at = kanjiParts.every(p => p[2]);
  document.querySelector(".kana-pop")?.remove();
  const pop = document.createElement("div");
  pop.className = "kana-pop";
  pop.innerHTML = `<input class="kana-edit" placeholder="羅馬拼音或平假名，例如 kaze"><label><input type="checkbox"> 整首歌的「${escH(kanjiParts.map(p => p[0]).join("、"))}」都套用</label>`;
  const box = pop.querySelector("input.kana-edit"), all = pop.querySelector("input[type=checkbox]");
  box.value = cur; box.setAttribute("aria-label", `「${word}」的讀音`);
  if (!at) { all.checked = true; all.disabled = true; }
  const rc = rb.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(innerWidth - 228, rc.left + rc.width / 2 - 110)) + "px";
  pop.style.top = Math.max(8, rc.top - 64) + "px";
  document.body.appendChild(pop); box.focus(); box.select();
  let done = false;
  const finish = async save => {
    if (done) return; done = true; pop.remove();
    const raw = box.value.trim(), whole = all.checked;
    if (!save || (raw === cur && !whole)) return;
    const hira = toHira(/[a-zāīūēō]/i.test(raw) ? roma2hira(raw) : raw);
    // 依送假名把整個詞的讀音拆回每個漢字：漢字部分 (.+?)，假名部分照原樣
    let groups = null;
    if (hira) {
      const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("^" + parts.map(p => KANJI_RE.test(p[0]) ? "(.+?)" : esc(toHira(p[0]))).join("") + "$");
      const m = hira.match(re);
      if (!m) return toast(`「${raw}」和「${word}」的送假名對不上，請確認拼法（例如 kie＝消え）`, 4000);
      groups = m.slice(1);
    }
    try {
      let r = null;
      for (let gi = 0; gi < kanjiParts.length; gi++) {
        const [b, , key] = kanjiParts[gi], v = groups ? groups[gi] : "";
        const clear = [];
        if (whole) S.lines.forEach((l, li) => (kanaSegsKeyed(l.text, li) || []).forEach(([bb, , k]) => { if (bb === b && k && S.kanaAt[k] != null) clear.push(k); }));
        r = await api(`/api/songs/${S.song.id}/kana`, { json: whole ? { base: b, reading: v, clear_keys: clear } : { at: key, base: b, reading: v } });
      }
      S.kanaFix = r.kana_fix || {}; S.kanaAt = r.kana_at || {}; resetLyrNodes();
      toast(hira ? `「${word}」改唸「${romaji(hira)}」${whole ? "，整首歌都會套用" : "（只改這一處）"}` : `「${word}」恢復原本的讀音`, 2500);
    } catch (err) { toast(err.message); }
  };
  box.onkeydown = ev => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); else if (ev.key === "Escape") finish(false); };
  pop.addEventListener("focusout", () => setTimeout(() => { if (!pop.contains(document.activeElement)) finish(true); }, 0));
  all.onkeydown = ev => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); else if (ev.key === "Escape") finish(false); };
}
$("#lyr-color").onclick = () => { S.charColor = !S.charColor; store.set("charColor", S.charColor); syncColorBtn(); toast(S.charColor ? "已開啟逐字上色" : "已關閉逐字上色：只標出正在唱的那一句", 2000); };
syncColorBtn();
$("#lyr-show").onclick = () => { S._lyrBefore = null; S.showLyr = !S.showLyr; if (S.showLyr && !S.showMel) setShowMel(true); if (!S.showLyr) S.editLyr = false; store.set("showLyr", S.showLyr); syncLyrButtons(); };
$("#lyr-drag").onclick = () => {
  S.dragLyr = !S.dragLyr; store.set("dragLyr", S.dragLyr);
  if (S.dragLyr && !S.showMel) setShowMel(true);
  syncLyrButtons();
  toast(S.dragLyr ? "拖曳歌詞：練唱中或暫停時，拖曳卷軸上方的句子標記就能調整那一句開始的時間" : "已關閉拖曳歌詞", 3500);
};
// 逐字調整時暫時把字顯示在旋律上（要看得到才能拖），關掉後回到使用者原本的顯示方式，不改設定
$("#lyr-edit").onclick = () => {
  S.editLyr = !S.editLyr;
  if (S.editLyr) { S._lyrBefore = S.showLyr; if (!S.showMel) setShowMel(true); S.showLyr = true; if (S.playing) pause(); }
  else if (S._lyrBefore != null) { S.showLyr = S._lyrBefore; S._lyrBefore = null; }
  syncLyrButtons(); S.dirty = true;
};
syncLyrButtons();

/* 歌詞順序一律視為正確，調整時間絕不改變順序。
   對準／調整的那一句以「現在的時間」為準；前面的句子如果因此排到它後面（例如前面錯太多、時間太晚），
   就往前推到它之前，後面的句子排到它前面時往後推，每句至少間隔 0.1 秒 */
function moveLineTo(x, nt) {
  nt = Math.max(0, Math.round(nt * 100) / 100);
  const d = nt - x.t;
  if (!d) return;
  x.t = nt;
  if (x.chars) x.chars.forEach(u => (u.t = Math.max(0, Math.round((u.t + d) * 100) / 100)));
}
/* 第 i 句移動了 d 秒之後，維持歌詞順序。
   2.3.4：被擠到的相鄰句子「跟著移動同樣的秒數」（原本的間隔不變），不再擠成只差 0.1 秒——
   以前擠在一起的兩句，之後不管移哪一句都會互相推，看起來就像黏在一起一起動。 */
/* 一句大概要唱多久：這首歌每個字平均幾秒 × 字數（1.5～8 秒） */
function estLineDur(l) {
  const r = [];
  for (let k = 0; k + 1 < S.lines.length; k++) {
    const g = S.lines[k + 1].t - S.lines[k].t, n = S.lines[k].text.replace(/\s/g, "").length;
    if (g > 0.5 && g < 15 && n) r.push(g / n);
  }
  r.sort((a, b) => a - b);
  const spc = r.length ? r[r.length >> 1] : 0.35;
  return Math.max(1.5, Math.min(8, spc * Math.max(1, l.text.replace(/\s/g, "").length)));
}
function keepOrder(i, d) {
  let moved = 0;
  const GAP = 0.1, STUCK = 0.3;   // 和移動的那句只差不到 0.3 秒＝以前被擠在一起的，推開到合理的位置
  if (d == null) d = 0;
  for (let j = i - 1; j >= 0; j--) {   // 前面的句子：不能晚於下一句
    const lim = S.lines[j + 1].t - GAP;
    if (S.lines[j].t <= lim + 1e-6) break;
    const to = d < 0 ? Math.min(S.lines[j].t + d, lim) : lim;
    moveLineTo(S.lines[j], Math.max(0, Math.round(to * 100) / 100)); moved++;
  }
  for (let j = i + 1; j < S.lines.length; j++) {   // 後面的句子：不能早於上一句
    const lim = S.lines[j - 1].t + GAP;
    if (S.lines[j].t >= lim - 1e-6) break;
    let to = d > 0 ? Math.max(S.lines[j].t + d, lim) : lim;
    if (j === i + 1 && d > 0 && S.lines[j].t - (S.lines[i].t - d) < STUCK)
      to = Math.max(to, S.lines[i].t + estLineDur(S.lines[i]));   // 黏在一起的下一句：放到這句大概唱完的位置
    moveLineTo(S.lines[j], Math.round(to * 100) / 100); moved++;
  }
  return moved;
}
function shiftLine(l, nt) {
  const i = S.lines.indexOf(l);
  if (i < 0) return;
  const d = nt - l.t;
  moveLineTo(l, nt);
  const moved = keepOrder(i, d);
  if (moved) toast(`為了維持歌詞順序，${moved} 句相鄰的歌詞也一起移動了`, 2500);
  setLineEnds(); commitLines(false);
}
/* 第一句開始時間：整份歌詞一起平移（1.3.1） */
function shiftAllLyrics(firstT) {
  if (!S.lines.length) return toast("還沒有含時間的歌詞");
  const d = Math.round((Math.max(0, firstT) - S.lines[0].t) * 100) / 100;
  if (!d) return;
  for (const l of S.lines) {
    l.t = Math.max(0, Math.round((l.t + d) * 100) / 100);
    if (l.chars) l.chars.forEach(u => (u.t = Math.max(0, Math.round((u.t + d) * 100) / 100)));
  }
  setLineEnds(); commitLines(true);
  toast(`全部歌詞${d > 0 ? "延後" : "提前"} ${Math.abs(d).toFixed(2)} 秒，第一句從 ${fmt(S.lines[0].t, 2)} 開始`, 2500);
}
/* 1.6.5：從第 i 句起（含後面每一句）一起移動。中段以後才開始不準時使用 */
function shiftFrom(i, nt) {
  const l = S.lines[i];
  if (!l) return toast("還沒有含時間的歌詞");
  const d = Math.round((Math.max(0, nt) - l.t) * 100) / 100;
  if (!d) return;
  for (const x of S.lines.slice(i)) moveLineTo(x, x.t + d);
  keepOrder(i, d);   // 往前移時，前面時間太晚的句子跟著往前（間隔不變、順序不變）
  setLineEnds(); commitLines(true);
  toast(`從「${l.text.slice(0, 14)}${l.text.length > 14 ? "…" : ""}」起 ${S.lines.length - i} 句${d > 0 ? "延後" : "提前"} ${Math.abs(d).toFixed(2)} 秒`, 2500);
}
function lineIndexAt(t) {
  let k = -1;
  for (let i = 0; i < S.lines.length; i++) if (S.lines[i].t <= t + 0.05) k = i; else break;
  return k;
}
$("#from-cur").onclick = () => { const t = cur(); shiftFrom(Math.max(0, lineIndexAt(t)), t - 0.08 * S.speed); };
$("#from-next").onclick = () => { const t = cur(), k = lineIndexAt(t) + 1; if (k >= S.lines.length) return toast("後面沒有歌詞了"); shiftFrom(k, t - 0.08 * S.speed); };
function syncFirstLine() {
  const el = $("#fl-time");
  if (document.activeElement !== el) el.value = S.lines.length ? fmt(S.lines[0].t, 2) : "";
}
function parseTime(v) {
  const m = String(v).trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  return m ? (+(m[1] || 0)) * 60 + +m[2] : NaN;
}
$("#fl-now").onclick = () => shiftAllLyrics(cur());
/* 歌詞整體差好幾秒（例如 MV 版前奏比較長）時，依主唱開口位置自動找出位移，逐字時間一起移動 */
$("#fl-auto").onclick = async () => {
  if (!S.song || S.lines.length < 3) return toast("含時間的歌詞太少，沒辦法自動校正");
  const b = $("#fl-auto"); b.disabled = true;
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/autoshift`, { json: { times: S.lines.map(l => l.t) } });
    if (r.scale === 1 && !r.offset) return toast("歌詞時間和歌聲已經對得上，不需要調整", 3000);
    if (S.lines.length && S.lines[0].t * r.scale + r.offset < -0.3) return toast("自動校正會把開頭幾句移到 0 秒以前，已略過；請改用「對準目前位置」", 5000);
    const f = t => Math.max(0, Math.round((t * r.scale + r.offset) * 100) / 100);
    for (const l of S.lines) { l.t = f(l.t); if (l.chars) l.chars.forEach(u => (u.t = f(u.t))); }
    setLineEnds(); commitLines(true);
    toast(`已依歌聲校正：整體${r.offset > 0 ? "延後" : "提前"} ${Math.abs(r.offset).toFixed(2)} 秒${r.scale !== 1 ? `、速度比例 ${r.scale}` : ""}。中段之後還有落差，可以用「這句以後對準目前位置」`, 6000);
  } catch (e) { toast(e.message); }
  finally { b.disabled = false; }
};
$$("[data-fl]").forEach(b => (b.onclick = () => S.lines.length && shiftAllLyrics(S.lines[0].t + +b.dataset.fl)));
$("#fl-time").addEventListener("change", e => {
  const t = parseTime(e.target.value);
  if (isNaN(t)) { toast("時間格式像 0:12.50"); syncFirstLine(); return; }
  shiftAllLyrics(t);
});
$("#fl-time").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });

$("#lyr-dist").onclick = () => {
  if (!S.lines.length) return toast("先要有含時間的歌詞");
  S.lines.forEach((l, i) => { l.chars = distributeChars({ ...l, chars: null }, lineLimit(i)); l.autoChars = false; });
  setLineEnds(); commitLines(true);
  toast("已依旋律分配每個字的時間，可以按「調整」拖曳微調");
};

/* 線上歌詞：候選清單（自動比對的結果與手動搜尋共用） */
function renderCandidates(box, results) {
  box.innerHTML = "";
  for (const it of results) {
    const el = document.createElement("div");
    el.className = "ls-item";
    const sim = it.similarity;
    const simCls = sim == null ? "lo" : sim >= 0.6 ? "hi" : sim >= 0.35 ? "mid" : "lo";
    el.innerHTML = `<div class="h"><b></b><span class="hint"></span>
        ${sim == null ? "" : `<span class="sim ${simCls}">相似度 ${Math.round(sim * 100)}%</span>`}
        ${it.voice_fit == null ? "" : `<span class="sim ${it.voice_fit >= 0.75 ? "hi" : it.voice_fit >= 0.5 ? "mid" : "lo"}" title="這版的時間軸和這首歌主唱開口位置的吻合程度；低於 50% 多半是不同版本（翻唱、現場版、不同剪輯），不會自動套用">和歌聲吻合 ${Math.round(it.voice_fit * 100)}%</span>`}
        ${it.synced ? '<span class="chip ok">有時間軸</span>' : '<span class="chip">純文字</span>'}</div>
      <div class="pv"></div><div class="row"><span class="hint src"></span><button class="primary">使用這版</button></div>`;
    $("b", el).textContent = it.track || "（未命名）";
    const dur = it.duration ? fmt(it.duration, 0) : "?";
    $(".h .hint", el).textContent = `${it.artist || "未知歌手"}・${dur}${it.diff != null ? `（長度差 ${it.diff} 秒）` : ""}`;
    $(".pv", el).textContent = it.preview || (it.plain || "").split(/\n/).filter(Boolean).slice(0, 3).join("\n");
    $(".src", el).textContent = `來源：${it.source}・共 ${it.lines || "?"} 行`;
    $("button.primary", el).onclick = () => applyCandidate(it);
    box.appendChild(el);
  }
}
async function applyCandidate(it) {
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/apply`, { json: { candidate: it } });
    $("#lrc").value = r.lrc; setLines(r.lrc);
    $("#cand-box").hidden = true;
    reloadLyrState().catch(() => {});
    $("#ref-lyrics").value = (it.plain || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean).join("\n");
    toast(`已套用「${it.track}」，${r.how}。時間不準可以按上面的「本機對齊」`, 5000);
  } catch (e) { toast(e.message); }
}
async function checkCandidates(id) {
  $("#cand-box").hidden = true;
  try {
    const r = await api(`/api/songs/${id}/lyrics/candidates`);
    if (!S.song || S.song.id !== id || !r.pending || !r.results.length) return;
    renderCandidates($("#cand-list"), r.results);
    $("#cand-box").hidden = false;
    toast("找到線上歌詞，在右下的歌詞面板選一版使用", 5000);
  } catch {}
}
$("#cand-keep").onclick = async () => {
  try { await api(`/api/songs/${S.song.id}/lyrics/keep`, { json: {} }); } catch {}
  $("#cand-box").hidden = true; toast("已略過線上歌詞，之後仍可在「搜尋線上歌詞」找");
};
async function searchLyrics(q) {
  const msg = $("#ls-msg"), box = $("#ls-results");
  msg.textContent = "搜尋中（LRCLIB、網易雲、酷狗，原文與簡體各搜一次）…"; box.innerHTML = "";
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/search?q=${encodeURIComponent(q || "")}`);
    if (!q) $("#ls-q").value = r.query;
    if (!r.results.length) { msg.textContent = `找不到「${r.queries.join("」、「")}」的歌詞，可以改用歌名＋歌手再搜尋。`; return; }
    msg.textContent = `找到 ${r.results.length} 筆${S.lyr && !S.lyr.unreliable && S.lyr.auto ? "，依歌名、長度和辨識結果的相似度排序" : "，依歌名和歌曲長度排序"}：`;
    renderCandidates(box, r.results);
  } catch (e) { msg.textContent = e.message; }
}
$("#ls-go").onclick = () => searchLyrics($("#ls-q").value.trim());
$("#ls-q").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); searchLyrics($("#ls-q").value.trim()); } });

/* 跟拍打點 */
$("#tap-start").onclick = () => {
  const lines = parseLrc($("#lrc").value).map(l => l.text).filter(Boolean);
  if (!lines.length) return toast("先在上面貼上歌詞，每行一句");
  S.tap = { lines, i: 0, out: [] };
  $("#tapbox").hidden = false;
  $("#tap-next").textContent = lines[0];
  seek(S.loopA ?? 0); if (!S.playing) play();
};
function tapHit() {
  if (!S.tap) return;
  const t = Math.max(0, cur() - 0.12 * S.speed);
  S.tap.out.push({ t, text: S.tap.lines[S.tap.i] });
  S.tap.i++;
  const merged = S.tap.out.concat(S.tap.lines.slice(S.tap.i).map(text => ({ t: null, text })));
  $("#lrc").value = toLrc(merged); setLines($("#lrc").value);
  if (S.tap.i >= S.tap.lines.length) { stopTap(); $("#lrc-save").click(); }
  else $("#tap-next").textContent = S.tap.lines[S.tap.i];
}
function stopTap() { S.tap = null; $("#tapbox").hidden = true; }
$("#tap-hit").onclick = tapHit;
$("#tap-stop").onclick = stopTap;

/* 2.4.2：對齊歌詞。本機對齊：逐字對到歌聲（免費）；Claude 對齊：Claude 判斷每句對到哪一段，秒數由程式對準歌聲 */
function rollNotice(text, ms = 3000) {   // 旋律區中間跳出提示，幾秒後自己消失
  const el = $("#roll-notice"); if (!el) return;
  clearTimeout(el._t1); clearTimeout(el._t2);
  el.textContent = text; el.classList.remove("fade"); el.hidden = false;
  el._t1 = setTimeout(() => el.classList.add("fade"), ms);
  el._t2 = setTimeout(() => { el.hidden = true; el.classList.remove("fade"); }, ms + 400);
}
function afterAlign(lrc, msg) {
  $("#lrc").value = lrc; setLines(lrc);
  S.lines.forEach((l, i) => {   // 有逐字時間就用；沒有的句子才依旋律分配
    if (!l.chars || !l.chars.length || l.chars.every(c => c.t == null)) autoChars(l, i);
  });
  setLineEnds(); commitLines(true, true);
  $("#align-state").textContent = msg;   // 顯示方式維持使用者原本的設定（不再自動改成「歌詞在旋律上」）
  rollNotice("自動對齊完成");
}
const pct = r => r == null ? "" : `，對到 ${Math.round(r * 100)}% 的字`;
$("#align").onclick = async () => {
  const text = $("#ref-lyrics").value.trim();
  if (!text) return toast("先貼上正確的歌詞");
  const st = $("#align-state"); const bs = [$("#align"), $("#align-local")];
  bs.forEach(b => (b.disabled = true)); st.textContent = "Claude 逐字比對中（會仔細想，約 1～3 分鐘）…";
  const t0 = Date.now(), tick = setInterval(() => (st.textContent = `Claude 逐字比對中（會仔細想，約 1～3 分鐘）… ${Math.round((Date.now() - t0) / 1000)} 秒`), 1000);
  try {
    const r = await api(`/api/songs/${S.song.id}/claude/align`, { json: { text } });
    clearInterval(tick);
    afterAlign(r.lrc, `對齊完成，已儲存${pct(r.ratio)}。${r.note ? r.note + " " : ""}可以打開「調整歌詞」微調`);
    $("#align-cost").textContent = usageLine(r.usage); pollJobs();
  } catch (e) { clearInterval(tick); st.textContent = e.message; }
  finally { bs.forEach(b => (b.disabled = false)); }
};
$("#align-local").onclick = async () => {
  const text = $("#ref-lyrics").value.trim();
  if (!text) return toast("先貼上正確的歌詞");
  const st = $("#align-state"); const bs = [$("#align"), $("#align-local")];
  const sid = S.song.id;
  bs.forEach(b => (b.disabled = true)); st.textContent = "本機對齊中…";
  try {
    const { job } = await api(`/api/songs/${sid}/align/local`, { json: { text } });
    pollJobs();
    await waitJob(job, j => (st.textContent = j.step || "本機對齊中…"));
    if (!S.song || S.song.id !== sid) return;
    const lyr = await reloadLyrState();
    const m = await api(`/api/songs/${sid}`);
    afterAlign(lyr.lrc || $("#lrc").value, m.align_method === "mms"
      ? `對齊完成，已儲存。${m.align_check ? `有 ${m.align_check} 句沒把握：打開「逐字微調視窗」按 N 一句一句檢查` : "每句都有把握"}`
      : `對齊完成，已儲存${pct(m.align_ratio)}。可以打開「調整歌詞」微調`);
    $("#align-cost").textContent = "";
  } catch (e) { st.textContent = e.cancelled ? "已取消" : e.message; }
  finally { bs.forEach(b => (b.disabled = false)); }
};

/* 匯出歌詞：存到「下載\雷虎練唱台」 */
let exportedPath = "";
$("#exp-go").onclick = async () => {
  const msg = $("#exp-msg");
  try {
    const r = await api(`/api/songs/${S.song.id}/lyrics/export`, { json: { fmt: $("#exp-fmt").value, lrc: $("#lrc").value } });
    exportedPath = r.path; msg.textContent = `已存到 ${r.path}`; $("#exp-show").hidden = false;
  } catch (e) { msg.textContent = e.message; $("#exp-show").hidden = true; }
};
$("#exp-show").onclick = () => exportedPath && api("/api/reveal", { json: { path: exportedPath } }).catch(e => toast(e.message));

/* ------------------------------------------------------------ 麥克風與即時音高 */
const nsdf = new Float32Array(4096);
function detect(buf, sr) {
  const W = buf.length;
  let e = 0; for (let i = 0; i < W; i++) e += buf[i] * buf[i];
  if (Math.sqrt(e / W) < 0.008) return null;
  const minLag = Math.floor(sr / 1100), maxLag = Math.min(W - 2, Math.ceil(sr / 65));
  for (let t = 0; t <= maxLag + 1; t++) {
    let r = 0, m = 0;
    for (let j = 0, n = W - t; j < n; j++) { const a = buf[j], b = buf[j + t]; r += a * b; m += a * a + b * b; }
    nsdf[t] = m > 0 ? (2 * r) / m : 0;
  }
  let t = 1; while (t < maxLag && nsdf[t] > 0) t++;
  const peaks = []; let best = -1, bt = 0, pos = false;
  for (; t <= maxLag; t++) {
    if (nsdf[t] > 0) { pos = true; if (nsdf[t] > best) { best = nsdf[t]; bt = t; } }
    else if (pos) { peaks.push([bt, best]); pos = false; best = -1; }
  }
  if (!peaks.length) return null;
  const gmax = Math.max(...peaks.map(p => p[1]));
  if (gmax < 0.7) return null;
  const p = peaks.find(p => p[0] >= minLag && p[1] >= 0.88 * gmax);
  if (!p) return null;
  const k = p[0], a = nsdf[k - 1], b = nsdf[k], c = nsdf[k + 1];
  const den = a - 2 * b + c; const lag = k + (den ? (0.5 * (a - c)) / den : 0);
  const hz = sr / lag;
  return hz < 65 || hz > 1100 ? null : 69 + 12 * Math.log2(hz / 440);
}

/* 麥克風：可以選擇輸入裝置，記住上次的選擇 */
async function listMics() {
  const sel = $("#mic-dev");
  let devs = [];
  try { devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audioinput"); } catch {}
  const saved = store.get("micId", "");
  sel.innerHTML = `<option value="">系統預設</option>`;
  devs.filter(d => d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications").forEach((d, i) => {
    const o = document.createElement("option");
    o.value = d.deviceId; o.textContent = d.label || `麥克風 ${i + 1}（開啟一次麥克風後會顯示名稱）`;
    sel.appendChild(o);
  });
  sel.value = [...sel.options].some(o => o.value === saved) ? saved : "";
}
navigator.mediaDevices?.addEventListener?.("devicechange", listMics);
listMics();
$("#mic-dev").onchange = async () => {
  store.set("micId", $("#mic-dev").value);
  if (S.mic) { stopMic(); await startMic(); }
};
$("#mic").onclick = () => (S.mic ? stopMic() : startMic());
async function startMic() {
  const id = $("#mic-dev").value;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false,
               ...(id ? { deviceId: { exact: id } } : {}) },
    });
    const c = mc(); c.resume();
    const src = c.createMediaStreamSource(stream);
    // 麥克風 → (原始音量表) → 增益 → (音量表、音高) → 限幅器 → 錄音
    const raw = c.createAnalyser(); raw.fftSize = 2048;
    const gain = c.createGain(); gain.gain.value = S.micGain;
    const an = c.createAnalyser(); an.fftSize = 2048;
    const lim = c.createDynamicsCompressor();   // 防爆音：超過 -3 dB 才壓，平常不影響聲音
    lim.threshold.value = -3; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.1;
    const dest = c.createMediaStreamDestination();
    src.connect(raw); src.connect(gain); gain.connect(an); gain.connect(lim); lim.connect(dest);
    S.mic = { stream, src, raw, gain, an, lim, dest, buf: new Float32Array(an.fftSize),
              rbuf: new Float32Array(raw.fftSize), tick: 0, peak: 0, peakT: 0, clipRaw: 0, clipGain: 0, auto: null };
    S.mic.tap = await recTap(c, lim);
    $("#mic-lv").hidden = false;
    $("#mic").textContent = "關閉麥克風"; $("#mic").classList.add("on");
    $("#rec").disabled = false;
    const label = stream.getAudioTracks()[0]?.label || "";
    $("#mic-state").textContent = `麥克風已開啟${label ? "（" + label + "）" : ""}。藍線是你現在的音高。`;
    listMics();   // 取得權限後才看得到裝置名稱
    if (window.DUET) await DUET.micOn();
  } catch (e) {
    if (id && e && (e.name === "OverconstrainedError" || e.name === "NotFoundError")) {
      toast("找不到上次選的麥克風，改用系統預設");
      store.set("micId", ""); $("#mic-dev").value = ""; return startMic();
    }
    toast("無法使用麥克風：請確認 Windows 設定裡允許應用程式使用麥克風");
  }
}
function stopMic() {
  if (S.rec) stopRecording();
  S.mic.stream.getTracks().forEach(t => t.stop());
  S.mic.src.disconnect(); S.mic.gain.disconnect(); S.mic.lim.disconnect(); S.mic = null; S.liveNow = null;
  if (micCtx) {   // 釋放麥克風裝置；稍等一下，讓錄音機把最後一段資料寫完
    const old = micCtx; micCtx = null;
    setTimeout(() => old.close().catch(() => {}), 1500);
  }
  $("#mic-lv").hidden = true;
  $("#mic").textContent = "開啟麥克風"; $("#mic").classList.remove("on");
  $("#rec").disabled = true;
  $("#mic-state").textContent = "戴耳機唱，避免伴奏被麥克風收進去。";
}
function micFrame() {
  if (!S.mic) return;
  const nowMs = performance.now();   // 每秒約 30 次；以前跟著螢幕更新率跑，144 Hz 螢幕會多算一倍以上
  if (nowMs - S.mic.tick < 30) return;
  S.mic.tick = nowMs;
  S.mic.an.getFloatTimeDomainData(S.mic.buf);
  micLevel();
  const m = detect(S.mic.buf, mc().sampleRate);
  S.liveNow = m;
  if (S.playing) {
    const t = cur() - (S.mic.buf.length / 2 / mc().sampleRate) * S.speed;
    S.live.push({ t, m });
    if (m != null) keyHintAdd(m, refAt(t));
    if (S.live.length > 4000) S.live.splice(0, 1000);
    judgeTick();
  }
  S.dirty = true;
}

/* 測試中：每句即時評價。開麥克風唱的時候，每句唱完就依這句的音準給 PERFECT／GREAT／GOOD／MISS。
   只看原唱有旋律的時間點：唱到的比例（覆蓋率）× 落在 ±50 音分內的比例（不分八度，換音時早晚 0.15 秒內都算對） */
const JG = { on: store.get("judgeOn", true), done: new Set(), combo: 0, tally: { perfect: 0, great: 0, good: 0, miss: 0 }, phr: null, phrKey: "" };
function setJudge(on, say) {
  JG.on = on; store.set("judgeOn", on); judgeReset();
  $("#judge-on").checked = on; $("#judge-btn").classList.toggle("on", on);
  if (say) toast(on ? "已開啟每句評分：開麥克風唱，每句唱完會跳出評價" : "已關閉每句評分", 2000);
}
setJudge(JG.on, false);
$("#judge-on").onchange = e => setJudge(e.target.checked, false);
$("#judge-btn").onclick = () => setJudge(!JG.on, true);
function judgeReset() { JG.done.clear(); JG.combo = 0; JG.tally = { perfect: 0, great: 0, good: 0, miss: 0 }; $("#judge").innerHTML = ""; }
function judgePhrases() {   // 有歌詞用每一句；沒有歌詞用旋律的樂句
  const key = S.lines.length ? S.lines.map(l => l.t + ":" + l.end).join(",") : "n" + S.notes.length;
  if (JG.phrKey === key && JG.phr) return JG.phr;
  let out = [];
  if (S.lines.length) out = S.lines.map(l => ({ s: l.t, e: Math.max(l.end || l.t + 1, l.t + 0.5) }));
  else for (const n of S.notes) {
    const p = out[out.length - 1];
    if (p && n.s - p.e < 0.6) p.e = n.e; else out.push({ s: n.s, e: n.e });
  }
  JG.phr = out; JG.phrKey = key;
  return out;
}
function judgeLine(ph) {
  let ref = 0, sung = 0, hit = 0, sum = 0;
  for (const p of S.live) {
    if (p.t < ph.s || p.t > ph.e) continue;
    const r = refAt(p.t);
    if (isNaN(r)) continue;
    ref++;
    if (p.m == null) continue;
    sung++;
    let best = Infinity;
    for (const dt of [0, -0.08, 0.08, -0.15, 0.15]) {
      const rr = refAt(p.t + dt);
      if (!isNaN(rr)) best = Math.min(best, Math.abs(fold(p.m - rr)) * 100);
    }
    sum += Math.min(best, 600);
    if (best <= 50) hit++;
  }
  if (ref < 6) return null;   // 這句幾乎沒有旋律（例如念白、太短），不評
  const cover = sung / ref, acc = sung ? hit / sung : 0;
  const score = acc * Math.min(1, cover / 0.7);
  const grade = cover < 0.2 ? "miss" : score >= 0.8 ? "perfect" : score >= 0.6 ? "great" : score >= 0.38 ? "good" : "miss";
  return { grade, score, acc, cover, dev: sung ? sum / sung : null };
}
function judgeShow(r) {
  const label = { perfect: "PERFECT", great: "GREAT", good: "GOOD", miss: "MISS" }[r.grade];
  JG.combo = r.grade === "miss" ? 0 : JG.combo + 1;
  JG.tally[r.grade]++;
  const sub = r.cover < 0.2 ? "沒有唱到" : `命中 ${Math.round(r.acc * 100)}%${JG.combo >= 2 ? `・${JG.combo} COMBO` : ""}`;
  const box = $("#judge");
  box.innerHTML = `<span class="j ${r.grade}"><span class="g">${label}</span><span class="s">${sub}</span></span>`;
}
function judgeTick() {
  if (!JG.on || !S.mic || !S.playing || !S.pitch) return;
  const t = cur();
  const ph = judgePhrases();
  for (let i = 0; i < ph.length; i++) {
    const p = ph[i];
    if (p.s > t) break;
    if (JG.done.has(i) || t < p.e + 0.25) continue;
    JG.done.add(i);
    if (t - p.e > 2) continue;   // 跳轉過來時，前面沒唱的句子不評
    if (window.DUET && DUET.noJudge(i)) continue;   // 合唱時輪到對方唱的句子不評
    const r = judgeLine(p);
    if (r) judgeShow(r);
  }
}
function judgeSummary() {
  const n = Object.values(JG.tally).reduce((a, b) => a + b, 0);
  if (!n) return;
  toast(`這次：PERFECT ${JG.tally.perfect}・GREAT ${JG.tally.great}・GOOD ${JG.tally.good}・MISS ${JG.tally.miss}`, 6000);
}

/* 麥克風音量表、增益、自動調整（1.2） */
S.micGain = store.get("micGain", 1);
const toDb = v => (v > 1e-5 ? 20 * Math.log10(v) : -120);
function syncGainUi() {
  $("#mic-gain").value = Math.round(S.micGain * 100);
  $("#mic-gain-v").textContent = Math.round(S.micGain * 100) + "%";
  if (S.mic) S.mic.gain.gain.setTargetAtTime(S.micGain, mc().currentTime, 0.02);
}
function setMicGain(g) { S.micGain = clamp(g, 0.1, 3); store.set("micGain", S.micGain); syncGainUi(); }
$("#mic-gain").oninput = e => setMicGain(e.target.value / 100);
syncGainUi();
function micLevel() {
  const M = S.mic, now = performance.now();
  let pk = 0, sum = 0;
  for (const v of M.buf) { const a = Math.abs(v); if (a > pk) pk = a; sum += v * v; }
  M.raw.getFloatTimeDomainData(M.rbuf);
  let rpk = 0; for (const v of M.rbuf) { const a = Math.abs(v); if (a > rpk) rpk = a; }
  const db = toDb(pk), rms = toDb(Math.sqrt(sum / M.buf.length));
  if (pk >= M.peak || now - M.peakT > 1500) { M.peak = pk; M.peakT = now; }
  const pos = d => clamp((d + 60) / 60, 0, 1) * 100;
  $("#mic-bar").style.setProperty("--v", pos(db).toFixed(1) + "%");
  $("#mic-pk").style.left = `calc(${pos(toDb(M.peak)).toFixed(1)}% - 1px)`;
  $("#mic-db").textContent = db < -59 ? "-∞ dB" : `${db.toFixed(0)} dB`;
  if (rpk >= 0.985) M.clipRaw = now;
  if (pk >= 0.985) M.clipGain = now;
  if (M.auto) autoStep(pk, rms);
  const w = $("#mic-warn");
  let msg = "", cls = "";
  if (now - M.clipRaw < 2500) { msg = "麥克風本身收音過大（爆音）：請到 Windows 的音效設定把麥克風音量調低，或離麥克風遠一點"; cls = "bad"; }
  else if (now - M.clipGain < 2500) { msg = "音量太大，已自動壓住避免爆音；建議把增益調低一點，評分會更準"; cls = "bad"; }
  else if (M.auto) { msg = "自動調整中：請用平常練唱的音量唱幾句…"; cls = "ok"; }
  if (w._m !== msg) { w.textContent = msg; w.className = "hint " + cls; w._m = msg; }
}
// 自動調整：聽約 4 秒有聲音的片段，讓最大音量落在 -6 dB 左右
$("#mic-auto").onclick = () => {
  if (!S.mic) return toast("先開啟麥克風");
  S.mic.auto = { peaks: [], t0: performance.now() };
};
function autoStep(pk) {
  const A = S.mic.auto;
  if (pk > 0.02) A.peaks.push(pk / S.micGain);   // 換算回增益前的音量
  if (A.peaks.length >= 70 || performance.now() - A.t0 > 12000) {
    S.mic.auto = null;
    if (A.peaks.length < 15) return toast("沒聽到聲音，請靠近麥克風再試一次");
    A.peaks.sort((a, b) => a - b);
    const ref = A.peaks[Math.floor(A.peaks.length * 0.95)];
    setMicGain(0.5 / ref);
    toast(`已把增益調成 ${Math.round(S.micGain * 100)}%`);
  }
}

/* 建議 KEY（1.3）：唱的時候比對你和原唱的音高差（八度差不算），
   大多數音都固定差同樣幾個半音，就代表這個 KEY 不適合你的音域 */
const KH = { buf: [], tick: 0 };
function keyHintReset() { KH.buf = []; KH.tick = 0; renderKeyHint(null); }
function keyHintAdd(m, r) {
  if (isNaN(r)) return;
  let b = Math.round(fold(m - r)); if (b === -6) b = 6;
  KH.buf.push(b); if (KH.buf.length > 900) KH.buf.shift();   // 最近約 30 秒
  if (++KH.tick % 30 === 0 && KH.buf.length >= 240) renderKeyHint(keyHintCalc(KH.buf));
}
function keyHintCalc(arr) {
  const cnt = {}; for (const b of arr) cnt[b] = (cnt[b] || 0) + 1;
  let shift = 0, best = 0; for (const [b, c] of Object.entries(cnt)) if (c > best) { best = c; shift = +b; }
  const share = best / arr.length;
  return { shift: Math.abs(shift) >= 2 && share >= 0.3 ? shift : 0, share, suggest: wrapKey(S.key + shift) };
}
function renderKeyHint(h) {
  const box = $("#key-hint"), txt = $("span", box), btn = $("button", box);
  if (!h) { box.hidden = true; return; }
  box.hidden = false;
  if (!h.shift) {
    box.className = "key-hint"; btn.hidden = true;
    txt.textContent = `目前 KEY ${fmtKey(S.key)} 和你的音域相符${h.share < 0.3 ? "（音高變化較大，再多唱幾句會更準）" : ""}。`;
    return;
  }
  box.className = "key-hint warn"; btn.hidden = false;
  txt.textContent = `你唱的音大多比目前 KEY ${h.shift > 0 ? "高" : "低"} ${Math.abs(h.shift)} 個半音（已排除八度差），建議改成 KEY ${fmtKey(h.suggest)}。`;
  btn.textContent = `改用 KEY ${fmtKey(h.suggest)}`;
  btn.onclick = () => { if (S.rec) stopRecording(); changeVariant(h.suggest, S.speed); keyHintReset(); toast(`已改成 KEY ${fmtKey(h.suggest)}，再唱一次試試`); };
}
const wrapKey = k => ((((k + 6) % 12) + 12) % 12) - 6;   // 超過 ±6 換成另一個八度的同一個調
const fmtKey = k => (k > 0 ? "+" : k < 0 ? "−" : "") + Math.abs(k);

/* 錄音 */
$("#rec").onclick = () => (S.rec ? stopRecording() : startRecording());
/* 1.4.9：錄音改成直接收原始音訊（無損 PCM），不再經過 MediaRecorder 的 Opus 壓縮。
   AudioWorklet 每 2048 個取樣送一次資料，附上取樣編號，錄音的開始、結束可以精準切齊。 */
const REC_TAP_SRC = `class RecTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.f0 = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      if (this.n === 0) this.f0 = currentFrame;
      this.buf.set(ch, this.n); this.n += ch.length;
      if (this.n >= this.buf.length) { this.port.postMessage({ frame: this.f0, data: this.buf.slice(0, this.n) }); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("rec-tap", RecTap);`;
async function recTap(c, from) {
  try {
    if (!c.audioWorklet) return null;
    if (!c._tapReady) {
      await c.audioWorklet.addModule(URL.createObjectURL(new Blob([REC_TAP_SRC], { type: "application/javascript" })));
      c._tapReady = true;
    }
    const node = new AudioWorkletNode(c, "rec-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    const mute = c.createGain(); mute.gain.value = 0;
    from.connect(node); node.connect(mute).connect(c.destination);   // 要接到輸出才會持續運作（音量 0，聽不到）
    node.port.onmessage = e => recChunk(e.data.frame, e.data.data);
    return node;
  } catch (e) { console.warn("AudioWorklet 無法使用，改用 MediaRecorder", e); return null; }
}
S.recs = [];   // 正在錄或正在收尾的錄音
function recChunk(frame, data) {
  const end = frame + data.length;
  for (const r of [...S.recs]) {
    const a = Math.max(frame, r.f0), b = Math.min(end, r.f1 ?? Infinity);
    if (b > a) { r.pcm.push(data.slice(a - frame, b - frame)); r.n += b - a; }
    if (r.f1 != null && end >= r.f1) finishRec(r);
  }
}
function finishRec(r) {
  if (r.done) return;
  r.done = true;
  S.recs = S.recs.filter(x => x !== r);
  if (r.keep) uploadTake(r);
}
function endRec(r) {
  if (r.mr) { r.mr.stop(); return; }
  r.f1 = Math.round(mc().currentTime * r.sr);
  setTimeout(() => finishRec(r), 600);   // 保險：資料沒有再進來也會收尾
}
function beginRecorder() {
  if (S.mic.tap) {
    const sr = mc().sampleRate;
    const rec = { pcm: [], n: 0, sr, f0: Math.round(mc().currentTime * sr), f1: null, start: cur() - 0.06 * S.speed,
                  sid: S.song.id, key: S.key, speed: S.speed, t0: performance.now(), keep: true, quiet: false };
    S.recs.push(rec); S.rec = rec;
    return;
  }
  const mr = new MediaRecorder(S.mic.dest.stream);   // 錄的是調過增益、防爆音後的聲音
  const rec = { mr, chunks: [], sid: S.song.id, start: cur() - 0.06 * S.speed, key: S.key, speed: S.speed,
                t0: performance.now(), keep: true, quiet: false };
  mr.ondataavailable = e => e.data.size && rec.chunks.push(e.data);
  mr.onstop = () => { if (rec.keep) uploadTake(rec); };
  mr.start();
  S.rec = rec;
}
function startRecording() {
  if (!S.mic) return;
  if (S.song && S.song.duet) return toast("這首歌是對方傳來的，不能在這裡錄音評分", 3000);
  if (S.loadingAudio || !S.bufs.inst) return toast("音訊還在載入，載入完再開始錄音");
  if (!S.playing) { if (S.loopA != null) S.t = S.loopA; S.live = []; play(); }
  judgeReset();
  beginRecorder();
  $("#rec").textContent = "■ 停止"; $("#rec").classList.add("live");
}
function stopRecording() {
  if (!S.rec) return;
  const r = S.rec; S.rec = null;
  endRec(r);
  if (JG.on) judgeSummary();
  $("#rec").textContent = "● 錄一次"; $("#rec").classList.remove("live");
  if (S.playing) pause();
}
/* 1.4.9：錄音中播放位置跳動（跳過前奏、點卷軸、方向鍵、A-B 循環回到起點）時，
   錄音的時間軸會和歌對不上（評分時聲音被放到錯的位置）。這時把目前這段收尾，從新位置接著錄新的一段。
   收尾的那段太短（例如只錄到前奏）就直接丟掉。 */
function splitRecording() {
  const r = S.rec;
  if (!r || !S.playing) return;
  r.keep = (performance.now() - r.t0) / 1000 >= 8;
  r.quiet = true;
  endRec(r);
  beginRecorder();
}
async function uploadTake(r) {
  try {
    let ch, sr;
    if (r.pcm) {   // 無損：直接把收到的原始取樣接起來
      ch = new Float32Array(r.n); sr = r.sr;
      let o = 0; for (const p of r.pcm) { ch.set(p, o); o += p.length; }
    } else {
      const blob = new Blob(r.chunks, { type: r.mr.mimeType });
      const buf = await ac().decodeAudioData(await blob.arrayBuffer());
      ch = buf.getChannelData(0); sr = buf.sampleRate;
    }
    const dur = ch.length / sr;
    if (dur < 2) return r.quiet ? null : toast("錄音太短，沒有存");
    let pk = 0; for (let i = 0; i < ch.length; i += 4) { const a = Math.abs(ch[i]); if (a > pk) pk = a; }
    if (pk < 0.01) toast("這次錄音幾乎沒有聲音：請確認麥克風選對、唱歌時音量表有動，或按「自動調整」", 6000);
    const wav = encodeWav(ch, sr);
    const fd = new FormData();
    fd.append("file", new Blob([wav], { type: "audio/wav" }), "take.wav");
    fd.append("start", r.start.toFixed(3)); fd.append("key", r.key);
    fd.append("speed", r.speed); fd.append("duration", dur.toFixed(2));
    toast("錄音已上傳，正在評分…");
    const here = () => S.song && S.song.id === r.sid;   // 停止錄音後馬上換歌：還是存到錄的那首
    const res = await api(`/api/songs/${r.sid}/takes`, { method: "POST", body: fd });
    if (here()) await refreshTakes();
    await waitJob(res.job);
    if (here()) await refreshTakes(res.id);
  } catch (e) { toast(e.message); }
}
function encodeWav(x, sr) {
  const n = x.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, clamp(x[i], -1, 1) * 32767, true);
  return buf;
}

/* 錄音列表與評分 */
async function refreshTakes(selectId) {
  if (!S.song) return;
  const song = await api(`/api/songs/${S.song.id}`);
  renderTakes(song.takes);
  if (selectId) selectTake(selectId);
}
/* 錄音批次刪除（1.4.1） */
const TK = { on: false, picked: new Set() };
function syncTakeTools() {
  $("#takes-bar").hidden = !S.takes || S.takes.length < 2;
  $("#tk-select").hidden = TK.on; $("#tk-tools").hidden = !TK.on;
  $("#tk-del").disabled = !TK.picked.size;
  $("#tk-del").textContent = TK.picked.size ? `刪除選取的 ${TK.picked.size} 筆` : "刪除選取的錄音";
  $("#tk-all").textContent = TK.picked.size === (S.takes || []).length ? "全不選" : "全選";
}
$("#tk-select").onclick = () => { TK.on = true; TK.picked.clear(); renderTakes(S.takes); };
$("#tk-cancel").onclick = () => { TK.on = false; TK.picked.clear(); renderTakes(S.takes); };
$("#tk-all").onclick = () => {
  if (TK.picked.size === S.takes.length) TK.picked.clear(); else S.takes.forEach(t => TK.picked.add(t.id));
  renderTakes(S.takes);
};
$("#tk-del").onclick = async () => {
  const b = $("#tk-del");
  if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = `確定刪除 ${TK.picked.size} 筆？`; setTimeout(() => { delete b.dataset.armed; syncTakeTools(); }, 3000); return; }
  delete b.dataset.armed;
  try {
    const ids = [...TK.picked];
    await api(`/api/songs/${S.song.id}/takes/delete`, { json: { ids } });
    if (S.take && ids.includes(S.take.id)) { S.take = null; S.takeBuf = null; $("#take-detail").innerHTML = ""; }
    TK.on = false; TK.picked.clear();
    toast(`已刪除 ${ids.length} 筆錄音`);
    refreshTakes();
  } catch (e) { toast(e.message); }
};
function renderTakes(takes) {
  S.takes = takes || [];
  for (const id of [...TK.picked]) if (!S.takes.some(t => t.id === id)) TK.picked.delete(id);
  syncTakeTools();
  const box = $("#takes"); box.innerHTML = "";
  if (!S.takes.length) { box.innerHTML = `<p class="hint">還沒有錄音。開啟麥克風後按「錄一次」，唱完按停止就會自動評分。</p>`; return; }
  for (const t of S.takes) {
    const el = document.createElement("div");
    el.className = "take" + (S.take && S.take.id === t.id && !TK.on ? " sel" : "") + (TK.picked.has(t.id) ? " picked" : "");
    const d = new Date(t.created * 1000);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    el.innerHTML = `<div><div class="sub">${when}・KEY ${t.key > 0 ? "+" : ""}${t.key}・${Math.round(t.speed * 100)}%・${fmt(t.duration || 0, 0)}</div>
      <div class="sub">${t.acc != null ? `平均偏差 ${t.mean > 0 ? "+" : ""}${Math.round(t.mean)}¢${t.octave ? `・${t.octave < 0 ? "低" : "高"}八度` : ""}`
        : t.status === "scoring" ? "評分中…" : t.status === "error" ? "評分失敗" : "沒有偵測到歌聲"}</div></div>
      <div class="score">${t.acc == null ? "—" : Math.round(t.acc * 100) + "%"}</div>`;
    if (TK.on) {   // 選取模式：點一下勾選／取消
      const cb = document.createElement("input");
      cb.type = "checkbox"; cb.className = "pick"; cb.checked = TK.picked.has(t.id);
      cb.setAttribute("aria-label", "選取這筆錄音");
      el.prepend(cb);
      el.onclick = () => { TK.picked.has(t.id) ? TK.picked.delete(t.id) : TK.picked.add(t.id); renderTakes(S.takes); };
    } else el.onclick = () => selectTake(t.id);
    box.appendChild(el);
  }
}
async function rescoreTake(id, quiet) {
  try {
    if (!quiet) toast("重新分析這次錄音…");
    const r = await api(`/api/songs/${S.song.id}/takes/${id}/rescore`, { json: {} });
    await waitJob(r.job);
    await refreshTakes(id);
  } catch (e) { toast(e.message); }
}
async function selectTake(id) {
  const t = await api(`/api/songs/${S.song.id}/takes/${id}`);
  if (t.status === "done" && (t.algo || 1) < 5 && !S.rescored?.[id]) {
    // 1.2 以前的錄音：用新的分析方式（去掉音頭音尾往下掉的雜訊）自動重新評分一次
    (S.rescored ||= {})[id] = true;
    toast("用新的分析方式重新評分這次錄音…");
    return rescoreTake(id, true);
  }
  S.take = t; S.takeBuf = null;
  if (t.pitch) t.pitch.midiArr = Float32Array.from(t.pitch.midi, v => (v == null ? NaN : v));
  renderTakes(S.takes);
  renderTakeDetail();
  if (S.vol.take === 0) { S.vol.take = 0.9; renderFaders(); }
  try {
    const r = await fetch(`/api/songs/${S.song.id}/takes/${id}/audio`);
    S.takeBuf = await ac().decodeAudioData(await r.arrayBuffer());
  } catch {}
  if (t.status === "done" && Math.abs(t.speed - S.speed) > 1e-3) toast(`這次錄音用 ${Math.round(t.speed * 100)}% 速度，切換到相同速度才能一起播放`);
  if (t.pitch && !S.playing) seek(Math.max(0, t.pitch.t0 - 1));
  S.dirty = true;
}
function renderTakeDetail() {
  const t = S.take, box = $("#take-detail");
  if (!t) { box.innerHTML = ""; return; }
  if (t.acc == null) {
    // 評分中、失敗，或沒有偵測到歌聲：都要能刪除或重新評分，不會卡住
    const msg = t.status === "scoring" ? "評分中…（如果一直停在這裡，可以按「重新評分」）"
      : t.error || "沒有偵測到歌聲：錄音音量太小，或這段沒有唱到。請確認麥克風選對、唱歌時音量表有動。";
    box.innerHTML = `<p class="hint"></p><div class="row"><button id="rescore" class="ghost">重新評分</button><button id="del-take" class="ghost danger">刪除這次錄音</button></div>`;
    $("p", box).textContent = msg;
    $("#rescore").onclick = () => rescoreTake(t.id);
    bindDelete(t, box);
    return;
  }
  const worst = (t.lines || []).slice().sort((a, b) => a.acc - b.acc).slice(0, 3);
  const kh = t.key_hint;
  const khHtml = kh && kh.shift ? `<div class="key-hint warn"><span>這次錄音大多比 KEY ${fmtKey(t.key)} ${kh.shift > 0 ? "高" : "低"} ${Math.abs(kh.shift)} 個半音（已排除八度差，佔 ${Math.round(kh.share * 100)}%），建議改成 KEY ${fmtKey(kh.suggest)}。</span><button class="primary" id="take-key">改用 KEY ${fmtKey(kh.suggest)}</button></div>` : "";
  box.innerHTML = khHtml + `<div class="hint">命中率是落在原唱 ±50 音分內的比例（換音時早晚 0.1 秒內都算對）。已自動對齊 ${t.offset > 0 ? "+" : ""}${t.offset}s 的錄音延遲${t.octave ? "，並換算八度" : ""}。</div>
    ${worst.length ? `<b>最需要練的句子</b>` : ""}
    <div class="wl"></div>
    <div class="row"><button id="share-take" class="primary">匯出／分享這次演唱</button><button id="coach">請 Claude 給練習建議</button><button id="rescore" class="ghost">重新評分</button><button id="del-take" class="ghost danger">刪除這次錄音</button></div>
    <div class="coach" ${t.coach ? "" : "hidden"}></div>`;
  const wl = $(".wl", box);
  for (const l of worst) {
    const row = document.createElement("div"); row.className = "line";
    row.innerHTML = `<button class="ghost" style="justify-content:flex-start"></button><span class="num">${Math.round(l.acc * 100)}%・${l.mean > 0 ? "+" : ""}${Math.round(l.mean)}¢</span>`;
    $("button", row).textContent = `${fmt(l.t, 0)}　${l.text}`;
    $("button", row).onclick = () => seek(Math.max(0, l.t - 1));
    wl.appendChild(row);
  }
  $(".coach", box).textContent = t.coach || "";
  $("#coach").onclick = async () => {
    const b = $("#coach"), out = $(".coach", box);
    b.disabled = true; out.hidden = false; out.textContent = "Claude 分析中…";
    try { const r = await api(`/api/songs/${S.song.id}/claude/coach`, { json: { take: t.id } }); t.coach = r.text; out.textContent = r.text + (r.usage ? "\n\n" + usageLine(r.usage) : ""); pollJobs(); }
    catch (e) { out.textContent = e.message; }
    finally { b.disabled = false; }
  };
  $("#rescore").onclick = () => rescoreTake(t.id);
  $("#share-take").onclick = () => openShare(t);
  if ($("#take-key")) $("#take-key").onclick = () => { changeVariant(kh.suggest, S.speed); toast(`已改成 KEY ${fmtKey(kh.suggest)}`); };
  bindDelete(t, box);
}
function bindDelete(t, box) {
  const del = $("#del-take");
  del.onclick = async () => {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "確定刪除？"; setTimeout(() => { delete del.dataset.armed; del.textContent = "刪除這次錄音"; }, 3000); return; }
    await api(`/api/songs/${S.song.id}/takes/${t.id}`, { method: "DELETE" });
    S.take = null; S.takeBuf = null; box.innerHTML = ""; refreshTakes();
  };
}

/* ------------------------------------------------------------ 匯出／分享錄音（1.4） */
const SH = { take: null, bufs: {}, nodes: null, playing: false, t0: 0, pos: 0, start: 0, req: 0 };
const BRAND = "雷虎練唱工具";
const shOpts = () => ({
  vocal_db: +$("#sh-vocal").value, back_db: +$("#sh-back").value, inst_db: +$("#sh-inst").value,
  polish: $("#sh-polish").checked, reverb: $("#sh-reverb").value, range: $("#sh-range").value,
  formats: $$('input[name="sh-fmt"]:checked').map(i => i.value),
});
const dbGain = v => (v <= -40 ? 0 : Math.pow(10, v / 20));
function shLabel(id) {
  const v = +$("#" + id).value;
  $("#" + id + "-v").textContent = v <= -40 ? "靜音" : (v > 0 ? "+" : "") + v + " dB";
}
function shApplyGains() {   // 拉桿一動，試聽中的聲音就跟著變
  ["sh-vocal", "sh-back", "sh-inst"].forEach(shLabel);
  if (!SH.nodes) return;
  const now = ac().currentTime;
  SH.nodes.vocal.gain.setTargetAtTime(dbGain(+$("#sh-vocal").value), now, 0.03);
  SH.nodes.back.gain.setTargetAtTime(dbGain(+$("#sh-back").value), now, 0.03);
  SH.nodes.inst.gain.setTargetAtTime(dbGain(+$("#sh-inst").value), now, 0.03);
}
["sh-vocal", "sh-back", "sh-inst"].forEach(id => $("#" + id).addEventListener("input", shApplyGains));
$("#sh-reverb").value = store.get("share:reverb", "light");
$("#sh-reverb").onchange = e => { store.set("share:reverb", e.target.value); shPrepare(false); };
$("#sh-polish").onchange = () => shPrepare(false);
$("#sh-auto").onclick = () => shPrepare(true);
function setBalance(b) {
  if (!b) return;
  $("#sh-vocal").value = b.vocal_db; $("#sh-back").value = b.back_db; $("#sh-inst").value = b.inst_db;
  shApplyGains();
}
async function fetchBuf(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("讀不到音訊");
  return ac().decodeAudioData(await r.arrayBuffer());
}
async function shPrepare(withBalance) {
  const req = ++SH.req, msg = $("#sh-pv-msg");
  const wasPlaying = SH.playing; shStop();
  $("#sh-play").disabled = true; $("#sh-pos").disabled = true;
  $$("#sh-to-me, [data-shj]").forEach(b => (b.disabled = true));
  msg.textContent = withBalance ? "計算建議音量、準備試聽中…" : "套用人聲效果中…";
  try {
    let r;
    for (let i = 0; i < 3; i++) {
      r = await api(`/api/songs/${S.song.id}/takes/${SH.take.id}/mixprep${withBalance ? "?balance=1" : ""}`, { json: shOpts() });
      if (!r.need_job) break;
      await waitJob(r.need_job, j => (msg.textContent = `先準備錄音時的 KEY ${fmtKey(SH.take.key)}／${Math.round(SH.take.speed * 100)}% 版本：${Math.round(j.progress * 100)}%`));
    }
    if (req !== SH.req) return;
    if (withBalance) setBalance(r.balance);
    // 合音、伴奏：和練唱畫面是同一個 KEY／速度就直接共用，不必重新載入
    const same = S.key === r.key && Math.abs(S.speed - r.speed) < 1e-3 && S.bufs.back;
    const key = `${r.key}:${r.speed}`;
    if (SH.bufs.key !== key) {
      SH.bufs = { key, back: same ? S.bufs.back : await fetchBuf(r.back), inst: same ? S.bufs.inst : await fetchBuf(r.inst) };
    }
    SH.bufs.vocal = await fetchBuf(r.vocal);
    if (req !== SH.req) return;
    SH.start = r.start; SH.master = r.master_db || 0;
    const dur = SH.bufs.inst.duration;
    $("#sh-pos").max = String(dur);
    if (!SH.pos) SH.pos = Math.max(0, r.start - 2);   // 從你開始唱的前 2 秒開始試聽
    $("#sh-pos").value = String(SH.pos);
    shRegion(dur);
    $("#sh-play").disabled = false; $("#sh-pos").disabled = false;
    $$("#sh-to-me, [data-shj]").forEach(b => (b.disabled = false));
    msg.textContent = "邊聽邊拖拉桿，音量會即時改變；人聲美化和殘響切換後會重新處理幾秒";
    shTime();
    if (wasPlaying) shPlay();
  } catch (e) { if (req === SH.req) msg.textContent = e.message; }
}
function shPlay() {
  const c = ac(); c.resume(); shStop(true);   // 保留剛設定的位置（不要被停止時的播放位置蓋掉）
  const lim = c.createDynamicsCompressor();   // 和匯出時一樣加限幅
  lim.threshold.value = -1; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.003; lim.release.value = 0.08;
  lim.connect(c.destination);
  const master = c.createGain(); master.gain.value = Math.pow(10, (SH.master || 0) / 20);   // 和匯出相同的整體音量
  master.connect(lim);
  const nodes = {};
  for (const k of ["vocal", "back", "inst"]) {
    const src = c.createBufferSource(); src.buffer = SH.bufs[k];
    const g = c.createGain(); src.connect(g); g.connect(master);
    src.start(c.currentTime + 0.05, SH.pos);
    nodes[k] = g; nodes[k + "Src"] = src;
  }
  nodes.lim = lim;
  SH.nodes = nodes; shApplyGains();
  SH.playing = true; SH.t0 = c.currentTime + 0.05 - SH.pos;
  $("#sh-play").textContent = "❚❚ 暫停";
  pause();   // 練唱畫面的播放先停掉
  requestAnimationFrame(shTick);
}
function shStop(keepPos) {
  if (SH.nodes) {
    if (!keepPos) SH.pos = Math.min(+$("#sh-pos").max || 0, Math.max(0, ac().currentTime - SH.t0));
    for (const k of ["vocal", "back", "inst"]) { try { SH.nodes[k + "Src"].stop(); } catch {} }
    SH.nodes.lim.disconnect();
  }
  SH.nodes = null; SH.playing = false;
  $("#sh-play").textContent = "▶ 試聽";
}
function shTime() {
  const t = SH.playing ? ac().currentTime - SH.t0 : SH.pos;
  $("#sh-time").textContent = `${fmt(t, 0)} / ${fmt(+$("#sh-pos").max || 0, 0)}`;
  return t;
}
/* 拉桿下方標出有錄音（人聲）的範圍 */
function shRegion(dur) {
  const ch = SH.bufs.vocal.getChannelData(0), sr = SH.bufs.vocal.sampleRate;
  let a = -1, b = -1;
  for (let i = 0; i < ch.length; i += 256) if (Math.abs(ch[i]) > 1e-4) { if (a < 0) a = i; b = i; }
  const el = $("#sh-region");
  if (a < 0 || !dur) { el.style.width = "0"; return; }
  SH.vEnd = b / sr;
  el.style.left = (a / sr / dur * 100).toFixed(2) + "%";
  el.style.width = ((b - a) / sr / dur * 100).toFixed(2) + "%";
}
function shSeek(t) {
  SH.pos = clamp(t, 0, +$("#sh-pos").max || 0);
  $("#sh-pos").value = String(SH.pos);
  if (SH.playing) shPlay(); else shTime();
}
$("#sh-to-me").onclick = () => shSeek(Math.max(0, (SH.start || 0) - 2));
$$("[data-shj]").forEach(b => (b.onclick = () => shSeek((SH.playing ? shTime() : SH.pos) + +b.dataset.shj)));
function shTick() {
  if (!SH.playing) return;
  const t = shTime();
  if (!SH.drag) $("#sh-pos").value = String(t);   // 拖曳中不要把拉桿拉回播放位置
  if (t >= (+$("#sh-pos").max || 0)) { shStop(); SH.pos = 0; return; }
  requestAnimationFrame(shTick);
}
$("#sh-play").onclick = () => (SH.playing ? shStop() : shPlay());
// 拖曳時只更新時間顯示，放開後才從新位置播放（不會一邊拖一邊斷斷續續重播）
$("#sh-pos").addEventListener("pointerdown", () => { SH.drag = true; });
$("#sh-pos").addEventListener("input", e => {
  SH.drag = true;
  $("#sh-time").textContent = `${fmt(+e.target.value, 0)} / ${fmt(+e.target.max || 0, 0)}`;
});
$("#sh-pos").addEventListener("change", e => { SH.drag = false; shSeek(+e.target.value); });
function openShare(t) {
  SH.take = t; SH.pos = 0;
  $("#share").hidden = false;
  $("#sh-done").hidden = true; $("#sh-msg").textContent = "";
  const title = S.song ? S.song.title : "";
  $("#sh-caption").value = `我用${BRAND}練唱了〈${title}〉${t.acc != null ? `，音準命中 ${Math.round(t.acc * 100)}%` : ""}！\n#${BRAND} #練唱 #唱歌`;
  shPrepare(true);
}
$("#sh-go").onclick = async () => {
  const b = $("#sh-go"), msg = $("#sh-msg");
  if (!shOpts().formats.length) return toast("至少選一種格式");
  b.disabled = true; msg.textContent = "準備中…"; $("#sh-done").hidden = true;
  try {
    let r;
    for (let i = 0; i < 3; i++) {
      r = await api(`/api/songs/${S.song.id}/takes/${SH.take.id}/export`, { json: shOpts() });
      if (!r.need_job) break;
      await waitJob(r.need_job, j => (msg.textContent = `先準備伴奏：${Math.round(j.progress * 100)}%`));
    }
    await waitJob(r.job, j => (msg.textContent = `${j.step}（${Math.round(j.progress * 100)}%）`));
    msg.textContent = "匯出完成，檔案在「下載\\雷虎練唱台」";
    const box = $("#sh-files"); box.innerHTML = "";
    for (const f of r.files) {
      const row = document.createElement("div"); row.className = "file";
      row.innerHTML = `<button class="ghost">顯示檔案</button><span></span>`;
      $("span", row).textContent = f.split(/[\\/]/).pop();
      $("button", row).onclick = () => api("/api/reveal", { json: { path: f } }).catch(e => toast(e.message));
      box.appendChild(row);
    }
    $("#sh-done").hidden = false;
  } catch (e) { msg.textContent = e.message; }
  finally { b.disabled = false; }
};
$("#sh-copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("#sh-caption").value); toast("已複製貼文文字"); }
  catch { $("#sh-caption").select(); document.execCommand("copy"); toast("已複製貼文文字"); }
};
$$("[data-share]").forEach(btn => (btn.onclick = () => {
  const files = $$("#sh-files .file button");
  if (files.length) files[files.length - 1].click();   // 同時打開檔案位置，方便拖進網頁
  api("/api/open-url", { json: { url: btn.dataset.share } }).catch(() => window.open(btn.dataset.share, "_blank"));
}));
$("#sh-close").onclick = () => { shStop(); SH.req++; $("#share").hidden = true; };
$("#share").addEventListener("click", e => { if (e.target.id === "share") $("#sh-close").click(); });

/* ------------------------------------------------------------ 繪圖 */
const cv = $("#roll");
let colors = {};
function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ["bg", "panel", "ink", "muted", "line", "lane", "lane-k", "melody", "voice", "peer", "good", "bad", "accent", "shade"]) colors[k] = cs.getPropertyValue(`--${k}`).trim();
}
readColors();
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readColors(); S.dirty = true; });

const KEYW = 40, TOP = 22;
function geom() {
  const W = cv.clientWidth, H = cv.clientHeight;
  const span = S.zoom, t = cur();
  const left = t - span * 0.3;
  const [lo, hi] = S.range;   // 整首歌固定的音域，不隨播放上下移動
  const rowH = (H - TOP) / (hi - lo + 1);
  return {
    W, H, t, left, lo, hi, rowH,
    x: tt => KEYW + ((tt - left) / span) * (W - KEYW),
    tx: x => left + ((x - KEYW) / (W - KEYW)) * span,
    y: m => TOP + (hi - m + 0.5) * rowH,
  };
}
function refAt(t) {
  if (!S.pitch) return NaN;
  const i = Math.round(t / S.pitch.hop);
  return i >= 0 && i < S.pitch.midi.length ? S.pitch.midi[i] + S.key : NaN;
}
function fold(d) { return d - 12 * Math.round(d / 12); }

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const G = geom(), C = colors;
  g.fillStyle = C.panel; g.fillRect(0, 0, W, H);

  // 琴鍵列
  for (let m = Math.floor(G.lo) - 1; m <= Math.ceil(G.hi) + 1; m++) {
    const y = G.y(m) - G.rowH / 2;
    const pc = ((m % 12) + 12) % 12;
    const black = [1, 3, 6, 8, 10].includes(pc);
    g.fillStyle = black ? C["lane-k"] : C.lane;
    g.fillRect(KEYW, y, W - KEYW, G.rowH + 0.5);
    if (pc !== 0 && !black && G.rowH >= 15) {
      g.fillStyle = C.muted; g.globalAlpha = 0.55; g.font = "10px ui-monospace, Consolas, monospace"; g.textBaseline = "middle";
      g.fillText(noteName(m), 8, G.y(m)); g.globalAlpha = 1;
    }
    if (pc === 0) {
      g.fillStyle = C.line; g.fillRect(KEYW, y + G.rowH - 1, W - KEYW, 1);
      g.fillStyle = C.muted; g.font = "11px ui-monospace, Consolas, monospace"; g.textBaseline = "middle";
      g.fillText(noteName(m), 6, G.y(m));
    }
  }
  g.fillStyle = C.panel; g.fillRect(0, 0, KEYW, TOP);
  g.fillStyle = C.line; g.fillRect(KEYW - 1, TOP, 1, H - TOP);

  // 卷軸區域裁切，避免音符蓋到琴鍵欄
  g.save(); g.beginPath(); g.rect(KEYW, TOP, W - KEYW, H - TOP); g.clip();

  // 時間格線
  const t0 = Math.ceil(G.left), t1 = G.left + S.zoom;
  g.font = "10px ui-monospace, Consolas, monospace"; g.textBaseline = "alphabetic";
  for (let s = Math.max(0, t0); s <= t1; s++) {
    const x = G.x(s);
    g.fillStyle = C.shade; g.fillRect(x, TOP, 1, H - TOP);
    if (s % 5 === 0) { g.fillStyle = C.muted; g.fillText(fmt(s, 0), x + 3, H - 4); }
  }

  // A–B 循環
  if (S.loopA != null) {
    const xa = G.x(S.loopA), xb = S.loopB != null ? G.x(S.loopB) : G.x(cur());
    g.fillStyle = C.melody; g.globalAlpha = 0.08; g.fillRect(xa, TOP, xb - xa, H - TOP); g.globalAlpha = 1;
    g.fillStyle = C.melody; g.fillRect(xa, TOP, 1.5, H - TOP);
    if (S.loopB != null) g.fillRect(xb, TOP, 1.5, H - TOP);
  }

  // 原唱音符（區塊）
  const blocks = S.melMode !== "curve", curveOnly = S.melMode === "curve", blocksOnly = S.melMode === "blocks";
  if (blocks) for (const n of S.notes) {
    if (n.e < G.left || n.s > t1) continue;
    const m = n.m + S.key, x0 = G.x(n.s), x1 = G.x(n.e), y = G.y(m);
    const active = G.t >= n.s && G.t < n.e;
    g.fillStyle = C.melody; g.globalAlpha = blocksOnly ? (active ? 0.95 : 0.6) : (active ? 0.5 : 0.22);
    roundRect(g, x0, y - G.rowH * 0.42, Math.max(2, x1 - x0 - (blocksOnly ? 2 : 0)), G.rowH * 0.84, 3); g.fill();
    g.globalAlpha = 1;
    if (x1 - x0 > (blocksOnly ? 20 : 30) && G.rowH > 11) {
      g.fillStyle = blocksOnly ? C.panel : C.ink; g.font = `${blocksOnly ? "600 " : ""}10px ui-monospace, Consolas, monospace`; g.textBaseline = "middle";
      g.fillText(noteName(m), x0 + 4, y);
    }
  }

  // 原唱音高曲線（原聲）
  if (S.pitch && !blocksOnly) {
    const hop = S.pitch.hop, a = Math.max(0, Math.floor(G.left / hop)), b = Math.min(S.pitch.midi.length - 1, Math.ceil(t1 / hop));
    g.strokeStyle = C.melody; g.lineWidth = curveOnly ? 2.6 : 1.6; g.beginPath();
    let pen = false;
    for (let i = a; i <= b; i++) {
      const v = S.pitch.midi[i];
      if (isNaN(v)) { pen = false; continue; }
      const x = G.x(i * hop), y = G.y(v + S.key);
      pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true;
    }
    g.stroke();
  }

  // 選取的錄音
  if (S.take && S.take.pitch && S.take.pitch.midiArr) {
    const p = S.take.pitch, arr = p.midiArr;
    const a = Math.max(0, Math.floor((G.left - p.t0) / p.hop)), b = Math.min(arr.length - 1, Math.ceil((t1 - p.t0) / p.hop));
    drawVoice(g, G, i => p.t0 + i * p.hop, i => arr[i], a, b, 1.8, 0.75, false, S.take.octave || 0);
  }
  // 即時麥克風
  if (window.DUET) DUET.drawPeer(g, G);
  if (S.live.length) drawVoice(g, G, i => S.live[i].t, i => S.live[i].m ?? NaN, 0, S.live.length - 1, 2.6, 1, true);

  // 旋律上的逐字歌詞
  S.charHits = [];
  if (S.showLyr) drawCharLyrics(g, G, t1);

  g.restore();

  // 歌詞標記
  g.fillStyle = C.panel; g.fillRect(KEYW, 0, W - KEYW, TOP);
  g.fillStyle = C.line; g.fillRect(KEYW, TOP - 1, W - KEYW, 1);
  g.font = "12px " + getComputedStyle(document.body).fontFamily; g.textBaseline = "middle";
  S.lineHits = [];
  for (const l of S.lines) {
    if (l.end < G.left || l.t > t1) continue;
    const x = G.x(l.t);
    S.lineHits.push({ x, line: l });
    const handle = S.editLyr || S.dragLyr;
    const held = drag && drag.kind === "line" && drag.line === l;
    g.fillStyle = handle ? C.melody : C.muted;
    g.fillRect(x - (handle ? 1 : 0), 2, handle ? 3 : 1, TOP - 4);
    if (held) { g.globalAlpha = 0.35; g.fillRect(x - 0.5, TOP, 1, H - TOP); g.globalAlpha = 1; }   // 拖曳中：往下畫一條參考線對旋律
    g.fillStyle = C.muted;
    g.save(); g.beginPath(); g.rect(x, 0, Math.max(0, G.x(l.end) - x + 40), TOP); g.clip();
    g.fillText(l.text, x + 4, TOP / 2); g.restore();
  }

  // 播放線
  const px = G.x(G.t);
  g.fillStyle = C.ink; g.fillRect(px - 0.75, 0, 1.5, H);

  updateHud(G.t);
}
function noteAt(t, near = 0) {
  let best = null, bd = Infinity;
  for (const n of S.notes) {
    if (t >= n.s - 0.04 && t < n.e) return n;
    const d = t < n.s ? n.s - t : t - n.e;
    if (d < bd) { bd = d; best = n; }
  }
  return bd <= near ? best : null;   // 字不在任何音符上時，用附近的音符決定高度
}
function drawCharLyrics(g, G, t1) {
  const C = colors;
  const fs = Math.round(S.lyrSize || 18);
  g.font = `${fs}px ${getComputedStyle(document.documentElement).getPropertyValue("--lyric")}`;
  g.textBaseline = "alphabetic"; g.textAlign = "center"; g.lineJoin = "round";
  const placed = [];
  for (const l of S.lines) {
    if (!l.chars || l.end < G.left - 1 || l.t > t1 + 1) continue;
    l.chars.forEach((u, i) => {
      if (isPunct(u.c) || u.t < G.left - 1 || u.t > t1 + 1) return;
      const n = noteAt(u.t + 0.02, 0.8);
      const m = n ? n.m + S.key : refAt(u.t + 0.05);
      const x = G.x(u.t) + (u.c.length === 1 ? fs * 0.5 : 0);
      let y = isNaN(m) ? TOP + fs + 4 : Math.max(TOP + fs + 2, G.y(m) - G.rowH * 0.42 - 4);
      const half = g.measureText(u.c).width / 2 + 1;
      // 兩個字靠太近會疊在一起：先往上錯開，上面沒空間（會被頂端的句子列蓋住）就改往音符下方放。
      // 2.4.2：以前最多往上疊三層，高音的字會被推出畫面而「消失」
      const hit = yy => placed.some(b => x - half < b.x1 && x + half > b.x0 && Math.abs(b.y - yy) < fs * 0.9);
      if (hit(y)) {
        const top = TOP + fs + 2, bot = G.H - 6, step = fs + 2;
        const tries = [y - step, y - 2 * step, y + step + G.rowH, y + 2 * step + G.rowH, y - 3 * step, y + 3 * step + G.rowH]
          .filter(v => v >= top && v <= bot);
        const free = tries.find(v => !hit(v));
        if (free != null) y = free;
      }
      placed.push({ x0: x - half, x1: x + half, y });
      const sung = S.charColor && G.t >= u.t;
      g.lineWidth = 3.5; g.strokeStyle = C.panel; g.strokeText(u.c, x, y);
      g.fillStyle = sung ? C.melody : C.ink; g.fillText(u.c, x, y);
      const w = g.measureText(u.c).width;
      S.charHits.push({ x0: x - w / 2 - 3, x1: x + w / 2 + 3, y0: y - fs, y1: y + 4, line: l, i });
      if (S.editLyr) { g.fillStyle = C.melody; g.fillRect(G.x(u.t) - 0.5, y + 2, 1, 5); }
    });
  }
  g.textAlign = "left";
}
function drawVoice(g, G, tAt, mAt, a, b, width, alpha, liveMode, octave = 0) {
  // 你和原唱可能差八度（例如男生唱女生的 KEY）。有原唱音的地方換算到原唱的八度；
  // 原唱沒有音的空檔（句尾拖長、換氣前後）沿用上一次的換算，不會掉到畫面外變成垂直線。
  g.lineWidth = width; g.globalAlpha = alpha; g.lineCap = "round";
  let shift = liveMode ? (S.liveShift ?? 0) : octave * 12;
  let prev = null;
  const right = G.tx(G.W) + 1;
  for (let i = a; i <= b; i++) {
    const t = tAt(i);
    if (t < G.left - 1 || t > right) { prev = null; continue; }   // 畫面外的不用算
    const m = mAt(i);
    if (isNaN(m)) { prev = null; continue; }
    const ref = refAt(t);
    if (!isNaN(ref)) shift = 12 * Math.round((m - ref) / 12);
    const shown = m - shift;
    // 顏色：和評分一樣，前後 0.1 秒內有對到原唱的音（±50 音分）就算準
    let best = Infinity;
    for (const dt of [0, -0.05, 0.05, -0.1, 0.1]) {
      const r = refAt(t + dt);
      if (!isNaN(r)) best = Math.min(best, Math.abs(fold(m - r)));
      if (best <= 0.5) break;
    }
    const ok = best <= 0.5 || best === Infinity;
    // 一瞬間跳超過 3 個半音或中斷太久：斷開，不畫垂直的線
    if (prev && Math.abs(shown - prev.s) <= 3 && !(liveMode && t - prev.t > 0.12)) {
      g.strokeStyle = ok ? colors.voice : colors.bad;
      g.beginPath(); g.moveTo(G.x(prev.t), G.y(prev.s)); g.lineTo(G.x(t), G.y(shown)); g.stroke();
    }
    prev = { t, s: shown };
  }
  if (liveMode) S.liveShift = shift;
  g.globalAlpha = 1;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
function updateHud(t) {
  const ref = refAt(t);
  const parts = [`<span>目標</span><b>${isNaN(ref) ? "—" : noteName(ref)}</b>`];
  if (S.mic) {
    const m = S.liveNow;
    let txt = "—";
    if (m != null) {
      if (!isNaN(ref)) { const d = fold(m - ref) * 100; txt = `${noteName(ref + d / 100)} ${d >= 0 ? "+" : ""}${Math.round(d)}¢`; }
      else txt = noteName(m);
    }
    parts.push(`<span>你</span><b>${txt}</b>`);
  }
  const html = parts.join("");
  const hud = $("#hud");
  if (hud._last !== html) { hud.innerHTML = html; hud._last = html; }
}

function updateLyrics(t) {
  // 三行：上一句、正在唱的、下一句。正在唱的那句會一直留到下一句開始，時間不準時也不會跑掉看不到
  let i = -1;
  for (let k = 0; k < S.lines.length; k++) { if (S.lines[k].t <= t + 0.05) i = k; else break; }
  const now = i >= 0 ? S.lines[i] : null;
  const prev = i > 0 ? S.lines[i - 1] : null;
  const next = S.lines[i + 1] || null;
  const el = $("#lyr-now");
  const text = now ? now.text : "";
  const h = furiHTML(text, i), key = (h ? kanaSig() + "|" + i : "T") + text;
  if (el._t !== key) { for (const c of [$(".base", el), $(".fill", el)]) h ? (c.innerHTML = h) : (c.textContent = text); el._t = key; fitLyrNow(); }
  let p = now ? clamp((t - now.t) / Math.max(0.3, now.end - now.t), 0, 1) : 0;
  if (now && now.chars && now.chars.length) {   // 有逐字時間時，跟著每個字變色
    const u = now.chars, n = u.length;
    let k = 0; while (k < n && u[k].t <= t) k++;
    const nextT = k < n ? u[k].t : Math.max(now.end, (u[n - 1].t || now.t) + 0.3);
    const prevT = k > 0 ? u[k - 1].t : now.t;
    p = k === 0 ? 0 : clamp((k - 1 + clamp((t - prevT) / Math.max(0.05, nextT - prevT), 0, 1)) / n, 0, 1);
  }
  el.style.setProperty("--p", (S.charColor ? p * 100 : 0).toFixed(1) + "%");
  const five = !S.showMel || (window.LIVE && LIVE.on);   // 只看歌詞時、直播模式：一次顯示五行
  const more = five ? [["#lyr-next2", S.lines[i + 2] || null], ["#lyr-next3", S.lines[i + 3] || null]] : [];
  for (const [id, l] of [["#lyr-prev", prev], ["#lyr-next", next], ...more]) {
    const ll = l || (id === "#lyr-next" && !now ? S.lines[0] : null);
    const node = $(id), tx = ll ? ll.text : "";
    setLyrNode(node, tx, ll ? S.lines.indexOf(ll) : null);
  }
  if (window.DUET) DUET.tags(i);
}

/* 1.6.5：逐句調整的獨立視窗。歌詞和播放時間經由伺服器送給 /timing，那邊按的按鈕變成指令送回來 */
const TP = { owner: null, seq: -1, polling: false, lines: "", sent: null, last: 0, busy: false };
async function openTimingPopup() {
  if (!S.song) return;
  TP.owner ||= Math.random().toString(36).slice(2, 12).replace(/[^a-z0-9]/g, "x").padEnd(6, "x");
  TP.lines = ""; TP.sent = null;
  if (!TP.polling) tpPoll();
  // 桌面版：用練唱台自己的視窗開；瀏覽器（直播分享用視窗等）：開一個小視窗
  let ok = false;
  try { if (window.pywebview?.api?.open_timing) ok = await window.pywebview.api.open_timing(TP.owner); } catch (e) { console.error(e); }
  if (!ok) {
    const w = window.open(`/timing?owner=${TP.owner}`, "liantai-timing", "popup=yes,width=560,height=860");
    if (!w) return toast("視窗被瀏覽器擋下來了，請允許這個網站開啟彈出式視窗");
    try { w.focus(); } catch {}
  }
  toast("已開啟逐句調整視窗，可以拉到旁邊、調整大小", 3500);
}
$("#lv-pop").onclick = openTimingPopup;
async function tpPoll() {
  TP.polling = true;
  let idle = 0;
  while (TP.owner) {
    try {
      const r = await fetch(`/api/timing/cmds?owner=${TP.owner}&after=${TP.seq}`).then(x => x.json());
      TP.seq = r.seq;
      for (const c of r.cmds) { try { tpApply(c); } catch (e) { console.error(e); } }
      if (r.alive || r.cmds.length) idle = 0; else if (++idle > 4) break;   // 視窗關掉約一分鐘後停止
    } catch { await new Promise(res => setTimeout(res, 2000)); }
  }
  TP.polling = false;
}
function tpNow(c) {   // 按下按鈕那一刻的播放位置（扣掉傳送的時間）
  const lag = S.playing ? Math.max(0, (Date.now() - (c.at || Date.now())) / 1000) * S.speed : 0;
  return Math.max(0, cur() - lag - 0.08 * S.speed);
}
function tpApply(c) {
  if (c.a === "toggle") return S.playing || S.wantPlay ? pause() : play();
  if (c.a === "seekrel") return seek(cur() + (+c.d || 0));
  const l = S.lines[c.i];
  if (!l || l.text !== c.text) { TP.lines = ""; return toast("歌詞剛剛有變動，調整視窗已更新，請再按一次"); }
  if (c.a === "play") { seek(Math.max(0, l.t - 1)); if (!S.playing) play(); return; }
  if (c.a === "now") c.from ? shiftFrom(c.i, tpNow(c)) : shiftLine(l, tpNow(c));
  else if (c.a === "nudge") c.from ? shiftFrom(c.i, l.t + (+c.d || 0)) : shiftLine(l, l.t + (+c.d || 0));
  else return;
  saveLyricsSoon();   // 在獨立視窗調整的自動儲存
  setTimeout(tpSync, 30);   // 馬上把新的時間送回調整視窗
}
setInterval(tpSync, 500);   // 練唱視窗被蓋住、畫面暫停更新時也持續同步
function tpSync() {
  if (!TP.owner || TP.busy) return;
  const now = performance.now();
  const body = { owner: TP.owner };
  const active = !$("#view-practice").hidden && S.song;
  const lines = active ? JSON.stringify(S.lines.map(l => [l.t, l.text])) : "[]";
  if (lines !== TP.lines) { body.lines = JSON.parse(lines); body.title = active ? (S.song.title || "") : ""; TP.lines = lines; }
  const t = active ? cur() : 0, playing = !!(active && S.playing), rate = S.speed || 1;
  const p = TP.sent;
  const drift = p ? Math.abs(t - (p.t + (p.playing ? (Date.now() - p.at) / 1000 * p.rate : 0))) : 1;
  if (!body.lines && p && p.playing === playing && p.rate === rate && drift < 0.15 && now - TP.last < 5000) return;
  Object.assign(body, { t, playing, rate, at: Date.now() });
  TP.sent = { t, playing, rate, at: body.at }; TP.last = now; TP.busy = true;
  fetch("/api/timing/state", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .catch(() => { TP.lines = ""; }).finally(() => { TP.busy = false; });
}

/* 1.4.3：直播歌詞（/overlay）同步。把目前的歌、歌詞和播放時間送給本機伺服器，直播畫面再來讀 */
const OV = { last: 0, sent: null, lines: "", busy: false };
function overlaySync() {
  const now = performance.now();
  const active = !$("#view-practice").hidden && S.song;
  const t = active ? Math.max(0, cur() - (window.DUET ? DUET.lag() : 0)) : 0;   // 合唱時直播那一路比較晚，歌詞跟著晚
  const st = { sid: active ? S.song.id : null, playing: !!(active && S.playing), rate: S.speed || 1, color: !!S.charColor, key: active ? S.key : 0 };
  const prev = OV.sent;
  const changed = !prev || prev.sid !== st.sid || prev.playing !== st.playing || prev.rate !== st.rate || prev.color !== st.color || prev.key !== st.key
    || Math.abs(t - (prev.t + (prev.playing ? (now - prev.at) / 1000 * prev.rate : 0))) > 0.25;
  if (OV.busy || (!changed && now - OV.last < (st.playing ? 2000 : 5000))) return;
  const body = { ...st, t, title: active ? S.song.title : "", artist: active ? S.song.artist || "" : "" };
  if (active) {
    const lines = JSON.stringify(S.lines.map(l => ({ t: l.t, end: l.end, text: l.text, c: (l.chars || []).map(c => c.t), r: kanaSegs(l.text, S.lines.indexOf(l)) })));
    if (lines !== OV.lines) { body.lines = JSON.parse(lines); OV.lines = lines; }
  } else OV.lines = "";
  OV.busy = true; OV.last = now; OV.sent = { ...st, t, at: now };
  fetch("/api/overlay", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .catch(() => { OV.lines = ""; }).finally(() => { OV.busy = false; });
}

/* 直播歌詞設定視窗 */
const OVO = Object.assign({ info: "off" }, store.get("overlayOpts", { lines: "2", size: 56, pos: "bottom", align: "center", font: "huninn", color: "#f0a04a", bg: "none" }));
function overlayUrl() {
  const q = new URLSearchParams({ lines: OVO.lines, size: OVO.size, pos: OVO.pos, align: OVO.align, font: OVO.font || "huninn", color: OVO.color.replace("#", ""), bg: OVO.bg, info: OVO.info || "off" });
  return `${location.origin}/overlay?${q}`;
}
function syncOverlayDlg() {
  for (const k of ["lines", "size", "pos", "align", "font", "color", "bg", "info"]) $("#ov-" + k).value = OVO[k] || $("#ov-" + k).value;
  $("#ov-size-v").textContent = OVO.size;
  $("#ov-url").value = overlayUrl();
}
for (const k of ["lines", "size", "pos", "align", "font", "color", "bg", "info"]) {
  $("#ov-" + k).addEventListener("input", e => { OVO[k] = k === "size" ? +e.target.value : e.target.value; store.set("overlayOpts", OVO); syncOverlayDlg(); });
}
$("#ov-open").onclick = () => { syncOverlayDlg(); $("#overlay-dlg").hidden = false; };
$("#ov-close").onclick = () => { $("#overlay-dlg").hidden = true; };
$("#overlay-dlg").addEventListener("click", e => { if (e.target.id === "overlay-dlg") $("#ov-close").click(); });
$("#ov-copy").onclick = async () => {
  const url = overlayUrl();
  try { await navigator.clipboard.writeText(url); }
  catch { const i = $("#ov-url"); i.focus(); i.select(); document.execCommand("copy"); }
  toast("已複製網址，到 OBS 新增「瀏覽器」來源貼上即可", 2500);
};
$("#ov-preview").onclick = async () => {
  try { await api("/api/open-overlay", { json: { query: overlayUrl().split("?")[1] } }); }
  catch (e) { toast(e.message); }
};

let lastTimeText = "";
function frame() {
  if (S.playing) {
    const t = cur();
    if (S.loopA != null && S.loopB != null && t >= S.loopB) { S.t = S.loopA; S.live = []; JG.done.clear(); play(); if (S.rec) splitRecording(); }
    else if (t >= S.dur) { pause(); S.t = S.dur; queueAtEnd(); }
    S.dirty = true;
  }
  micFrame();
  setlistTick(S.playing ? cur() : 0);
  if (S.playing) queuePrefetch(cur());
  tpSync();
  overlaySync();
  dragFollow();
  if (S.dirty && !$("#view-practice").hidden) {
    S.dirty = false;
    const t = cur();
    if (S.showMel && !document.body.classList.contains("live")) draw();   // 直播模式看不到旋律：不用畫
    updateLyrics(t); updateCountdown(t);
    const tt = `${fmt(t)} / ${fmt(S.dur || 0, 0)}`;
    if (tt !== lastTimeText) { $("#time").textContent = tt; lastTimeText = tt; }
    if (document.activeElement !== $("#seek")) $("#seek").value = String(t);
  }
  requestAnimationFrame(frame);
}
new ResizeObserver(() => (S.dirty = true)).observe(cv);

/* 卷軸操作：一般模式點一下跳到該時間；調整模式可拖曳句子標記與每個字 */
var drag = null;   // var：draw() 會讀它，初始化順序不影響
function hitTest(x, y) {
  if (!S.editLyr && !S.dragLyr) return null;
  if (y <= TOP + 2) {
    let best = null;
    for (const h of S.lineHits || []) if (Math.abs(h.x - x) < 8 && (!best || Math.abs(h.x - x) < Math.abs(best.x - x))) best = h;
    if (best) return { kind: "line", line: best.line };
  }
  if (!S.editLyr) return null;   // 拖曳歌詞模式只拖句子標記；逐字調整要開「調整」
  for (const h of S.charHits || []) if (x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) return { kind: "char", line: h.line, i: h.i };
  return null;
}
cv.addEventListener("pointerdown", e => {
  const hit = hitTest(e.offsetX, e.offsetY);
  cv.setPointerCapture(e.pointerId);
  if (hit) {
    const G = geom();
    drag = { ...hit, startX: e.offsetX, t0: hit.kind === "line" ? hit.line.t : hit.line.chars[hit.i].t, moved: false, G,
             grab: hit.kind === "line" ? hit.line.t - G.tx(e.offsetX) : 0, lastX: e.offsetX };
    if (hit.kind === "char" && hit.line.autoChars) { hit.line.autoChars = false; }   // 移整句時，自動分配的逐字時間放開後重新依旋律分配
    return;
  }
  // 逐字調整時，只有點上方的句子列才會跳播放位置，免得拖字時一不小心動到歌曲時間
  if (S.editLyr && e.offsetY > TOP + 2) { drag = null; return; }
  drag = { kind: "seek" };
  seek(geom().tx(e.offsetX));
});
cv.addEventListener("pointermove", e => {
  if (!drag) {
    const h = hitTest(e.offsetX, e.offsetY);
    cv.style.cursor = h ? (h.kind === "line" ? "grab" : "ew-resize") : (S.editLyr && e.offsetY <= TOP + 2 ? "pointer" : "");
    return;
  }
  if (drag.kind === "seek") { if (!S.playing) seek(geom().tx(e.offsetX)); return; }
  const G = drag.G, dt = ((e.offsetX - drag.startX) / (G.W - KEYW)) * S.zoom;
  if (Math.abs(e.offsetX - drag.startX) > 2) drag.moved = true;
  drag.lastX = e.offsetX;
  const l = drag.line;
  if (drag.kind === "line") {
    dragLineTo(geom().tx(e.offsetX) + drag.grab);   // 用「現在」的卷軸位置換算：播放中卷軸在動也對得準
  } else {
    const u = l.chars, i = drag.i, idx = S.lines.indexOf(l);   // 2.4.2：少了 idx，拖一句的第一個或最後一個字會出錯而拉不動
    let lo = i > 0 ? u[i - 1].t + 0.03 : (idx > 0 ? S.lines[idx - 1].t + 0.1 : 0);
    let hi = i + 1 < u.length ? u[i + 1].t - 0.03 : (S.lines[idx + 1]?.t ?? 1e9) - 0.03;
    u[i].t = Math.round(clamp(drag.t0 + dt, lo, hi) * 100) / 100;
    if (i === 0) l.t = u[0].t;   // 第一個字就是這句的開始
  }
  S.dirty = true;
});
/* 拖曳整句：不能越過前後句（間隔至少 0.1 秒），逐字時間一起移動 */
function dragLineTo(t) {
  const l = drag.line, idx = S.lines.indexOf(l);
  const prevEnd = idx > 0 ? S.lines[idx - 1].t + 0.1 : 0;
  const nt = Math.max(prevEnd, Math.min(t, (S.lines[idx + 1]?.t ?? 1e9) - 0.1));
  const d = nt - l.t;
  l.t = Math.round(nt * 100) / 100;
  if (l.chars) l.chars.forEach(u => (u.t = Math.round((u.t + d) * 100) / 100));
  S.dirty = true;
}
/* 播放中按住不動：卷軸一直往前捲，標記要留在滑鼠底下 */
function dragFollow() {
  if (drag && drag.kind === "line" && S.playing && drag.moved) dragLineTo(geom().tx(drag.lastX) + drag.grab);
}
cv.addEventListener("pointerup", () => {
  const d = drag;
  drag = null;
  if (d && d.kind !== "seek" && d.moved) {
    setLineEnds();
    if (d.kind === "line" && d.line.autoChars) {
      const i = S.lines.indexOf(d.line);
      d.line.chars = distributeChars({ ...d.line, chars: null }, lineLimit(i));
    }
    commitLines(true);
    if (d.kind === "line" && !S.editLyr) toast(`「${d.line.text.slice(0, 12)}${d.line.text.length > 12 ? "…" : ""}」改從 ${fmt(d.line.t, 2)} 開始`, 2000);
  }
  S.dirty = true;
});
$("#edit-hint").addEventListener("click", () => ($("#edit-hint").hidden = true));
cv.addEventListener("dblclick", e => {
  const hit = hitTest(e.offsetX, e.offsetY);
  if (!hit || hit.kind !== "char") return;
  const box = (S.charHits || []).find(h => h.line === hit.line && h.i === hit.i);
  const inp = $("#char-edit");
  inp.value = hit.line.chars[hit.i].c;
  inp.style.left = Math.max(44, box.x0 - 10) + "px"; inp.style.top = Math.max(24, box.y0 - 6) + "px";
  inp.hidden = false; inp.focus(); inp.select();
  const done = ok => {
    inp.hidden = true; inp.onkeydown = inp.onblur = null;
    const v = inp.value.trim();
    if (!ok || !v || v === hit.line.chars[hit.i].c) return;
    const us = splitUnits(v);
    us.forEach((u, k) => (u.t = hit.line.chars[hit.i].t + k * 0.12));
    us[us.length - 1].sp = hit.line.chars[hit.i].sp;
    hit.line.chars.splice(hit.i, 1, ...us);
    hit.line.text = unitsText(hit.line.chars); hit.line.autoChars = false;
    commitLines(true);
  };
  inp.onkeydown = ev => { if (ev.key === "Enter") done(true); if (ev.key === "Escape") done(false); ev.stopPropagation(); };
  inp.onblur = () => done(true);
});
function setLineEnds() {
  S.lines.sort((a, b) => a.t - b.t);
  S.lines.forEach((l, i) => {
    const next = S.lines[i + 1]?.t ?? l.t + 6;
    let end = l.chars ? l.chars[l.chars.length - 1].t + 0.3 : l.t;
    for (const n of S.notes) if (n.s >= l.t - 0.1 && n.s < next) end = Math.max(end, n.e);
    l.end = Math.min(Math.max(end, l.t + 0.3), next + 0.5);
  });
}

document.addEventListener("keydown", e => {
  if ($("#view-practice").hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
  if (e.code === "Space") { e.preventDefault(); S.tap ? tapHit() : togglePlay(); }
  else if (e.code === "ArrowLeft") seek(cur() - 3);
  else if (e.code === "ArrowRight") seek(cur() + 3);
  // 2.3.3：九宮格 1／2／3 ＝ 上一句／這一句／下一句「從現在開始」（播放中邊聽邊對，暫停時也可以）
  // 只移那一句（後面的句子不跟著平移；撞到相鄰的句子才把它推開、間隔不變）；不管 NumLock 有沒有開都可以用
  else if (/^Numpad[123]$/.test(e.code) && !e.ctrlKey && !e.altKey && !e.metaKey && S.numLyr) {
    e.preventDefault();
    liveAdjust({ Numpad1: "prev", Numpad2: "cur", Numpad3: "next" }[e.code], null, true);   // 一句一句分別移動
  }
  else if (e.code === "Numpad5" && !e.ctrlKey && !e.altKey && !e.metaKey && S.numLyr) {   // 2.4.2：九宮格 5 ＝ 這個字對準
    e.preventDefault(); charAdjust();
  }
});

/* ------------------------------------------------------------ 設定 */
/* 2.3.0 儲存位置：歌曲庫、模型可以搬到別的磁碟 */
const gb = n => n == null ? "?" : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
let STORE = null;
async function loadStorage() {
  try {
    STORE = await api("/api/storage/location");
    const box = $("#loc-info"); box.innerHTML = "";
    for (const [k, name] of [["library", "歌曲庫"], ["models", "模型"]]) {
      const d = document.createElement("div");
      d.textContent = `${name}：${STORE[k]}（${gb(STORE[k + "_size"])}${STORE[k + "_free"] != null ? `，所在磁碟剩 ${gb(STORE[k + "_free"])}` : ""}）`;
      box.append(d);
    }
    if (STORE.library_missing) { const d = document.createElement("div"); d.className = "warn"; d.textContent = "找不到歌曲庫的資料夾（外接硬碟沒接上？）"; box.append(d); }
    const old = $("#storage-old"); old.innerHTML = "";
    for (const p of STORE.old) {
      const r = document.createElement("div"); r.className = "row";
      r.innerHTML = `<span class="hint"></span><button type="button" class="ghost danger">刪除舊位置</button>`;
      $("span", r).textContent = `搬移前的舊位置還留著：${p}`;
      $("button", r).onclick = async () => {
        if (!confirm(`確定新位置一切正常了嗎？\n將永久刪除舊位置：\n${p}\n刪除後無法復原。`)) return;
        try { await api("/api/storage/delete-old", { json: { path: p } }); toast("已刪除舊位置", 2500); loadStorage(); }
        catch (e) { toast(e.message); }
      };
      old.append(r);
    }
  } catch (e) { $("#loc-info").textContent = e.message; }
}
function stNeed() {
  if (!STORE) return;
  const need = ($("#st-lib").checked ? STORE.library_size : 0) + ($("#st-models").checked ? STORE.models_size : 0);
  const t = $("#st-target").value.trim();
  const dr = STORE.drives.find(d => t.toUpperCase().startsWith(d.path.toUpperCase()));
  $("#st-need").textContent = `需要約 ${gb(need)}` + (dr ? `，${dr.path} 剩 ${gb(dr.free)}${dr.free - need < 1e9 ? "（空間不夠）" : ""}` : "");
}
$("#st-open").onclick = async () => {
  await loadStorage();
  if (!STORE) return;
  $("#st-lib-l").textContent = `歌曲庫（${gb(STORE.library_size)}）`;
  $("#st-models-l").textContent = `模型（${gb(STORE.models_size)}，可選；分離、辨識用的 AI 模型）`;
  const box = $("#st-drives"); box.innerHTML = "";
  for (const d of STORE.drives) {
    const b = document.createElement("button"); b.type = "button"; b.className = "ghost";
    b.textContent = `${d.path}（剩 ${gb(d.free)}）`;
    b.onclick = () => { $("#st-target").value = `${d.path}雷虎練唱台資料`; stNeed(); };
    box.append(b);
  }
  $("#st-pick").hidden = !(window.pywebview && window.pywebview.api && window.pywebview.api.pick_folder);
  stNeed();
  document.body.appendChild($("#storage-dlg"));   // 疊在設定視窗上面
  $("#storage-dlg").hidden = false;
};
$("#st-pick").onclick = async () => {
  try { const p = await window.pywebview.api.pick_folder($("#st-target").value || ""); if (p) { $("#st-target").value = p; stNeed(); } }
  catch (e) { toast(String(e)); }
};
["st-lib", "st-models"].forEach(id => ($("#" + id).onchange = stNeed));
$("#st-target").oninput = stNeed;
$("#st-close").onclick = () => ($("#storage-dlg").hidden = true);
$("#st-adopt").onclick = async () => {
  const path = $("#st-target").value.trim();
  if (!path) return toast("請選擇已經有歌曲庫的資料夾");
  if (!confirm(`改用這個資料夾裡的歌曲庫（不會複製或刪除任何檔案）：\n${path}\n\n目前的歌曲庫會留在原處。確定嗎？`)) return;
  try {
    const r = await api("/api/storage/adopt", { json: { path } });
    toast(`已改用：${r.library}（${r.songs} 首）`, 5000);
    $("#storage-dlg").hidden = true; loadSongs(); loadStorage();
  } catch (e) { toast(e.message); }
};
$("#st-go").onclick = async () => {
  const target = $("#st-target").value.trim();
  if (!target) return toast("請選擇或輸入新的位置");
  if (!confirm(`開始搬移到：\n${target}\n\n搬移期間處理佇列會暫停、暫時不能練唱。確定開始？`)) return;
  try {
    await api("/api/storage/move", { json: { target, library: $("#st-lib").checked, models: $("#st-models").checked } });
    $("#storage-dlg").hidden = true; $("#settings").hidden = true;
    toast("開始搬移，進度在歌曲庫的處理清單", 4000); pollJobs();
  } catch (e) { toast(e.message); }
};

/* 2.3.0 設定分頁：一般／聲音輸出／直播／歌詞／處理品質／儲存空間／Claude（記住上次看的分頁） */
function setTab(name) {
  if (!$(`.set-pane[data-pane="${name}"]`)) name = "general";
  $$(".set-tabs [data-tab]").forEach(b => { const on = b.dataset.tab === name; b.classList.toggle("cur", on); b.setAttribute("aria-selected", on); });
  $$(".set-pane").forEach(p => (p.hidden = p.dataset.pane !== name));
  store.set("setTab", name);
  const pn = $(`.set-pane[data-pane="${name}"]`); if (pn) pn.scrollTop = 0;   // 視窗固定高度，分頁內容自己捲動
}
$$(".set-tabs [data-tab]").forEach(b => (b.onclick = () => setTab(b.dataset.tab)));
async function openSettings(focusUsage) {
  setTab(focusUsage === true ? "claude" : store.get("setTab", "general"));
  const [cfg, st] = await Promise.all([api("/api/config"), api("/api/status")]);
  $("#cfg-balance").value = cfg.balance_usd == null ? "" : cfg.balance_usd;
  renderUsage().then(() => { if (focusUsage === true) $("#usage").scrollIntoView({ block: "center" }); });
  $("#cfg-key").value = ""; $("#cfg-key").placeholder = cfg.has_key ? `已設定 ${cfg.anthropic_api_key || "（環境變數）"}` : "sk-ant-…";
  $("#cfg-model").value = cfg.claude_model;
  $("#cfg-whisper").value = cfg.whisper_model;
  $("#cfg-lang").value = cfg.lyrics_language || "";
  $("#cfg-tw").checked = !!cfg.convert_to_taiwan;
  $("#cfg-autorec").checked = !!cfg.auto_recognize_lyrics;
  $("#cfg-hotkeys").checked = cfg.global_hotkeys !== false;
  renderHotkeys();
  $("#cfg-font").value = cfg.font || "huninn";
  fillOutDevices(cfg.audio_out || "", cfg.monitor_out || "");
  $("#cfg-sep").value = cfg.separation_model;
  $("#cfg-kara").value = cfg.karaoke_model;
  $("#cfg-kq").value = cfg.karaoke_quality || "auto";
  $("#cfg-vq").value = cfg.vocal_quality || "auto";
  api("/api/status").then(st => {   // 2.3.7：沒有顯示卡時說明會改用標準模式
    if (st.modules && !st.modules.cuda) $("#qual-note").textContent = "這台電腦沒有偵測到可用的 NVIDIA 顯示卡，分離會自動改用標準模式（處理時會顯示原因）；裝好顯示卡和驅動後會自動改用高品質。多人輪流唱的歌，在練唱畫面「⋯ › 重新處理這首」選「合唱歌」。";
  }).catch(() => {});
  $("#cfg-pause-live").checked = cfg.pause_while_streaming !== false;
  $("#cfg-parallel").checked = !!cfg.parallel_separation && st.parallel_ok !== false;
  $("#cfg-parallel").disabled = st.parallel_ok === false;   // 顯示卡記憶體不到 10 GB：不啟用（反而比較慢）
  $("#cfg-parallel-note").textContent = st.parallel_ok === false
    ? (st.vram ? `這台電腦的顯示卡記憶體是 ${(st.vram / 1073741824).toFixed(0)} GB，不到 10 GB，同時分離反而比較慢，所以不啟用。` : "需要 10 GB 以上記憶體的顯示卡才能啟用。") : "";
  $("#cfg-kov").value = String(cfg.karaoke_overlap === 4 ? 4 : 2);
  $("#cfg-autofine").checked = cfg.auto_fine !== false;
  $("#cfg-pitch").value = cfg.pitch_model;
  const m = st.modules;
  const items = [["uvr", "AI 人聲分離"], ["crepe", "CREPE 音高"], ["whisper", "Whisper 歌詞辨識"], ["pedalboard", "高品質移調"], ["opencc", "台灣繁體轉換"], ["anthropic", "Claude 連線"], ["kana", "日文假名標音"], ["cuda", "顯示卡加速"]];
  $("#mods").innerHTML = items.map(([k, l]) => `<span class="chip ${m[k] ? "ok" : ""}">${m[k] ? "✓" : "✕"} ${l}</span>`).join("")
    + (st.cuda_note ? `<div class="hint" id="cuda-note"></div>` : "");
  if (st.cuda_note) $("#cuda-note").textContent = st.cuda_note;
  $("#settings").hidden = false;
  loadStorage();
  renderStorage();
}
async function renderStorage() {
  const gb = v => (v / 1e9).toFixed(1) + " GB";
  try {
    const r = await api("/api/storage");
    $("#storage-info").textContent = `歌曲庫 ${r.songs} 首，佔用 ${gb(r.bytes)}。` + (r.saving > 2e8
      ? `舊格式的檔案轉成 FLAC（無損，音質不變）並刪掉不需要的原始檔，大約可以省下 ${gb(r.saving)}。` : "檔案都已經是節省空間的格式。");
    $("#storage-compact").hidden = !(r.saving > 2e8);
  } catch { $("#storage-info").textContent = ""; }
}
$("#storage-compact").onclick = async () => {
  try { await api("/api/storage/compact", { method: "POST", json: {} }); toast("已開始轉換，進度顯示在歌曲庫上方；轉換時可以照常練唱", 4000); $("#storage-compact").hidden = true; pollJobs(); }
  catch (e) { toast(e.message); }
};
async function saveSettings(extra = {}) {
  try {
    await api("/api/config", { json: {
      anthropic_api_key: $("#cfg-key").value, claude_model: $("#cfg-model").value.trim(),
      whisper_model: $("#cfg-whisper").value, lyrics_language: $("#cfg-lang").value,
      convert_to_taiwan: $("#cfg-tw").checked, auto_recognize_lyrics: $("#cfg-autorec").checked, global_hotkeys: $("#cfg-hotkeys").checked, font: $("#cfg-font").value, audio_out: $("#cfg-out").value, monitor_out: $("#cfg-mon").value, separation_model: $("#cfg-sep").value.trim(),
      karaoke_model: $("#cfg-kara").value.trim(), karaoke_quality: $("#cfg-kq").value, vocal_quality: $("#cfg-vq").value, pause_while_streaming: $("#cfg-pause-live").checked, parallel_separation: $("#cfg-parallel").checked, karaoke_overlap: +$("#cfg-kov").value, auto_fine: $("#cfg-autofine").checked, pitch_model: $("#cfg-pitch").value,
      balance_usd: $("#cfg-balance").value.trim().replace(/^US\$|^\$/, ""), ...extra,
    } });
    applyFont($("#cfg-font").value);
    OUT_LABEL = $("#cfg-out").value; applySink();
    MON_LABEL = $("#cfg-mon").value;
    if (S.leadPrivate) setLeadPrivate(true, false);   // 裝置改了：重新接到新的裝置
    $("#settings").hidden = true; toast("設定已儲存"); pollJobs();
  } catch (e) { toast(e.message); }
}
async function fillOutDevices(saved, savedMon = "") {
  if (!("setSinkId" in AudioContext.prototype)) { $("#cfg-out").disabled = true; $("#cfg-out").title = "這個瀏覽器不支援選擇輸出裝置"; }
  const list = await outDevices().catch(() => []);
  for (const [sel, val, none] of [[$("#cfg-out"), saved, "系統預設"], [$("#cfg-mon"), savedMon, "（未設定）"]]) {
    const opts = [["", none], ...list.map(d => [d.label, d.label])];
    if (val && !list.some(d => d.label === val)) opts.push([val, `${val}（目前沒有連接）`]);
    sel.innerHTML = "";
    for (const [v, t] of opts) { const o = document.createElement("option"); o.value = v; o.textContent = t; sel.append(o); }
    sel.value = val;
  }
}
$("#cfg-upgrade").onclick = async () => {
  const b = $("#cfg-upgrade"); b.disabled = true;
  try {
    const r = await api("/api/upgrade-separation", { json: {} });
    toast(r.queued ? `已排入 ${r.queued} 首${r.unfinished ? `（其中 ${r.unfinished} 首是之前沒處理完的，會補做分離、旋律和歌詞）` : ""}，會在背景慢慢處理（直播中會暫停）` : "所有歌都已經是用高品質人聲模型處理的", 6000);
    pollJobs();
  } catch (e) { toast(e.message, 6000); }
  finally { b.disabled = false; }
};
$("#open-in-browser").onclick = () => api("/api/open-app", { method: "POST", json: {} })
  .then(r => { $("#settings").hidden = true; toast(r.app ? "已開啟分享用視窗；Discord 分享時選那個視窗，第一次用麥克風時按「允許」" : "已用瀏覽器開啟練唱台；Discord 分享時選那個瀏覽器視窗", 6000); })
  .catch(e => toast(e.message));
$("#btn-settings").onclick = openSettings;
$("#cfg-close").onclick = () => { hkStop(); $("#settings").hidden = true; };
$("#cfg-save").onclick = () => saveSettings();
$("#cfg-clear-key").onclick = () => { $("#cfg-key").value = ""; saveSettings({ anthropic_api_key: "", clear_key: true }); };
$("#settings").addEventListener("click", e => { if (e.target.id === "settings") { hkStop(); $("#settings").hidden = true; } });

/* ------------------------------------------------------------ 啟動 */
loadSongs().catch(e => toast(e.message));
pollJobs();
requestAnimationFrame(frame);

if (LIVE.on) setLive(true);   // 上次關掉時在直播模式，就直接進直播模式
