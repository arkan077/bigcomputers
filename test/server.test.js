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
  client.send({ type: 'approve' }); await operator.wait('state', 'approved');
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
