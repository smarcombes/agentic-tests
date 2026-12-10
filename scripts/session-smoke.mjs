// Disposable HTTPS fixture. Provision a locally trusted TLS certificate for localhost in the container.
import { createServer } from 'node:https';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { staging } from '../dist/staging.js';
const sha = 'c'.repeat(40),
  value = randomBytes(32).toString('hex'),
  cookie = { name: 'judge_session', value };
let active = true;
const server = createServer(
  {
    key: readFileSync(process.env.JUDGE_FIXTURE_TLS_KEY),
    cert: readFileSync(process.env.JUDGE_FIXTURE_TLS_CERT),
  },
  (req, res) => {
    if (req.url === '/lsf-version.txt') {
      res.end(sha);
      return;
    }
    const account =
      active && req.headers.cookie === 'judge_session=' + value
        ? 'Test account'
        : 'Anonymous';
    res.setHeader('content-type', 'text/html');
    res.end('<h1>' + account + '</h1>');
  },
);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'https://127.0.0.1:' + server.address().port;
const opts = {
  root: process.cwd(),
  origin,
  sha,
  screenshots: false,
  plan: {
    version: 1,
    id: 'ephemeral-session',
    steps: [{ op: 'expect', selector: 'h1', value: 'Test account' }],
  },
};
try {
  const before = await staging(opts);
  assert.equal(
    before.status,
    'failed',
    'unauthenticated browser must not see account',
  );
  const inside = await staging({ ...opts, cookie, screenshots: true });
  assert.equal(inside.status, 'passed', inside.reason);
  assert.deepEqual(inside.evidence, []);
  assert(!JSON.stringify(inside).includes(value));
  active = false;
  const after = await staging({ ...opts, cookie });
  assert.equal(after.status, 'failed', 'revoked session must not see account');
  console.log(
    'Protected HTTPS fixture passed: anonymous denied, ephemeral cookie accepted, revoked cookie denied. No authenticated screenshot or cookie in report.',
  );
} finally {
  server.closeAllConnections();
  server.close();
}
