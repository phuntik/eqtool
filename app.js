'use strict';
const APPV = 'eq-v0.1.11';  // подставляет build.py из sw.js
/* EQ Trainer — веб-апп. Транспорт (BLE / демо) → парсер пакетов → буфер → детектор попыток + график. */

// ---------- протокол (см. PROTOCOL.md) ----------
const UUID = n => `e9a1000${n}-5c3b-4c1e-9f2a-7d1b3a6c0e01`;
const SVC = UUID(1), CH_DATA = UUID(2), CH_INFO = UUID(3), CH_CTRL = UUID(4), CH_PWR = UUID(5), CH_OTA = UUID(6);

function parsePacket(dv) {
  if (dv.byteLength < 8 || dv.getUint8(0) !== 0x01) return null;
  const n = dv.getUint8(1);
  if (dv.byteLength < 8 + 2 * n) return null;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = dv.getInt16(8 + 2 * i, true);
  return { seq: dv.getUint16(2, true), first: dv.getUint32(4, true), samples };
}

function buildPacket(seq, first, pa) {
  const dv = new DataView(new ArrayBuffer(8 + 2 * pa.length));
  dv.setUint8(0, 1); dv.setUint8(1, pa.length); dv.setUint16(2, seq & 0xffff, true); dv.setUint32(4, first, true);
  pa.forEach((v, i) => dv.setInt16(8 + 2 * i, Math.max(-32767, Math.min(32767, Math.round(v))), true));
  return dv;
}

// ---------- транспорт: BLE ----------
class BleTransport {
  constructor(h, dev) { this.h = h; this.dev = dev || null; }
  static supported() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }
  async pick() { if (!this.dev) this.dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }, { namePrefix: 'EQ-' }], optionalServices: [SVC] }); }
  async start() {
    await this.pick();
    const dev = this.dev;
    if (!dev._eq) { dev._eq = true; dev.addEventListener('gattserverdisconnected', () => onBleLost(dev)); } // один слушатель на плату
    this.h.onState('connecting', this.dev.name);
    this.step = 'connect'; const srv = await this.dev.gatt.connect();
    this.step = 'service'; const s = await srv.getPrimaryService(SVC);
    this.step = 'info';
    try {
      const raw = await (await s.getCharacteristic(CH_INFO)).readValue();
      this.h.onInfo(JSON.parse(new TextDecoder().decode(raw)));
    } catch (e) { this.h.onInfo({}); }
    this.step = 'ctrl'; this.ctrl = await s.getCharacteristic(CH_CTRL);
    try { this.ota = await s.getCharacteristic(CH_OTA); } catch (e) { this.ota = null; } // OTA — с прошивки 0.2.0
    try { // аккумулятор — есть с прошивки 0.1.2
      const pw = await s.getCharacteristic(CH_PWR);
      const onPw = dv => dv.byteLength >= 4 && this.h.onPower({ pct: dv.getUint8(0), flags: dv.getUint8(1), mv: dv.getUint16(2, true) });
      pw.addEventListener('characteristicvaluechanged', e => onPw(e.target.value));
      onPw(await pw.readValue()); await pw.startNotifications();
    } catch (e) { this.h.onPower(null); }
    this.step = 'data'; const d = await s.getCharacteristic(CH_DATA);
    d.addEventListener('characteristicvaluechanged', e => { const p = parsePacket(e.target.value); if (p) this.h.onPacket(p); });
    await d.startNotifications();
    this.h.onState('live', this.dev.name);
  }
  async send(bytes) { try { await this.ctrl.writeValueWithoutResponse(new Uint8Array(bytes)); } catch (e) { /* не критично */ } }
  stop() { try { this.dev && this.dev.gatt.connected && this.dev.gatt.disconnect(); } catch (e) {} }
}

// ---------- транспорт: демо (эмулятор датчика по тому же протоколу) ----------
class DemoTransport {
  constructor(h) { this.h = h; this.idx = 0; this.seq = 0; this.q = []; this.seg = null; this.t = 0; this.offset = 35; }
  start() {
    this.h.onInfo({ proto: 1, fw: 'демо', rate: 1000, range_pa: 20000, sensor: 'эмулятор' });
    this.h.onState('demo', 'Демо');
    this.h.onPower({ pct: 70, flags: 0, mv: 3900 });
    this.t0 = performance.now(); this.sent = 0;
    this.timer = setInterval(() => this.tick(), 20);
  }
  plan() { // серия импульсов Френзеля → пауза → удержание → пауза
    const r = (a, b) => a + Math.random() * (b - a);
    const q = [{ d: 1500, f: () => 0 }];
    const n = 4 + (Math.random() * 3 | 0);
    for (let i = 0; i < n; i++) {
      const pk = r(2200, 4600), up = r(50, 90), dn = r(110, 180);
      q.push({ d: up + dn, f: t => t < up ? pk * Math.sin(t / up * Math.PI / 2) : pk * Math.exp(-(t - up) / (dn / 3.2)) });
      q.push({ d: r(380, 700), f: () => 0 });
    }
    q.push({ d: 2200, f: () => 0 });
    const hp = r(3200, 5200), ru = r(350, 600), hd = r(1800, 3200), rd = r(250, 400);
    q.push({ d: ru + hd + rd, f: t => t < ru ? hp * (1 - Math.cos(t / ru * Math.PI)) / 2
      : t < ru + hd ? hp * (1 - 0.06 * (t - ru) / hd) + 120 * Math.sin((t - ru) / 140)
      : hp * 0.94 * (1 - (t - ru - hd) / rd) });
    q.push({ d: 2000, f: () => 0 });
    const tv = r(-2600, -1500); // Тойнби: глоток с зажатым носом — сначала разрежение
    q.push({ d: 520, f: t => t < 320 ? tv * Math.sin(t / 320 * Math.PI) : 500 * Math.sin((t - 320) / 200 * Math.PI) });
    q.push({ d: 2400, f: () => 0 });
    this.q = q;
  }
  sample() {
    if (!this.seg || this.t >= this.seg.d) {
      if (this.seg) this.t -= this.seg.d;
      if (!this.q.length) this.plan();
      this.seg = this.q.shift();
    }
    const v = this.seg.f(this.t) + this.offset + (Math.random() - 0.5) * 16;
    this.t += 1;
    return v;
  }
  tick() {
    const due = Math.floor((performance.now() - this.t0)); // мс = сэмплы при 1 кГц
    while (this.sent + 20 <= due) {
      const pa = []; for (let i = 0; i < 20; i++) pa.push(this.sample());
      const p = parsePacket(buildPacket(this.seq++, this.idx, pa));
      this.idx += 20; this.sent += 20;
      this.h.onPacket(p);
    }
  }
  send(bytes) { if (bytes[0] === 0x01) this.offset = 0; }
  stop() { clearInterval(this.timer); }
}

// ---------- состояние ----------
const RATE_DEF = 1000, BUF_SEC = 60;
const S = {
  rate: RATE_DEF, buf: new Float32Array(RATE_DEF * BUF_SEC), valid: new Uint8Array(RATE_DEF * BUF_SEC),
  lastIdx: -1, lastArrival: 0, head: -1, zero: 0,
  unit: 'hpa', win: 10, target: 0, transport: null, mode: 'off', info: {},
  attempts: [], cur: null, below: 0,
};
const PREF_KEY = 'eq-prefs-v1';
try { Object.assign(S, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); } catch (e) {}
function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify({ unit: S.unit, win: S.win, target: S.target })); } catch (e) {} }

const UNITS = { hpa: { k: 1, name: 'гПа', dec: 1 }, cmh2o: { k: 1.01972, name: 'смH₂O', dec: 1 } };
const fmt = (hpa, dec) => (hpa * UNITS[S.unit].k).toFixed(dec ?? UNITS[S.unit].dec);

const N = () => S.buf.length;
function resetBuffer() { S.valid.fill(0); S.lastIdx = -1; S.head = -1; S.jit = 0; S.lastArrival = 0; S.cur = null; S.below = 0; }

// ---------- детектор попыток ----------
const TH_START = 5, TH_END = 2, END_HOLD_MS = 150, MIN_MS = 40;
function detect(idx, v) {
  if (!S.cur) {
    if (v >= TH_START) { S.cur = { start: idx, peak: v, peakIdx: idx }; S.below = 0; }
    return;
  }
  const c = S.cur;
  if (v > c.peak) { c.peak = v; c.peakIdx = idx; }
  if (v < TH_END) { if (++S.below >= END_HOLD_MS * S.rate / 1000) finishAttempt(idx - S.below); }
  else S.below = 0;
}
function finishAttempt(end) {
  const c = S.cur; S.cur = null; S.below = 0;
  const dur = (end - c.start) / S.rate * 1000;
  if (dur < MIN_MS) return;
  let hold = 0, rise = null;
  for (let i = c.start; i <= end; i++) {
    const v = S.buf[i % N()] - S.zero;
    if (v >= 0.8 * c.peak) hold++;
    if (rise === null && v >= 0.9 * c.peak) rise = (i - c.start) / S.rate * 1000;
  }
  S.attempts.unshift({ at: Date.now(), peak: c.peak, dur, hold: hold / S.rate * 1000, rise: rise || 0, kind: dur < 600 ? 'pulse' : 'hold' });
  if (S.attempts.length > 200) S.attempts.length = 200;
  renderAttempts();
}

// ---------- приём пакетов ----------
const handlers = {
  onInfo(info) { S.info = info || {}; otaAfterReboot(); if (info && info.rate && info.rate !== S.rate) { S.rate = info.rate; S.buf = new Float32Array(S.rate * BUF_SEC); S.valid = new Uint8Array(S.rate * BUF_SEC); } resetBuffer(); renderInfo(); },
  onPacket(p) {
    if (S.lastIdx >= 0 && p.first + p.samples.length - 1 < S.lastIdx - S.rate) resetBuffer(); // перезапуск устройства
    for (let i = 0; i < p.samples.length; i++) {
      const idx = p.first + i, hpa = p.samples[i] / 100;
      S.buf[idx % N()] = hpa; S.valid[idx % N()] = 1;
      detect(idx, hpa - S.zero);
    }
    // дыра в номерах — помечаем пропуск, чтобы линия рвалась
    if (S.lastIdx >= 0) for (let j = S.lastIdx + 1; j < p.first && j > p.first - N(); j++) S.valid[j % N()] = 0;
    S.lastIdx = Math.max(S.lastIdx, p.first + p.samples.length - 1);
    // джиттер прихода пакетов: максимум интервала с медленным спадом → запас графика
    const t = performance.now();
    if (S.lastArrival) { const g = t - S.lastArrival; if (g < 1000) S.jit = Math.max(g, (S.jit || 0) * 0.98); }
    S.lastArrival = t;
  },
  onPower(p) { S.bat = p; renderBattery(); },
  onState(state, name) { S.mode = state; renderStatus(name); renderFw(); if (state === 'live') checkFw(); if (state === 'live' || state === 'demo') keepAwake(); },
};

// ---------- подключение / автопереподключение ----------
// Плата помнится (localStorage + getDevices, если браузер его даёт): после перезагрузки/закрытия вкладки
// и при обрыве апп сам пробует подключиться 10 мин (столько плата ждёт до сна), пока вкладка на экране.
const LAST_DEV = 'eq-last-dev', RECONN_MS = 10 * 60 * 1000;
let reconnTimer = null, reconnUntil = 0;
function onBleLost(dev) {
  if (!(S.transport instanceof BleTransport) || S.transport.dev !== dev) return;
  handlers.onState('lost', dev.name); S.knownDev = dev; scheduleReconnect(dev, 2000);
}
function scheduleReconnect(dev, first) { reconnUntil = performance.now() + RECONN_MS; clearTimeout(reconnTimer); reconnTimer = setTimeout(() => tryReconnect(dev), first); }
async function tryReconnect(dev) {
  reconnTimer = null;
  if (S.mode === 'live' || S.mode === 'connecting') return;
  if (document.visibilityState === 'visible' && await connectDev(dev, true)) return;
  if (performance.now() < reconnUntil) reconnTimer = setTimeout(() => tryReconnect(dev), 4000);
  else if (S.mode !== 'demo') handlers.onState('off');
}
async function connectDev(dev, quiet) {
  const prev = S.transport, t = new BleTransport(handlers, dev);
  try {
    if (!dev) await t.pick();                                 // выбор платы — без таймаута, человек думает
    let to; await Promise.race([t.start(), new Promise((_, rej) => to = setTimeout(() => rej(new Error(`нет ответа 15 с (шаг ${t.step || '?'})`)), 15000))]).finally(() => clearTimeout(to));
    if (prev && prev !== t) prev.stop();
    clearTimeout(reconnTimer); reconnTimer = null;
    S.transport = t; S.knownDev = t.dev; S.zero = 0; S.attempts = []; renderAttempts(); renderFw(); // onState('live') пришёл до S.transport = t
    try { localStorage.setItem(LAST_DEV, t.dev.id); } catch (e) {}
    return true;
  } catch (e) {
    try { t.dev && t.dev.gatt.connected && t.dev.gatt.disconnect(); } catch (_) {}
    if (e && e.name === 'NotFoundError' && !dev) { if (prev) handlers.onState(prev instanceof DemoTransport ? 'demo' : S.mode, 'Демо'); return false; } // закрыл выбор
    if (!quiet) toast('Не удалось подключиться: ' + (e && e.message || e) + '. Проверь, что плата включена и рядом' + (dev ? '; ещё нажатие — выбор платы.' : '.'));
    handlers.onState(prev instanceof DemoTransport ? 'demo' : (dev ? 'lost' : 'off'), dev ? dev.name : 'Демо');
    return false;
  }
}
async function connectBle() {
  if (!BleTransport.supported()) { toast('Bluetooth в этом браузере недоступен. Открой апп в Chrome на Android.'); return; }
  const known = S.mode !== 'live' && !S.pickNext && S.knownDev;
  if (known) { clearTimeout(reconnTimer); if (await connectDev(known, false)) return; S.pickNext = true; return; } // та же плата без выбора
  S.pickNext = false; await connectDev(null, false);
}
async function autoStart() {
  let id = null; try { id = localStorage.getItem(LAST_DEV); } catch (e) {}
  if (!id || !BleTransport.supported()) return startDemo();
  handlers.onState('off');                                      // плата уже была — демо не включаем
  try {
    const d = navigator.bluetooth.getDevices && (await navigator.bluetooth.getDevices()).find(x => x.id === id);
    if (d) { S.knownDev = d; handlers.onState('lost', d.name); scheduleReconnect(d, 0); }
  } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.knownDev && reconnTimer) { clearTimeout(reconnTimer); tryReconnect(S.knownDev); } });
function startDemo() {
  clearTimeout(reconnTimer); reconnTimer = null;          // демо вручную — автопереподключение не мешает
  if (S.transport) S.transport.stop();
  S.transport = new DemoTransport(handlers); S.zero = 0; S.attempts = []; renderAttempts();
  S.transport.start();
}
function doZero() {
  // ноль = среднее за последние 300 мс
  if (S.lastIdx < 0) return;
  let s = 0, n = 0; const k = Math.min(300, S.lastIdx + 1);
  for (let i = S.lastIdx - k + 1; i <= S.lastIdx; i++) if (S.valid[i % N()]) { s += S.buf[i % N()]; n++; }
  if (n) S.zero = s / n;
  toast('Ноль выставлен');
}

// ---------- экран не гаснет во время сессии ----------
let wake = null;
async function keepAwake() { try { if (!wake && navigator.wakeLock) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); } } catch (e) {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (S.mode === 'live' || S.mode === 'demo')) keepAwake(); });

// ---------- UI ----------
const $ = id => document.getElementById(id);
let toastT;
function toast(msg) { const el = $('toast'); el.textContent = msg; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, 3800); }

function renderStatus(name) {
  const st = $('status'), map = { off: ['Не подключено', 'off'], connecting: ['Подключение…', 'wait'], live: [name || 'Датчик', 'live'], demo: ['Демо-режим', 'demo'], lost: ['Связь потеряна', 'err'] };
  const [txt, cls] = map[S.mode] || map.off;
  st.textContent = txt; st.dataset.state = cls;
  $('btn-connect').textContent = (S.mode === 'live' || S.knownDev) ? 'Переподключить' : 'Подключить датчик';
}
function renderBattery() {
  const el = $('bat'), b = S.bat;
  if (!b || b.pct === 255) { el.hidden = true; return; }
  el.hidden = false;
  el.style.setProperty('--lvl', b.pct);
  el.dataset.low = b.pct <= 20 ? '1' : '';
  el.querySelector('span').textContent = (b.flags & 2) ? 'заряжен' : (b.flags & 1) ? b.pct + '% ⚡' : b.pct + '%';
  el.title = `аккумулятор ${b.mv} мВ`;
}
function renderInfo() { const i = S.info || {}; $('info-t').textContent = `веб ${APPV}` + (i.fw ? ` · прошивка ${i.fw}${i.hw ? ' (' + i.hw + ')' : ''} · протокол v${i.proto ?? '?'} · ${S.rate} Гц · ${i.sensor ?? ''}` : '') + ' · '; renderFw(); }
renderInfo();
function renderUnits() {
  document.querySelectorAll('[data-unit-label]').forEach(e => e.textContent = UNITS[S.unit].name);
  document.querySelectorAll('#seg-unit button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === S.unit));
  document.querySelectorAll('#seg-win button').forEach(b => b.setAttribute('aria-pressed', +b.dataset.v === S.win));
  $('target-val').textContent = S.target ? fmt(S.target, 0) : 'выкл';
  renderAttempts();
}
function renderAttempts() {
  const list = $('attempts'), a = S.attempts;
  $('sum-count').textContent = a.length;
  $('sum-best').textContent = a.length ? fmt(Math.max(...a.map(x => x.peak))) : '—';
  const holds = a.filter(x => x.kind === 'hold');
  $('sum-hold').textContent = holds.length ? (Math.max(...holds.map(x => x.hold)) / 1000).toFixed(1) : '—';
  if (!a.length) { list.innerHTML = '<li class="empty">Попытки появятся здесь: дуй в трубку — каждая продувка выше 5 гПа записывается автоматически.</li>'; return; }
  list.innerHTML = a.slice(0, 30).map((x, i) => {
    const t = new Date(x.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const hit = S.target && x.peak >= S.target ? ' hit' : '';
    return `<li class="att${hit}"><span class="kind ${x.kind}">${x.kind === 'pulse' ? 'импульс' : 'удержание'}</span>
      <span class="num"><b>${fmt(x.peak)}</b> <small>${UNITS[S.unit].name}</small></span>
      <span class="num">${(x.dur / 1000).toFixed(2)} <small>с</small></span>
      <span class="num">${(x.hold / 1000).toFixed(2)} <small>с</small></span>
      <span class="num mut">${(x.rise | 0)} <small>мс</small></span>
      <span class="mut tm">${t}</span></li>`;
  }).join('');
}

// ---------- график ----------
const cv = $('chart'), ctx = cv.getContext('2d');
let colors = {}, colorsAt = 0, yMax = 60, yMin = 0;
function readColors() { const cs = getComputedStyle(document.documentElement); ['--signal', '--signal-fill', '--grid', '--muted', '--target', '--fg'].forEach(k => colors[k] = cs.getPropertyValue(k).trim()); colorsAt = performance.now(); }
function niceMax(v) { const steps = [20, 30, 40, 60, 80, 100, 150, 200]; return steps.find(s => s >= v) || 200; }

function frame(now) {
  requestAnimationFrame(frame);
  if (now - colorsAt > 1000) readColors();
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);

  // плавная «голова»: едет с постоянной скоростью rate, мягко подтягиваясь к цели
  // «последний пакет + прошедшее время − запас»; запас = джиттер BLE ×1.3 (40–400 мс)
  const dt = Math.min(100, now - (S.lastFrame || now)); S.lastFrame = now;
  if (S.lastIdx >= 0) {
    const delay = Math.min(400, Math.max(40, (S.jit || 0) * 1.3 + 15)) * S.rate / 1000;
    const target = S.lastIdx + (now - S.lastArrival) * S.rate / 1000 - delay;
    if (S.head < 0 || Math.abs(target - S.head) > S.rate * 0.5) S.head = Math.min(target, S.lastIdx);
    else {
      const k = Math.max(-0.5, Math.min(0.5, (target - S.head) / (S.rate * 0.2)));
      S.head = Math.min(S.lastIdx, S.head + dt * S.rate / 1000 * (1 + k));
    }
  }
  const head = Math.floor(S.head), span = S.win * S.rate;
  const padL = 34, padR = 8, padT = 10, padB = 20, cw = W - padL - padR, ch = H - padT - padB;

  // min/max по колонкам пикселей
  const cols = Math.max(1, Math.floor(cw)), per = span / cols;
  // буферы колонок переиспользуются между кадрами (растут только при расширении canvas)
  if (!frame.mins || frame.mins.length < cols) { frame.mins = new Float32Array(cols); frame.maxs = new Float32Array(cols); frame.ok = new Uint8Array(cols); }
  const mins = frame.mins, maxs = frame.maxs, ok = frame.ok; ok.fill(0, 0, cols);
  let vmax = 0, vmin = 0;
  if (head >= 0) for (let c = 0; c < cols; c++) {
    const a = Math.floor(head - span + c * per), b = Math.floor(head - span + (c + 1) * per);
    let mn = Infinity, mx = -Infinity;
    for (let i = Math.max(a, head - N() + 1, 0); i < b && i <= head; i++) {
      const k = i % N(); if (!S.valid[k]) continue;
      const v = (S.buf[k] - S.zero) * UNITS[S.unit].k; if (v < mn) mn = v; if (v > mx) mx = v;
    }
    if (mx > -Infinity) { mins[c] = mn; maxs[c] = mx; ok[c] = 1; if (mx > vmax) vmax = mx; if (mn < vmin) vmin = mn; }
  }
  const tgt = S.target * UNITS[S.unit].k;
  const want = niceMax(Math.max(40, vmax * 1.1, tgt * 1.15));
  yMax += (want - yMax) * 0.12;
  const wantMin = vmin < -3 ? -niceMax(Math.max(20, -vmin * 1.1)) : 0; // вакуум: ось уходит ниже нуля только когда он есть
  yMin += (wantMin - yMin) * 0.12;
  const y = v => padT + ch - Math.max(-0.02, Math.min(1.02, (v - yMin) / (yMax - yMin))) * ch;

  // сетка и подписи
  const rng = yMax - yMin, step = rng > 120 ? 50 : rng > 60 ? 20 : 10;
  ctx.font = '11px "JetBrains Mono", ui-monospace, monospace'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = Math.ceil(yMin / step) * step; v <= yMax + 0.01; v += step) {
    ctx.strokeStyle = colors['--grid']; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(padL, Math.round(y(v)) + 0.5); ctx.lineTo(W - padR, Math.round(y(v)) + 0.5); ctx.stroke();
    ctx.fillStyle = colors['--muted']; ctx.fillText(v, padL - 6, y(v));
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  const tstep = S.win > 10 ? 5 : S.win > 5 ? 2 : 1;
  ctx.fillStyle = colors['--muted'];
  for (let s = 0; s <= S.win; s += tstep) {
    const x = padL + cw - s / S.win * cw;
    ctx.textAlign = s === 0 ? 'right' : s === S.win ? 'left' : 'center';
    ctx.fillText(s ? `−${s}с` : 'сейчас', x, H - 5);
  }

  // цель
  if (tgt > 0) {
    ctx.save(); ctx.setLineDash([6, 5]); ctx.strokeStyle = colors['--target']; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(padL, y(tgt)); ctx.lineTo(W - padR, y(tgt)); ctx.stroke(); ctx.restore();
  }

  // заливка + линия (по максимумам, с вертикальными штрихами min-max)
  ctx.lineJoin = 'round';
  let started = false; ctx.beginPath();
  for (let c = 0; c < cols; c++) { if (!ok[c]) { started = false; continue; } const x = padL + c; if (!started) { ctx.moveTo(x, y(maxs[c])); started = true; } else ctx.lineTo(x, y(maxs[c])); }
  ctx.strokeStyle = colors['--signal']; ctx.lineWidth = 2; ctx.stroke();
  ctx.beginPath();
  for (let c = 0; c < cols; c++) if (ok[c] && maxs[c] - mins[c] > 0.3) { ctx.moveTo(padL + c + 0.5, y(mins[c])); ctx.lineTo(padL + c + 0.5, y(maxs[c])); }
  ctx.lineWidth = 1; ctx.stroke();
  // area
  ctx.beginPath(); started = false; let lastX = padL;
  for (let c = 0; c < cols; c++) { if (!ok[c]) continue; const x = padL + c; if (!started) { ctx.moveTo(x, y(0)); started = true; } ctx.lineTo(x, y(maxs[c])); lastX = x; }
  if (started) { ctx.lineTo(lastX, y(0)); ctx.closePath(); ctx.fillStyle = colors['--signal-fill']; ctx.fill(); }

  // текущее значение (сглаживание 30 мс) — обновляем цифры 12 раз/с
  if (head >= 0 && now - (frame.numAt || 0) > 80) {
    frame.numAt = now;
    let s = 0, n = 0; for (let i = head - 0.03 * S.rate; i <= head; i++) { const k = ((Math.floor(i) % N()) + N()) % N(); if (S.valid[k]) { s += S.buf[k]; n++; } }
    const v = n ? s / n - S.zero : 0;
    $('now').textContent = fmt(v);
    $('now-peak').textContent = S.cur ? fmt(S.cur.peak) : (S.attempts[0] ? fmt(S.attempts[0].peak) : '—');
    $('now-peak-lbl').textContent = S.cur ? 'пик сейчас' : 'пик прошлой';
    $('readout').dataset.hit = S.target && v >= S.target ? '1' : '';
  }
}

// ---------- обновление прошивки по BLE (OTA, PROTOCOL.md) ----------
// Сайт держит fw/manifest.json {version, hw:{'3v3': файл, '5v': файл}}; плата говорит в INFO fw/hw/ota.
var FW_BASE = './fw/', OTA_ERR = { 1: 'плата не смогла начать', 2: 'сбой порядка данных', 3: 'ошибка записи флеша',
  4: 'контрольная сумма не сошлась', 5: 'плата не приняла образ', 6: 'сбой протокола', 7: 'файл не помещается' };
var fwLatest = null, fwCheckedAt = 0; // var: renderFw зовут и до этой строки (TDZ у let/const)
var isVer = v => /^\d+\.\d+\.\d+$/.test(v || '');
var verCmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
async function checkFw() {
  if (performance.now() - fwCheckedAt < 60000 && fwLatest) return renderFw();
  try { const r = await fetch(FW_BASE + 'manifest.json', { cache: 'no-store' }); if (r.ok) { fwLatest = await r.json(); fwCheckedAt = performance.now(); } } catch (e) {}
  renderFw();
}
function renderFw() {
  const el = $('fw'), i = S.info || {}, L = fwLatest, live = S.mode === 'live' && S.transport instanceof BleTransport;
  let h = '';
  if (S.ota && S.ota.pct != null) h = `<span>Обновление прошивки: ${S.ota.msg || Math.floor(S.ota.pct) + '%'}</span><progress max="100" value="${S.ota.pct}"></progress>`;
  else if (live && L && isVer(L.version) && isVer(i.fw) && verCmp(L.version, i.fw) > 0)
    h = i.ota && S.transport.ota && L.hw && L.hw[i.hw]
      ? `<span>Доступна прошивка ${L.version} (сейчас ${i.fw})</span><button id="btn-fw">Обновить прошивку</button>`
      : `<span>Есть прошивка ${L.version} (сейчас ${i.fw}). Эта плата обновляется по воздуху только с 0.2.0 — один раз прошей по USB.</span><a href="flash.html">Прошить по USB</a>`;
  el.innerHTML = h; el.hidden = !h;
  const b = $('btn-fw'); if (b) b.onclick = updateFw;
}
function findBytes(hay, needle) {
  outer: for (let i = 0; i <= hay.length - needle.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; }
  return -1;
}
async function updateFw() {
  const t = S.transport, i = S.info || {}, L = fwLatest, file = L && L.hw && L.hw[i.hw];
  if (!(t instanceof BleTransport) || !t.ota || !file || S.ota) return;
  if (!confirm(`Обновить прошивку ${i.fw} → ${L.version}?\n\nЗаймёт около минуты. Держи телефон рядом и не закрывай апп. Если связь оборвётся — плата останется на старой прошивке.`)) return;
  S.ota = { pct: 0, msg: 'скачиваю файл…' }; renderFw();
  try {
    const r = await fetch(FW_BASE + file, { cache: 'no-store' });
    if (!r.ok) throw new Error('файл прошивки не скачался');
    const img = new Uint8Array(await r.arrayBuffer());
    if (img[0] !== 0xE9 || findBytes(img, new TextEncoder().encode(`EQFW:${i.hw}:${L.version}`)) < 0) throw new Error('файл не подходит к этой плате');
    const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', img));
    await otaSend(t.ota, img, sha);
    S.ota = { pct: 100, msg: 'плата перезагружается…', want: L.version, at: performance.now() }; renderFw();
    setTimeout(() => { if (S.ota && S.ota.want) { S.ota = null; renderFw(); toast('Плата не переподключилась — нажми «Переподключить»'); } }, 90000);
  } catch (e) {
    S.ota = null; renderFw();
    try { await t.ota.writeValueWithResponse(new Uint8Array([0x13])); } catch (_) {}
    toast('Прошивка не обновлена: ' + (e.message || e) + '. Плата на старой версии.');
  }
}
async function otaSend(ch, img, sha) {
  const q = []; let waiter = null;
  const onMsg = e => { const v = e.target.value; if (v.byteLength < 6) return;
    const m = { t: v.getUint8(0), st: v.getUint8(1), v: v.getUint32(2, true) };
    if (waiter) { const w = waiter; waiter = null; w(m); } else q.push(m); };
  const recv = ms => q.length ? Promise.resolve(q.shift()) : new Promise((res, rej) => {
    const to = setTimeout(() => { waiter = null; rej(new Error('плата не отвечает')); }, ms);
    waiter = m => { clearTimeout(to); res(m); }; });
  const write = async p => { for (let k = 0; ; k++) { try { return await ch.writeValueWithoutResponse(p); } catch (e) { if (k >= 3 || !S.transport) throw e; await new Promise(r => setTimeout(r, 60)); } } };
  ch.addEventListener('characteristicvaluechanged', onMsg);
  try {
    await ch.startNotifications();
    const b = new Uint8Array(37); b[0] = 0x10; new DataView(b.buffer).setUint32(1, img.length, true); b.set(sha, 5);
    await ch.writeValueWithResponse(b);
    const m = await recv(8000);
    if (m.t !== 0x90 || m.st) throw new Error(OTA_ERR[m.st] || 'плата отказалась');
    const chunk = Math.max(15, Math.min(m.v || 23, 247) - 3 - 5), WIN = 16384;
    let off = 0, acked = 0;
    const handle = m => {
      if (m.t === 0x91) acked = Math.max(acked, m.v);
      else if (m.t === 0x9F && m.st === 2) off = acked = m.v;     // плата просит продолжить с её смещения
      else if (m.t === 0x9F) throw new Error(OTA_ERR[m.st] || 'ошибка платы');
      S.ota.msg = null; S.ota.pct = acked / img.length * 100; renderFw();
    };
    S.ota.msg = null; renderFw();
    while (acked < img.length) {
      while (off < img.length && off - acked < WIN) {
        const n = Math.min(chunk, img.length - off), p = new Uint8Array(5 + n);
        p[0] = 0x11; new DataView(p.buffer).setUint32(1, off, true); p.set(img.subarray(off, off + n), 5);
        await write(p); off += n;
        while (q.length) handle(q.shift());
      }
      if (acked < img.length) handle(await recv(10000));
    }
    S.ota.msg = 'проверка…'; renderFw();
    await ch.writeValueWithResponse(new Uint8Array([0x12]));
    let e; do e = await recv(15000); while (e.t === 0x91);
    if (e.t !== 0x92 || e.st) throw new Error(OTA_ERR[e.st] || 'плата не приняла прошивку');
  } finally { ch.removeEventListener('characteristicvaluechanged', onMsg); }
}
function otaAfterReboot() {    // после OTA плата перезагрузилась и переподключилась — какая версия встала
  if (!S.ota || !S.ota.want || !S.info.fw) return;
  const ok = S.info.fw === S.ota.want, want = S.ota.want; S.ota = null;
  toast(ok ? `Прошивка обновлена до ${want}` : `Плата осталась на прошивке ${S.info.fw}`);
}

// ---------- обновления (service worker, только на хостинге) ----------
function initSW() {
  if (!('serviceWorker' in navigator) || location.protocol !== 'https:' && location.hostname !== 'localhost') return;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading) { reloading = true; location.reload(); } });
  navigator.serviceWorker.register('./sw.js').then(reg => {
    const show = () => { const b = $('update'); b.hidden = false; $('btn-update').onclick = () => reg.waiting && reg.waiting.postMessage('skip'); };
    if (reg.waiting && navigator.serviceWorker.controller) show();
    reg.addEventListener('updatefound', () => { const w = reg.installing; w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) show(); }); });
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
  }).catch(() => {});
}

// ---------- старт ----------
// любая необработанная ошибка — на экран (на телефоне консоли не видно)
window.addEventListener('error', e => toast('Ошибка: ' + (e.message || e)));
window.addEventListener('unhandledrejection', e => toast('Ошибка: ' + (e.reason && e.reason.message || e.reason)));
$('btn-connect').onclick = connectBle;
$('btn-demo').onclick = startDemo;
$('btn-zero').onclick = () => { doZero(); S.transport && S.transport.send([0x01]); };
$('btn-clear').onclick = () => { S.attempts = []; renderAttempts(); };
// фуллскрин графика: настоящий Fullscreen API (Android Chrome), иначе — панель поверх страницы
const fsPanel = $('chart-panel');
const FS_ICON = ['<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>', '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg>'];
function setFs(on) { fsPanel.classList.toggle('fs', on); $('btn-fs').innerHTML = FS_ICON[on ? 1 : 0]; $('btn-fs').title = on ? 'Свернуть' : 'График на весь экран'; }
$('btn-fs').onclick = () => {
  const on = !fsPanel.classList.contains('fs');
  if (on) { setFs(true); fsPanel.requestFullscreen && fsPanel.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); }
  else { setFs(false); document.fullscreenElement && document.exitFullscreen().catch(() => {}); }
};
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) setFs(false); });
document.querySelectorAll('#seg-unit button').forEach(b => b.onclick = () => { S.unit = b.dataset.v; savePrefs(); renderUnits(); });
document.querySelectorAll('#seg-win button').forEach(b => b.onclick = () => { S.win = +b.dataset.v; savePrefs(); renderUnits(); });
$('target-minus').onclick = () => { S.target = Math.max(0, S.target - 5); savePrefs(); renderUnits(); };
$('target-plus').onclick = () => { S.target = Math.min(150, S.target + 5); savePrefs(); renderUnits(); };
if (!BleTransport.supported()) $('ble-note').hidden = false;
renderUnits(); renderStatus(); readColors();
autoStart(); // плата уже подключалась → ждём её (автопереподключение), иначе открываемся в демо
requestAnimationFrame(frame);
initSW();
