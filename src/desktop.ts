// No endpoint for running arbitrary commands, typing arbitrary strings or opening files.
import {access,readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exe=promisify(execFile);
export async function checkDesktop(){
  if(process.platform!=='linux'||process.getuid?.()===0||process.env.DISPLAY!==':97'||
     process.env.JUDGE_DISPOSABLE_DESKTOP!=='1')throw Error('Disposable Linux desktop required');
  await access('/usr/bin/xdotool');
  await access('/.dockerenv').catch(async()=>{await access('/run/.containerenv')});
  if((await readFile('/run/judge-xvfb.pid','utf8')).trim()==='')throw Error('Missing isolated Xvfb');
  const pid=(await readFile('/run/judge-xvfb.pid','utf8')).trim();
  if(!/^\d+$/.test(pid)||(await readFile('/proc/'+pid+'/comm','utf8')).trim()!=='Xvfb')throw Error('Expected Xvfb');
}
export async function desktopAction(s:{op:'desktop-click';x:number;y:number}|{op:'desktop-key';key:string}){
  await checkDesktop();
  const args=s.op==='desktop-click'?['mousemove','--sync',String(s.x),String(s.y),'click','1']:['key','--clearmodifiers',s.key];
  await exe('/usr/bin/xdotool',args,{env:{PATH:'/usr/bin:/bin',DISPLAY:':97',XAUTHORITY:process.env.XAUTHORITY},timeout:3000});
}
