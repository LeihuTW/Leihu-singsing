/* 2.5.0 合唱：在音訊執行緒上跑的三個小程式
   duet-tap ：收麥克風，每 256 個取樣送一次給背景執行緒
   duet-seat：播放對方的聲音。每一包都帶著「唱到歌曲第幾個取樣」，照這個位置播，所以對齊不受網路快慢影響
   duet-mix ：直播用的混音（伴奏＋對方＋自己），送去給 OBS 的瀏覽器來源
   人聲一律用 48000 Hz 計算位置；播放裝置不是 48000 Hz 時在這裡換算。 */
const R48 = 48000;

class DuetTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.b = new Float32Array(256); this.n = 0; this.f = 0; this.p = null; this.dead = false;
    this.port.onmessage = e => { if (e.data.port) this.p = e.data.port; if (e.data.close) this.dead = true; };
  }
  process(inputs) {
    if (this.dead) return false;
    const ch = inputs[0] && inputs[0][0], len = ch ? ch.length : 128;
    if (!this.n) this.f = currentFrame;
    if (ch) this.b.set(ch, this.n); else this.b.fill(0, this.n, this.n + len);
    this.n += len;
    if (this.n >= this.b.length) {
      if (this.p) { const d = this.b; this.p.postMessage({ f: this.f, n: currentFrame, d }, [d.buffer]); this.b = new Float32Array(256); }
      this.n = 0;
    }
    return true;
  }
}
registerProcessor("duet-tap", DuetTap);

/* 環形緩衝：每個取樣都記著自己的位置，沒收到的就是「缺」，不會播到舊資料 */
class Ring {
  constructor(bits) {
    this.M = (1 << bits) - 1; this.d = new Float32Array(1 << bits); this.t = new Int32Array(1 << bits).fill(-1);
    this.e = 0; this.head = -Infinity;
  }
  reset(e) { this.e = e; this.t.fill(-1); this.head = -Infinity; }
  put(i, s) {
    const M = this.M, g = s instanceof Int16Array ? 1 / 32768 : 1;
    for (let k = 0; k < s.length; k++) { const p = i + k; if (p < 0) continue; const j = p & M; this.d[j] = g * s[k]; this.t[j] = p | 0; }
    if (i + s.length > this.head) this.head = i + s.length;
  }
  at(p) {   // 取某個位置的聲音（位置可以不是整數）；缺資料回傳 null
    const M = this.M, i = Math.floor(p), f = p - i, t = this.t, d = this.d;
    if (f < 1e-6) return t[i & M] === (i | 0) ? d[i & M] : null;
    if (t[(i - 1) & M] !== ((i - 1) | 0) || t[i & M] !== (i | 0) || t[(i + 1) & M] !== ((i + 1) | 0) || t[(i + 2) & M] !== ((i + 2) | 0)) return null;
    const a = d[(i - 1) & M], b = d[i & M], c = d[(i + 1) & M], e = d[(i + 2) & M];
    return b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - e + f * (3 * (b - c) + e - a)));
  }
}
/* 缺資料時把最後的聲音在 2 毫秒內淡掉，資料回來再淡入，不會有喀聲 */
class Reader {
  constructor() { this.g = 0; this.last = 0; this.miss = 0; this.play = 0; }
  out(v, count) {
    if (v !== null) { this.g = Math.min(1, this.g + 1 / 96); this.last = v; if (count) this.play++; return v * this.g; }
    if (count) { this.miss++; this.play++; }
    this.g = Math.max(0, this.g - 1 / 96);
    return this.last * this.g;
  }
}

const XF = 480;   // 換讀取位置時的交叉淡化（約 10 毫秒），聽不出接縫
class DuetSeat extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.own = !!(o.processorOptions && o.processorOptions.own);   // 自己的聲音（只給直播混音用）
    this.k = R48 / sampleRate;
    this.free = new Ring(18); this.song = [new Ring(18), new Ring(18)];
    this.fh = this.own ? [{ f: -Infinity, v: 0, o: 0 }] : [];   // 聊天時：讀取位置 = 音訊時間 + v（記住最近幾次的變動，直播那一路晚一點也會照著變）
    this.off = { f: -Infinity, v: 0, o: 0 };                     // 唱歌時：自己耳機裡，對方的聲音晚幾個取樣
    this.segs = [];                                              // 歌曲播放的區段 {e, f0, f1, i0, end}
    this.rm = new Reader(); this.rl = new Reader();
    this.live = false; this.delta = 0;                           // 直播混音比現在晚幾個影格
    this.slack = Infinity; this.idle = 0; this.gap = 0; this.q = 0; this.bad = 0; this.good = 0; this.w = null; this.dead = false;
    this.port.onmessage = e => this.cmd(e.data);
  }
  cmd(m) {
    if (m.port) { this.w = m.port; this.w.onmessage = e => this.packet(e.data); return; }
    if (m.k === "play") {
      this.stop(m.f0);
      this.segs.push({ e: m.e, f0: m.f0, f1: Infinity, i0: m.i0, end: m.end });
      if (this.segs.length > 4) this.segs.shift();
      const v = Math.round(m.off); this.off = { f: -Infinity, v, o: v };
      this.bad = this.good = 0; this.slack = Infinity;
    } else if (m.k === "stop") this.stop(m.f == null ? currentFrame : m.f);
    else if (m.k === "live") { this.live = m.on; if (m.delta != null) this.delta = Math.round(m.delta); }
    else if (m.k === "close") this.dead = true;
  }
  stop(f) { for (const s of this.segs) if (s.f1 > f) s.f1 = Math.max(s.f0, f); }
  packet(m) {
    this.gap = 0;
    if (!m.e) {
      this.free.put(m.i, m.d);
      const h = this.fh[this.fh.length - 1], now = currentFrame * this.k, gap = h ? this.free.head - (now + h.v) : NaN;
      if (!h || (!this.own && (gap > R48 || gap < -2 * R48))) this.fh = [{ f: -Infinity, v: this.free.head - now - 960, o: 0 }];   // 第一次收到、或位置差太多：重新抓 20 毫秒的緩衝
      return;
    }
    const r = this.song[m.e & 1];
    if (r.e !== m.e) { if (((m.e - r.e) & 0xffff) > 0x8000) return; r.reset(m.e); }   // 上一輪遲到的封包不要
    r.put(m.i, m.d);
  }
  seg(F) { for (let i = this.segs.length - 1; i >= 0; i--) { const s = this.segs[i]; if (F >= s.f0 && F < s.f1) return s; } return null; }
  mix(r, p, h, sgn, F) {
    const v = r.at(p + sgn * h.v), d = F - h.f;
    if (v === null || d >= XF) return v;
    const w = d / XF; return v * w + (r.at(p + sgn * h.o) || 0) * (1 - w);
  }
  read(rd, F, live) {
    const s = this.seg(F);
    if (!s) {
      let h = null; for (let i = this.fh.length - 1; i >= 0; i--) if (this.fh[i].f <= F) { h = this.fh[i]; break; }
      return rd.out(h ? this.mix(this.free, F * this.k, h, 1, F) : null, false);
    }
    const r = this.song[s.e & 1], p = (F - s.f0) * this.k + s.i0, here = p - (live ? 0 : this.off.v);
    if (here < s.i0 || here >= s.end) return rd.out(null, false);
    return rd.out(r.e !== s.e ? null : live ? r.at(p) : this.mix(r, p, this.off, -1, F), true);
  }
  later(d) {   // 對方的聲音改晚 d 個取樣播（負的＝提早）
    if (this.seg(currentFrame)) this.off = { f: currentFrame, v: this.off.v + d, o: this.off.v };
    else { const h = this.fh[this.fh.length - 1]; if (!h) return; this.fh.push({ f: currentFrame, v: h.v - d, o: h.v }); if (this.fh.length > 6) this.fh.shift(); }
  }
  adapt() {   // 每半秒看一次：快斷了就晚一點播，太寬裕就早一點播
    const s = this.slack / 48, song = !!this.seg(currentFrame), stuck = this.idle > 60;   // stuck：對方那邊完全沒聲音過來（載入中、斷線），不是慢，不用調
    this.slack = Infinity; this.idle = 0;
    if (!isFinite(s) || this.own || stuck) return s;
    if (s < 4) {
      this.good = 0;
      if (++this.bad >= 2 || s < -12) { this.later(Math.round(Math.min(150, Math.max(10, 16 - s)) * 48)); this.bad = 0; }
    } else {
      this.bad = 0;
      const room = song ? Math.min(s - 24, this.off.v / 48) : s - 24;
      if (s > 38 && room > 6) { if (++this.good >= (s > 90 ? 2 : 8)) { this.later(-Math.round(room * 48)); this.good = 0; } } else this.good = 0;
    }
    return s;
  }
  process(_, outputs) {
    if (this.dead) return false;
    const mon = outputs[0][0], lv = outputs[1] && outputs[1][0], n = mon.length;
    if (!this.own) {
      if (this.w && (this.q & 3) === 3) this.w.postMessage({ n: currentFrame, off: this.off.v, fv: this.fh.length ? this.fh[this.fh.length - 1].v : null });   // 回報播放裝置的時脈、現在讀到哪
      for (let i = 0; i < n; i++) mon[i] = this.read(this.rm, currentFrame + i, false);
      const s = this.seg(currentFrame), F1 = currentFrame + n, h = this.fh[this.fh.length - 1];
      if (s) {
        const r = this.song[s.e & 1], p = (F1 - s.f0) * this.k + s.i0 - this.off.v;
        if (p > s.i0 + 4800 && p < s.end - 24000 && r.e === s.e) this.slack = Math.min(this.slack, r.head - p);
      } else if (h) this.slack = Math.min(this.slack, this.free.head - (F1 * this.k + h.v));
    }
    if (this.live && lv) for (let i = 0; i < n; i++) lv[i] = this.read(this.rl, currentFrame + i - this.delta, true);
    this.gap += n / sampleRate * 1000; if (this.gap > this.idle) this.idle = this.gap;   // 最久多久沒收到東西
    if (++this.q % 188 === 0) {   // 約半秒
      const song = !!this.seg(currentFrame), s = this.adapt();
      this.port.postMessage({ slack: isFinite(s) ? s : null, song, off: this.off.v / 48, miss: this.rm.miss, play: this.rm.play, lmiss: this.rl.miss, lplay: this.rl.play });
    }
    return true;
  }
}
registerProcessor("duet-seat", DuetSeat);

class DuetMix extends AudioWorkletProcessor {
  constructor() {
    super();
    this.C = 1024; this.b = new Int16Array(this.C * 3); this.n = 0; this.f = 0; this.p = null; this.gp = 1; this.go = 1; this.on = false; this.dead = false;
    this.port.onmessage = e => { const m = e.data; if (m.port) this.p = m.port; for (const k of ["gp", "go", "on"]) if (k in m) this[k] = m[k]; if (m.close) this.dead = true; };
  }
  process(inputs) {
    if (this.dead) return false;
    if (!this.on || !this.p) { this.n = 0; return true; }
    const a = inputs[0], L = a && a[0], R = a && (a[1] || a[0]), P = inputs[1] && inputs[1][0], M = inputs[2] && inputs[2][0];
    const len = (L || P || M || { length: 128 }).length, q = v => (v > 2 ? 32767 : v < -2 ? -32767 : Math.round(v * 16384));   // 音樂加人聲可能超過滿刻度：留 6 dB，由直播頁的限幅器壓
    if (!this.n) this.f = currentFrame;
    for (let i = 0; i < len; i++) {
      const p = P ? P[i] * this.gp : 0, j = (this.n + i) * 3;
      this.b[j] = q((L ? L[i] : 0) + p); this.b[j + 1] = q((R ? R[i] : 0) + p); this.b[j + 2] = q(M ? M[i] * this.go : 0);
    }
    this.n += len;
    if (this.n >= this.C) { const d = this.b; this.p.postMessage({ f: this.f, sr: sampleRate, d }, [d.buffer]); this.b = new Int16Array(this.C * 3); this.n = 0; }
    return true;
  }
}
registerProcessor("duet-mix", DuetMix);
