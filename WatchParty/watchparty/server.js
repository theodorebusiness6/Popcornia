// Watch Party sync server — zero dependencies. Run: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const rooms = new Map(); // name -> { clients: Map(id,res), state }

const crypto = require('crypto');
const media = require('./media');
const hash = s => crypto.createHash('sha256').update(String(s)).digest();

// The first person to enter a room sets its password (empty = open room).
function getRoom(name, pw) {
  if (!rooms.has(name)) {
    rooms.set(name, { pw: pw ? hash(pw) : null, clients: new Map(), state: { url: null, playing: false, time: 0, at: Date.now() } });
  }
  return rooms.get(name);
}
function authorized(room, pw) {
  return !room.pw || crypto.timingSafeEqual(room.pw, hash(pw || ''));
}

function currentTime(s) {
  return s.time + (s.playing ? (Date.now() - s.at) / 1000 : 0);
}

function broadcast(room, msg, exceptId) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const [id, res] of room.clients) if (id !== exceptId) res.write(data);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer((req, res) => {
  cors(res);
  if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);
  const u = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (u.pathname === '/events') {
    const roomName = (u.searchParams.get('room') || 'default').slice(0, 64);
    const id = u.searchParams.get('id') || Math.random().toString(36).slice(2);
    const room = getRoom(roomName, u.searchParams.get('pw'));
    if (!authorized(room, u.searchParams.get('pw'))) { res.writeHead(403); return res.end('Wrong password'); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    room.clients.set(id, res);
    const s = room.state;
    res.write(`data: ${JSON.stringify({ type: 'state', url: s.url, playing: s.playing, time: currentTime(s), at: Date.now() })}\n\n`);
    broadcast(room, { type: 'presence', count: room.clients.size });
    res.write(`data: ${JSON.stringify({ type: 'presence', count: room.clients.size })}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(ping);
      room.clients.delete(id);
      broadcast(room, { type: 'presence', count: room.clients.size });
      if (room.clients.size === 0) setTimeout(() => { if (room.clients.size === 0) rooms.delete(roomName); }, 600000);
    });
    return;
  }

  if (u.pathname === '/send' && req.method === 'POST') {
    const roomName = (u.searchParams.get('room') || 'default').slice(0, 64);
    const id = u.searchParams.get('id');
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      try {
        const m = JSON.parse(body);
        const room = getRoom(roomName, u.searchParams.get('pw'));
        if (!authorized(room, u.searchParams.get('pw'))) { res.writeHead(403); return res.end(); }
        const s = room.state;
        let at = Number(m.at);
        if (!isFinite(at) || Math.abs(at - Date.now()) > 5000) at = Date.now();
        m.at = at;
        if (m.type === 'load') { s.url = String(m.url || ''); s.playing = false; s.time = 0; s.at = at; }
        else if (m.type === 'play') { s.playing = true; s.time = +m.time || 0; s.at = at; }
        else if (m.type === 'pause') { s.playing = false; s.time = +m.time || 0; s.at = at; }
        else if (m.type === 'seek') { s.time = +m.time || 0; s.at = at; }
        else if (m.type === 'sync-req') {
          const c = room.clients.get(id);
          if (c) c.write(`data: ${JSON.stringify({ type: 'state', url: s.url, playing: s.playing, time: currentTime(s), at: Date.now() })}\n\n`);
          res.writeHead(204); return res.end();
        }
        broadcast(room, m, id);
        res.writeHead(204); res.end();
      } catch { res.writeHead(400); res.end(); }
    });
    return;
  }

  if (u.pathname === '/resolve' || u.pathname === '/proxy') {
    // Page-link playback needs a password-protected room, so the server can't be used as an open proxy.
    const r = rooms.get((u.searchParams.get('room') || 'default').slice(0, 64));
    if (!r || !r.pw || !authorized(r, u.searchParams.get('pw'))) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: r && !r.pw ? 'need-password' : 'forbidden' }));
    }
    return u.pathname === '/resolve' ? media.handleResolve(req, res, u) : media.handleProxy(req, res, u);
  }

  if (u.pathname === '/time') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end(String(Date.now())); }

  if (u.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

  // static files
  let file = u.pathname === '/' ? '/index.html' : u.pathname;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`Watch Party: http://localhost:${PORT}`));
