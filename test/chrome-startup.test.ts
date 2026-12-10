import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import type { Browser } from 'playwright-core';
import { guard, cooldownMs, launchFailure } from '../src/chrome-guard.ts';
import { staging, type Settings } from '../src/staging.ts';

const note: Settings = {
  local: true,
  origin: 'http://127.0.0.1:41234',
  root: tmpdir(),
  plan: {
    version: 1,
    id: 'journey',
    steps: [{ op: 'expect', selector: 'h1', value: 'Title' }],
  },
};
const fixture = async (t: any) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentic-tests-chrome-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
};
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function fake(fault?: 'page' | 'browser' | 'assertion') {
  const b = new EventEmitter() as any,
    p = new EventEmitter() as any,
    ctx = new EventEmitter() as any;
  let alive = true,
    closes = 0,
    shots = 0;
  b.isConnected = () => alive;
  b.close = async () => {
    closes++;
    alive = false;
    b.emit('disconnected');
  };
  b.newContext = async () => ctx;
  ctx.setDefaultTimeout = () => {};
  ctx.route = async () => {};
  ctx.routeWebSocket = async () => {};
  ctx.newPage = async () => p;
  p.url = () => note.origin + '/';
  p.goto = async () => ({ ok: () => true });
  p.locator = () => ({
    waitFor: async () => {
      if (fault === 'page') {
        p.emit('crash');
        throw Error('arbitrary page error');
      }
      if (fault === 'browser') {
        alive = false;
        b.emit('disconnected');
        throw Error('private document title');
      }
      if (fault === 'assertion') throw Error('secret input');
    },
    innerText: async () => 'Title',
  });
  p.evaluate = async () => ({
    width: 1280,
    height: 720,
    clientWidth: 1280,
    scrollWidth: 1280,
    horizontalOverflow: false,
  });
  p.screenshot = async () => {
    shots++;
    throw Error('unexpected screenshot');
  };
  return { browser: b as Browser, closes: () => closes, shots: () => shots };
}
test('classifies early process death separately from OS permission and discards cleanup EPERM and paths', () => {
  const text =
    '[pid=123] <process did exit: exitCode=null, signal=SIGABRT>\n[pid=123] <kill> EPERM cleanup /private/secret';
  assert.equal(launchFailure(text).code, 'CHROME_STARTUP_ABORTED');
  assert.equal(
    launchFailure('<kill> Error: EPERM private-session').code,
    'CHROME_LAUNCH_FAILED',
  );
  assert.equal(
    launchFailure('browser distribution "chrome" is not found').code,
    'CHROME_NOT_FOUND',
  );
  assert.equal(
    launchFailure('spawn /private/bin EACCES').code,
    'CHROME_PERMISSION_DENIED',
  );
  assert(!launchFailure(text).message.includes('private'));
});
test('parallel staging runs perform a single failed fake launch; subsequent CLI processes respect the shared cooldown', async (t) => {
  const directory = await fixture(t);
  let attempts = 0,
    clock = 100000;
  const host = {
    directory,
    now: () => clock,
    launch: async () => {
      attempts++;
      await delay(20);
      throw Error(
        'process did exit: exitCode=null, signal=SIGABRT\nkill EPERM: secret',
      );
    },
  };
  const [a, b] = await Promise.all([
    staging(note, host),
    staging({ ...note, headed: true }, host),
  ]);
  assert.deepEqual([a.code, b.code].sort(), [
    'CHROME_COOLDOWN',
    'CHROME_STARTUP_ABORTED',
  ]);
  assert.equal(attempts, 1);
  assert.equal(a.revisionVerified, false);
  assert.equal(a.steps.length, 0);
  assert(!JSON.stringify([a, b]).includes('secret'));
  const child = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {guard} from './dist/chrome-guard.js';try{guard({directory:process.argv[1],now:()=>100001}).acquire();process.exitCode=2}catch(e){console.log(e.code)}",
      directory,
    ],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(child, 'CHROME_COOLDOWN');
  clock += cooldownMs + 1;
  const c = await staging(note, host);
  assert.equal(c.code, 'CHROME_STARTUP_ABORTED');
  assert.equal(attempts, 2);
});
test('operator opt-out blocks fetch and launch and pre-aborted input never attempts startup', async (t) => {
  const directory = await fixture(t),
    old = process.env.AGENTIC_TESTS_DISABLE_CHROME;
  process.env.AGENTIC_TESTS_DISABLE_CHROME = '1';
  let attempts = 0;
  const host = {
    directory,
    launch: async () => {
      attempts++;
      throw Error('unexpected');
    },
  };
  try {
    t.mock.method(globalThis, 'fetch', async () => {
      throw Error('unexpected request');
    });
    const result = await staging(
      { ...note, local: false, sha: 'a'.repeat(40) },
      host,
    );
    assert.equal(result.code, 'CHROME_DISABLED');
    assert.equal((globalThis.fetch as any).mock.callCount(), 0);
  } finally {
    if (old === undefined) delete process.env.AGENTIC_TESTS_DISABLE_CHROME;
    else process.env.AGENTIC_TESTS_DISABLE_CHROME = old;
  }
  assert.equal(
    (await staging({ ...note, signal: AbortSignal.abort() }, host)).reason,
    'Interrupted or timed out',
  );
  assert.equal(attempts, 0);
});
test('a late host disconnect is infra and opens the circuit; a renderer crash remains distinct; neither is a failed assertion', async (t) => {
  for (const kind of ['browser', 'page'] as const) {
    const directory = await fixture(t),
      f = fake(kind);
    let launches = 0;
    const host = {
      directory,
      launch: async () => {
        launches++;
        return f.browser;
      },
    };
    const r = await staging({ ...note, screenshots: true }, host);
    assert.equal(r.status, 'error');
    assert.equal(
      r.code,
      kind === 'browser' ? 'CHROME_DISCONNECTED' : 'CHROME_PAGE_CRASHED',
    );
    assert.equal(r.steps[0].status, 'error');
    assert.equal(r.revisionVerified, false);
    assert.equal(f.shots(), 0);
    assert.equal(f.closes(), 1);
    assert(!JSON.stringify(r).includes('private document'));
    if (kind === 'browser') {
      assert.equal((await staging(note, host)).code, 'CHROME_COOLDOWN');
      assert.equal(launches, 1);
    } else
      assert.equal(
        (await staging(note, { directory, launch: async () => fake().browser }))
          .status,
        'passed',
      );
  }
});
test('ordinary completion, application assertion failures and intentional cancellation leave subsequent starts available', async (t) => {
  const directory = await fixture(t);
  const a = fake('assertion'),
    r = await staging(note, { directory, launch: async () => a.browser });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, undefined);
  assert.equal(a.closes(), 1);
  const controller = new AbortController(),
    b = fake();
  const stopped = await staging(
    { ...note, signal: controller.signal },
    {
      directory,
      launch: async () => {
        controller.abort();
        return b.browser;
      },
    },
  );
  assert.equal(stopped.status, 'error');
  assert.equal(stopped.code, undefined);
  assert.equal(b.closes(), 1);
  const c = fake(),
    ok = await staging(note, {
      directory,
      launch: async (opts) => {
        assert.equal(opts?.chromiumSandbox, true);
        assert(!opts?.args?.includes('--no-sandbox'));
        return c.browser;
      },
    });
  assert.equal(ok.status, 'passed');
  assert.equal(ok.code, undefined);
  assert.equal(c.closes(), 1);
});
test('corrupt guard state blocks rather than authorizing a launch; dead launcher does not block future attempts', async (t) => {
  const directory = await fixture(t),
    g = guard({ directory });
  // A subprocess acquires the startup transaction and exits without releasing it.
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import {guard} from './dist/chrome-guard.js';guard({directory:process.argv[1]}).acquire()",
    directory,
  ]);
  const release = g.acquire();
  assert.throws(() => g.acquire(), /starting/);
  release();
  await writeFile(join(directory, 'cooldown.json'), 'bad');
  assert.throws(() => g.acquire(), /startup state/);
});

test('cancelling while another process owns startup never opens or poisons Chrome', async (t) => {
  const directory = await fixture(t),
    release = guard({ directory }).acquire();
  try {
    let starts = 0;
    const controller = new AbortController();
    const waiting = staging(
      { ...note, signal: controller.signal },
      {
        directory,
        launch: async () => {
          starts++;
          throw Error('unexpected launch');
        },
      },
    );
    controller.abort();
    const result = await waiting;
    assert.equal(result.status, 'error');
    assert.equal(result.reason, 'Interrupted or timed out');
    assert.equal(starts, 0);
  } finally {
    release();
  }
  const ok = await staging(note, {
    directory,
    launch: async () => fake().browser,
  });
  assert.equal(ok.status, 'passed');
});
