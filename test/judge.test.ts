import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {git,snapshot,discover,baseline,verdict} from '../src/core.js';
import {run} from '../src/runner.js';
const pass={status:'pass' as const,summary:'Verified',findings:[]};
async function fixture(fn:(root:string)=>Promise<void>){const root=await mkdtemp(path.join(tmpdir(),'judge-'));try{git(root,['init']);git(root,['config','user.email','test@example.com']);git(root,['config','user.name','Test']);await writeFile(path.join(root,'.gitignore'),'.judge/\n');await writeFile(path.join(root,'app.ts'),'export const x=1;');await writeFile(path.join(root,'app.llm-test.json'),JSON.stringify({version:1,tests:[{id:'x',checklist:['x is 1']}]}));git(root,['add','.']);git(root,['commit','-m','initial']);await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
test('fingerprint covers unstaged, untracked and ignores state',()=>fixture(async root=>{const a=await snapshot(root);await mkdir(path.join(root,'.judge'));await writeFile(path.join(root,'.judge','state.json'),'{}');assert.equal(await snapshot(root),a);await writeFile(path.join(root,'new.ts'),'new');assert.notEqual(await snapshot(root),a);await rm(path.join(root,'new.ts'));await writeFile(path.join(root,'app.ts'),'changed');assert.notEqual(await snapshot(root),a);}));
test('cache reuse, incremental clean baseline, dirty fallback, full override',()=>fixture(async root=>{const modes:string[]=[];const agent=async(input:any)=>{modes.push(input.mode);return {verdict:pass};};await run(root,{},agent);await run(root,{},agent);assert.deepEqual(modes,['full']);await writeFile(path.join(root,'app.ts'),'changed');await run(root,{},agent);assert.deepEqual(modes,['full','incremental']);await writeFile(path.join(root,'app.ts'),'changed again');await run(root,{},agent);assert.equal(modes.at(-1),'full');await run(root,{full:true},agent);assert.equal(modes.length,4);}));
test('failed result is reused and errors are retried',()=>fixture(async root=>{let calls=0;const fail={status:'fail' as const,summary:'Bad',findings:[{file:'app.ts',line:1,problem:'Mismatch',expected:'2',actual:'1'}]};const agent=async()=>{calls++;return {verdict:fail};};assert.equal((await run(root,{},agent)).exitCode,1);assert.equal((await run(root,{},agent)).exitCode,1);assert.equal(calls,1);const errorAgent=async()=>{calls++;throw Error('offline');};assert.equal((await run(root,{full:true},errorAgent)).exitCode,2);await run(root,{},errorAgent);assert.equal(calls,3);}));
test('concurrent edit invalidates verdict',()=>fixture(async root=>{const report=await run(root,{},async()=>{await writeFile(path.join(root,'app.ts'),'mutation');return {verdict:pass};});assert.equal(report.exitCode,2);}));
test('malformed verdict cannot pass',()=>{assert.throws(()=>verdict({status:'pass',summary:'ok',findings:[{file:'x',line:null,problem:'bad',expected:'x',actual:'y'}]}));assert.throws(()=>verdict({status:'fail',summary:'bad',findings:[]}));});
test('invalid sync and duplicate ids rejected',()=>fixture(async root=>{await writeFile(path.join(root,'app.llm-test.json'),JSON.stringify({version:1,tests:[{id:'x',type:'sync',checklist:['sync']}]}));await assert.rejects(discover(root),/two paths/);await writeFile(path.join(root,'app.llm-test.json'),JSON.stringify({version:1,tests:[{id:'x',checklist:['a']},{id:'x',checklist:['b']}]}));await assert.rejects(discover(root),/Duplicate/);}));
test('missing historical commit triggers full',()=>fixture(async root=>{assert.equal(baseline(root,{commit:'0'.repeat(40),clean:true,fingerprint:'x',verdict:pass,timestamp:''},false).mode,'full');}));
test('existing lock blocks execution',()=>fixture(async root=>{await mkdir(path.join(root,'.judge'));await writeFile(path.join(root,'.judge/run.lock'),'');await assert.rejects(run(root,{},async()=>({verdict:pass})),/already running/);}));
test('add appends, rejects duplicate and preserves existing file',()=>fixture(async root=>{const {add}=await import('../src/add.js');await add(root,{id:'new',checklist:['one','two'],file:'app.llm-test.json'});assert.equal((await discover(root)).length,3);await assert.rejects(add(root,{id:'new',checklist:['overwrite'],file:'app.llm-test.json'}),/Duplicate/);assert.equal((await discover(root)).length,3);await assert.rejects(add(root,{id:'bad',type:'sync',paths:['.'],checklist:['sync'],file:'app.llm-test.json'}),/two/);assert.equal((await discover(root)).length,3);}));
test('CLI add and list target --repo from another directory',()=>fixture(async root=>{const {execFileSync}=await import('node:child_process');const cli=path.resolve(import.meta.dirname,'../dist/cli.js');const exec=(args:string[])=>execFileSync(process.execPath,[cli,...args,'--repo',root],{cwd:tmpdir(),encoding:'utf8'});const added=JSON.parse(exec(['add','--id','remote','--check','First','--check','Second','--json']));assert.equal(added.items,2);const listed=JSON.parse(exec(['list','--json']));assert.equal(listed.filter((x:any)=>x.id==='remote').length,2);}));

test('CLI accepts a repository root reached through a symlink',()=>fixture(async root=>{
 const {execFileSync}=await import('node:child_process');
 const aliasDir=await mkdtemp(path.join(tmpdir(),'judge-link-'));
 try {
  const alias=path.join(aliasDir,'repo');
  await symlink(root,alias,'junction');
  const output=execFileSync(process.execPath,[path.resolve(import.meta.dirname,'../dist/cli.js'),'list','--json','--repo',alias],{cwd:tmpdir(),encoding:'utf8'});
  assert.equal(JSON.parse(output)[0].id,'x');
 } finally {await rm(aliasDir,{recursive:true,force:true});}
}));

test('full source checks overlap within bounds, checkpoint out of order, emit in manifest order and retain all cache entries',()=>fixture(async root=>{
  const {readFile}=await import('node:fs/promises');
  await writeFile(path.join(root,'app.llm-test.json'),JSON.stringify({version:1,tests:[{id:'checks',checklist:['first','second','third','fourth']}]}));
  let active=0,peak=0,release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;}), emitted:number[]=[], timed=AbortSignal.timeout(10000);
  const agent=async({item}:any)=>{
    active++;peak=Math.max(peak,active);
    try {
      if(item.index===0) await new Promise<void>((ok,fail)=>{gate.then(ok,fail);timed.addEventListener('abort',()=>fail(Error('sequential deadlock')),{once:true});});
      if(item.index===2){
        // Item two completed and was checkpointed while item one was still blocked.
        const state=JSON.parse(await readFile(path.join(root,'.judge/state.json'),'utf8'));
        assert.equal(Object.keys(state).length,1);release();
      }
      return {verdict:pass};
    }finally{active--;}
  };
  const report=await run(root,{full:true,concurrency:2,onResult:r=>emitted.push(r.item)},agent);
  assert.equal(peak,2);assert.equal(report.exitCode,0);
  assert.deepEqual(emitted,[1,2,3,4]);assert.deepEqual(report.results.map(x=>x.item),emitted);
  const state=JSON.parse(await readFile(path.join(root,'.judge/state.json'),'utf8'));
  assert.equal(Object.keys(state).length,4);
  const cached=await run(root,{concurrency:2},async()=>{throw Error('unexpected');});
  assert.ok(cached.results.every(r=>r.mode==='cached'));
}));
test('full source concurrency defaults to one and rejects unsupported limits',()=>fixture(async root=>{
  await writeFile(path.join(root,'app.llm-test.json'),JSON.stringify({version:1,tests:[{id:'checks',checklist:['a','b','c']}]}));
  let active=0,peak=0;
  await run(root,{full:true},async()=>{active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,5));active--;return {verdict:pass};});
  assert.equal(peak,1);
  for(const concurrency of [0,9,1.2,NaN])await assert.rejects(run(root,{full:true,concurrency}),/integer/);
}));
