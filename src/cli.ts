#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {appendFile,readFile,realpath,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {stagingCommand} from './staging-cli.js';
import {discover,git} from './core.js';
import {run} from './runner.js';
import {add} from './add.js';
async function main(){
 if(process.argv[2]==='staging'){process.exitCode=await stagingCommand(process.argv.slice(3));return;}
 const {values,positionals}=parseArgs({allowPositionals:true,options:{full:{type:'boolean'},concurrency:{type:'string'},json:{type:'boolean'},auth:{type:'string'},help:{type:'boolean'},repo:{type:'string'},id:{type:'string'},check:{type:'string',multiple:true},type:{type:'string'},path:{type:'string',multiple:true},model:{type:'string'},file:{type:'string'}}});
 if(values.help){console.log('agentic-tests staging --help\nagentic-tests [run|list|init|add] [--repo PATH] [--full] [--concurrency 1..8] [--json] [--auth auto|local|api]\nagentic-tests add --id ID --check TEXT [--check TEXT] [--type checklist|sync] [--path PATH] [--model MODEL] [--file FILE]');return;}
 const command=positionals[0]??'run';if(positionals.length>1||!['init','list','run','add'].includes(command))throw Error('Unknown command. Use agentic-tests --help');
 if(values.auth&&!['auto','local','api'].includes(values.auth))throw Error('auth must be auto, local or api');
 const root=await realpath(path.resolve(values.repo??process.cwd()));if(await realpath(git(root,['rev-parse','--show-toplevel']).trim())!==root)throw Error('Run Agentic Tests from the Git repository root');
 if(command==='add'){
 if(!values.id||!values.check?.length)throw Error('add requires --id and at least one --check');
 const result=await add(root,{id:values.id,checklist:values.check,type:values.type,paths:values.path,model:values.model,file:values.file});console.log(values.json?JSON.stringify(result):`Added ${result.id} (${result.items} items) to ${result.file}`);return;
 }
 if(command==='init'){
 await writeFile(path.join(root,'project.llm-test.json'),JSON.stringify({version:1,defaults:{model:'sonnet'},tests:[{id:'no-secrets',type:'checklist',checklist:['Le code ne contient aucun identifiant secret codé en dur.']}]},null,2)+'\n',{flag:'wx'});
 let ignore='';try{ignore=await readFile(path.join(root,'.gitignore'),'utf8');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if(!ignore.split('\n').includes('.judge/'))await appendFile(path.join(root,'.gitignore'),'\n.judge/\n');console.log('Created project.llm-test.json');return;
 }
 if(command==='list'){const items=await discover(root);console.log(values.json?JSON.stringify(items,null,2):items.map(i=>`${i.source} :: ${i.id}[${i.index+1}] (${i.model}) ${i.instruction}`).join('\n'));return;}
 const report=await run(root,{full:values.full,concurrency:values.concurrency===undefined?undefined:Number(values.concurrency),auth:values.auth as 'auto'|'local'|'api'|undefined,onResult:values.json?undefined:r=>{console.log(`${r.verdict.status.toUpperCase()} ${r.id}[${r.item}] (${r.mode}) — ${r.verdict.summary}`);for(const f of r.verdict.findings)console.log(`  ${f.file}${f.line?':'+f.line:''}: ${f.problem}\n  Expected: ${f.expected}\n  Actual: ${f.actual}`);}});
 if(values.json)console.log(JSON.stringify(report,null,2));process.exitCode=report.exitCode;
}
main().catch(e=>{console.error(`Agentic Tests: ${e.message}`);process.exitCode=2;});
