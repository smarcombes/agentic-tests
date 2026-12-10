// Real browser, real HTTP fixture. Never points a writable journey at a remote website.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { staging, planFrom } from '../dist/staging.js';
const root = await mkdtemp(join(tmpdir(), 'judge-smoke-')),
  sha = 'a'.repeat(40);
let marker = sha,
  last = false;
const server = createServer((req, res) => {
  if (req.url === '/lsf-version.txt') {
    res.end(marker);
    return;
  }
  if (last) {
    res.writeHead(302, { Location: 'https://denied.invalid' });
    res.end();
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(
    '<h1>Counter</h1><button id="increase">+</button><output></output><script>const o=document.querySelector("output");o.textContent=sessionStorage.count||"0";increase.onclick=()=>o.textContent=sessionStorage.count=Number(o.textContent)+1;</script>',
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const plan = await planFrom(process.cwd(), 'examples/staging-plan.json');
try {
  for (const headed of process.env.JUDGE_TEST_HEADED
    ? [false, true]
    : [false]) {
    const result = await staging({
      origin,
      root,
      sha,
      plan,
      headed,
      screenshots: true,
      viewport: {width:320,height:844},
    });
    console.log(JSON.stringify(result));
    assert.equal(result.status, 'passed');
    assert.equal(result.evidence.length, 1);
    assert.equal(result.revisionVerified,true);
    assert.equal(result.viewport.width,320);
    assert.equal(result.viewport.height,844);
  }
  marker='no-release-marker';
  const dev=await staging({origin, root, local:true,plan});
  assert.equal(dev.status,'passed');assert.equal(dev.sha,null);assert.equal(dev.revisionVerified,false);
  marker=sha;
  const controller = new AbortController();
  controller.abort();
  const stopped = await staging({origin,root,sha,plan,signal:controller.signal});
  assert.equal(stopped.status,'error');assert.equal(stopped.revisionVerified,false);
  const resumed = await staging({origin,root,sha,plan});
  assert.equal(resumed.status,'passed');
  const bad = structuredClone(plan);
  bad.steps[0].value = 'This must fail';
  assert.equal(
    (await staging({ origin, root, sha, plan: bad })).status,
    'failed',
  );
  last = true;
  assert.equal((await staging({ origin, root, sha, plan })).status, 'error');
  last = false;
  marker = 'b'.repeat(40);
  assert.equal((await staging({ origin, root, sha, plan })).status, 'error');
  console.log(
    'Browser smoke passed, including functional and target failures.',
  );
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
