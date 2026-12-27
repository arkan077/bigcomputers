'use strict';

// Consent-gated relay. Production deployments can terminate TLS at the hosting proxy.
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = __dirname;
const production = process.env.NODE_ENV === 'production';
const proxyTls = process.env.SUPPORT_PROXY_TLS === '1';
const host = process.env.SUPPORT_HOST || (production ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.SUPPORT_PORT || process.env.PORT || 8788);
const operatorToken = process.env.SUPPORT_OPERATOR_TOKEN || crypto.randomBytes(32).toString('base64url');
const sessions = new Map();
const clients = new Set();
const rateLimits = new Map();
const JOIN_TTL = 10 * 60 * 1000;
const ACTIVE_TTL = 60 * 60 * 1000;

if (production && (!process.env.SUPPORT_OPERATOR_TOKEN || (!proxyTls && (!process.env.SUPPORT_TLS_KEY || !process.env.SUPPORT_TLS_CERT)))) {
  throw new Error('Production requires SUPPORT_OPERATOR_TOKEN and either proxy TLS or TLS key/cert.');
}

function sendJson(res, code, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}
function randomCode() { return String(crypto.randomInt(0, 10_000_000_000)).padStart(10, '0'); }
function addressOf(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
}
function allowRate(key, max, windowMs) {
  const now = Date.now();
  let bucket = rateLimits.get(key);
  if (!bucket || bucket.until <= now) { bucket = { count: 0, until: now + windowMs }; rateLimits.set(key, bucket); }
  bucket.count++;
  return bucket.count <= max;
}
function cleanup() {
  const now = Date.now();
  for (const [code, s] of sessions) {
    if (s.expires < now || s.ended) {
      closePeer(s.operator, 1000, 'expired');
      closePeer(s.client, 1000, 'expired');
      sessions.delete(code);
    }
  }
  for (const [key, bucket] of rateLimits) if (bucket.until <= now) rateLimits.delete(key);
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
    if (!allowRate(`create:${addressOf(req)}`, 8, 60_000)) return sendJson(res, 429, { error: 'נסה שוב בעוד דקה.' });
    if (sessions.size >= 1000) return sendJson(res, 503, { error: 'השרת עמוס כרגע. נסה שוב מאוחר יותר.' });
    let code; do { code = randomCode(); } while (sessions.has(code));
    sessions.set(code, { code, created: Date.now(), expires: Date.now() + JOIN_TTL, operator: null, client: null, approved: false, ended: false });
    return sendJson(res, 201, { code, expiresInSeconds: JOIN_TTL / 1000 });
  }
  if (req.method === 'GET' && (url.pathname === '/join' || url.pathname === '/join/')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return fs.createReadStream(path.join(root, 'join.html')).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/client-agent.ps1') {
    const code = url.searchParams.get('code') || '';
    const requestHost = req.headers.host || '';
    if (!/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(requestHost) || (code && !/^\d{10}$/.test(code))) {
      return sendJson(res, 400, { error: 'invalid download parameters' });
    }
    const agentPath = path.join(root, 'client-agent.ps1');
    let agent = fs.readFileSync(agentPath, 'utf8');
    // Windows PowerShell 5.1 reads a file without a BOM as ANSI, which breaks the Hebrew strings.
    if (!agent.startsWith('\uFEFF')) agent = '\uFEFF' + agent;
    const scheme = production ? 'wss' : 'ws';
    agent = agent.replace("[string]$DefaultServerUrl = 'ws://127.0.0.1:8788/ws'", `[string]$DefaultServerUrl = '${scheme}://${requestHost}/ws'`);
    agent = agent.replace("[string]$DefaultCode = ''", `[string]$DefaultCode = '${code}'`);
    const data = Buffer.from(agent, 'utf8');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="maanah-client-agent.ps1"', 'content-length': data.length, 'cache-control': 'no-store' });
    return res.end(data);
  }
  if (url.pathname === '/' || url.pathname === '/operator.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return fs.createReadStream(path.join(root, 'operator.html')).pipe(res);
  }
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true, sessions: sessions.size });
  res.writeHead(404); res.end('Not found');
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (body.length < 126) { header = Buffer.from([0x80 | opcode, body.length]); }
  else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(body.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
  return Buffer.concat([header, body]);
}
function safeSend(peer, object) {
  if (!peer || peer.destroyed || peer.writableEnded) return;
  const text = JSON.stringify(object);
  if (Buffer.byteLength(text) > 6_000_000) return closePeer(peer, 1009, 'message too large');
  peer.write(encodeFrame(1, text));
}
function closePeer(peer, code = 1000, why = 'closed') {
  if (!peer || peer.destroyed || peer.writableEnded) return;
  const reason = Buffer.from(why).subarray(0, 100);
  const body = Buffer.alloc(2 + reason.length); body.writeUInt16BE(code, 0); reason.copy(body, 2);
  peer.write(encodeFrame(8, body)); peer.end();
}

function onUpgrade(req, socket, head) {
  const url = parseUrl(req);
  if (!url || url.pathname !== '/ws' || !req.headers['sec-websocket-key'] || req.headers['sec-websocket-version'] !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); return socket.destroy();
  }
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); } }
    catch { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
  }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const peer = { socket, buffer: head || Buffer.alloc(0), role: null, session: null, closing: false, fragments: null, fragmentBytes: 0 };
  clients.add(peer);

  function fail(code, message) { if (peer.closing) return; peer.closing = true; safeSend(socket, { type: 'error', message }); closePeer(socket, code, message); }
  function handleMessage(raw) {
    let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return fail(1007, 'invalid json'); }
    if (!msg || typeof msg !== 'object') return fail(1007, 'invalid message');
    if (!peer.role) {
      if (msg.type === 'operator' && msg.token === operatorToken) {
        if (!allowRate(`operator:${addressOf(req)}`, 20, 60_000)) return fail(1008, 'too many attempts');
        if (typeof msg.code !== 'string' || !/^\d{10}$/.test(msg.code)) return fail(1008, 'invalid code');
        const s = sessions.get(msg.code); if (!s || s.expires < Date.now() || s.operator) return fail(1008, 'session unavailable');
        peer.role = 'operator'; peer.session = s; s.operator = socket;
        safeSend(socket, { type: 'state', state: s.approved ? 'approved' : s.client ? 'waiting_for_consent' : 'waiting_for_client', expiresAt: s.expires });
        if (s.client) safeSend(s.client, { type: 'operator_present' });
        return;
      }
      if (msg.type === 'client' && typeof msg.code === 'string') {
        const s = sessions.get(msg.code); if (!s || s.expires < Date.now() || s.client) return fail(1008, 'session unavailable');
        peer.role = 'client'; peer.session = s; s.client = socket;
        safeSend(socket, { type: 'state', state: 'waiting_for_consent', expiresAt: s.expires });
        if (s.operator) safeSend(s.operator, { type: 'state', state: 'waiting_for_consent', expiresAt: s.expires });
        if (s.operator) safeSend(socket, { type: 'operator_present' });
        return;
      }
      if (msg.type === 'operator') return fail(1008, 'invalid operator token');
      return fail(1008, 'authenticate first');
    }
    const s = peer.session;
    if (!s || s.ended || s.expires < Date.now()) return fail(1008, 'session ended');
    if (peer.role === 'client' && msg.type === 'approve') {
      s.approved = true; s.expires = Date.now() + ACTIVE_TTL; safeSend(s.operator, { type: 'state', state: 'approved', expiresAt: s.expires }); safeSend(socket, { type: 'state', state: 'approved', expiresAt: s.expires }); return;
    }
    if (peer.role === 'client' && msg.type === 'frame' && s.approved) {
      if (typeof msg.data !== 'string' || msg.data.length > 5_500_000) return fail(1009, 'frame too large');
      if (!Number.isFinite(msg.width) || !Number.isFinite(msg.height)) return fail(1007, 'invalid frame size');
      safeSend(s.operator, { type: 'frame', data: msg.data, width: msg.width, height: msg.height }); return;
    }
    if (peer.role === 'operator' && msg.type === 'input' && s.approved) {
      if (!['move', 'click', 'keyDown', 'keyUp'].includes(msg.action)) return;
      safeSend(s.client, msg); return;
    }
    if (msg.type === 'end') {
      s.ended = true; safeSend(s.operator, { type: 'state', state: 'ended' }); safeSend(s.client, { type: 'state', state: 'ended' }); return;
    }
  }

  function parseFrames() {
    while (!peer.closing && peer.buffer.length >= 2) {
      const b0 = peer.buffer[0], b1 = peer.buffer[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f, masked = !!(b1 & 0x80);
      let len = b1 & 0x7f, offset = 2;
      if (len === 126) { if (peer.buffer.length < 4) return; len = peer.buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (peer.buffer.length < 10) return; const big = peer.buffer.readBigUInt64BE(2); if (big > 6_000_000n) return fail(1009, 'message too large'); len = Number(big); offset = 10; }
      if (!masked) return fail(1002, 'client frames must be masked');
      if (peer.buffer.length < offset + 4 + len) return;
      const mask = peer.buffer.subarray(offset, offset + 4); offset += 4;
      const payload = Buffer.from(peer.buffer.subarray(offset, offset + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      peer.buffer = peer.buffer.subarray(offset + len);
      if (opcode === 8) { peer.closing = true; closePeer(socket); return; }
      if (opcode === 9) { socket.write(encodeFrame(10, payload)); continue; }
      if (opcode === 10) continue; // .NET clients send an unsolicited pong every 30 seconds while idle
      if (opcode === 0 ? !peer.fragments : peer.fragments) return fail(1002, 'unexpected fragment');
      if (opcode !== 0 && opcode !== 1) return fail(1003, 'text messages only');
      if (fin && !peer.fragments) { handleMessage(payload); continue; }
      peer.fragments = peer.fragments || [];
      peer.fragments.push(payload);
      peer.fragmentBytes += payload.length;
      if (peer.fragmentBytes > 6_000_000 || peer.fragments.length > 10_000) return fail(1009, 'message too large');
      if (fin) { const whole = Buffer.concat(peer.fragments); peer.fragments = null; peer.fragmentBytes = 0; handleMessage(whole); }
    }
  }
  // One faulty connection must never take down the other sessions.
  function receive() {
    try { parseFrames(); } catch (error) { console.error('connection error:', error.message); fail(1011, 'internal error'); }
  }
  socket.on('data', chunk => { if (peer.closing) return; peer.buffer = Buffer.concat([peer.buffer, chunk]); receive(); });
  if (peer.buffer.length) receive();
  socket.on('close', () => {
    clients.delete(peer);
    const s = peer.session;
    if (s) {
      if (peer.role === 'operator' && s.operator === socket) s.operator = null;
      if (peer.role === 'client' && s.client === socket) { s.client = null; safeSend(s.operator, { type: 'state', state: 'client_disconnected' }); }
    }
  });
  socket.on('error', () => clients.delete(peer));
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

