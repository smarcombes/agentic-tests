import {mkdir,open,readFile,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {baseline,clean,discover,git,hash,snapshot,verdict,type Item,type RecordEntry} from './core.js';
import {review} from './agent.js';

type Result = Awaited<ReturnType<typeof review>>;
type Row = Result & {source:string; id:string; item:number; instruction:string; model:string; mode:string; commit:string};
export async function run(root:string,options:{full?:boolean;concurrency?:number;auth?:Item['auth'];onResult?:(row:Row)=>void}={},agent:typeof review=review){
  const limit=options.concurrency??1;
  if (!Number.isInteger(limit)||limit<1||limit>8) throw Error('concurrency must be an integer from 1 to 8');
  const items=await discover(root);
  const dir=path.join(root,'.judge');
  await mkdir(dir,{recursive:true});
  const lock=await open(path.join(dir,'run.lock'),'wx').catch(()=>{throw Error('Agentic Tests is already running, or .judge/run.lock is stale');});
  try {
    let state:Record<string,RecordEntry>={};
    try {
      state=JSON.parse(await readFile(path.join(dir,'state.json'),'utf8'));
      if(!state||typeof state!=='object'||Array.isArray(state))throw Error('Invalid state');
      for(const r of Object.values(state)){
        if(typeof r.commit!=='string'||typeof r.fingerprint!=='string'||typeof r.clean!=='boolean')throw Error('Invalid state record');
        verdict(r.verdict);
      }
    } catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw Error('Invalid .judge/state.json; remove it to rebuild cache');}
    const rows: Row[]=[];
    const commit=git(root,['rev-parse','HEAD']).trim(), before=await snapshot(root), wasClean=clean(root);
    let next=0,emit=0,stop=false,writer=Promise.resolve();
    async function worker(){
      while(!stop && next<items.length){
        const index=next++, original=items[index], item={...original,auth:options.auth??original.auth};
        const key=hash(original.key+item.auth), previous=state[key];
        let mode='cached', result:Result;
        if(!options.full&&previous?.fingerprint===before&&previous.verdict.status!=='error'){
          result={verdict:previous.verdict};
        }else{
          const context=baseline(root,previous,!!options.full);mode=context.mode;
          try {
            result=await agent({root,item,...context,previous});
            result.verdict=verdict(result.verdict);
            if(await snapshot(root)!==before||git(root,['rev-parse','HEAD']).trim()!==commit)throw Error('Repository changed during review; rerun Agentic Tests');
          }catch(e){result={verdict:{status:'error',summary:e instanceof Error?e.message:String(e),findings:[]}};}
          const entry={commit,fingerprint:before,clean:wasClean,verdict:result.verdict,timestamp:new Date().toISOString()};
          // A single writer atomically checkpoints every finished assertion, including out-of-order completions.
          writer=writer.then(async()=>{state[key]=entry; await atomic(path.join(dir,'state.json'),state);});
          await writer;
        }
        rows[index]={source:item.source,id:item.id,item:item.index+1,instruction:item.instruction,model:item.model,mode,commit,...result};
        while(rows[emit]) { const row=rows[emit++];options.onResult?.(row); }
      }
    }
    const workers=Array.from({length:Math.min(options.full?limit:1,items.length)},()=>worker().catch(e=>{stop=true;throw e;}));
    const completed=await Promise.allSettled(workers);
    for(const result of completed)if(result.status==='rejected')throw result.reason;
    const exitCode=rows.some(r=>r.verdict.status==='error')?2:rows.some(r=>r.verdict.status==='fail')?1:0;
    const report={version:1,timestamp:new Date().toISOString(),exitCode,results:rows};
    await atomic(path.join(dir,'report.json'),report);
    return report;
  }finally{await lock.close();await rm(path.join(dir,'run.lock'),{force:true});}
}
async function atomic(file:string,value:unknown){const tmp=file+'.tmp';await writeFile(tmp,JSON.stringify(value,null,2)+'\n');await rename(tmp,file);}
