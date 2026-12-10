import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  normalizeOrigin,
  parseSession, parseViewport, stepTimeout,
  planFrom,
  stagingPlan,
  staging,
} from '../src/staging.ts';

const sha = 'a'.repeat(40),
  origin = 'https://staging.example.test';
const plan = {
  version: 1,
  id: 'journey',
  steps: [{ op: 'expect', selector: 'h1', value: 'Welcome' }],
} as const;
test('exact origin and strict plan', () => {
  assert.equal(normalizeOrigin(origin + '/'), origin);
  for (const s of [
    'http://example.test',
    'https://user:pass@staging.example.test',
    'https://staging.example.test/subpage',
    'https://staging.example.test/?url=x',
  ])
    assert.throws(() => normalizeOrigin(s));
  assert.equal(
    normalizeOrigin('http://127.0.0.1:8000'),
    'http://127.0.0.1:8000',
  );
  assert.throws(() =>
    stagingPlan.parse({ ...plan, origin: 'https://prod.invalid' }),
  );
  assert.throws(() => stagingPlan.parse({ ...plan, steps: [] }));
  assert.throws(() =>
    stagingPlan.parse({ ...plan, steps: [{ op: 'click', selector: 'body' }] }),
  );
  assert.throws(() =>
    stagingPlan.parse({
      ...plan,
      steps: [{ op: 'script', code: 'x' }, ...plan.steps],
    }),
  );
  assert.throws(() =>
    parseSession('{"name":"test","value":"x","domain":".example.com"}'),
  );
  assert.throws(() => parseSession('{"name":"test","value":""}'));
  assert.deepEqual(parseSession('{"name":"test","value":"ephemeral"}'), {
    name: 'test',
    value: 'ephemeral',
  });
});
test('symlinked suite cannot escape repo', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'j-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'repo'));
  await writeFile(path.join(dir, 'outside'), JSON.stringify(plan));
  await symlink(path.join(dir, 'outside'), path.join(dir, 'repo', 'inside'));
  await assert.rejects(planFrom(path.join(dir, 'repo'), 'inside'), /outside/);
});
test('wrong revision exits error before opening browser or injecting cookie', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string, o: RequestInit) => {
    calls.push(String(u));
    assert.equal(o.redirect, 'error');
    assert.equal(o.headers, undefined);
    return new Response('b'.repeat(40));
  });
  const result = await staging({
    root: tmpdir(),
    sha,
    origin,
    plan: stagingPlan.parse(plan),
    cookie: { name: 'example', value: 'secret' },
  });
  assert.equal(result.status, 'error');
  assert.match(result.reason!, /revision/);
  assert.deepEqual(result.steps, []);
  assert.deepEqual(calls, [origin + '/lsf-version.txt']);
  assert(!JSON.stringify(result).includes('secret'));
});
test('CLI reports invalid input as JSON with exit 2 without exposing credential contents', () => {
  try {
    execFileSync(
      process.execPath,
      [
        'dist/cli.js',
        'staging',
        '--json',
        '--origin',
        origin,
        '--sha',
        sha,
        '--file',
        'missing',
        '--session-stdin',
      ],
      { input: 'secret-cookie', stdio: 'pipe' },
    );
    assert.fail('expected nonzero');
  } catch (e: any) {
    assert.equal(e.status, 2);
    const r = JSON.parse(String(e.stdout));
    assert.equal(r.status, 'error');
    assert(!String(e.stdout).includes('secret-cookie'));
  }
});

test('local Chrome only: browser plans cannot drive the OS desktop', () => {
  for (const step of [{op:'desktop-click',x:10,y:15},{op:'desktop-key',key:'Return'}])
    assert.equal(stagingPlan.safeParse({...plan,steps:[step,...plan.steps]}).success,false);
  assert.equal(normalizeOrigin('http://localhost:3000'),'http://localhost:3000');
});
test('marker-free development refuses remote origins, claimed SHAs and credential injection before any request',async t=>{
  let requests=0;
  t.mock.method(globalThis,'fetch',async()=>{requests++;return new Response('');});
  const base={root:tmpdir(),origin:'http://localhost:3000',plan:stagingPlan.parse(plan),local:true};
  for(const extra of [{origin},{sha},{cookie:{name:'mock',value:'mock'}}])
    await assert.rejects(staging({...base,...extra}),/loopback/);
  assert.equal(requests,0);
});

test('responsive viewport is an exact bounded request and cannot be changed by the plan', () => {
  assert.deepEqual(parseViewport('320x844'), {width:320,height:844});
  for (const bad of ['239x844','320x3001','320x844.2','320x844x2','-320x844',' 320x844','']) assert.throws(()=>parseViewport(bad));
  assert.equal(stagingPlan.safeParse({...plan,viewport:{width:320,height:844}}).success,false);
});

test('bounded action timeout supports slow navigation without removing journey deadline', () => {
  assert.equal(stepTimeout.parse(45000),45000);
  for(const ms of [0,999,60001,NaN]) assert.equal(stepTimeout.safeParse(ms).success,false);
});
