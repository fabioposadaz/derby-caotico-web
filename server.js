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

// Fix Unity 6 WebGL JSPI SuspendError en navegadores móviles (debe correr ANTES que Unity)
const JSPI_FIX = `<script>
try {
  if (typeof WebAssembly === 'object') {
    delete WebAssembly.Suspending;
    delete WebAssembly.promising;
  }
} catch (e) {}
</script>`;

// Estilos pantalla completa + viewport móvil
const FULL_WINDOW_HEAD = `<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; touch-action: manipulation; }
#unity-container { position: fixed !important; inset: 0 !important; transform: none !important; width: 100vw !important; height: 100vh !important; width: 100dvw !important; height: 100dvh !important; }
canvas { position: fixed !important; left: 0 !important; top: 0 !important; width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important; display: block !important; }
#unity-footer { display: none !important; }
#derby-fs-btn {
  position: fixed !important; top: 14px !important; right: 14px !important; z-index: 2147483647 !important;
  background: linear-gradient(180deg, #22c55e, #15803d); color: #fff;
  border: 2px solid #facc15; border-radius: 999px;
  padding: 10px 16px; font: 700 14px/1.1 system-ui, sans-serif;
  box-shadow: 0 6px 20px rgba(0,0,0,0.55); cursor: pointer;
}
#derby-fs-btn.hidden { display: none !important; }
</style>`;

// Botón inyectado directo en el <body>
const FULL_WINDOW_BODY = `<button id="derby-fs-btn" type="button">📺 Pantalla horizontal</button>
<script>
(function() {
  var btn = document.getElementById('derby-fs-btn');
  if (!btn) return;
  var wakeLock = null;
  function keepAwake() {
    try { if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function(w){ wakeLock = w; }).catch(function(){}); } catch(e) {}
  }
  function kickResize() {
    [100, 350, 700].forEach(function(ms) { setTimeout(function() { window.dispatchEvent(new Event('resize')); }, ms); });
  }
  function syncBtn() {
    var isFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    btn.classList.toggle('hidden', isFs);
    kickResize();
  }
  btn.addEventListener('click', function() {
    var el = document.documentElement;
    var p = el.requestFullscreen ? el.requestFullscreen() : (el.webkitRequestFullscreen ? el.webkitRequestFullscreen() : null);
    Promise.resolve(p).catch(function(){}).finally(function() {
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function(){}); } catch(e) {}
      keepAwake();
      syncBtn();
    });
  });
  document.addEventListener('fullscreenchange', syncBtn);
  document.addEventListener('webkitfullscreenchange', syncBtn);
  window.addEventListener('orientationchange', kickResize);
})();
</script>`;

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...extra });
  res.end(body);
}
const json = (res, ok, msg, extra = {}) => send(res, 200, TYPES['.json'], JSON.stringify({ ok, msg, ...extra }));

function file(req, res, full, extra = {}) {
  fs.stat(full, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'text/plain; charset=utf-8', 'No encontrado');
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, ...extra });
      return res.end();
    }
    const ext = path.extname(full);
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      ETag: etag,
      ...extra
    });
    const stream = fs.createReadStream(full);
    stream.on('error', () => { if (!res.headersSent) res.end(); });
    stream.pipe(res);
  });
}

function getRoomCode(req, url) {
  const fromQuery = (url.searchParams.get('sala') || '').trim().toUpperCase();
  if (fromQuery) return fromQuery;
  const fromHeader = String(req.headers['x-sala'] || '').trim().toUpperCase();
  if (fromHeader) return fromHeader;
  const fromCookie = /(?:^|;\s*)sala=([A-Z0-9]+)/i.exec(req.headers.cookie || '')?.[1];
  return (fromCookie || '').toUpperCase();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/health') return send(res, 200, 'text/plain', 'ok');

  // Juego de Unity (pantalla host)
  if (p === '/juego') return send(res, 302, 'text/plain', '', { Location: '/juego/' });
  if (p.startsWith('/juego/')) {
    const base = path.join(PUBLIC, 'juego') + path.sep;
    const full = path.join(PUBLIC, p.endsWith('/') ? p + 'index.html' : p);
    if (!full.startsWith(base)) return send(res, 403, 'text/plain', '');
    if (full !== base + 'index.html') {
      // no-cache + ETag: si no cambió devuelve 304 (0 bytes), si subiste build nueva descarga al instante
      const cache = p.includes('/Build/') ? { 'Cache-Control': 'no-cache' } : {};
      return file(req, res, full, cache);
    }
    return fs.readFile(full, 'utf8', (err, html) => {
      if (err) return send(res, 404, 'text/plain; charset=utf-8', 'No encontrado: falta el build en public/juego');
      let patched = /<head[^>]*>/i.test(html)
        ? html.replace(/<head[^>]*>/i, m => m + JSPI_FIX)
        : JSPI_FIX + html;
      patched = /<\/head>/i.test(patched)
        ? patched.replace(/<\/head>/i, FULL_WINDOW_HEAD + '</head>')
        : FULL_WINDOW_HEAD + patched;
      patched = /<\/body>/i.test(patched)
        ? patched.replace(/<\/body>/i, FULL_WINDOW_BODY + '</body>')
        : patched + FULL_WINDOW_BODY;
      return send(res, 200, TYPES['.html'], patched, {
        'Cache-Control': 'no-store, no-cache, must-revalidate'
      });
    });
  }

  // Celular: cookie persistente de 4 horas
  if (p === '/' || p === '/index.html') {
    const code = (url.searchParams.get('sala') || '').trim().toUpperCase();
    const extra = rooms.has(code)
      ? { 'Set-Cookie': `sala=${code}; Path=/; SameSite=Lax; Max-Age=14400` }
      : {};
    return file(req, res, path.join(PUBLIC, 'phone_controller.html'), {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...extra
    });
  }

  const code = getRoomCode(req, url);
  const room = rooms.get(code);
  if (!room) return json(res, false, 'Sala no encontrada. Escanea el QR otra vez.', { noRoom: true });

  if (p === '/api/state') return send(res, 200, TYPES['.json'], room.state, { 'Cache-Control': 'no-store' });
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
      const cleanParams = new URLSearchParams(url.search);
      cleanParams.delete('sala');
      room.ws.send(JSON.stringify({
        t: 'req', id, path: p, query: cleanParams.toString(),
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