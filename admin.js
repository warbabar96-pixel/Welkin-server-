'use strict';
// Admin panel logic (pure, unit-tested). Protected by the ADMIN_KEY environment variable: no key set = panel disabled.
const crypto = require('crypto');
const h = s => crypto.createHash('sha256').update(String(s)).digest();

function makeAdmin(opts) {
  const rooms = opts.rooms, gate = opts.gate, key = opts.key || '', now = opts.now || Date.now;
  const fails = new Map();      // ip -> [timestamps]
  const worlds = () => [...rooms].map(r => r.world).filter(Boolean);
  function status() {
    const players = []; worlds().forEach(w => players.push(...w.list()));
    return { locked: gate.locked, message: gate.msg, count: players.length, rooms: worlds().length, players: players.slice(0, 200), uptime: Math.round(process.uptime()) };
  }
  // returns { status, body }
  function handle(path, headers, body, ip) {
    if (!key) return { status: 404, body: { error: 'Admin panel is off (ADMIN_KEY is not set on the server).' } };
    const t = now(), f = (fails.get(ip) || []).filter(x => t - x < 600000);
    if (f.length >= 8) return { status: 429, body: { error: 'Too many wrong passwords. Wait 10 minutes.' } };
    const given = String((headers && (headers['x-admin-key'] || headers['X-Admin-Key'])) || '');
    if (!crypto.timingSafeEqual(h(given), h(key))) { f.push(t); fails.set(ip, f); return { status: 401, body: { error: 'Wrong password.' } }; }
    fails.delete(ip); body = body || {};
    switch (path) {
      case 'status': return { status: 200, body: status() };
      case 'close': {                                  // close the game: kick everybody and refuse new players until you open it again
        gate.locked = true; gate.msg = String(body.message || '').slice(0, 120);
        let n = 0; worlds().forEach(w => { n += w.kickAll(gate.msg || 'The game was closed by the admin.'); });
        return { status: 200, body: Object.assign(status(), { kicked: n }) };
      }
      case 'open': gate.locked = false; gate.msg = ''; return { status: 200, body: status() };
      case 'kick': { let ok = false; worlds().forEach(w => { if (w.kick(String(body.id || ''), String(body.message || 'You were removed by the admin.'))) ok = true; }); return { status: ok ? 200 : 404, body: Object.assign(status(), { ok }) }; }
      case 'kickall': { let n = 0; worlds().forEach(w => { n += w.kickAll(String(body.message || 'You were removed by the admin.')); }); return { status: 200, body: Object.assign(status(), { kicked: n }) }; }
      case 'say': { let ok = false; worlds().forEach(w => { if (w.announce(body.text)) ok = true; }); return { status: ok ? 200 : 400, body: Object.assign(status(), { ok }) }; }
      default: return { status: 404, body: { error: 'Unknown action' } };
    }
  }
  return { handle, status };
}
module.exports = { makeAdmin };
