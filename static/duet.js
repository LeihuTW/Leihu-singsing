"use strict";
/* 2.5.0 合唱：兩台練唱台直接連線，一起唱同一首歌。
   ・房主選歌、控制播放；對方的伴奏、歌詞、旋律由房主這邊傳過去，只放在記憶體，離開就沒了
   ・兩邊各自播自己的伴奏，網路上只傳人聲；每一小段人聲都標著「唱到歌曲第幾個取樣」，照位置播就會對齊（duet-worker.js、duet-worklet.js）
   ・直播優先：對方提早一點點開始播，提早的量剛好等於傳輸時間，所以房主和房主的觀眾聽到的完全對齊；
     代價是對方聽房主會慢一點，所以對方自己的直播改用 OBS 瀏覽器來源（/duet-live），那一路整個晚半秒、已經對齊好
   ・配對（找到彼此）用公開的免費訊息中繼，內容用邀請碼加密；配對完聲音就不經過任何伺服器 */
var DUET = (() => {
  const PROTO = 1, SR = 48000;
  const BROKERS = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt", "wss://mqtt.eclipseprojects.io:443/mqtt", "wss://test.mosquitto.org:8081/mqtt"];
  const STUN = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
  const HOP = 14, SAFE = 18;          // 毫秒：音訊每 10 毫秒算一批，加上訊息傳遞；再留一點安全距離
  const LIVE_STEPS = [500, 750, 1000, 1500], LIVE_NET = 110;   // 直播那一路總共晚多少；其中多少留給「送到 OBS」
  const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";   // 邀請碼不用容易看錯的字（I、L、O、0、1）
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const uid = () => [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("");
  const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
  const cleanLrc = s => String(s ?? "").slice(0, 200000).replace(/<(?!\d+:\d+(?:\.\d+)?>)/g, "＜");   // 只留時間標記，其他的角括號不當程式碼
  const num = (v, d = 0, lo = -1e9, hi = 1e9) => { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const testOpt = () => window.DUET_TEST || {};   // 自動測試用（換配對伺服器）

  const D = {
    state: "off",        // off 沒開；wait 房間開著等人；join 加入中；on 已連上；lost 斷線重連中
    role: null, code: "", me: uid(), peerId: null, peer: "", peerApp: "",
    st: null, age: null, seat: null, peerAge: null, mode: store.get("duetMode", "me") === "even" ? "even" : "me",
    epoch: Math.floor(Math.random() * 30000) + 1, tl: null, pending: null, extra: 0, plan: null,
    rev: 0, sent: 0, ready: 0, prog: 0, waiting: false, inbox: null, v: null, vrev: 0,
    parts: [], pv: [], pvOut: 0, mute: false, vol: store.get("duetVol", 1), lateN: LIVE_STEPS[0], gotLrc: "", gotPos: null, seen: false, err: "", tries: 0, offMax: 0, opus: false, peerOpus: false,
  };
  const linked = () => D.state === "on";
  const guest = () => D.role === "guest" && linked();
  const host = () => D.role === "host" && linked();

  /* ---------------------------------------------------------- 配對：公開的 MQTT 中繼，同時連好幾個，哪個通就用哪個 */
  class Signal {
    constructor(code, on) { this.code = code; this.on = on; this.ws = []; this.seen = new Set(); this.dead = false; }
    async open() {
      const te = new TextEncoder(), raw = te.encode(this.code);
      const h = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode("leihu-duet|topic|" + this.code)));
      this.topic = "leihu-duet/1/" + [...h.slice(0, 16)].map(b => b.toString(16).padStart(2, "0")).join("");
      const base = await crypto.subtle.importKey("raw", raw, "PBKDF2", false, ["deriveKey"]);
      this.key = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: te.encode("leihu-duet|key|1"), iterations: 150000 }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      for (const u of testOpt().brokers || BROKERS) this.dial(u, 0);
    }
    get up() { return this.ws.filter(w => w.ok).length; }
    dial(url, n) {
      if (this.dead) return;
      let ws; const again = () => { this.ws = this.ws.filter(w => w !== ws); if (!this.dead) setTimeout(() => this.dial(url, n + 1), Math.min(30000, 1500 * 2 ** n)); };
      try { ws = new WebSocket(url, "mqtt"); } catch { return; }
      ws.binaryType = "arraybuffer"; ws.ok = false; ws.buf = new Uint8Array(0); this.ws.push(ws);
      const str = s => { const b = new TextEncoder().encode(s); return [b.length >> 8, b.length & 255, ...b]; };
      const t = setTimeout(() => { if (!ws.ok) ws.close(); }, 9000);
      ws.onopen = () => ws.send(this.pack(0x10, [...str("MQTT"), 4, 2, 0, 60, ...str("lh" + uid())]));
      ws.onclose = () => { clearTimeout(t); clearInterval(ws.ping); ws.ok = false; again(); };
      ws.onerror = () => {};
      ws.onmessage = e => {
        const nb = new Uint8Array(ws.buf.length + e.data.byteLength); nb.set(ws.buf); nb.set(new Uint8Array(e.data), ws.buf.length); ws.buf = nb;
        for (;;) {
          let len = 0, sh = 0, p = 1, b;
          do { if (p >= ws.buf.length) return; b = ws.buf[p++]; len |= (b & 127) << sh; sh += 7; } while (b & 128 && sh < 28);
          if (ws.buf.length < p + len) return;
          const type = ws.buf[0] >> 4, body = ws.buf.slice(p, p + len); ws.buf = ws.buf.slice(p + len);
          if (type === 2) { if (body[1]) { ws.close(); return; } ws.send(this.pack(0x82, [0, 1, ...str(this.topic), 0])); ws.ping = setInterval(() => ws.readyState === 1 && ws.send(new Uint8Array([0xC0, 0])), 40000); }
          else if (type === 9) { n = 0; clearTimeout(t); ws.ok = true; this.on({ t: "up" }); }
          else if (type === 3) { const tl = body[0] << 8 | body[1]; this.recv(body.slice(2 + tl)); }
        }
      };
    }
    pack(h, body) { const L = []; let n = body.length; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; L.push(b); } while (n); const u = new Uint8Array(1 + L.length + body.length); u[0] = h; u.set(L, 1); u.set(body, 1 + L.length); return u; }
    async send(o) {
      const iv = crypto.getRandomValues(new Uint8Array(12)), pt = new TextEncoder().encode(JSON.stringify({ ...o, m: uid(), from: D.me }));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.key, pt)), tb = new TextEncoder().encode(this.topic);
      const body = new Uint8Array(2 + tb.length + 12 + ct.length); body[0] = tb.length >> 8; body[1] = tb.length & 255; body.set(tb, 2); body.set(iv, 2 + tb.length); body.set(ct, 14 + tb.length);
      const pkt = this.pack(0x30, body);
      for (const w of this.ws) if (w.ok && w.readyState === 1) w.send(pkt);
    }
    async recv(b) {
      try {
        const o = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, this.key, b.slice(12))));
        if (!o || o.from === D.me || this.seen.has(o.m)) return;
        this.seen.add(o.m); if (this.seen.size > 500) this.seen.clear();
        this.on(o);
      } catch {}   // 解不開＝不是用這組邀請碼加密的，不理它
    }
    close() { this.dead = true; for (const w of this.ws) { clearInterval(w.ping); try { w.close(); } catch {} } this.ws = []; }
  }

  /* ---------------------------------------------------------- 兩台直接互連 */
  let sig = null, pc = null, ctl = null, file = null, voice = null, W = null, N = {}, iceExtra = [], timers = [], joinT = 0, linkT = 0, offerN = 0, offerAt = 0, lastOffer = "";
  const gathered = (p, ms) => Promise.race([sleep(ms), new Promise(r => { if (p.iceGatheringState === "complete") return r(); p.addEventListener("icegatheringstatechange", () => p.iceGatheringState === "complete" && r()); })]);
  function newPc() {
    closePc();
    const p = pc = new RTCPeerConnection({ iceServers: testOpt().ice || [...STUN, ...iceExtra] });
    ctl = p.createDataChannel("ctl", { negotiated: true, id: 1 });
    voice = p.createDataChannel("voice", { negotiated: true, id: 2, ordered: false, maxPacketLifeTime: 250 });
    file = p.createDataChannel("file", { negotiated: true, id: 3 });
    file.binaryType = "arraybuffer"; file.bufferedAmountLowThreshold = 256 * 1024;
    try { W.postMessage({ k: "relay", on: false }); W.postMessage({ k: "dc", dc: voice }, [voice]); voice = null; }   // 人聲通道交給背景執行緒
    catch { const v = voice; v.binaryType = "arraybuffer"; W.postMessage({ k: "relay", on: true }); v.onmessage = e => W.postMessage({ k: "rx", u: e.data }, [e.data]); }   // 舊版瀏覽器元件：由畫面代送
    ctl.onopen = () => p === pc && onOpen();
    ctl.onmessage = e => { if (p !== pc) return; let m; try { m = JSON.parse(e.data); } catch { return; } try { onCtl(m); } catch (x) { console.error("合唱", m.k, x); } };
    ctl.onclose = () => p === pc && onLost();
    file.onmessage = e => p === pc && onFile(e.data);
    p.onconnectionstatechange = () => { if (p === pc && p.connectionState === "failed") { D.tries++; onLost(true); } };
    return p;
  }
  function closePc() {
    if (!pc) return;
    const p = pc; pc = null; ctl = file = voice = null;
    p.onconnectionstatechange = null; try { p.close(); } catch {}
    if (W) W.postMessage({ k: "nolink" });
  }
  const tell = m => { if (ctl && ctl.readyState === "open") try { ctl.send(JSON.stringify(m)); return true; } catch {} return false; };

  async function onSignal(o) {
    if (o.t === "up") { if (D.state === "join" || D.state === "lost") announce(); ui(); return; }
    if (D.role === "host") {
      if (o.t === "join") {
        if (linked() && o.from !== D.peerId) return sig.send({ t: "busy", to: o.from });
        if (o.v !== PROTO) return sig.send({ t: "ver", to: o.from });
        if (o.from === D.peerId && pc && performance.now() - offerAt < 11000) return;   // 已經在接了
        D.peerId = o.from; D.peer = clean(o.name, 20) || "對方"; offerAt = performance.now();
        const n = ++offerN, p = newPc();
        await p.setLocalDescription(await p.createOffer()); await gathered(p, 1800);
        if (p === pc) sig.send({ t: "offer", to: o.from, n, sdp: p.localDescription.sdp, name: myName() });
      } else if (o.t === "answer" && o.to === D.me && o.n === offerN && pc && pc.signalingState === "have-local-offer") await pc.setRemoteDescription({ type: "answer", sdp: String(o.sdp) });
      else if (o.t === "bye" && o.from === D.peerId && !linked()) { closePc(); D.peerId = null; ui(); }
    } else {
      if (o.to && o.to !== D.me) return;
      if (o.t === "offer" && !linked()) {
        const tag = o.from + o.n; if (tag === lastOffer) return; lastOffer = tag;
        D.seen = true; D.peerId = o.from; D.peer = clean(o.name, 20) || "房主"; offerAt = performance.now(); ui();
        const p = newPc();
        await p.setRemoteDescription({ type: "offer", sdp: String(o.sdp) });
        await p.setLocalDescription(await p.createAnswer()); await gathered(p, 1800);
        if (p === pc) sig.send({ t: "answer", to: o.from, n: o.n, sdp: p.localDescription.sdp });
      } else if (o.t === "busy") fail("這個房間已經有人了");
      else if (o.t === "ver") fail("兩邊的練唱台版本不同，請都更新到最新版再試");
      else if (o.t === "bye" && o.from === D.peerId) fail("房主關閉了房間");
    }
  }
  function announce() {   // 加入的人每 2.5 秒喊一次，房主聽到就會回應
    clearTimeout(joinT);
    if (!sig || D.role !== "guest" || !["join", "lost"].includes(D.state)) return;
    if (!pc || performance.now() - offerAt > 12000) { if (pc) { D.tries++; closePc(); } sig.send({ t: "join", v: PROTO, name: myName() }); }
    if (D.tries >= 3 && !D.err) { D.err = "找到對方了，但兩邊的網路沒辦法直接連線。先關掉 VPN、改用有線網路或換一個網路再試；手機熱點通常連不了。"; }
    joinT = setTimeout(announce, 2500); ui();
  }
  /* 自己聽對方會慢的那一邊，直播才需要重新對齊的聲音 */
  const needLive = () => D.role === "guest" || D.mode === "even";
  const liveOn = () => { if (N.mix) N.mix.port.postMessage({ on: linked() && needLive() }); };
  function onOpen() {
    D.state = "on"; D.err = ""; D.tries = 0; clearTimeout(joinT);
    D.st = null; D.age = null; D.peerAge = null; D.seat = null; D.pvOut = S.live.length;
    hello();
    liveOn(); toast(`已經和「${D.peer}」連上`, 3000);
    if (D.role === "host") { tell({ k: "mode", v: D.mode }); D.ready = -1; setTimeout(publish, 300); }
    else { if (S.playing) pause({ duet: true }); }
    ui();
  }
  const hello = () => tell({ k: "hello", v: PROTO, name: myName(), app: $("#ver").textContent, op: D.opus });
  function onLost(failed) {
    if (!["on", "join", "wait", "lost"].includes(D.state)) return;
    const was = linked();
    closePc(); D.pending = null; D.waiting = false; seatStop(); W && W.postMessage({ k: "song", e: 0 });
    if (D.role === "host") { D.state = "wait"; D.peerId = null; D.tl = null; D.ready = -1; if (was) toast(`和「${D.peer}」的連線斷了，等對方重新連上…`, 5000); }
    else { D.state = was ? "lost" : "join"; if (was) { pause({ duet: true }); toast("連線斷了，正在重新連線…", 5000); } offerAt = 0; announce(); }
    ui();
  }
  function fail(msg) { leave(true); D.err = msg; ui(); toast(msg, 6000); }

  /* ---------------------------------------------------------- 音訊接線 */
  const myName = () => clean(store.get("duetName", ""), 20) || "歌友";
  async function audioUp() {
    const c = ac(); await c.resume(); songBus();
    const cfg = await api("/api/config").catch(() => ({})); iceExtra = Array.isArray(cfg.duet_ice) ? cfg.duet_ice : [];
    if (!c._duet) { await c.audioWorklet.addModule("/static/duet-worklet.js"); c._duet = true; }
    W = new Worker("/static/duet-worker.js"); W.onmessage = e => onWorker(e.data);
    const seat = new AudioWorkletNode(c, "duet-seat", { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [1, 1] });
    const own = new AudioWorkletNode(c, "duet-seat", { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [1, 1], processorOptions: { own: true } });
    const mix = new AudioWorkletNode(c, "duet-mix", { numberOfInputs: 3, numberOfOutputs: 1, outputChannelCount: [1] });
    const vg = c.createGain(), dly = c.createDelay(2), mute = c.createGain(); mute.gain.value = 0; vg.gain.value = D.vol;
    seat.connect(vg, 0); vg.connect(c.destination);
    S.master.connect(dly); dly.connect(mix, 0, 0); seat.connect(mix, 1, 1); own.connect(mix, 1, 2); mix.connect(mute); mute.connect(c.destination);
    N = { seat, own, mix, vg, dly, mute };
    const wire = (node, k) => { const ch = new MessageChannel(); node.port.postMessage({ port: ch.port1 }, [ch.port1]); W.postMessage({ k, sr: c.sampleRate, port: ch.port2 }, [ch.port2]); };
    wire(seat, "seat"); wire(own, "own"); wire(mix, "mix");
    seat.port.onmessage = e => { D.seat = e.data; if (e.data.song) D.offMax = e.data.off; };
    monitor(); setLate(LIVE_STEPS[0]); mix.port.postMessage({ on: false, gp: D.vol, go: store.get("duetOwn", 1) });
    if (!S.mic) await startMic(); else await micOn();
    if (!S.mic) throw new Error("要先開啟麥克風才能合唱");
    W.postMessage({ k: "D", ms: devMs() }); W.postMessage({ k: "mute", on: D.mute });
    timers.push(setInterval(tick, 100));
  }
  function audioDown() {
    timers.forEach(clearInterval); timers = [];
    for (const k of ["seat", "own", "mix"]) if (N[k]) N[k].port.postMessage({ k: "close", close: true });
    if (N.dly) try { S.master.disconnect(N.dly); } catch {}
    for (const n of Object.values(N)) try { n.disconnect(); } catch {}
    N = {}; if (tap) { tap.port.postMessage({ close: true }); try { tap.disconnect(); } catch {} tap = null; }
    if (W) { W.terminate(); W = null; }
  }
  /* 「原唱只給我聽」開著時，自己聽的那一路也要有對方的聲音 */
  function monitor() { if (N.vg && S.mon && S.mon.dest) { try { N.vg.connect(S.mon.dest); } catch {} } }
  let tap = null;
  async function micOn() {   // 開麥克風、換麥克風時重新接上
    if (!W || !S.mic) return;
    const c = mc(), m = S.mic;
    if (!c._duet) { await c.audioWorklet.addModule("/static/duet-worklet.js"); c._duet = true; }
    if (S.mic !== m || !W) return;
    if (tap) { tap.port.postMessage({ close: true }); try { tap.disconnect(); } catch {} }
    tap = new AudioWorkletNode(c, "duet-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    const z = c.createGain(); z.gain.value = 0; m.gain.connect(tap); tap.connect(z).connect(c.destination);
    const ch = new MessageChannel(); tap.port.postMessage({ port: ch.port1 }, [ch.port1]);
    W.postMessage({ k: "tap", sr: c.sampleRate, port: ch.port2 }, [ch.port2]); W.postMessage({ k: "D", ms: devMs() }); ui();
  }

  /* 這台電腦的收放延遲：耳機放出來 → 唱 → 麥克風收到。校正過就用校正值，沒有就用估計值 */
  const devKey = () => `${S.mic?.stream?.getAudioTracks()[0]?.label || ""}|${OUT_LABEL}|${monActive() ? MON_LABEL : ""}`;
  function devMs() {
    const cal = store.get("duetCal", {})[devKey()]; if (cal) return cal.ms;
    const c = ac(), o = c.outputLatency > 0 ? c.outputLatency : c.baseLatency + 0.02;
    return Math.min(250, o * 1000 + 30);
  }
  const calibrated = () => !!store.get("duetCal", {})[devKey()];
  let calDone = null;
  async function calibrate() {
    if (!W) return;
    if (!S.mic) await startMic(); if (!S.mic) return;
    if (S.playing) return toast("先暫停歌曲再校正");
    const c = ac(), sr = c.sampleRate, len = 0.012;
    const wave = r => Float32Array.from({ length: Math.round(len * r) }, (_, i) => { const t = i / r; return Math.sin(2 * Math.PI * (1500 * t + (6000 - 1500) / (2 * len) * t * t)) * (0.5 - 0.5 * Math.cos(2 * Math.PI * t / len)); });
    const w = wave(sr), buf = c.createBuffer(1, w.length, sr); buf.copyToChannel(w, 0);
    const g = c.createGain(); g.gain.value = 0.5; g.connect(c.destination); if (monActive()) g.connect(S.mon.dest);
    const at = []; let t = Math.round((c.currentTime + 0.4) * sr) / sr;
    for (const d of [0, .31, .37, .29, .41, .33, .39, .3]) { t = Math.round((t + d) * sr) / sr; at.push(t); const s = c.createBufferSource(); s.buffer = buf; s.connect(g); s.start(t); }
    W.postMessage({ k: "mute", on: true }); if (N.vg) N.vg.gain.value = 0;
    W.postMessage({ k: "cal", at, chirp: wave(SR) });
    const r = await Promise.race([new Promise(ok => (calDone = ok)), sleep(8000).then(() => null)]);
    W.postMessage({ k: "mute", on: D.mute }); if (N.vg) N.vg.gain.value = D.vol; g.disconnect();
    if (!r || r.agree < 5 || r.ratio < 6 || r.ms < 3) return toast("沒有收到校正的聲音：把耳機貼近麥克風、音量開大一點再試一次", 6000);
    const all = store.get("duetCal", {}); all[devKey()] = { ms: Math.round(r.ms * 10) / 10, at: Date.now() }; store.set("duetCal", all);
    W.postMessage({ k: "D", ms: devMs() });
    toast(`校正好了：這台電腦的收放延遲是 ${Math.round(r.ms)} 毫秒`, 4000); ui();
  }

  function onWorker(m) {
    if (m.k === "st") { D.st = m; if (m.age) { D.age = m.age; tell({ k: "age", p: m.age.hi, m: m.age.p50 }); } }
    else if (m.k === "codec") { D.opus = m.ok; if (linked()) { hello(); W.postMessage({ k: "opus", on: D.opus && D.peerOpus }); } }
    else if (m.k === "cal") { calDone && calDone(m); calDone = null; }
    else if (m.k === "tx" && voice && voice.readyState === "open" && voice.bufferedAmount < 24000) try { voice.send(m.u); } catch {}
  }

  /* ---------------------------------------------------------- 播放同步 */
  /* 房主聽對方要多久（a）、對方聽房主要多久（b），決定對方要提早多少開始播。總和不會變，只能選由誰承擔 */
  function plan() {
    const d = devMs(), a = (D.age ? D.age.hi : d + 90) + HOP + SAFE + D.extra, b = (D.peerAge ? D.peerAge.p : d + 90) + HOP + SAFE;
    if (D.mode === "me") return { lead: a, offH: 0, offG: a + b };
    return { lead: (a - b) / 2, offH: (a + b) / 2, offG: (a + b) / 2 };
  }
  const frames = t => Math.round(t * ac().sampleRate);
  const dur48 = () => Math.round((S.dur || 0) / S.speed * SR);
  function arm(e, f0, i0, off) {   // 告訴播放端和傳送端：音訊第 f0 個影格 = 歌曲第 i0 個取樣
    const c0 = Math.round(f0 / ac().sampleRate * SR);
    N.seat.port.postMessage({ k: "play", e, f0, i0, off: Math.round(off * 48), end: dur48() });
    W.postMessage({ k: "song", e, shift: c0 - i0, from: c0 });
  }
  function seatStop() { if (N.seat) N.seat.port.postMessage({ k: "stop" }); if (W) W.postMessage({ k: "song", e: 0 }); }
  function setLate(n) {   // 直播那一路總共晚 n 毫秒
    D.lateN = n;
    const c = ac(), f = Math.round((n - LIVE_NET) / 1000 * c.sampleRate);
    N.dly.delayTime.value = f / c.sampleRate;
    for (const k of ["seat", "own"]) N[k].port.postMessage({ k: "live", on: true, delta: f });
    W.postMessage({ k: "late", ms: LIVE_NET });
  }
  function fitLate(off) { const need = Math.max(off + 10, devMs() + 60) + LIVE_NET, n = LIVE_STEPS.find(x => x >= need) || LIVE_STEPS[LIVE_STEPS.length - 1]; if (n !== D.lateN) { setLate(n); if (D.st && D.st.up) toast(`連線比較慢，直播那一路改成晚 ${n} 毫秒，OBS 的畫面延遲也要跟著改`, 8000); } }

  /* app.js 的 play() 走到要開始播時會來問：回傳開始的時間；回傳 null 表示先不要播 */
  function begin() {
    if (!host()) return undefined;
    if (D.ready !== D.rev && !D.solo) {   // 對方還沒載好
      D.waiting = true; S.wantPlay = true; $("#play").textContent = "等對方…"; ui();
      toast(`等「${D.peer}」載入這首歌，好了會自動開始`, 3000);
      if (!D.sending) publish();
      return null;
    }
    D.waiting = false; D.solo = false;
    if (!D.st || D.st.outV == null) return undefined;
    if (D.mode === "me" && D.offMax > 4) D.extra = Math.min(200, D.extra + D.offMax + 4);
    D.offMax = 0;   // 上一輪對方的聲音來不及：這次讓對方更早開始
    const p = D.plan = plan(), c = ac(), rtt = D.st.rtt || 60;
    const f0 = frames(c.currentTime + Math.max(0.3, (Math.max(0, p.lead) + rtt / 2 + 170) / 1000)), when = f0 / c.sampleRate;
    const i0 = Math.round(S.t / S.speed * SR); S.t = i0 / SR * S.speed;
    D.epoch = D.epoch % 65000 + 1; D.pv = []; D.pvOut = 0;
    D.tl = { k: "play", e: D.epoch, rev: D.rev, pos: S.t, at: when * 1000 - D.st.outV, lead: p.lead, off: p.offG };
    fitLate(p.offH); tell(D.tl); arm(D.epoch, f0, i0, p.offH);
    return { when };
  }
  /* 對方半路連上、或重新載好：把現在的時間軸告訴他，他會從正在播的地方接著播 */
  function resend() {
    if (!host() || !S.playing || !D.st || D.st.outV == null) return;
    if (!D.tl) {   // 還沒連上時就開始播的：補一份時間軸
      const p = D.plan = plan(), f0 = frames(S.startCtx), i0 = Math.round(S.t / S.speed * SR);
      D.epoch = D.epoch % 65000 + 1;
      D.tl = { k: "play", e: D.epoch, rev: D.rev, pos: S.t, at: S.startCtx * 1000 - D.st.outV, lead: p.lead, off: p.offG };
      arm(D.epoch, f0, i0, p.offH);
    }
    tell({ ...D.tl, rev: D.rev });
  }
  function follow(m) {   // 對方這邊：照房主的時間軸播
    D.pending = m;
    if (!m || !S.bufs.inst || S.loadingAudio || m.rev !== D.vrev || !S.song || !S.song.duet) return;
    const st = D.st; if (!st || st.off == null || st.outV == null) return void setTimeout(() => D.pending === m && follow(m), 150);
    D.pending = null;
    const c = ac(); let t = (m.at - st.off - m.lead + st.outV) / 1000, pos = m.pos;
    const min = c.currentTime + 0.1; if (t < min) { pos += (min - t) * S.speed; t = min; }   // 晚了：從該在的位置接著播
    if (pos >= S.dur - 0.05) return;
    const f0 = frames(t); pos += (f0 / c.sampleRate - t) * S.speed;
    const i0 = Math.round(pos / S.speed * SR); S.t = i0 / SR * S.speed; S.live = []; D.pv = []; D.pvOut = 0;
    fitLate(m.off); play({ duet: true, when: f0 / c.sampleRate }); arm(m.e, f0, i0, m.off); ui();
  }

  /* app.js 的操作先來問：對方（加入的人）按的播放、跳轉、換 KEY 都交給房主做，兩邊才會一起動 */
  function asks(o, a, v) {
    if (!guest() || (o && o.duet)) return false;
    tell({ k: "req", a, v }); return true;
  }
  function toggle() { if (!guest()) return false; tell({ k: "req", a: S.playing ? "pause" : "play" }); return true; }
  function paused(was, o) {
    D.waiting = false;
    if (D.state === "off" || !N.seat) return;
    if (was) seatStop();
    if (host() && !(o && o.duet) && was) { D.tl = null; tell({ k: "pause", pos: S.t }); D.gotPos = S.t; ui(); }
  }

  /* ---------------------------------------------------------- 歌曲：房主傳過去，對方只放在記憶體 */
  async function publish() {
    if (!host() || !S.song || S.loadingAudio || !S.bufs.inst || S.song.duet) return;
    const rev = ++D.rev, s = S.song, id = s.id, q = `key=${S.key}&speed=${S.speed}`, mine = () => host() && rev === D.rev && S.song === s;
    D.ready = -1; D.prog = 0; D.tl = S.playing ? D.tl : null; D.sending = true; ui();
    try {
      const info = { title: s.title, artist: s.artist || "", duration: S.dur, key: S.key, speed: S.speed, lufs: s.lufs, combo_lufs: s.combo_lufs, norm_gain_db: s.norm_gain_db, norm_target: s.norm_target, norm_range: s.norm_range,
        acapella: !!s.acapella, language: S.lyrLang, song_language: S.lyrLangUser, kana_fix: S.kanaFix, kana_at: S.kanaAt, lrc: $("#lrc").value, parts: D.parts,
        hop: S.pitch.hop, midi: Array.from(S.pitch.midi, v => (Number.isNaN(v) ? null : Math.round(v * 100) / 100)), notes: S.notes.map(n => [n.s, n.e, n.m]) };
      const list = [["info", new TextEncoder().encode(JSON.stringify(info)).buffer]];
      const get = async k => { const r = await fetch(`/api/songs/${id}/duet/${k}?${q}`); if (!r.ok) throw new Error("讀不到分軌檔"); return [k, await r.arrayBuffer()]; };
      list.push(...await Promise.all(["inst", "back", "lead"].map(get)));
      if (!mine()) return;
      D.gotLrc = $("#lrc").value; D.gotPos = null;
      file.send(JSON.stringify({ song: rev, title: s.title, total: list.reduce((n, x) => n + x[1].byteLength, 0) }));   // 和檔案走同一條，順序才不會亂
      let sent = 0; const t0 = performance.now();
      for (const [k, b] of list) {
        file.send(JSON.stringify({ rev, name: k, size: b.byteLength }));
        for (let p = 0; p < b.byteLength;) {   // 每秒最多約 1 MB：不跟人聲、也不跟你正在開的直播搶上傳；一次只送 1 KB，人聲才插得進來
          if (!mine()) return;
          if (file.bufferedAmount > 32768) { await sleep(4); continue; }
          const n = 1024;
          file.send(b.slice(p, p + n)); p += n; sent += n;
          const ahead = sent / (S.playing ? 500 : 1000) - (performance.now() - t0); if (ahead > 4) await sleep(ahead);
        }
      }
    } catch (e) { if (mine()) { console.error(e); toast("把歌傳給對方時失敗：" + e.message, 5000); } }
    finally { if (rev === D.rev) D.sending = false; ui(); }
  }
  function onFile(d) {
    if (D.role !== "guest") return;
    const b = D.inbox;
    if (typeof d === "string") {
      let h; try { h = JSON.parse(d); } catch { return; }
      if (h.song) {
        D.inbox = { rev: num(h.song), total: Math.max(1, num(h.total, 1)), n: 0, got: {}, cur: null }; D.prog = 0; D.pending = null;
        if (S.playing) pause({ duet: true }); ui(); toast(`${D.peer} 選了「${clean(h.title, 60)}」，載入中…`, 3000); return;
      }
      if (!b || h.rev !== b.rev || !["info", "inst", "back", "lead"].includes(h.name) || !(h.size >= 0 && h.size < 9e7)) return;
      b.cur = { name: h.name, size: h.size, n: 0, buf: new Uint8Array(h.size) }; if (!h.size) b.got[h.name] = b.cur.buf.buffer; return;
    }
    const c = b && b.cur; if (!c || c.n + d.byteLength > c.size) return;
    c.buf.set(new Uint8Array(d), c.n); c.n += d.byteLength; b.n += d.byteLength;
    const p = Math.floor(b.n / b.total * 20) * 5; if (p !== D.prog) { D.prog = p; tell({ k: "prog", rev: b.rev, p }); ui(); }
    if (c.n === c.size) { b.got[c.name] = c.buf.buffer; b.cur = null; if (b.got.info && b.got.inst && b.got.back && b.got.lead) { D.inbox = null; openShared(b).catch(e => { console.error(e); toast("對方傳來的歌打不開：" + e.message, 6000); }); } }
  }
  async function openShared(b) {
    const i = JSON.parse(new TextDecoder().decode(b.got.info)), id = "duet-" + b.rev, F = v => num(v, 0, -200, 200);
    const cl = {}; for (const [k, v] of Object.entries(i.combo_lufs || {})) if (/^[01]{3}$/.test(k)) cl[k] = v == null ? null : F(v);
    D.v = { id, rev: b.rev, stems: b.got, lrc: cleanLrc(i.lrc),
      meta: { id, title: clean(i.title, 120) || "合唱的歌", artist: clean(i.artist, 80), duration: num(i.duration, 0, 0, 7200), key: num(i.key, 0, -6, 6), key_set_at: Date.now() / 1000 + 1e6, separation: "uvr", pitch_algo: 2,
        steps: { import: true, separate: true, pitch: true, lyrics: true }, takes: [], notes: [], acapella: !!i.acapella, lufs: i.lufs == null ? null : F(i.lufs), combo_lufs: cl, norm_gain_db: F(i.norm_gain_db), norm_target: F(i.norm_target || -16), norm_range: [-15, 24],
        duet: { key: num(i.key, 0, -6, 6), speed: num(i.speed, 1, 0.5, 1.5) } },
      pitch: { hop: num(i.hop, 0.01, 0.001, 1), midi: (i.midi || []).slice(0, 800000).map(v => (v == null ? null : num(v, 0, 0, 140))), notes: (i.notes || []).slice(0, 20000).map(n => [num(n[0]), num(n[1]), num(n[2], 60, 0, 140)]) },
      lyr: { language: clean(i.language, 5) || null, song_language: clean(i.song_language, 5) || null, kana_fix: strMap(i.kana_fix), kana_at: strMap(i.kana_at) } };
    D.vrev = b.rev; setParts(i.parts);
    await openSong(id);
  }
  const strMap = o => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).slice(0, 3000).map(([k, v]) => [String(k).slice(0, 700), clean(v, 80)]));
  /* 對方傳來的歌不在歌曲庫裡：app.js 讀這首歌的資料時改從記憶體拿 */
  function vfs(path, o = {}) {
    const m = path.match(/^\/api\/songs\/(duet-\d+)([^?]*)/); if (!m) return undefined;
    const v = D.v, get = !o.method && o.json === undefined; if (!v || v.id !== m[1]) throw new Error("合唱已經結束，這首歌沒有存在你的電腦上");
    if (m[2] === "") { if (get) return structuredClone(v.meta); throw new Error("這首歌是對方傳來的，不能修改"); }
    if (m[2] === "/pitch") return v.pitch;
    if (m[2] === "/lyrics") return get ? { lrc: v.lrc, auto: "", online: "", source: "manual", recognized: true, unreliable: false, reasons: [], ...v.lyr } : (v.lrc = o.json ? o.json.lrc : v.lrc, { ok: true });
    if (m[2] === "/variant") return { ready: true };
    if (m[2] === "/lyrics/candidates") return { pending: false, results: [] };
    throw new Error("這首歌是對方傳來的，這個功能要在自己歌曲庫的歌才能用");
  }
  function stem(id, k) { return D.v && D.v.id === id ? D.v.stems[k].slice(0) : null; }
  function songLoaded() {   // app.js：分軌載好了
    if (host()) publish();
    else if (guest() && S.song.duet) { tell({ k: "ready", rev: D.vrev }); if (D.pending) follow(D.pending); }
  }
  function blocks(id) {   // 對方不能自己換歌，不然兩邊會不同步
    if (!guest() || String(id).startsWith("duet-")) return false;
    toast("合唱時由房主選歌；想唱自己的歌，請先離開合唱房", 4000); return true;
  }

  /* ---------------------------------------------------------- 控制訊息 */
  function onCtl(m) {
    const H = D.role === "host";
    if (m.k === "hello") { D.peer = clean(m.name, 20) || D.peer; D.peerApp = clean(m.app, 12); D.peerOpus = m.op === true; W.postMessage({ k: "opus", on: D.opus && D.peerOpus }); ui(); }
    else if (m.k === "age") D.peerAge = { p: num(m.p, 150, 0, 3000), m: num(m.m, 120, 0, 3000) };
    else if (m.k === "bye") { if (H) { onLost(); toast(`「${D.peer}」離開了合唱房`, 4000); } else fail("房主關閉了房間"); }
    else if (m.k === "pv" && Array.isArray(m.p)) { for (let i = 0; i + 1 < m.p.length && i < 200; i += 2) D.pv.push({ t: num(m.p[i]) / 100, m: m.p[i + 1] == null ? null : num(m.p[i + 1], 0, 0, 1400) / 10 }); if (D.pv.length > 4000) D.pv.splice(0, 1000); S.dirty = true; }
    else if (m.k === "say") toast(`${D.peer}：${clean(m.t, 60)}`, 4000);
    else if (H) {
      if (m.k === "ready" && m.rev === D.rev) { D.ready = D.rev; D.prog = 100; ui(); if (D.waiting) { D.waiting = false; S.wantPlay = false; play(); } else resend(); }
      else if (m.k === "prog" && m.rev === D.rev) { D.prog = num(m.p, 0, 0, 100); ui(); }
      else if (m.k === "parts") { setParts(m.v); saveParts(); }
      else if (m.k === "req") {
        if (m.a === "play") { if (!S.song) return; S.playing ? resend() : S.wantPlay || play(); }
        else if (m.a === "pause") pause();
        else if (m.a === "seek" && S.bufs.inst) seek(num(m.v, 0, 0, S.dur || 0));
        else if (m.a === "variant" && m.v && S.song) { const k = num(m.v.key, 0, -6, 6), v = num(m.v.speed, 1, 0.5, 1.5); toast(`「${D.peer}」把 KEY 調成 ${k > 0 ? "+" : ""}${Math.round(k)}${v !== 1 ? `、速度 ${Math.round(v * 100)}%` : ""}`, 3000); changeVariant(Math.round(k), v); }
      }
    } else {
      if (m.k === "play") follow({ rev: num(m.rev), e: num(m.e, 1, 1, 65535), pos: num(m.pos, 0, 0, 7200), at: num(m.at, 0, -1e15, 1e15), lead: num(m.lead, 0, -3000, 3000), off: num(m.off, 200, 0, 3000) });
      else if (m.k === "pause") { D.pending = null; pause({ duet: true }); S.t = num(m.pos, 0, 0, S.dur || 0); S.dirty = true; ui(); }
      else if (m.k === "pos" && !S.playing) { S.t = num(m.t, 0, 0, S.dur || 0); S.dirty = true; }
      else if (m.k === "lrc" && m.rev === D.vrev && S.song && S.song.duet) { D.v.lrc = cleanLrc(m.lrc); $("#lrc").value = D.v.lrc; setLines(D.v.lrc); setParts(m.parts); resetLyrNodes(); }
      else if (m.k === "parts") setParts(m.v);
      else if (m.k === "mode") { D.mode = m.v === "even" ? "even" : "me"; liveOn(); ui(); }
    }
  }
  let tk = 0;
  function tick() {   // 每 0.1 秒
    tk++;
    if (!linked()) { if (tk % 10 === 0) ui(); return; }
    if (S.playing && S.live.length) {   // 我的音高線給對方看
      if (D.pvOut > S.live.length) D.pvOut = 0;
      const p = S.live.slice(D.pvOut); D.pvOut = S.live.length;
      if (p.length) tell({ k: "pv", p: p.slice(-60).flatMap(x => [Math.round(x.t * 100), x.m == null ? null : Math.round(x.m * 10)]) });
    }
    if (host() && S.song && !S.song.duet) {
      const l = $("#lrc").value; if (tk % 5 === 0 && D.ready === D.rev && l !== D.gotLrc) { D.gotLrc = l; tell({ k: "lrc", rev: D.rev, lrc: l, parts: D.parts }); }
      if (!S.playing && D.ready === D.rev && S.t !== D.gotPos) { D.gotPos = S.t; tell({ k: "pos", t: S.t }); }
    }
    if (tk % 5 === 0) ui();
  }

  /* ---------------------------------------------------------- 誰唱哪一句：0 一起、1 房主、2 對方 */
  const partsKey = () => S.lines.map((l, i) => [l.text, D.parts[i] || 0]);
  function setParts(v) { D.parts = (Array.isArray(v) ? v : []).slice(0, 600).map(x => (x === 1 || x === 2 ? x : 0)); S.dirty = true; }
  function loadParts(song) {   // 依歌詞文字接回去：歌詞改過、多一句少一句也對得上
    if (song.duet) return;
    const old = song.duet_parts || []; let k = 0;
    D.parts = S.lines.map(l => { for (let j = k; j < old.length; j++) if (old[j][0] === l.text) { k = j + 1; return old[j][1]; } return 0; });
  }
  let saveT = 0;
  function saveParts() {
    if (!S.song || S.song.duet) return; const id = S.song.id, v = partsKey(); S.song.duet_parts = v;
    clearTimeout(saveT); saveT = setTimeout(() => api(`/api/songs/${id}`, { method: "PATCH", json: { duet_parts: v } }).catch(() => {}), 800);
  }
  function partsChanged() { S.dirty = true; if (guest()) tell({ k: "parts", v: D.parts }); else { saveParts(); tell({ k: "parts", v: D.parts }); } }
  const mineIs = () => (D.role === "guest" ? 2 : 1);
  const view = p => (!p ? "both" : p === mineIs() ? "me" : "you");
  function cycle(i) { const me = mineIs(), order = [0, me, 3 - me], p = D.parts[i] || 0; while (D.parts.length <= i) D.parts.push(0); D.parts[i] = order[(order.indexOf(p) + 1) % 3]; partsChanged(); }
  const noJudge = i => D.state !== "off" && (!D.micWas || view(D.parts[i]) === "you");   // 麥克風是合唱幫忙開的：不跳評價
  const TAG = { both: "一起", me: "我", you: "對方" };
  function tags(i) {   // 歌詞左邊的小標籤，點一下換人
    const box = $("#lyr-tags"), on = D.state !== "off" && S.lines.length > 0;
    $("#lyr").classList.toggle("duet", on); if (!on) { if (box.childElementCount) box.replaceChildren(); return; }
    const rows = [["#lyr-prev", i - 1], ["#lyr-now", i], ["#lyr-next", i + 1], ["#lyr-next2", i + 2], ["#lyr-next3", i + 3]];
    while (box.childElementCount < rows.length) { const b = document.createElement("button"); b.type = "button"; b.title = "這句誰唱：點一下切換 一起／我／對方"; b.onclick = () => cycle(+b.dataset.i); box.appendChild(b); }
    rows.forEach(([id, k], j) => {
      const el = $(id), b = box.children[j], l = S.lines[k], show = !!l && el.offsetHeight > 0 && !!el.textContent;
      b.hidden = !show; if (!show) return;
      const w = view(D.parts[k]), y = Math.round(el.offsetTop + el.offsetHeight / 2);
      if (b.dataset.k !== `${k}${w}${y}`) { b.dataset.k = `${k}${w}${y}`; b.dataset.i = k; b.className = "ptag " + w; b.textContent = w === "you" && D.peer ? D.peer : TAG[w]; b.style.top = y + "px"; }
      if (id === "#lyr-now") $("#lyr").dataset.part = w;
    });
    if (i < 0) $("#lyr").dataset.part = "";
  }
  function drawPeer(g, G) {   // 對方的音高線：紫色虛線
    if (!linked() || D.pv.length < 2) return;
    g.save(); g.strokeStyle = colors.peer || "#8f86e8"; g.lineWidth = 2.4; g.setLineDash([7, 5]); g.lineCap = "round"; g.beginPath();
    let prev = null, sh = D.pshift || 0;
    for (const x of D.pv) {
      if (x.m == null || x.t < G.left - 0.2) { prev = null; continue; }
      const ref = refAt(x.t); if (!isNaN(ref)) sh = 12 * Math.round((x.m - ref) / 12);
      const y = x.m - sh; if (prev && x.t > prev.t && x.t - prev.t < 0.15 && Math.abs(y - prev.y) <= 3) g.lineTo(G.x(x.t), G.y(y)); else g.moveTo(G.x(x.t), G.y(y));
      prev = { t: x.t, y };
    }
    D.pshift = sh; g.stroke(); g.restore();
  }
  /* 直播歌詞（/overlay）要跟著直播那一路的聲音一起晚 */
  const lag = () => (linked() && D.st && D.st.up && (D.role === "guest" || D.mode === "even") ? D.lateN / 1000 * (S.speed || 1) : 0);

  /* ---------------------------------------------------------- 開房間、加入、離開 */
  const fmtCode = c => c.replace(/(.{4})(?=.)/g, "$1-");
  const readCode = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  async function open(role, code) {
    if (D.state !== "off" || D.busy) return;
    if (role === "guest" && (code.length !== 12 || [...code].some(c => !ABC.includes(c)))) { D.err = "邀請碼是 12 個英文字母和數字，請再確認一次"; return ui(); }
    D.busy = true; D.err = ""; ui();
    try {
      if (role === "guest") pause();   // 房主開房間不會打斷正在播的歌
      D.micWas = !!S.mic; await audioUp();
      Object.assign(D, { role, code, me: uid(), peerId: null, peer: "", rev: D.rev, ready: 0, prog: 0, tl: null, pending: null, extra: 0, tries: 0, seen: false, v: null, vrev: 0, pv: [], state: role === "host" ? "wait" : "join" });
      sig = new Signal(code, o => onSignal(o).catch(e => console.error("合唱配對", e))); await sig.open(); D.since = performance.now();
      if (role === "guest") announce(); if (S.song) loadParts(S.song);
    } catch (e) { console.error(e); audioDown(); D.state = "off"; D.err = e.message || String(e); }
    D.busy = false; S.dirty = true; ui();
  }
  function create() { return open("host", [...crypto.getRandomValues(new Uint32Array(12))].map(x => ABC[x % ABC.length]).join("")); }
  function join(c) { return open("guest", readCode(c)); }
  function leave(quiet) {
    if (D.state === "off") return;
    const wasGuest = D.role === "guest", shared = S.song && S.song.duet;
    if (!tell({ k: "bye" }) && sig && D.peerId) sig.send({ t: "bye" }).catch(() => {});
    pause({ duet: true }); D.state = "off"; clearTimeout(joinT);
    const p = pc, s = sig; pc = null; sig = null; setTimeout(() => { try { p && p.close(); } catch {} s && s.close(); }, 300);   // 留一點時間把「離開」送出去
    ctl = file = voice = null; audioDown(); Object.assign(D, { role: null, code: "", inbox: null, v: null, pending: null, waiting: false, sending: false, st: null, age: null, seat: null, pv: [], show: false });
    if (!D.micWas && S.mic) stopMic();   // 麥克風是合唱幫忙開的：離開時關回去
    if (shared) { S.song = null; S.bufs = {}; S.lines = []; S.notes = []; S.pitch = null; S.t = 0; S.dur = 0; $("#nav-practice").disabled = true; $("#p-title").textContent = ""; show("lib"); }   // 對方傳來的歌：離開就沒了
    if (!wasGuest) api("/api/duet/clear", { json: {} }).catch(() => {});
    if (!quiet) toast("已離開合唱房", 2000);
    S.dirty = true; resetLyrNodes(); ui();
  }
  addEventListener("pagehide", () => { if (D.state !== "off") { tell({ k: "bye" }); } });

  /* ---------------------------------------------------------- 畫面 */
  const sec = ms => (ms / 1000).toFixed(2).replace(/0$/, "") + " 秒";
  function quality() {
    const s = D.st; if (!s || s.rtt == null) return { t: "量測中…", c: "" };
    const lost = s.n ? s.lost / (s.n + s.lost) : 0, bad = lost > 0.05 || s.rtt > 150, mid = lost > 0.01 || s.rtt > 60;
    return { t: `${bad ? "連線不穩" : mid ? "連線普通" : "連線良好"}，來回 ${Math.round(s.rtt)} 毫秒`, c: bad ? "bad" : mid ? "mid" : "ok" };
  }
  const put = (sel, t) => { const e = $(sel); if (e && e.textContent !== t) e.textContent = t; };
  const vis = (sel, on) => { const e = $(sel); if (e && e.hidden === on) e.hidden = !on; };
  function heard() {
    if (!D.age || !D.peerAge) return "";
    const p = plan(), h = D.role === "host";
    const slow = h && D.mode === "me" && D.seat && D.seat.song && D.seat.off > 15 ? `（網路變慢，目前慢 ${Math.round(D.seat.off)} 毫秒，下次按播放會自動調好）` : "";
    if (D.mode === "me") return h ? `你和觀眾聽「${D.peer}」：對齊${slow}；「${D.peer}」聽你：慢約 ${sec(p.offG)}` : `你聽「${D.peer}」會慢約 ${sec(D.seat && D.seat.song ? D.seat.off : (D.age.hi + D.peerAge.p + 64))}，「${D.peer}」聽你是對齊的`;
    return `互相聽到對方都慢約 ${sec(p.offH)}`;
  }
  function ui() {
    const on = D.state !== "off", l = linked(), q = quality();
    $("#duet-btn").classList.toggle("cur", on); put("#duet-btn", l ? "合唱中" : on ? "合唱（等待中）" : "合唱");
    vis("#duet-row", on);
    if (on) {
      $("#duet-row").dataset.q = l ? q.c : "wait";
      put("#du-peer", l ? `和「${D.peer}」合唱中` : D.state === "wait" ? "合唱房開著，等對方加入" : D.state === "lost" ? "連線斷了，重新連線中…" : "加入合唱房中…");
      const load = l && D.role === "host" && S.song && !S.song.duet && D.ready !== D.rev ? `對方載入歌曲 ${D.prog}%` : l && D.role === "guest" && D.inbox ? `載入歌曲 ${D.prog}%` : "";
      put("#du-net", l ? load || q.t : ""); vis("#du-solo", l && D.waiting); vis("#du-vol-wrap", l);
      put("#du-mute", !S.mic ? "麥克風沒開" : D.mute ? "我的聲音：關" : "我的聲音：開"); $("#du-mute").classList.toggle("on", D.mute || !S.mic); $("#du-mute").setAttribute("aria-pressed", String(D.mute));
    }
    if ($("#duet-dlg").hidden) return;
    vis("#du-idle", !on); vis("#du-room", on); vis("#du-err", !!D.err); put("#du-err", D.err); $("#du-create").disabled = $("#du-join").disabled = !!D.busy;
    if (!on) return;
    vis("#du-code-box", D.role === "host" && !l); put("#du-code-v", D.show ? fmtCode(D.code) : "••••-••••-••••"); put("#du-show", D.show ? "遮住" : "顯示");
    const late = performance.now() - (D.since || 0) > 12000, up = sig ? sig.up : 0;
    put("#du-status", l ? `和「${D.peer}」連上了。${q.t}。` : !up ? (late ? "連不上配對服務：請確認這台電腦的網路，防火牆或 VPN 可能擋住了。" : "連上配對服務中…")
      : D.role === "host" ? "把邀請碼傳給對方，對方在他的練唱台按「合唱」貼上就會連上。" : D.seen ? "找到房主了，正在互相連線…" : late ? "還沒找到這個房間：請確認邀請碼，還有房主的合唱房是開著的。" : "尋找房間中…");
    put("#du-heard", l ? heard() : ""); vis("#du-mode-box", D.role === "host");
    $$("[data-du-mode]").forEach(b => { const x = b.dataset.duMode === D.mode; b.classList.toggle("on", x); b.setAttribute("aria-pressed", String(x)); });
    put("#du-cal-v", calibrated() ? `已校正：${Math.round(devMs())} 毫秒` : "還沒校正，先用估計值（可能差個幾十毫秒）");
    const need = needLive();
    vis("#du-live-no", !need); vis("#du-live-yes", need);
    if (need) {
      const own = !$("#du-own-obs").checked, url = `${location.origin}/duet-live${own ? "" : "?me=0"}`; if ($("#du-url").value !== url) $("#du-url").value = url;
      put("#du-obs", D.st && D.st.up ? "✓ OBS 已連上" : "OBS 還沒連上"); $("#du-obs").classList.toggle("ok", !!(D.st && D.st.up));
      put("#du-late", D.lateN > 500 ? `500 毫秒，再加一個同樣的濾鏡設 ${D.lateN - 500 > 500 ? "500 毫秒、第三個 " + (D.lateN - 1000) : D.lateN - 500}` : "500"); vis("#du-own-tip", !own); vis("#du-mute-tip", own); put("#du-own-ms", String(Math.max(0, Math.round((D.lateN - devMs()) / 10) * 10)));
    }
    const sel = $("#du-mic"), src = $("#mic-dev"), sig2 = src.innerHTML; if (sel._h !== sig2) { sel.innerHTML = sig2; sel._h = sig2; } if (document.activeElement !== sel) sel.value = src.value;
    $("#du-lv").style.setProperty("--v", Math.min(100, Math.round((D.st ? D.st.peak : 0) * 100)) + "%");
  }
  function wireUi() {
    const dlg = $("#duet-dlg"), openDlg = () => { D.err = D.state === "off" ? D.err : ""; $("#du-name").value = store.get("duetName", ""); $("#du-own-obs").checked = store.get("duetOwnObs", false); dlg.hidden = false; ui(); };
    $("#duet-btn").onclick = openDlg; $("#du-open").onclick = openDlg;
    const shut = () => { dlg.hidden = true; D.show = false; if (D.state === "off") D.err = ""; };
    $("#du-close").onclick = shut; dlg.addEventListener("click", e => { if (e.target === dlg) shut(); }); dlg.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Escape") shut(); });
    $("#du-name").oninput = e => store.set("duetName", clean(e.target.value, 20));
    $("#du-create").onclick = create; $("#du-join").onclick = () => join($("#du-code").value);
    $("#du-code").onkeydown = e => { if (e.key === "Enter") join(e.target.value); };
    $("#du-show").onclick = () => { D.show = !D.show; ui(); };
    const copy = async (t, msg) => { try { await navigator.clipboard.writeText(t); } catch { const x = document.createElement("textarea"); x.value = t; dlg.appendChild(x); x.select(); document.execCommand("copy"); x.remove(); } toast(msg, 2500); };
    $("#du-copy").onclick = () => copy(fmtCode(D.code), "已複製邀請碼，傳給對方就可以");
    $("#du-url-copy").onclick = () => copy($("#du-url").value, "已複製網址，到 OBS 新增「瀏覽器」來源貼上");
    $("#du-leave").onclick = () => { leave(); shut(); };
    $("#du-solo").onclick = () => { D.solo = true; D.waiting = false; S.wantPlay = false; play(); };
    $("#du-vol").value = String(D.vol); $("#du-vol").oninput = e => { D.vol = +e.target.value; store.set("duetVol", D.vol); if (N.vg) N.vg.gain.value = D.vol; if (N.mix) N.mix.port.postMessage({ gp: D.vol }); };
    $("#du-own").value = String(store.get("duetOwn", 1)); $("#du-own").oninput = e => { store.set("duetOwn", +e.target.value); if (N.mix) N.mix.port.postMessage({ go: +e.target.value }); };
    $("#du-mute").onclick = () => { if (!S.mic) return startMic(); D.mute = !D.mute; if (W) W.postMessage({ k: "mute", on: D.mute }); ui(); };
    $("#du-cal").onclick = calibrate; $("#du-own-obs").onchange = e => { store.set("duetOwnObs", e.target.checked); ui(); };
    $("#du-mic").onchange = e => { const s = $("#mic-dev"); s.value = e.target.value; s.dispatchEvent(new Event("change")); };
    $$("[data-du-mode]").forEach(b => (b.onclick = () => { D.mode = b.dataset.duMode; store.set("duetMode", D.mode); D.extra = 0; tell({ k: "mode", v: D.mode }); liveOn(); ui(); if (S.playing) { toast("換好了，從現在的位置重新對齊", 2000); S.t = cur(); play(); } }));
    $("#du-all").onclick = () => { D.parts = S.lines.map(() => 0); partsChanged(); };
    $("#du-turn").onclick = () => { let k = 0; D.parts = S.lines.map(l => (isInfoLine(l.text) ? 0 : (k++ % 2) + 1)); partsChanged(); };
  }
  wireUi(); ui();
  return { D, get guest() { return guest(); }, get linked() { return linked(); }, get on() { return D.state !== "off"; }, get N() { return N; }, begin, asks, toggle, paused, vfs, stem, songLoaded, blocks, noJudge, loadParts, micOn, monitor, tags, drawPeer, lag, create, join, leave, calibrate, plan, devMs };
})();
