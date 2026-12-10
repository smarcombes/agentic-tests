// Run inside a fresh isolated QA container with Linux Xvfb :97, xdotool and xmessage.
// This fixture intentionally displays a native dialog. Browser DOM APIs cannot approve it.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { staging } from '../dist/staging.js';
const exe = promisify(execFile),
  sha = 'b'.repeat(40);
let dialog,
  accepted = false;
const server = createServer(async (req, res) => {
  if (req.url === '/lsf-version.txt') {
    res.end(sha);
    return;
  }
  if (req.url === '/open' && !dialog) {
    dialog = spawn(
      '/usr/bin/xmessage',
      [
        '-title',
        'Judge QA dialogue',
        '-buttons',
        'Confirm:0',
        '-default',
        'Confirm',
        'Confirm synthetic test',
      ],
      { stdio: 'ignore' },
    );
    dialog.once('exit', (code) => {
      accepted = code === 0;
    });
    try {
      const { stdout } = await exe(
        '/usr/bin/xdotool',
        ['search', '--sync', '--onlyvisible', '--name', '^Judge QA dialogue$'],
        { timeout: 5000 },
      );
      await exe(
        '/usr/bin/xdotool',
        ['windowfocus', stdout.trim().split('\n')[0]],
        { timeout: 2000 },
      );
      res.end('Ready');
    } catch {
      res.writeHead(500);
      res.end('Failed');
    }
    return;
  }
  if (req.url === '/result') {
    res.end(accepted ? 'Confirmed' : 'Waiting');
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(
    '<button id="dialog">Request</button><output id="ready"></output><output id="result"></output><script>dialog.onclick=async()=>ready.textContent=await(await fetch("/open")).text();setInterval(async()=>result.textContent=await(await fetch("/result")).text(),200)</script>',
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const r = await staging({
    root: process.cwd(),
    origin: 'http://127.0.0.1:' + server.address().port,
    sha,
    desktop: true,
    headed: true,
    plan: {
      version: 1,
      id: 'native-dialogue',
      steps: [
        { op: 'click', selector: '#dialog' },
        { op: 'expect', selector: '#ready', value: 'Ready' },
        { op: 'desktop-key', key: 'Return' },
        { op: 'expect', selector: '#result', value: 'Confirmed' },
      ],
    },
  });
  console.log(JSON.stringify(r));
  assert.equal(r.status, 'passed');
  assert.equal(accepted, true);
} finally {
  dialog?.kill();
  server.closeAllConnections();
  server.close();
}
