'use strict';
const { Room, ServerError } = require('colyseus');
const { World } = require('./world.js');

// One shared campus. joinOrCreate('campus') fills a room up to maxClients, then opens another one.
const rooms = new Set();                       // every open room (the admin panel looks here)
const gate = { locked: false, msg: '' };       // true = game closed: nobody new can join

// ---- Godot game channel (mp.gd): "m" = changed fields of my state in, "s" deltas / "f" full snapshot / "l" left list out ----
// Separate from the web game's pose/snap messages, so the web game, chat history and admin panel keep working unchanged.
const G_NUM = new Set(['x', 'y', 'z', 'h', 's', 'j', 'rn', 'ss', 'sy', 'vx', 'vz', 'vh', 'vs', 'hb']);
const G_STR = new Set(['g', 'rs', 'hd', 'dv', 'n', 'id', 'tr']);
const G_KEEP_MS = 12000;      // a dropped Godot player stays visible this long, so a quick reconnect does not blink
function gClean(raw) {
  const out = {}; let j;
  try { j = JSON.parse(raw); } catch (e) { return out; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return out;
  for (const k of Object.keys(j)) {
    const v = j[k];
    if (G_NUM.has(k)) { if (typeof v === 'number' && isFinite(v)) out[k] = v; }
    else if (G_STR.has(k)) { if (typeof v === 'string') out[k] = v.slice(0, 40); }
  }
  return out;
}

class CampusRoom extends Room {
  onAuth() { if (gate.locked) throw new ServerError(503, gate.msg || 'The game is closed for now. Please come back later.'); return true; }
  onCreate(options) {
    rooms.add(this);
    this.gCode = String((options && options.code) || '');
    this.gp = {};          // Godot players: pid -> full state
    this.gdirty = {};      // pid -> fields changed since the last flush
    this.gtimers = {};     // pid -> removal timer
    this.maxClients = Number(process.env.MAX_PLAYERS) || 40;
    this.autoDispose = !!this.gCode && this.gCode !== 'PUBLIC';   // the shared room lives on (chat history); private Godot room codes are removed when empty
    this.world = new World();
    this.setSimulationInterval(() => this.world.tick(), 1000 / 15);
    const P = c => c.userData && c.userData.player;
    this.onMessage('ready', c => { if (P(c)) this.world.hello(c.userData.pid); });
    this.onMessage('pose', (c, m) => this.world.pose(P(c), m));
    this.onMessage('chat', (c, m) => this.world.chat(P(c), m));
    this.onMessage('net', (c, m) => this.world.net(P(c), m));
    this.onMessage('m', (c, m) => this.gMsg(c, m));
    this.clock.setInterval(() => this.gFlush(), 50);
    this.clock.setInterval(() => this.gFull(), 3000);
  }
  onJoin(client, options) {
    options = options || {};
    const p = this.world.join(options.pid, options.name, (t, m) => { try { client.send(t, m); } catch (e) {} }, (code) => { try { client.leave(code || 4001); } catch (e) {} });
    client.userData = { pid: p.id, player: p };
  }
  onDispose() { rooms.delete(this); Object.keys(this.gtimers).forEach(k => clearTimeout(this.gtimers[k])); }
  onLeave(client, consented) {
    if (!client.userData) return;
    this.world.leave(client.userData.player);
    if (client.userData.godot) this.gLeft(client, consented);
  }

  // ---------- Godot channel ----------
  gMsg(c, raw) {
    const u = c.userData; if (!u || typeof raw !== 'string' || raw.length > 700) return;
    const d = gClean(raw); if (!Object.keys(d).length) return;
    const pid = u.pid;
    if (!u.godot) {                                  // first "m": this is a Godot client
      u.godot = true;
      if (this.gtimers[pid]) { clearTimeout(this.gtimers[pid]); delete this.gtimers[pid]; }
      this.gp[pid] = this.gp[pid] || { n: u.player.n, id: pid };
      try { c.send('f', JSON.stringify(this.gp)); } catch (e) {}
    }
    this.gp[pid] = Object.assign(this.gp[pid] || {}, d);
    this.gdirty[pid] = Object.assign(this.gdirty[pid] || {}, d);
  }
  gClients() { return this.clients.filter(c => c.userData && c.userData.godot); }
  gFlush() {
    const ids = Object.keys(this.gdirty); if (!ids.length) return;
    for (const c of this.gClients()) {
      const me = c.userData.pid, out = {};
      for (const pid of ids) {
        if (pid === me) { if (this.gdirty[pid].hb !== undefined) out[pid] = { hb: this.gdirty[pid].hb }; }   // my own heartbeat echo
        else out[pid] = this.gdirty[pid];
      }
      if (Object.keys(out).length) { try { c.send('s', JSON.stringify(out)); } catch (e) {} }
    }
    this.gdirty = {};
  }
  gFull() {
    const cs = this.gClients(); if (!cs.length) return;
    const j = JSON.stringify(this.gp);
    for (const c of cs) { try { c.send('f', j); } catch (e) {} }
  }
  gLeft(client, consented) {
    const pid = client.userData.pid;
    if (this.clients.some(c => c !== client && c.userData && c.userData.pid === pid && c.userData.godot)) return;   // already back on a new socket
    if (consented) return this.gRemove(pid);
    this.gtimers[pid] = setTimeout(() => { delete this.gtimers[pid]; this.gRemove(pid); }, G_KEEP_MS);
  }
  gRemove(pid) {
    delete this.gp[pid]; delete this.gdirty[pid];
    const j = JSON.stringify([pid]);
    for (const c of this.gClients()) { try { c.send('l', j); } catch (e) {} }
  }
}
module.exports = { CampusRoom, rooms, gate };
