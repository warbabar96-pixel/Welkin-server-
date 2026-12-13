'use strict';
const { Room, ServerError } = require('colyseus');
const { World } = require('./world.js');

// One shared campus. joinOrCreate('campus') fills a room up to maxClients, then opens another one.
const rooms = new Set();                       // every open room (the admin panel looks here)
const gate = { locked: false, msg: '' };       // true = game closed: nobody new can join

class CampusRoom extends Room {
  onAuth() { if (gate.locked) throw new ServerError(503, gate.msg || 'The game is closed for now. Please come back later.'); return true; }
  onCreate() {
    rooms.add(this);
    this.maxClients = Number(process.env.MAX_PLAYERS) || 40;
    this.autoDispose = false;                       // keep the room (and its chat history) alive even when empty
    this.world = new World();
    this.setSimulationInterval(() => this.world.tick(), 1000 / 15);
    const P = c => c.userData && c.userData.player;
    this.onMessage('ready', c => { if (P(c)) this.world.hello(c.userData.pid); });
    this.onMessage('pose', (c, m) => this.world.pose(P(c), m));
    this.onMessage('chat', (c, m) => this.world.chat(P(c), m));
    this.onMessage('net', (c, m) => this.world.net(P(c), m));
  }
  onJoin(client, options) {
    options = options || {};
    const p = this.world.join(options.pid, options.name, (t, m) => { try { client.send(t, m); } catch (e) {} }, (code) => { try { client.leave(code || 4001); } catch (e) {} });
    client.userData = { pid: p.id, player: p };
  }
  onDispose() { rooms.delete(this); }
  onLeave(client) { if (client.userData) this.world.leave(client.userData.player); }
}
module.exports = { CampusRoom, rooms, gate };
