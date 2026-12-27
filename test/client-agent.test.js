'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { TOKEN, startServer, createCode, connect } = require('./helpers');

const shells = ['powershell.exe', 'pwsh'].filter(exe => spawnSync(exe, ['-NoProfile', '-Command', 'exit 0']).status === 0);

test('client-agent.ps1 is saved with a UTF-8 BOM', () => {
  assert.deepEqual([...fs.readFileSync(path.join(__dirname, '..', 'client-agent.ps1')).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

if (!shells.length) test('client script checks', { skip: 'PowerShell is not installed' }, () => {});
for (const shell of shells) {
  test(`${shell}: script parses, compiles and drains a burst of input`, { timeout: 90_000 }, async t => {
    const server = await startServer(t); const code = await createCode(server);
    // Completes the handshake and then never reads again.
    const stalled = http.createServer().on('upgrade', (req, socket) => {
      socket.on('error', () => {});
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.pause(); t.after(() => socket.destroy());
    });
    await new Promise(r => stalled.listen(0, '127.0.0.1', r)); t.after(() => stalled.close());
    const child = spawn(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'client-agent-check.ps1'), '-Port', String(server.port), '-Code', code, '-StalledPort', String(stalled.address().port)]);
    t.after(() => child.kill());
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const done = new Promise(r => child.on('exit', r));
    const operator = await connect(server);
    operator.send({ type: 'operator', token: TOKEN, code });
    // The check script approves as soon as an operator is present, then waits for the burst.
    await Promise.race([operator.wait('state', 'approved').catch(() => {}), done]);
    const started = Date.now();
    while (!operator.messages.some(m => m.state === 'approved') && Date.now() - started < 60_000 && child.exitCode === null) await new Promise(r => setTimeout(r, 50));
    for (let i = 1; i <= 300; i++) operator.send({ type: 'input', action: 'move', x: i / 300, y: 0.5 });
    operator.send({ type: 'input', action: 'keyDown', code: 'KeyA' });
    operator.send({ type: 'input', action: 'move', x: 0.25, y: 0.25 });
    assert.equal(await done, 0, out);
    t.diagnostic(out.trim().replace(/\s*\n/g, '; '));
  });
}
