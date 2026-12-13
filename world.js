'use strict';
// Pure game-network logic (no Colyseus in here, so it can be unit-tested with `npm test`).
// The Room (CampusRoom.js) only forwards messages in and out of this class.
//
// Client -> server messages:  ready | pose {x,y,z,h,s,hp,d} | chat "text" | net {t:'seat:..'|'fx:..'|'bb:..', ...}
// Server -> client messages:  init | join | leave | snap | chat | net
// The server stamps `from` on every relayed `net` message, so nobody can pretend to be someone else.

const WORLD = 700;            // game world is +-600 m (WLIM); small safety margin
const HIST = 15;              // chat lines remembered for new joiners
const NET_RE = /^(seat|fx|bb):[a-z]{1,12}$/;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'from']);

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>&"`]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const cleanId = s => { s = String(s == null ? '' : s); return /^[A-Za-z0-9_-]{2,24}$/.test(s) ? s : ''; };
const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const r2 = v => Math.round(v * 100) / 100;

class Bucket {            // token bucket: `rate` messages per second, bursts up to `burst`
  constructor(rate, burst, now) { this.rate = rate; this.cap = burst; this.v = burst; this.t = now; }
  take(now) { const dt = Math.max(0, (now - this.t) / 1000); this.t = now; this.v = Math.min(this.cap, this.v + dt * this.rate); if (this.v >= 1) { this.v -= 1; return true; } return false; }
}

class World {
  constructor(opts) {
    opts = opts || {};
    this.now = opts.now || Date.now;
    this.players = new Map();   // pid -> player
    this.veh = new Map();       // vehicle object id -> {p:[x,y,z], r, t}
    this.hist = [];
    this.seq = 0;
    this.tickN = 0;
  }
  get count() { return this.players.size; }

  // ---------- join / leave ----------
  join(pid, name, send, kick) {
    pid = cleanId(pid) || ('p' + Math.random().toString(36).slice(2, 8));
    const old = this.players.get(pid);
    if (old) { this.players.delete(pid); try { old.kick && old.kick(4001); } catch (e) {} }   // same player id joining again (reconnect / second tab): the newest wins
    const t = this.now();
    const p = {
      id: pid, n: clean(name, 16) || ('Student' + pid.slice(-4)), x: 0, y: 0, z: 0, h: 0, s: 0, hp: 100, d: 0,
      hasPose: false, dirty: false, seat: null, send: send, kick: kick,
      b: { pose: new Bucket(30, 40, t), net: new Bucket(80, 200, t), chat: new Bucket(0.8, 3, t) }
    };
    this.players.set(pid, p);
    this._others(p, (q) => q.send('join', { id: p.id, n: p.n }));
    return p;
  }

  // sent after the client says "ready" (its message handlers exist by then)
  hello(pid) {
    const p = this.players.get(pid); if (!p) return;
    const players = [], replay = [], parks = [];
    this.players.forEach(q => { if (q !== p) players.push({ id: q.id, n: q.n, x: r2(q.x), y: r2(q.y), z: r2(q.z), h: r2(q.h), s: q.s, hp: q.hp, d: q.d, pose: q.hasPose ? 1 : 0 }); });
    this.players.forEach(q => { if (q !== p && q.seat) { replay.push(q.seat.msg); if (q.seat.pose) replay.push(q.seat.pose); } });
    this.veh.forEach((v, id) => {
      let driver = null; this.players.forEach(q => { if (q.seat && q.seat.id === id && q.seat.idx === 0) driver = q; });
      if (driver && driver !== p) replay.push({ t: 'seat:veh', from: driver.id, id: id, idx: 0, p: v.p, r: v.r });
      else if (!driver) parks.push({ id: id, p: v.p, r: v.r });
    });
    p.send('init', { id: p.id, players: players, chat: this.hist.slice(), replay: replay, parks: parks });
  }

  leave(p) {
    if (!p || this.players.get(p.id) !== p) return;          // already replaced by a newer connection
    this.players.delete(p.id);
    const out = [];
    if (p.seat) out.push({ t: 'seat:release', from: p.id, id: p.seat.id, idx: p.seat.idx });
    out.push({ t: 'fx:bye', from: p.id }, { t: 'bb:bye', from: p.id });
    this.players.forEach(q => { out.forEach(m => q.send('net', m)); q.send('leave', { id: p.id }); });
  }

  // ---------- messages ----------
  pose(p, m) {
    if (!p || !m || typeof m !== 'object' || !p.b.pose.take(this.now())) return;
    p.x = num(m.x, -WORLD, WORLD, p.x); p.y = num(m.y, -50, 400, p.y); p.z = num(m.z, -WORLD, WORLD, p.z);
    p.h = num(m.h, -50, 50, p.h); p.s = m.s ? 1 : 0; p.hp = Math.round(num(m.hp, 0, 100, p.hp)); p.d = m.d ? 1 : 0;
    p.hasPose = true; p.dirty = true;
  }

  chat(p, text) {
    if (!p || !p.b.chat.take(this.now())) return;
    text = clean(text, 100); if (!text) return;
    const e = { key: ++this.seq, id: p.id, n: p.n, text: text, t: this.now() };
    this.hist.push(e); if (this.hist.length > HIST) this.hist.shift();
    this.players.forEach(q => q.send('chat', e));
  }

  net(p, m) {
    if (!p || !m || typeof m !== 'object' || Array.isArray(m) || !p.b.net.take(this.now())) return;
    if (typeof m.t !== 'string' || !NET_RE.test(m.t) || m.t === 'fx:pos') return;      // positions travel through pose/snap instead
    let json; try { json = JSON.stringify(m); } catch (e) { return; }
    if (json.length > 4000) return;
    const out = {}; for (const k in m) if (!BAD_KEYS.has(k)) out[k] = m[k];
    out.from = p.id;
    if (m.t.slice(0, 5) === 'seat:') { if (!this._seat(p, out)) return; }
    if (m.t === 'fx:hit') out.d = num(m.d, 0, 30, 0);
    if (m.to !== undefined) {                                                         // aimed message (hit / push): only the target gets it
      const q = this.players.get(cleanId(m.to)); if (q && q !== p) q.send('net', out); return;
    }
    this._others(p, q => q.send('net', out));
  }

  // keeps a server-side copy of who sits where so late joiners and disconnects are handled
  _seat(p, o) {
    const id = clean(o.id, 40), idx = Math.round(num(o.idx, 0, 30, -1));
    if (!id || idx < 0) return false;
    o.id = id; o.idx = idx;
    if (o.t === 'seat:claim' || o.t === 'seat:beat') {
      if (!p.seat || p.seat.id !== id || p.seat.idx !== idx) {
        p.seat = { id: id, idx: idx, role: clean(o.role, 12), pose: null, msg: null };
      }
      p.seat.msg = { t: 'seat:claim', from: p.id, id: id, idx: idx, role: clean(o.role, 12), type: clean(o.type, 40) };
    } else if (o.t === 'seat:release') {
      if (p.seat && p.seat.id === id && p.seat.idx === idx) p.seat = null;
    } else if (o.t === 'seat:pose') {
      if (!p.seat || p.seat.id !== id || p.seat.idx !== idx) return false;
      p.seat.pose = o;
    } else if (o.t === 'seat:veh') {
      if (!p.seat || p.seat.id !== id || p.seat.idx !== 0) return false;            // only the person in the driver seat may move a vehicle
      const a = Array.isArray(o.p) ? o.p : [];
      const pos = [num(a[0], -WORLD, WORLD, 0), num(a[1], -50, 400, 0), num(a[2], -WORLD, WORLD, 0)];
      o.p = pos; o.r = num(o.r, -100000, 100000, 0);
      if (this.veh.size < 300 || this.veh.has(id)) this.veh.set(id, { p: pos, r: o.r, t: this.now() });
    } else return false;
    return true;
  }

  // ---------- 15 Hz broadcast ----------
  tick() {
    this.tickN++;
    if (this.tickN % 30 === 0) this.players.forEach(p => { if (p.hasPose) p.dirty = true; });   // every 2 s everybody is re-sent (keeps far players alive)
    const dirty = [];
    this.players.forEach(p => { if (p.dirty) { p.dirty = false; dirty.push(p); } });
    if (!dirty.length) return;
    this.players.forEach(q => {
      const arr = [];
      for (const p of dirty) if (p !== q) arr.push([p.id, r2(p.x), r2(p.y), r2(p.z), r2(p.h), p.s, p.hp, p.d]);
      if (arr.length) q.send('snap', { p: arr });
    });
  }

  // ---------- admin helpers ----------
  list() { const a = []; this.players.forEach(p => a.push({ id: p.id, n: p.n, seat: p.seat ? p.seat.id : '', x: Math.round(p.x), z: Math.round(p.z) })); return a; }
  kick(pid, text) { const p = this.players.get(pid); if (!p) return false; try { if (text) p.send('notice', { text: clean(text, 120) }); p.kick && p.kick(4002); } catch (e) {} return true; }
  kickAll(text) { const ids = [...this.players.keys()]; ids.forEach(id => this.kick(id, text)); return ids.length; }
  announce(text) {
    text = clean(text, 100); if (!text) return false;
    const e = { key: ++this.seq, id: 'admin', n: 'ADMIN', text: text, t: this.now() };
    this.hist.push(e); if (this.hist.length > HIST) this.hist.shift();
    this.players.forEach(q => q.send('chat', e)); return true;
  }

  _others(p, f) { this.players.forEach(q => { if (q !== p) f(q); }); }
}

module.exports = { World, clean, cleanId, num, Bucket };
