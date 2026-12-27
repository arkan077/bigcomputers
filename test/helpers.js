'use strict';
const { spawn } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');

const TOKEN = 'test-operator-token';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = check(); if (v) return v; await sleep(10); }
  throw new Error(`timed out waiting for ${what}`);
}
async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address(); await new Promise(r => s.close(r)); return port;
}
// clockJumpMs: three seconds after start, the server's clock jumps forward by this much.
async function startServer(t, { clockJumpMs = 0, env = {} } = {}) {
  const port = await freePort();
  const args = clockJumpMs ? ['--require', path.join(__dirname, 'clock-jump.js')] : [];
  const child = spawn(process.execPath, [...args, path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, NODE_ENV: 'production', SUPPORT_PROXY_TLS: '1', SUPPORT_HOST: '127.0.0.1', SUPPORT_PORT: String(port), SUPPORT_OPERATOR_TOKEN: TOKEN, CLOCK_JUMP_MS: String(clockJumpMs), ...env },
  });
  const server = { port, child, stderr: '', exited: false };
  child.stderr.on('data', d => { server.stderr += d; });
  child.on('exit', () => { server.exited = true; });
  t.after(() => child.kill());
  await new Promise(r => child.stdout.once('data', r));
  return server;
}
function request(server, method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method, path: target, headers }, res => {
      const parts = []; res.on('data', d => parts.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject); req.end();
  });
}
const createCode = async server => JSON.parse((await request(server, 'POST', '/api/session')).body).code;
function encode(opcode, text, fin = true) {
  const body = Buffer.from(text), mask = crypto.randomBytes(4); let head;
  if (body.length < 126) head = Buffer.from([0, 0x80 | body.length]);
  else if (body.length < 65536) { head = Buffer.alloc(4); head[1] = 0xfe; head.writeUInt16BE(body.length, 2); }
  else { head = Buffer.alloc(10); head[1] = 0xff; head.writeBigUInt64BE(BigInt(body.length), 2); }
  head[0] = (fin ? 0x80 : 0) | opcode;
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}
// Raw socket client, so tests can also send frames a normal WebSocket library would refuse to send.
async function connect(server, headers = {}) {
  const socket = net.connect(server.port, '127.0.0.1');
  const ws = { socket, messages: [], pongs: 0, closed: null, dropped: false, status: 0, autoPong: true, send: o => socket.write(encode(1, typeof o === 'string' ? o : JSON.stringify(o))), raw: (op, text, fin) => socket.write(encode(op, text, fin)) };
  let buf = Buffer.alloc(0), open = false;
  socket.on('error', () => {});
  socket.on('close', () => { ws.dropped = true; });
  await new Promise(resolve => {
    socket.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!open) { const i = buf.indexOf('\r\n\r\n'); if (i < 0) return; open = true; ws.status = Number(buf.toString('latin1', 9, 12)); buf = buf.subarray(i + 4); resolve(); }
      while (buf.length >= 2) {
        let len = buf[1] & 127, o = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); o = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); o = 10; }
        if (buf.length < o + len) return;
        const op = buf[0] & 15, body = buf.subarray(o, o + len); buf = buf.subarray(o + len);
        if (op === 1) ws.messages.push(JSON.parse(body)); else if (op === 10) ws.pongs++; else if (op === 9) { if (ws.autoPong) socket.write(encode(10, body)); } else if (op === 8) ws.closed = { code: body.readUInt16BE(0), reason: body.subarray(2).toString() };
      }
    });
    socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  });
  ws.wait = (type, state) => until(() => ws.messages.find(m => m.type === type && (!state || m.state === state)), `${type} ${state || ''}`);
  return ws;
}
async function startSession(server, { approve = true } = {}) {
  const code = await createCode(server);
  const client = await connect(server); client.send({ type: 'client', code }); await client.wait('state');
  const operator = await connect(server); operator.send({ type: 'operator', token: TOKEN, code }); await operator.wait('state');
  if (approve) { client.send({ type: 'approve', operatorId: (await client.wait('operator_present')).operatorId }); await operator.wait('state', 'approved'); }
  return { code, client, operator };
}
module.exports = { TOKEN, sleep, until, startServer, request, createCode, connect, startSession };
