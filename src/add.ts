import {lstat,open,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {definition} from './core.js';
export async function add(root:string,input:{id:string;checklist:string[];type?:string;paths?:string[];model?:string;file?:string}){
 const file=input.file??'project.llm-test.json';
 if(path.isAbsolute(file)||file.split(/[\\/]/).includes('..')||file.includes('\\')||!file.endsWith('.llm-test.json'))throw Error('file must be a repository-relative *.llm-test.json path');
 const target=path.join(root,file);const base=await realpath(root);const parent=await realpath(path.dirname(target));if(parent!==base&&!parent.startsWith(base+path.sep))throw Error('File escapes repository');
 const lock=await open(target+'.lock','wx');
 try{
 let doc:any={version:1,tests:[]};try{if((await lstat(target)).isSymbolicLink())throw Error('Test file must not be a symlink');doc=definition.parse(JSON.parse(await readFile(target,'utf8')));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 if(doc.tests.some((t:any)=>t.id===input.id))throw Error(`Duplicate id: ${input.id}`);
 const test={id:input.id,type:input.type??'checklist',checklist:input.checklist,...(input.paths?{paths:input.paths}:{}),...(input.model?{model:input.model}:{})};
 const parsed=definition.parse({...doc,tests:[...doc.tests,test]});
 if(test.type==='sync'&&(input.paths?.length??0)<2)throw Error('Sync needs at least two --path options');
 for(const p of input.paths??[]){if(path.isAbsolute(p)||p.split(/[\\/]/).includes('..')||p.includes('\\')||p.startsWith('-'))throw Error(`Invalid scope: ${p}`);const actual=await realpath(path.join(root,p));if(actual!==base&&!actual.startsWith(base+path.sep))throw Error(`Scope escapes repository: ${p}`);if((await lstat(path.join(root,p))).isSymbolicLink())throw Error(`Symlink scope not supported: ${p}`);}
 await writeFile(target+'.tmp',JSON.stringify(parsed,null,2)+'\n',{flag:'wx'});await rename(target+'.tmp',target);return {file,id:input.id,items:input.checklist.length};
 }finally{await lock.close();await rm(target+'.lock',{force:true});}
}
