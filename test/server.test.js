'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOKEN, sleep, until, startServer, request, createCode, connect, startSession } = require('./helpers');

async function assertAlive(server) {
  await sleep(150);
  assert.equal(server.exited, false, `server crashed: ${server.stderr}`);
  assert.equal((await request(server, 'GET', '/health')).status, 200);
}
const screen = { type: 'frame', data: 'AAAA', width: 10, height: 10 };
const click = { type: 'input', action: 'click', x: 0.5, y: 0.5, button: 0 };

test('no screen or input passes before the customer approves', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server, { approve: false });
  client.send(screen); operator.send(click); operator.send({ type: 'approve' }); operator.send(click);
  await sleep(200);
  assert.equal(operator.messages.some(m => m.type === 'frame'), false);
  assert.equal(client.messages.some(m => m.type === 'input'), false);
  client.send({ type: 'approve' }); await sleep(100); // names no operator, so it approves nobody
  assert.equal(operator.messages.some(m => m.state === 'approved'), false);
  client.send({ type: 'approve', operatorId: (await client.wait('operator_present')).operatorId }); await operator.wait('state', 'approved');
  client.send(screen); operator.send(click);
  await operator.wait('frame'); await client.wait('input');
});

for (const side of ['client', 'operator']) {
  test(`nothing passes after the ${side} ends the session`, async t => {
    const server = await startServer(t);
    const s = await startSession(server);
    s[side].send({ type: 'end' }); await s.client.wait('state', 'ended'); await s.operator.wait('state', 'ended');
    s.client.send(screen); s.operator.send(click); await sleep(150);
    assert.equal(s.operator.messages.some(m => m.type === 'frame'), false);
    assert.equal(s.client.messages.some(m => m.type === 'input'), false);
  });
}

test('cleanup after an ended session closes the operator and keeps the server up', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  client.send({ type: 'end' }); await operator.wait('state', 'ended');
  await createCode(server); // runs cleanup
  await until(() => operator.closed, 'operator close');
  await assertAlive(server);
});

test('expiry while a customer waits alone keeps the server up', async t => {
  const server = await startServer(t, { clockJumpMs: 11 * 60_000 });
  const code = await createCode(server);
  const client = await connect(server); client.send({ type: 'client', code }); await client.wait('state');
  await sleep(3200); await createCode(server);
  await until(() => client.closed, 'client close');
  await assertAlive(server);
});

test('malformed input is refused without a crash', async t => {
  const server = await startServer(t);
  for (const text of ['null', '1', '"x"', '[]', '{', '{"type":null}']) {
    const ws = await connect(server); ws.send(text); await until(() => ws.closed, `close for ${text}`);
  }
  assert.equal((await request(server, 'GET', '//')).status, 400);
  await assertAlive(server);
});

test('a frame with a non-numeric size is refused', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  // Short on the way in, over the size limit once the server writes it out again.
  client.send(`{"type":"frame","data":"AAAA","height":1,"width":[${Array(300_000).fill('1e20').join()}]}`);
  await until(() => client.closed, 'client close');
  assert.equal(operator.messages.some(m => m.type === 'frame'), false);
  await assertAlive(server);
});

test('ping, pong and fragmented messages are supported', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  client.raw(10, ''); client.raw(9, 'hi'); await until(() => client.pongs === 1, 'pong');
  const text = JSON.stringify({ ...screen, data: 'B'.repeat(200_000) });
  client.raw(1, text.slice(0, 1000), false); client.raw(10, ''); client.raw(0, text.slice(1000), true);
  assert.equal((await operator.wait('frame')).data.length, 200_000);
  assert.equal(client.closed, null);
});

test('operator errors are distinguishable', async t => {
  const server = await startServer(t); const code = await createCode(server);
  const reason = async (token, c) => { const ws = await connect(server); ws.send({ type: 'operator', token, code: c }); await until(() => ws.closed, 'close'); return ws.closed.reason; };
  assert.equal(await reason('wrong', code), 'invalid operator token');
  assert.equal(await reason(TOKEN, '0000000000'), 'session unavailable');
});

test('the downloaded client keeps its BOM and gets the address and code', async t => {
  for (const [mode, scheme] of [['production', 'wss'], ['development', 'ws']]) {
    const server = await startServer(t, { env: { NODE_ENV: mode } });
    const { status, body } = await request(server, 'GET', '/client-agent.ps1?code=1234567890');
    assert.equal(status, 200);
    assert.deepEqual([...body.subarray(0, 6)], [0xef, 0xbb, 0xbf, ...Buffer.from('par')]);
    const text = body.toString('utf8');
    assert.ok(text.includes(`$DefaultServerUrl = '${scheme}://127.0.0.1:${server.port}/ws'`));
    assert.ok(text.includes("$DefaultCode = '1234567890'"));
  }
});

// ---------- consent ----------

test('a replacement operator needs a new approval', async t => {
  const server = await startServer(t);
  const { code, client, operator } = await startSession(server);
  const firstId = client.messages.find(m => m.type === 'operator_present').operatorId;
  operator.socket.destroy(); await client.wait('operator_left');
  const second = await connect(server); second.send({ type: 'operator', token: TOKEN, code });
  assert.equal((await second.wait('state')).state, 'waiting_for_consent');
  const present = await until(() => client.messages.find(m => m.type === 'operator_present' && m.operatorId !== firstId), 'second operator');
  second.send(click); client.send(screen);
  client.send({ type: 'approve', operatorId: firstId }); // a late click meant for the first operator
  second.send(click); client.send(screen); await sleep(150);
  assert.equal(client.messages.some(m => m.type === 'input'), false);
  assert.equal(second.messages.some(m => m.type === 'frame' || m.state === 'approved'), false);
  client.send({ type: 'approve', operatorId: present.operatorId }); await second.wait('state', 'approved');
  second.send(click); await client.wait('input');
});

test('a replacement customer connection needs a new approval', async t => {
  const server = await startServer(t);
  const { code, client, operator } = await startSession(server);
  client.socket.destroy(); await operator.wait('state', 'client_disconnected');
  const second = await connect(server); second.send({ type: 'client', code }); await second.wait('operator_present');
  operator.send(click); second.send(screen); await sleep(150);
  assert.equal(second.messages.some(m => m.type === 'input'), false);
  assert.equal(operator.messages.some(m => m.type === 'frame'), false);
});

test('a code cannot be used again after the session ended', async t => {
  const server = await startServer(t);
  const { code, client } = await startSession(server);
  client.send({ type: 'end' }); await until(() => client.closed, 'close');
  const again = await connect(server); again.send({ type: 'client', code });
  assert.equal((await again.wait('error')).message, 'session unavailable');
});

test('an operator whose connection vanished is dropped and the customer is told', async t => {
  const server = await startServer(t, { env: { SUPPORT_HEARTBEAT_MS: '100' } });
  const { client, operator } = await startSession(server);
  await sleep(700); assert.equal(operator.dropped, false, 'a healthy connection must stay');
  operator.autoPong = false;
  await client.wait('operator_left');
});

test('only known input fields reach the customer', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  for (const bad of [{ action: 'run', code: 'calc' }, { action: 'click', x: '1', y: 0, button: 0 }, { action: 'click', x: 0, y: 0, button: 9 }, { action: 'keyDown', code: 'A;B' }, { action: 'keyDown' }]) operator.send({ type: 'input', ...bad });
  operator.send({ ...click, extra: 'x' });
  await client.wait('input'); await sleep(50);
  assert.deepEqual(client.messages.filter(m => m.type === 'input'), [click]);
});

// ---------- limits ----------

const from = address => ({ 'cf-connecting-ip': address });

test('guessing is limited per address, for codes and for the operator key', async t => {
  const server = await startServer(t); const code = await createCode(server);
  const attempt = async (address, msg) => { const ws = await connect(server, from(address)); ws.send(msg); await until(() => ws.closed || ws.messages.length, 'answer'); return ws.messages[0].message || ws.messages[0].state; };
  for (let i = 0; i < 10; i++) assert.equal(await attempt('198.51.100.1', { type: 'client', code: '000000000' + i }), 'session unavailable');
  assert.equal(await attempt('198.51.100.1', { type: 'client', code }), 'too many attempts');
  for (let i = 0; i < 10; i++) assert.equal(await attempt('198.51.100.2', { type: 'operator', token: 'x' + i, code }), 'invalid operator token');
  assert.equal(await attempt('198.51.100.2', { type: 'operator', token: TOKEN, code }), 'too many attempts');
  assert.equal(await attempt('198.51.100.3', { type: 'client', code }), 'waiting_for_consent');
});

test('a forged X-Forwarded-For or a rotating IPv6 address does not bypass the limit', async t => {
  const server = await startServer(t);
  const statuses = async headers => { const out = []; for (let i = 0; i < 9; i++) out.push((await request(server, 'POST', '/api/session', headers(i))).status); return out; };
  const limited = [...Array(8).fill(201), 429];
  assert.deepEqual(await statuses(i => ({ 'x-forwarded-for': `203.0.113.${i}`, ...from('198.51.100.7') })), limited);
  assert.deepEqual(await statuses(i => ({ 'x-forwarded-for': `203.0.113.${i}, 198.51.100.8` })), limited);
  assert.deepEqual(await statuses(i => from(`2001:db8:1:2::${i + 1}`)), limited);
  assert.equal((await request(server, 'POST', '/api/session', from('2001:db8:1:3::1'))).status, 201);
});

test('connections are limited per address and freed when closed', async t => {
  const server = await startServer(t); const open = [];
  for (let i = 0; i < 30; i++) { const ws = await connect(server, from('198.51.100.9')); assert.equal(ws.status, 101); open.push(ws); }
  assert.equal((await connect(server, from('198.51.100.9'))).status, 429);
  assert.equal((await connect(server, from('198.51.100.10'))).status, 101);
  open.forEach(ws => ws.socket.destroy()); await sleep(200);
  assert.equal((await connect(server, from('198.51.100.9'))).status, 101);
});

test('an unidentified connection gets little memory and little time', async t => {
  const server = await startServer(t);
  const big = await connect(server); big.send('x'.repeat(100_000)); await until(() => big.dropped, 'drop');
  const idle = await connect(server);
  await until(() => idle.closed, 'timeout', 12_000);
  assert.equal(idle.closed.reason, 'authentication timeout');
});

test('a flood of messages closes only the sender', async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  for (let i = 0; i < 2500; i++) operator.send(click);
  await until(() => operator.closed, 'close'); assert.equal(operator.closed.reason, 'too many messages');
  await client.wait('operator_left'); await assertAlive(server);
});

test('a stalled operator does not fill the server memory', { skip: process.platform !== 'linux' }, async t => {
  const server = await startServer(t);
  const { client, operator } = await startSession(server);
  const memory = () => Number(require('node:fs').readFileSync(`/proc/${server.child.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024;
  operator.socket.pause(); const before = memory(); const data = 'A'.repeat(300_000);
  for (let i = 0; i < 600; i++) { client.send({ ...screen, data }); await sleep(3); }
  const growth = memory() - before; t.diagnostic(`memory growth: ${growth.toFixed(0)} MB`);
  assert.ok(growth < 100, `grew by ${growth} MB`);
  operator.socket.resume(); await sleep(300); operator.messages.length = 0;
  client.send(screen); await operator.wait('frame');
});

test('pages carry security headers and foreign origins are refused', async t => {
  const server = await startServer(t);
  for (const page of ['/', '/join']) {
    const { headers } = await request(server, 'GET', page);
    assert.match(headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(headers['content-security-policy'], /script-src 'sha256-/);
    assert.equal(headers['x-frame-options'], 'DENY'); assert.equal(headers['x-content-type-options'], 'nosniff');
  }
  assert.equal((await connect(server, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await request(server, 'GET', '/api/dev-token')).status, 404);
});
