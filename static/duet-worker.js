"use strict";
/* 2.5.0 合唱：人聲的收、送、對齊。放在背景執行緒，畫面再忙也不會斷音。
   位置的算法：
     麥克風第 f 個取樣 →（麥克風時脈）→ 系統時間 →（扣掉這台電腦的收放延遲 D）→（播放時脈）→ 這個聲音是跟著「播放裝置的哪一刻」唱的
   所以送出去的每一包都標著「唱到歌曲第幾個取樣」，對方照位置播就會對齊，不受網路快慢影響。 */
const SR = 48000, PK = 240, HEAD = 24;   // 每包 5 毫秒、單聲道
const RATE = 160000;                     // 人聲用 Opus 低延遲模式壓縮（只多 2.5 毫秒），網路不好時也不會塞車；不能用時改傳沒壓縮的
const now = () => performance.now();

/* 音訊時脈和系統時脈的差：音訊程式只會被叫晚、不會被叫早，所以取最近幾秒的最大值 */
class Clock {
  constructor() { this.b = []; this.sr = SR; this.v = null; this.n = 0; }
  add(frame, t) {
    const d = frame / this.sr * 1000 - t, k = Math.floor(t / 500), last = this.b[this.b.length - 1];
    if (!last || last.k !== k) { this.b.push({ k, d }); while (this.b.length > 6) this.b.shift(); } else if (d > last.d) last.d = d;
    this.n++; this.v = this.b.reduce((m, x) => Math.max(m, x.d), -Infinity);
  }
}
const mic = new Clock(), out = new Clock();

/* 換取樣率／微調時間用的內插（16 點），位置剛好是整數時原樣通過 */
const TAPS = 16, PH = 256, SINC = (() => {
  const t = new Float32Array((PH + 1) * TAPS);
  for (let p = 0; p <= PH; p++) {
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - (TAPS / 2 - 1) - p / PH, w = 0.5 + 0.5 * Math.cos(Math.PI * x / (TAPS / 2));
      const v = Math.abs(x) < 1e-9 ? 1 : Math.abs(x) >= TAPS / 2 ? 0 : Math.sin(Math.PI * x) / (Math.PI * x) * w;
      t[p * TAPS + k] = v; sum += v;
    }
    for (let k = 0; k < TAPS; k++) t[p * TAPS + k] /= sum;
  }
  return t;
})();

const tx = { ring: new Float32Array(1 << 18), M: (1 << 18) - 1, w: null, from: 0, c: null, A: null, D: 60, mute: false, peak: 0 };
let dc = null, relay = false, seat = null, own = null, cal = null;
let song = { e: 0, shift: 0, from: 0 };      // 目前這一輪播放：歌曲位置 = 播放時脈的取樣編號 − shift
const peer = { out: null, off: null, rtt: null, p: [] };
const rx = { n: 0, lost: 0, next: null, age: [] };

function sample(m) {   // 麥克風第 m 個取樣（可以不是整數）
  const i = Math.floor(m), f = (m - i) * PH, p = Math.floor(f), g = f - p, a = p * TAPS, b = (p + 1) * TAPS;
  let s = 0;
  for (let k = 0; k < TAPS; k++) { const h = g ? SINC[a + k] + (SINC[b + k] - SINC[a + k]) * g : SINC[a + k]; if (h) s += tx.ring[(i - (TAPS / 2 - 1) + k) & tx.M] * h; }
  return s;
}
function onTap({ f, n, d }) {
  mic.add(n, now());
  if (tx.w == null || f !== tx.w) { if (tx.w != null) dbg.gap++; tx.from = f; tx.c = null; }          // 第一次、或中間有斷
  for (let k = 0; k < d.length; k++) { tx.ring[(f + k) & tx.M] = d[k]; const a = Math.abs(d[k]); if (a > tx.peak) tx.peak = a; }
  tx.w = f + d.length;
  if (cal) calFeed();
  pump();
}
function pump() {
  if (mic.v == null || out.v == null || out.n < 40) return;
  const sr = mic.sr, A = out.v - mic.v - tx.D;
  if (tx.A == null || Math.abs(A - tx.A) > 25) { if (tx.A != null) dbg.jump.push(Math.round(A - tx.A)); tx.A = A; tx.c = null; }   // 差太多（換裝置、音訊卡頓）：直接重新對準
  if (tx.c == null) tx.c = Math.ceil(((Math.max(tx.from + TAPS, tx.w - sr * 0.05)) / sr * 1000 + tx.A) * 48);
  for (;;) {
    const m0 = (tx.c / 48 - tx.A) / 1000 * sr, st = sr / SR;
    if (m0 + PK * st + TAPS / 2 + 1 > tx.w) break;
    const q = new Int16Array(PK);
    if (!tx.mute) for (let k = 0; k < PK; k++) { const v = sample(m0 + k * st); q[k] = v > 1 ? 32767 : v < -1 ? -32767 : Math.round(v * 32767); }
    emit(tx.c, q);
    tx.c += PK;
    tx.A += Math.max(-0.01, Math.min(0.01, A - tx.A));                      // 慢慢跟上時脈漂移（最多千分之二，聽不出音高變化）
  }
}
let seq = 0;
function emit(c, q) {
  if (own) own.postMessage({ e: 0, i: c, d: q });                           // 自己的聲音：給直播混音用
  const inSong = song.e && c + PK > song.from, tag = { e: inSong ? song.e : 0, i: inSong ? c - song.shift : 0, c, n: seq = (seq + 1) >>> 0 };
  if (!codec.on) return ship(1, tag, q);
  const f = new Float32Array(PK); for (let j = 0; j < PK; j++) f[j] = q[j] / 32768;
  const k = codec.ek++; codec.sent.set(k, tag); if (codec.sent.size > 200) codec.sent.delete(codec.sent.keys().next().value);   // 用自己的連續編號：編解碼器把時間當成連續的，跳號會對不回來
  try { const a = new AudioData({ format: "f32", sampleRate: SR, numberOfFrames: PK, numberOfChannels: 1, timestamp: k * 5000, data: f }); codec.enc.encode(a); a.close(); }
  catch (e) { codec.on = false; }                                           // 編碼器出錯：改傳沒壓縮的
}
function ship(type, tag, data) {
  const u = new ArrayBuffer(HEAD + data.byteLength), v = new DataView(u);
  v.setUint8(0, type); v.setUint16(2, tag.e, true); v.setUint32(4, tag.n, true); v.setFloat64(8, tag.c, true); v.setInt32(16, tag.i, true);
  new Uint8Array(u, HEAD).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  send(u);
}
/* 來回延遲超過 90 毫秒時不帶：頻寬有限、又有重傳，多帶反而塞車（實測 120 毫秒、掉包 1%：40 秒內斷音 0.02 秒，硬要帶會變 4.9 秒） */
/* 每一包都多帶上一包：網路偶爾掉一包時，下一包（5 毫秒後）就補回來了，不用等重傳 */
let last = null;
function shipOpus(t, b) {
  const old = last && last.t.n + 1 === t.n && last.t.e === t.e && last.t.c + PK === t.c && !(peer.rtt > 90) ? last.b : null;
  const u = new Uint8Array(2 + b.length + (old ? old.length : 0)); u[0] = b.length & 255; u[1] = b.length >> 8; u.set(b, 2); if (old) u.set(old, 2 + b.length);
  last = { t, b }; ship(4, t, u);
}
function send(u) {
  if (relay) { postMessage({ k: "tx", u }, [u]); return; }
  if (!dc || dc.readyState !== "open") return;
  if (dc.bufferedAmount > 12000) { dbg.full++; return; }   // 塞車時丟掉舊的，不要越積越慢
  try { dc.send(u); } catch {}
}

/* Opus 壓縮。啟動時自己先試一次：能不能用、會晚幾個取樣（通常是 120 個＝2.5 毫秒），之後標位置時扣掉 */
const dbg = { jump: [], skip: 0, dec: 0, full: 0, gap: 0 };   // 疑難排解用
const codec = { ok: false, on: false, enc: null, dec: null, lag: 0, ek: 0, dk: 0, sent: new Map(), tags: new Map() };
const ENC = { codec: "opus", sampleRate: SR, numberOfChannels: 1, bitrate: RATE, bitrateMode: "constant", opus: { frameDuration: 5000, application: "lowdelay", complexity: 9 } };
const DEC = { codec: "opus", sampleRate: SR, numberOfChannels: 1 };
const pcm = d => { const f = new Float32Array(d.numberOfFrames); d.copyTo(f, { planeIndex: 0, format: "f32-planar" }); d.close(); return f; };
async function codecTest() {
  try {
    if (!self.AudioEncoder || !self.AudioDecoder || !(await AudioEncoder.isConfigSupported(ENC)).supported) return;
    const out = [], x = new Float32Array(PK * 30); let bad = null;
    for (let k = PK * 10; k < PK * 14; k++) x[k] = (Math.random() - 0.5) * 0.6;
    const dec = new AudioDecoder({ output: d => { const t = d.timestamp; out.push([t, pcm(d)]); }, error: e => (bad = e) }); dec.configure(DEC);
    const enc = new AudioEncoder({ output: c => dec.decode(c), error: e => (bad = e) }); enc.configure(ENC);
    for (let k = 0; k < 30; k++) { const a = new AudioData({ format: "f32", sampleRate: SR, numberOfFrames: PK, numberOfChannels: 1, timestamp: k * 5000, data: x.slice(k * PK, (k + 1) * PK) }); enc.encode(a); a.close(); }
    await enc.flush(); await dec.flush(); enc.close(); dec.close();
    if (bad || out.length < 30 || out.some(([t, f], k) => k < 30 && (Math.abs(t - k * 5000) > 1000 || f.length !== PK))) return;
    const y = new Float32Array(PK * 32); out.forEach(([, f], k) => k < 32 && y.set(f, k * PK));
    let best = 0, at = 0, ex = 0, ey = 0; for (let k = 0; k < x.length; k++) { ex += x[k] * x[k]; ey += y[k] * y[k]; }
    for (let l = 0; l < 720; l++) { let c = 0; for (let k = PK * 10; k < PK * 14; k++) c += x[k] * (y[k + l] || 0); if (c > best) { best = c; at = l; } }
    if (best / Math.sqrt(ex * ey + 1e-12) < 0.7) return;
    codec.lag = at;
    codec.enc = new AudioEncoder({ error: () => { codec.on = false; }, output: c => { const k = Math.round(c.timestamp / 5000), t = codec.sent.get(k); if (!t) return; codec.sent.delete(k); const b = new Uint8Array(c.byteLength); c.copyTo(b); shipOpus({ ...t, c: t.c - codec.lag, i: t.i - codec.lag }, b); } });
    codec.enc.configure(ENC); mkDec(); codec.ok = true;
  } catch (e) { console.warn("合唱：不能用 Opus，改傳沒壓縮的聲音", e); }
  finally { postMessage({ k: "codec", ok: codec.ok, lag: codec.lag }); }
}
function mkDec() {
  dbg.dec++;
  codec.tags.clear(); codec.dk = 0;
  const me = codec.dec = new AudioDecoder({ error: () => { if (codec.dec === me) mkDec(); }, output: d => { const k = Math.round(d.timestamp / 5000), t = codec.tags.get(k), f = pcm(d); if (codec.dec !== me || !t) return; codec.tags.delete(k); play(t, f); } });
  codec.dec.configure(DEC);
}
codecTest();

/* 收：Opus 要照順序解。中間缺一包時先等它重傳，等到快來不及播了才放棄 */
const jb = { m: new Map(), next: null };
let seatAt = { off: 0, fv: null, song: false };        // 播放端現在的讀取位置（duet-seat 每 10 毫秒回報）
function due(t) {                                       // 這一包最晚什麼時候要用到（這台的系統時間，毫秒）
  if (out.v == null) return Infinity;
  if (t.e) return song.e === t.e ? (song.shift + t.i + seatAt.off) / 48 - out.v : 0;   // 不是現在這一輪的：不用等
  return seatAt.fv == null ? now() : (t.c - seatAt.fv) / 48 - out.v;
}
function drain() {
  while (jb.m.size) {
    const p = jb.m.get(jb.next);
    if (p) { jb.m.delete(jb.next); decode(p); jb.next = (jb.next + 1) >>> 0; continue; }
    let lo = null; for (const x of jb.m.values()) if (!lo || x.n < lo.n) lo = x;
    if (lo.n < jb.next || lo.n - jb.next > 400) { for (const k of [...jb.m.keys()]) if (k < lo.n) jb.m.delete(k); jb.next = lo.n; continue; }
    if (now() < due(lo) - (lo.n - jb.next) * 5 - 24) return;                  // 還有時間：等重傳
    rx.lost++; dbg.skip++; jb.next = (jb.next + 1) >>> 0;
  }
}
function decode(p) {
  if (!codec.dec) return;
  const k = codec.dk++; codec.tags.set(k, p);
  if (codec.tags.size > 200) return mkDec();                                   // 解碼器卡住了：重開一個
  try { codec.dec.decode(new EncodedAudioChunk({ type: "key", timestamp: k * 5000, duration: 5000, data: p.b })); } catch { mkDec(); }
}
function play(t, f) { if (seat) seat.postMessage({ e: t.e, i: t.e ? t.i : t.c, d: f }, [f.buffer]); }
function onData(u) {
  if (!(u instanceof ArrayBuffer) || u.byteLength < 8) return;
  const v = new DataView(u), t = v.getUint8(0);
  if ((t === 1 && u.byteLength === HEAD + PK * 2) || (t === 4 && u.byteLength > HEAD && u.byteLength < 1400)) {
    const p = { e: v.getUint16(2, true), n: v.getUint32(4, true), c: v.getFloat64(8, true), i: v.getInt32(16, true) };
    if (!Number.isFinite(p.c)) return;
    rx.n++;
    if (peer.out != null && peer.off != null) rx.age.push(now() + peer.off - ((p.c + PK) / 48 - peer.out));   // 從「跟著唱的那一刻」到現在過了多久
    if (t === 1) {
      if (rx.next != null && p.n > rx.next && p.n - rx.next < 400) rx.lost += p.n - rx.next; else if (rx.next != null && p.n < rx.next && rx.lost) rx.lost--;   // 晚到但有到
      if (rx.next == null || p.n >= rx.next || rx.next - p.n > 400) rx.next = p.n + 1;
      const q = new Int16Array(u, HEAD), f = new Float32Array(PK); for (let k = 0; k < PK; k++) f[k] = q[k] / 32768; play(p, f); return;
    }
    if (jb.next == null || Math.abs(p.n - jb.next) > 400) { jb.m.clear(); jb.next = p.n; }
    const b = new Uint8Array(u, HEAD), L = b[0] | b[1] << 8; if (!L || 2 + L > b.length) return;
    if (p.n - 1 >= jb.next && !jb.m.has(p.n - 1) && b.length > 2 + L) jb.m.set(p.n - 1, { e: p.e, n: p.n - 1, c: p.c - PK, i: p.i - PK, b: b.subarray(2 + L) });   // 上一包沒到：用這一包帶來的
    if (p.n >= jb.next) { p.b = b.subarray(2, 2 + L); jb.m.set(p.n, p); }      // 比 next 小的＝太晚了，已經放棄
    drain();
  } else if (t === 2 && u.byteLength === 24) {
    const r = new ArrayBuffer(32), w = new DataView(r);
    w.setUint8(0, 3); w.setFloat64(8, v.getFloat64(8, true), true); w.setFloat64(16, now(), true); w.setFloat64(24, out.v ?? NaN, true); send(r);
    const o = v.getFloat64(16, true); if (!Number.isNaN(o)) peer.out = o;
  } else if (t === 3 && u.byteLength === 32) {
    const t3 = now(), t1 = v.getFloat64(8, true), t2 = v.getFloat64(16, true), o = v.getFloat64(24, true), rtt = t3 - t1;
    if (!Number.isNaN(o)) peer.out = o;
    if (!(rtt >= 0 && rtt < 5000)) return;
    peer.p.push({ rtt, off: t2 - (t1 + t3) / 2, t: t3 });
    while (peer.p.length > 40 || (peer.p[0] && t3 - peer.p[0].t > 20000)) peer.p.shift();
    const s = [...peer.p].sort((a, b) => a.rtt - b.rtt), k = s.slice(0, Math.max(1, Math.min(4, s.length)));
    peer.off = k.reduce((x, y) => x + y.off, 0) / k.length; peer.rtt = s[Math.floor(s.length / 2)].rtt;
  }
}
function ping() { const u = new ArrayBuffer(24), v = new DataView(u); v.setUint8(0, 2); v.setFloat64(8, now(), true); v.setFloat64(16, out.v ?? NaN, true); send(u); }
setInterval(ping, 400);
const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
/* 對方的聲音多久會到：每半秒記一次「一般」和「最慢」，再看最近 10 秒裡多數時候的情況，載入歌曲那種一下子的卡頓不會影響 */
let keep = [];
setInterval(() => {
  const x = rx.age.sort((p, q) => p - q); rx.age = [];
  if (x.length > 30) { keep.push([pct(x, .5), x[x.length - 1]]); if (keep.length > 20) keep.shift(); }
  const col = (i, p) => pct(keep.map(k => k[i]).sort((p, q) => p - q), p);
  postMessage({ k: "st", t: now(), rtt: peer.rtt, off: peer.off, outV: out.v, outN: out.n, micV: mic.v, peerOut: peer.out,
    age: keep.length >= 2 ? { p50: col(0, .5), hi: col(1, .6) } : null, n: rx.n, lost: rx.lost, peak: tx.peak, up: up.n, opus: codec.on, lag: codec.lag, dbg });
  tx.peak = 0; rx.n = 0; rx.lost = 0;
}, 500);

/* ------------------------------------------------------------ 直播用：把混好的聲音送到本機伺服器，OBS 的瀏覽器來源再來拿 */
const up = { q: [], busy: false, n: 0, late: 0, last: 0 };   // late：這個混音的內容比歌曲晚幾毫秒播
function onMix({ f, sr, d }) {
  if (out.v == null) return;
  if (!up.n && now() - up.last < 1000) return;               // OBS 沒開：一秒問一次就好
  const due = performance.timeOrigin + f / sr * 1000 - out.v + up.late;
  const h = new ArrayBuffer(32), v = new DataView(h);
  v.setUint32(0, 0x4C445432, true); v.setUint32(4, up.n ? d.length / 3 : 0, true); v.setFloat32(8, sr, true); v.setFloat64(16, due, true); v.setFloat64(24, f, true);
  up.q.push(up.n ? [h, d.buffer] : [h]);   // 標頭和聲音放在一起，丟舊的時不會只剩一半
  if (up.q.length > 200) up.q.splice(0, 100);
  flush();
}
async function flush() {
  if (up.busy || !up.q.length) return;
  up.busy = true; up.last = now();
  const body = new Blob(up.q.flat()); up.q = [];
  try { const r = await fetch("/api/duet/live", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body }); up.n = r.ok ? (await r.json()).n : 0; }
  catch { up.n = 0; }
  up.busy = false;
  if (up.q.length) flush();
}

/* ------------------------------------------------------------ 校正：放出幾聲短音，看麥克風隔多久收到 */
function calFeed() {
  const sr = mic.sr, A0 = out.v - mic.v, end = (tx.w / sr * 1000 + A0);
  if (end < cal.until) return;
  const c = cal; cal = null;
  const h = c.chirp, L = Math.round(0.6 * SR), acc = new Float32Array(L), each = [];
  for (const t of c.at) {
    const c0 = Math.round(t * SR), seg = new Float32Array(L + h.length);
    for (let k = 0; k < seg.length; k++) seg[k] = sample(((c0 + k) / 48 - A0) / 1000 * sr);
    const y = new Float32Array(L); let best = 0, at = 0;
    for (let l = 0; l < L; l++) { let s = 0; for (let k = 0; k < h.length; k++) s += seg[l + k] * h[k]; y[l] = Math.abs(s); acc[l] += y[l]; if (y[l] > best) { best = y[l]; at = l; } }
    each.push(at);
  }
  let best = 0, at = 0; for (let l = 0; l < L; l++) if (acc[l] > best) { best = acc[l]; at = l; }
  const med = Float32Array.from(acc).sort()[L >> 1] || 1e-9, agree = each.filter(x => Math.abs(x - at) < 48 * 1.5).length;
  postMessage({ k: "cal", ms: at / 48, ratio: best / med, agree, of: c.at.length });
}

onmessage = ({ data: m }) => {
  if (m.k === "dc") { const d = dc = m.dc; d.binaryType = "arraybuffer"; d.onmessage = e => onData(e.data); d.onclose = () => { if (dc === d) dc = null; }; }
  else if (m.k === "relay") relay = m.on;
  else if (m.k === "rx") onData(m.u);
  else if (m.k === "nolink") { dc = null; peer.p = []; peer.off = peer.rtt = peer.out = null; rx.next = null; keep = []; jb.m.clear(); jb.next = null; codec.on = false; }
  else if (m.k === "opus") codec.on = !!m.on && codec.ok;
  else if (m.k === "tap") { mic.b = []; mic.v = null; mic.sr = m.sr; tx.w = null; tx.c = null; m.port.onmessage = e => onTap(e.data); }
  else if (m.k === "seat") { out.b = []; out.v = null; out.n = 0; out.sr = m.sr; seat = m.port; seat.onmessage = e => { const d = e.data; out.add(d.n, now()); seatAt = d; if (jb.m.size) drain(); }; }
  else if (m.k === "own") own = m.port;
  else if (m.k === "mix") m.port.onmessage = e => onMix(e.data);
  else if (m.k === "late") up.late = m.ms;
  else if (m.k === "D") tx.D = m.ms;
  else if (m.k === "mute") tx.mute = m.on;
  else if (m.k === "song") song = { e: m.e, shift: m.shift || 0, from: m.from || 0 };
  else if (m.k === "cal") cal = { at: m.at, chirp: m.chirp, until: (m.at[m.at.length - 1] + 0.7) * 1000 };
  else if (m.k === "clock") postMessage({ k: "clock", t: m.t, w: now() });
};
