'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Server, matchMaker } = require('colyseus');
const { WebSocketTransport } = require('@colyseus/ws-transport');
const { CampusRoom, rooms, gate } = require('./CampusRoom.js');
const { makeAdmin } = require('./admin.js');

const port = Number(process.env.PORT) || 2567;
const origin = process.env.ALLOWED_ORIGIN || '*';          // e.g. https://yourname.github.io  (set this once the game is live)
const admin = makeAdmin({ rooms, gate, key: process.env.ADMIN_KEY });

const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: origin === '*' ? true : origin.split(',') }));
app.use(express.json({ limit: '4kb' }));
app.get('/', (req, res) => res.send('SRM Welkin Campus server is running.'));
app.get('/health', (req, res) => { let ccu = 0; try { ccu = matchMaker.stats.local.ccu; } catch (e) {} res.json({ ok: true, players: ccu, closed: gate.locked }); });
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.post('/admin/api/:action', (req, res) => { const r = admin.handle(req.params.action, req.headers, req.body, req.ip); res.status(r.status).json(r.body); });

const httpServer = http.createServer(app);
const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer, pingInterval: 5000, pingMaxRetries: 3, maxPayload: 16 * 1024 })
});
gameServer.define('campus', CampusRoom).filterBy(['code']);   // Godot room codes (PUBLIC / private codes) get their own room
gameServer.listen(port).then(() => console.log('Welkin server listening on :' + port + (process.env.ADMIN_KEY ? ' (admin panel on /admin)' : ' (admin panel OFF: set ADMIN_KEY)')));
