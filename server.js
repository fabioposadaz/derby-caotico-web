const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PUBLIC = path.join(__dirname, 'public');
const rooms = new Map(); // código -> { ws, state, imgs, pending }
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.unityweb': 'application/octet-stream'
};

// Hace que el juego ocupe toda la ventana, sin tocar el build de Unity
const FULL_WINDOW = `<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
#unity-container { position: fixed !important; inset: 0 !important; transform: none !important; width: 100% !important; height: 100% !important; }
canvas { position: fixed !important; left: 0 !important; top: 0 !important; width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important; }
#unity-footer { display: none !important; }
</style>`;

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...extra });
  res.end(body);
}
const json = (res, ok, msg) => send(res, 200, TYPES['.json'], JSON.stringify({ ok, msg }));

function file(res, full, extra = {}) {
  fs.stat(full, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'text/plain; charset=utf-8', 'No encontrado');
    const ext = path.extname(full);
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      ...extra
    });
    const stream = fs.createReadStream(full);
    stream.on('error', () => { if (!res.headersSent) res.end(); });
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // Healthcheck rápido para Render
  if (p === '/health') return send(res, 200, 'text/plain', 'ok');

  // Juego de Unity (pantalla host)
  if (p === '/juego') return send(res, 302, 'text/plain', '', { Location: '/juego/' });
  if (p.startsWith('/juego/')) {
    const base = path.join(PUBLIC, 'juego') + path.sep;
    const full = path.join(PUBLIC, p.endsWith('/') ? p + 'index.html' : p);
    if (!full.startsWith(base)) return send(res, 403, 'text/plain', '');
    if (full !== base + 'index.html') {
      const cache = p.includes('/Build/') ? { 'Cache-Control': 'public, max-age=86400' } : {};
      return file(res, full, cache);
    }
    return fs.readFile(full, 'utf8', (err, html) => err
      ? send(res, 404, 'text/plain; charset=utf-8', 'No encontrado: falta el build en public/juego')
      : send(res, 200, TYPES['.html'], html.replace('</head>', FULL_WINDOW + '</head>'), { 'Cache-Control': 'no-cache' }));
  }

  // Celular: el código de sala llega en el QR y queda guardado en una cookie
  if (p === '/' || p === '/index.html') {
    const code = (url.searchParams.get('sala') || '').toUpperCase();
    const extra = rooms.has(code) ? { 'Set-Cookie': `sala=${code}; Path=/; SameSite=Lax` } : {};
    return file(res, path.join(PUBLIC, 'phone_controller.html'), { 'Cache-Control': 'no-cache', ...extra });
  }

  const code = /(?:^|;\s*)sala=([A-Z0-9]+)/.exec(req.headers.cookie || '')?.[1];
  const room = rooms.get(code);
  if (!room) return json(res, false, 'Sala no encontrada. Escanea el QR otra vez.');

  if (p === '/api/state') return send(res, 200, TYPES['.json'], room.state);
  if (p.startsWith('/img/')) {
    const kind = p.slice(5);
    const id = url.searchParams.get(kind === 'face' ? 'racer' : 'name') || '';
    const img = room.imgs.get(`${kind}:${id.toLowerCase()}`);
    return img ? send(res, 200, 'image/png', img, { 'Cache-Control': 'public, max-age=3600' }) : send(res, 404, 'text/plain', '');
  }
  if (!p.startsWith('/api/')) return send(res, 404, 'text/plain', '');

  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > 5e6) req.destroy(); else chunks.push(c);
  });
  req.on('end', () => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { room.pending.delete(id); json(res, false, 'La pantalla no responde'); }, 4000);
    room.pending.set(id, body => { clearTimeout(timer); send(res, 200, TYPES['.json'], body); });
    if (room.ws.readyState === 1) {
      room.ws.send(JSON.stringify({
        t: 'req', id, path: p, query: url.search.slice(1),
        body: req.method === 'POST' ? Buffer.concat(chunks).toString('base64') : ''
      }));
    } else {
      clearTimeout(timer);
      room.pending.delete(id);
      json(res, false, 'Pantalla desconectada');
    }
  });
});

const wss = new WebSocketServer({ server, path: '/host', maxPayload: 4e6 });

// Mantiene vivos los WebSockets detrás del proxy de Render
setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let code;
  do code = crypto.randomBytes(3).toString('hex').toUpperCase(); while (rooms.has(code));
  const room = { ws, state: '{}', imgs: new Map(), pending: new Map() };
  rooms.set(code, room);

  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const origin = process.env.PUBLIC_URL || `${proto}://${req.headers.host}`;
  ws.send(JSON.stringify({ t: 'sala', url: `${origin}/?sala=${code}` }));

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'state') room.state = m.d;
    else if (m.t === 'img') room.imgs.set(m.key, Buffer.from(m.d, 'base64'));
    else if (m.t === 'res') { room.pending.get(m.id)?.(m.d); room.pending.delete(m.id); }
  });
  ws.on('close', () => rooms.delete(code));
});

server.listen(PORT, '0.0.0.0', () => console.log(`Servidor listo en puerto ${PORT} -> /juego/`));