import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
export const settings = z.object({model:z.string().min(1).optional(),auth:z.enum(['auto','local','api']).optional(),maxTurns:z.number().int().positive().optional(),timeoutMs:z.number().int().positive().optional(),maxBudgetUsd:z.number().positive().optional()}).strict();
export const definition = z.object({version:z.literal(1),defaults:settings.optional(),tests:z.array(z.object({id:z.string().min(1),type:z.enum(['checklist','sync']).default('checklist'),paths:z.array(z.string().min(1)).nonempty().optional(),checklist:z.array(z.string().min(1)).nonempty(),...settings.shape}).strict()).nonempty()}).strict();
export const verdictSchema=z.object({status:z.enum(['pass','fail','error']),summary:z.string().min(1),findings:z.array(z.object({file:z.string(),line:z.number().int().positive().nullable(),problem:z.string().min(1),expected:z.string().min(1),actual:z.string().min(1)}).strict())}).strict();
export type Verdict=z.infer<typeof verdictSchema>;
export function verdict(value:unknown):Verdict { const v=verdictSchema.parse(value); if(v.status==='fail'&&!v.findings.length || v.status==='pass'&&v.findings.length) throw Error('Inconsistent verdict/findings'); return v; }
export function git(root:string,args:string[]) { return execFileSync('git',['--no-optional-locks',...args],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:32*1024*1024}); }
export const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
export function files(root:string):string[] { return [...new Set(git(root,['ls-files','-z','--cached','--others','--exclude-standard']).split('\0').filter(x=>x&&!x.startsWith('.judge/')))].sort(); }
export async function snapshot(root:string) { const h=createHash('sha256'); for(const file of files(root)){h.update(JSON.stringify(file)); try {const s=await lstat(path.join(root,file)); h.update(String(s.mode)); if(s.isSymbolicLink()) h.update(await readlink(path.join(root,file))); else if(s.isFile()) h.update(await readFile(path.join(root,file))); else throw Error(`Unsupported Git entry: ${file} (submodules are not supported)`); }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')h.update('deleted');else throw e;}} return h.digest('hex'); }
export type Item={source:string;id:string;index:number;instruction:string;type:'checklist'|'sync';paths:string[];model:string;auth:'auto'|'local'|'api';maxTurns:number;timeoutMs:number;maxBudgetUsd?:number;key:string};
export async function discover(root:string):Promise<Item[]> {
 let config={};try{config=settings.parse(JSON.parse(await readFile(path.join(root,'judge.config.json'),'utf8')));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const items:Item[]=[];
 for(const source of files(root).filter(f=>f.endsWith('.llm-test.json'))){const doc=definition.parse(JSON.parse(await readFile(path.join(root,source),'utf8')));const ids=new Set<string>();
 for(const test of doc.tests){if(ids.has(test.id))throw Error(`Duplicate id ${test.id} in ${source}`);ids.add(test.id); const paths=test.paths??['.'];for(const p of paths){if(path.isAbsolute(p)||p.split(/[\\/]/).includes('..')||p.includes('\\')||p.startsWith('-'))throw Error(`Unsafe path: ${p}`);try{const stat=await lstat(path.join(root,p));if(stat.isSymbolicLink())throw Error(`Symlink scope not supported: ${p}`);}catch(e){throw Error(`Invalid scope ${p}: ${String(e)}`);}}if(test.type==='sync'&&paths.length<2)throw Error('Sync needs at least two paths');
 const effective={model:'sonnet',auth:'auto' as const,maxTurns:30,timeoutMs:180000,...config,...doc.defaults,...test,paths};
 test.checklist.forEach((instruction,index)=>{const item={...effective,source,index,instruction};items.push({...item,key:hash(JSON.stringify({protocol:1,...item}))});});}}
 if(!items.length)throw Error('No *.llm-test.json tests found');return items;
}
export type RecordEntry={commit:string;fingerprint:string;clean:boolean;verdict:Verdict;timestamp:string};
export function baseline(root:string,previous:RecordEntry|undefined,full:boolean):{mode:string;diff?:string} {
 if(full||!previous?.clean||previous.verdict.status==='error')return {mode:'full'};
 try{git(root,['merge-base','--is-ancestor',previous.commit,'HEAD']);const diff=git(root,['diff','--no-ext-diff','--no-textconv',previous.commit,'--','.',':(exclude).judge']);if(diff.length>100000)return {mode:'full'};return {mode:'incremental',diff};}catch{return {mode:'full'};}
}
export function clean(root:string){return git(root,['status','--porcelain','--untracked-files=all','--','.',':(exclude).judge']).trim()==='';}
