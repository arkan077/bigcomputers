'use strict';

// Consent-gated relay. Production deployments can terminate TLS at the hosting proxy.
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const root = __dirname;
const production = process.env.NODE_ENV === 'production';
const proxyTls = process.env.SUPPORT_PROXY_TLS === '1';
const host = process.env.SUPPORT_HOST || (production ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.SUPPORT_PORT || process.env.PORT || 8788);
const operatorToken = process.env.SUPPORT_OPERATOR_TOKEN || crypto.randomBytes(32).toString('base64url');

const MINUTE = 60_000;
const JOIN_TTL = 10 * MINUTE;
const ACTIVE_TTL = 60 * MINUTE;
const AUTH_TIMEOUT = 10_000;
const HEARTBEAT = Number(process.env.SUPPORT_HEARTBEAT_MS || 15_000);
const MAX_SESSIONS = 1000;
const MAX_SESSIONS_PER_ADDRESS = 20;
const MAX_CONNECTIONS = 2000;
const MAX_CONNECTIONS_PER_ADDRESS = 30;
const MAX_FAILURES_PER_MINUTE = 10;
const MAX_MESSAGES_PER_SECOND = 1000;
const MAX_MESSAGE_BYTES = 6_000_000;
const MAX_BYTES_BEFORE_AUTH = 4096;
const MAX_QUEUED_FRAME_BYTES = 1_000_000;
const MAX_QUEUED_INPUT_BYTES = 64_000;

const sessions = new Map();
const connections = new Map(); // address -> open WebSocket count
const rateLimits = new Map();

if (production && (!process.env.SUPPORT_OPERATOR_TOKEN || (!proxyTls && (!process.env.SUPPORT_TLS_KEY || !process.env.SUPPORT_TLS_CERT)))) {
  throw new Error('Production requires SUPPORT_OPERATOR_TOKEN and either proxy TLS or TLS key/cert.');
}

// ---------- addresses and limits ----------

// Render sits behind Cloudflare, which overwrites CF-Connecting-IP. The left side of
// X-Forwarded-For is whatever the visitor sent, so only its last entry is ever used.
function addressOf(req) {
  let address = '';
  if (proxyTls) {
    address = String(req.headers['cf-connecting-ip'] || '').trim();
    if (!net.isIP(address)) address = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  }
  if (!net.isIP(address)) address = req.socket.remoteAddress || 'unknown';
  address = address.replace(/^::ffff:(?=\d+\.)/i, '');
  return net.isIPv6(address) ? networkOf(address) : address;
}
// One IPv6 customer usually owns a whole /64, so the limits apply to the network.
function networkOf(address) {
  const [left, right] = address.split('%')[0].split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = right === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
}
function bucketOf(key, windowMs) {
  const now = Date.now();
  let bucket = rateLimits.get(key);
  if (!bucket || bucket.until <= now) { bucket = { count: 0, until: now + windowMs }; rateLimits.set(key, bucket); }
  return bucket;
}
const allowRate = (key, max, windowMs) => ++bucketOf(key, windowMs).count <= max;

function sameSecret(given, expected) {
  if (typeof given !== 'string') return false;
  const hash = value => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

// ---------- sessions ----------

function randomCode() { return String(crypto.randomInt(0, 10_000_000_000)).padStart(10, '0'); }

function send(peer, object) {
  if (peer && peer.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(object));
}
function endSession(s, reason) {
  sessions.delete(s.code);
  s.ended = true; s.approved = false;
  for (const peer of [s.operator, s.client]) {
    send(peer, { type: 'state', state: 'ended', reason });
    if (peer) peer.ws.close(1000, reason);
  }
}
function cleanup() {
  const now = Date.now();
  for (const s of sessions.values()) if (s.expires < now) endSession(s, 'expired');
  for (const [key, bucket] of rateLimits) if (bucket.until <= now) rateLimits.delete(key);
}
function announceOperator(s) {
  send(s.client, { type: 'operator_present', operatorId: s.operator.id });
}
// Consent belongs to one operator connection and one customer connection. Losing either ends it.
function detach(peer) {
  const s = peer.session;
  if (!s || s.ended || s[peer.role] !== peer) return;
  s[peer.role] = null;
  s.approved = false;
  if (peer.role === 'operator') send(s.client, { type: 'operator_left' });
  else send(s.operator, { type: 'state', state: 'client_disconnected' });
}

// ---------- HTTP ----------

function loadPage(name) {
  // Browsers hash inline blocks after turning CRLF into LF, so the served text does the same.
  const html = fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
  const hashes = tag => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
  return { body: Buffer.from(html), scripts: hashes('script'), styles: hashes('style') };
}
const pages = { join: loadPage('join.html'), operator: loadPage('operator.html') };

function commonHeaders() {
  return {
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    ...(production ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  };
}
function sendJson(res, code, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { ...commonHeaders(), 'content-type': 'application/json; charset=utf-8', 'content-length': data.length });
  res.end(data);
}
const validHost = value => /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(value || '');
function sendPage(req, res, page) {
  const socket = validHost(req.headers.host) ? ` ${production ? 'wss' : 'ws'}://${req.headers.host}` : '';
  res.writeHead(200, {
    ...commonHeaders(), 'content-type': 'text/html; charset=utf-8', 'content-length': page.body.length, 'x-frame-options': 'DENY',
    'content-security-policy': `default-src 'none'; script-src ${page.scripts}; style-src ${page.styles}; img-src data:; connect-src 'self'${socket}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  });
  res.end(page.body);
}
function parseUrl(req) {
  try { return new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return null; }
}

function httpHandler(req, res) {
  const url = parseUrl(req);
  if (!url) return sendJson(res, 400, { error: 'bad request' });
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (req.method === 'GET' && url.pathname === '/api/dev-token' && !production && loopback) {
    return sendJson(res, 200, { token: operatorToken });
  }
  if (req.method === 'POST' && url.pathname === '/api/session') {
    cleanup();
    const address = addressOf(req);
    if (!allowRate(`create:${address}`, 8, MINUTE)) return sendJson(res, 429, { error: 'נסה שוב בעוד דקה.' });
    let open = 0; for (const s of sessions.values()) if (s.address === address) open++;
    if (open >= MAX_SESSIONS_PER_ADDRESS) return sendJson(res, 429, { error: 'נפתחו יותר מדי קודים. נסה שוב בעוד כמה דקות.' });
    if (sessions.size >= MAX_SESSIONS) return sendJson(res, 503, { error: 'השרת עמוס כרגע. נסה שוב מאוחר יותר.' });
    let code; do { code = randomCode(); } while (sessions.has(code));
    sessions.set(code, { code, address, expires: Date.now() + JOIN_TTL, operator: null, client: null, approved: false, ended: false });
    return sendJson(res, 201, { code, expiresInSeconds: JOIN_TTL / 1000 });
  }
  if (req.method === 'GET' && (url.pathname === '/join' || url.pathname === '/join/')) return sendPage(req, res, pages.join);
  if (req.method === 'GET' && url.pathname === '/client-agent.ps1') {
    const code = url.searchParams.get('code') || '';
    const requestHost = req.headers.host || '';
    if (!validHost(requestHost) || (code && !/^\d{10}$/.test(code))) {
      return sendJson(res, 400, { error: 'invalid download parameters' });
    }
    let agent = fs.readFileSync(path.join(root, 'client-agent.ps1'), 'utf8');
    // Windows PowerShell 5.1 reads a file without a BOM as ANSI, which breaks the Hebrew strings.
    if (!agent.startsWith('\uFEFF')) agent = '\uFEFF' + agent;
    const scheme = production ? 'wss' : 'ws';
    agent = agent.replace("[string]$DefaultServerUrl = 'ws://127.0.0.1:8788/ws'", `[string]$DefaultServerUrl = '${scheme}://${requestHost}/ws'`);
    agent = agent.replace("[string]$DefaultCode = ''", `[string]$DefaultCode = '${code}'`);
    const data = Buffer.from(agent, 'utf8');
    res.writeHead(200, { ...commonHeaders(), 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="maanah-client-agent.ps1"', 'content-length': data.length });
    return res.end(data);
  }
  if (url.pathname === '/' || url.pathname === '/operator.html') return sendPage(req, res, pages.operator);
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true, sessions: sessions.size });
  res.writeHead(404, commonHeaders()); res.end('Not found');
}

// ---------- WebSocket ----------

// Compression is off: screen frames are already JPEG, and it would cost memory per connection.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });

function refuse(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroySoon();
}
function sameOrigin(req) {
  if (!req.headers.origin) return true; // the Windows client sends no Origin
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

function onUpgrade(req, socket, head) {
  socket.on('error', () => {});
  const url = parseUrl(req);
  if (!url || url.pathname !== '/ws') return refuse(socket, '400 Bad Request');
  if (!sameOrigin(req)) return refuse(socket, '403 Forbidden');
  const address = addressOf(req);
  const open = connections.get(address) || 0;
  if (open >= MAX_CONNECTIONS_PER_ADDRESS) return refuse(socket, '429 Too Many Requests');
  if (wss.clients.size >= MAX_CONNECTIONS) return refuse(socket, '503 Service Unavailable');
  wss.handleUpgrade(req, socket, head, ws => onConnection(ws, socket, address));
}

function onConnection(ws, socket, address) {
  const peer = { ws, id: crypto.randomBytes(12).toString('base64url'), role: null, session: null, silentBeats: 0, failed: false };
  ws.peer = peer;
  connections.set(address, (connections.get(address) || 0) + 1);

  // Until a connection identifies itself it gets little time and little memory.
  const authTimer = setTimeout(() => fail(1008, 'authentication timeout'), AUTH_TIMEOUT);
  let earlyBytes = 0;
  const countEarlyBytes = chunk => { earlyBytes += chunk.length; if (earlyBytes > MAX_BYTES_BEFORE_AUTH) ws.terminate(); };
  socket.on('data', countEarlyBytes);
  socket.on('data', () => { peer.silentBeats = 0; });

  function fail(code, message) {
    if (peer.failed) return;
    peer.failed = true;
    send(peer, { type: 'error', message });
    ws.close(code, message);
    detach(peer); // at once, even if the other side never answers the close
  }
  function attach(role, s) {
    peer.role = role; peer.session = s; s[role] = peer;
    clearTimeout(authTimer);
    socket.off('data', countEarlyBytes);
  }

  function authenticate(msg) {
    const failures = bucketOf(`failures:${address}`, MINUTE);
    if (failures.count >= MAX_FAILURES_PER_MINUTE) return fail(1008, 'too many attempts');
    const reject = message => { failures.count++; fail(1008, message); };
    if (msg.type !== 'operator' && msg.type !== 'client') return reject('authenticate first');
    if (msg.type === 'operator' && !sameSecret(msg.token, operatorToken)) return reject('invalid operator token');
    if (typeof msg.code !== 'string' || !/^\d{10}$/.test(msg.code)) return reject('invalid code');
    const s = sessions.get(msg.code);
    if (!s || s.expires < Date.now() || s[msg.type]) return reject('session unavailable');
    attach(msg.type, s);
    if (peer.role === 'operator') {
      send(peer, { type: 'state', state: s.client ? 'waiting_for_consent' : 'waiting_for_client', expiresAt: s.expires });
      if (s.client) announceOperator(s);
    } else {
      send(peer, { type: 'state', state: 'waiting_for_consent', expiresAt: s.expires });
      send(s.operator, { type: 'state', state: 'waiting_for_consent', expiresAt: s.expires });
      if (s.operator) announceOperator(s);
    }
  }

  let windowStart = 0, windowCount = 0;
  function handleMessage(data, isBinary) {
    if (peer.failed || ws.readyState !== WebSocket.OPEN) return;
    if (isBinary) return fail(1003, 'text messages only');
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; windowCount = 0; }
    if (++windowCount > MAX_MESSAGES_PER_SECOND) return fail(1008, 'too many messages');
    let msg; try { msg = JSON.parse(data.toString('utf8')); } catch { return fail(1007, 'invalid json'); }
    if (!msg || typeof msg !== 'object') return fail(1007, 'invalid message');
    if (!peer.role) return authenticate(msg);

    const s = peer.session;
    if (s.expires < now) return endSession(s, 'expired');
    if (msg.type === 'end') return endSession(s, peer.role === 'client' ? 'client' : 'operator');

    if (peer.role === 'client' && msg.type === 'approve') {
      // The customer approves the operator named on screen. A late click must not approve a replacement.
      if (s.approved || !s.operator || msg.operatorId !== s.operator.id) return;
      s.approved = true; s.expires = now + ACTIVE_TTL;
      const state = { type: 'state', state: 'approved', operatorId: s.operator.id, expiresAt: s.expires };
      send(s.operator, state); send(peer, state);
      return;
    }
    if (!s.approved) return;
    if (peer.role === 'client' && msg.type === 'frame') {
      if (typeof msg.data !== 'string') return fail(1007, 'invalid frame');
      if (!Number.isFinite(msg.width) || !Number.isFinite(msg.height)) return fail(1007, 'invalid frame size');
      // A slow operator skips frames instead of filling the server's memory.
      if (s.operator.ws.bufferedAmount > MAX_QUEUED_FRAME_BYTES) return;
      send(s.operator, { type: 'frame', data: msg.data, width: msg.width, height: msg.height });
      return;
    }
    if (peer.role === 'operator' && msg.type === 'input') {
      const input = cleanInput(msg);
      if (!input) return;
      // Old clicks must not pile up and run later on a computer that stopped responding.
      if (s.client.ws.bufferedAmount > MAX_QUEUED_INPUT_BYTES) return s.client.ws.terminate();
      send(s.client, input);
    }
  }

  ws.on('message', (data, isBinary) => {
    // One faulty connection must never take down the other sessions.
    try { handleMessage(data, isBinary); } catch (error) { console.error('connection error:', error.message); fail(1011, 'internal error'); }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    clearTimeout(authTimer);
    const left = connections.get(address) - 1;
    if (left > 0) connections.set(address, left); else connections.delete(address);
    detach(peer);
  });
}

// Only known fields reach the customer's computer.
function cleanInput(msg) {
  const position = Number.isFinite(msg.x) && Number.isFinite(msg.y);
  if (msg.action === 'move' && position) return { type: 'input', action: 'move', x: msg.x, y: msg.y };
  if (msg.action === 'click' && position && [0, 1, 2].includes(msg.button)) return { type: 'input', action: 'click', x: msg.x, y: msg.y, button: msg.button };
  if ((msg.action === 'keyDown' || msg.action === 'keyUp') && typeof msg.code === 'string' && /^[A-Za-z0-9]{1,24}$/.test(msg.code)) return { type: 'input', action: msg.action, code: msg.code };
  return null;
}

// A connection that vanished without closing is dropped after three silent beats.
function heartbeat() {
  for (const ws of wss.clients) {
    if (ws.peer && ++ws.peer.silentBeats > 3) { ws.terminate(); continue; }
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }
}

const server = production && !proxyTls
  ? https.createServer({ key: fs.readFileSync(process.env.SUPPORT_TLS_KEY), cert: fs.readFileSync(process.env.SUPPORT_TLS_CERT) }, httpHandler)
  : http.createServer(httpHandler);
server.on('upgrade', onUpgrade);
server.listen(port, host, () => {
  console.log(`Remote support relay listening at ${production ? 'https' : 'http'}://${host}:${port}`);
  if (!process.env.SUPPORT_OPERATOR_TOKEN) console.log(`Local operator token: ${operatorToken}`);
  if (!production) console.log('Local prototype only. It is not encrypted and listens on loopback.');
});
setInterval(cleanup, 30_000).unref();
setInterval(heartbeat, HEARTBEAT).unref();
