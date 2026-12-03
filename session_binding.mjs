/**
 * Optional semi-automatic binding: 1 Hermes session -> 1 selected ChatGPT Project
 * plus one session-specific route. Never infer a Project without explicit selection.
 * session_id is Hermes tool-dispatcher context, not model-supplied JSON.
 */
import fs from 'node:fs/promises';
import {dataDir} from './state_path.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {chromium} from 'playwright-core';
import {resolveProject,routeKey,routePath,readJson,runRouted} from './project_router.mjs';
const ROOT=path.join(dataDir,'session-bindings');
const fail=message=>{throw new Error(message)};
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const valid=s=>typeof s==='string'&&s.length>0&&s.length<=512&&!/[\x00-\x1f]/.test(s);
const bindingPath=s=>path.join(ROOT,hash(s)+'.json');
const sessionRoute=s=>'hermes-'+hash(s).slice(0,32);
const now=()=>new Date().toISOString();
const bound=b=>b?.bound===true;
export async function loadSessionBinding(sessionId){
 if(!valid(sessionId))return null;
 const file=bindingPath(sessionId);
 const data=await readJson(file,null);
 if(!data||!bound(data))return null;
 if(data.session_hash!==hash(sessionId)||!/^g-p-[a-f0-9]{32}$/.test(data.project_id)||
    data.route!==sessionRoute(sessionId))fail('Corrupt or mismatched Hermes session binding');
 return data;
}
async function saveBinding(sessionId,value){
 await fs.mkdir(ROOT,{recursive:true,mode:0o700});
 const file=bindingPath(sessionId);
 const temp=file+'.tmp-'+crypto.randomUUID();
 await fs.writeFile(temp,JSON.stringify({...value,session_hash:hash(sessionId),updated_at:now()}),{mode:0o600});
 await fs.rename(temp,file);
}
async function mutex(sessionId) {
 const dir=path.join(ROOT,'locks',hash(sessionId));
 await fs.mkdir(path.dirname(dir),{recursive:true,mode:0o700});
 let stat=await fs.stat(dir).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
 if(stat&&Date.now()-stat.mtimeMs>5*60*1000){
  const owner=await readJson(path.join(dir,'owner'),null);
  if(owner&&Number.isSafeInteger(owner.pid)){
   try{process.kill(owner.pid,0)}catch(e){if(e.code==='ESRCH')await fs.rm(dir,{recursive:true,force:true})}
  }
 }
 const info={pid:process.pid,nonce:crypto.randomUUID()};
 try{
  await fs.mkdir(dir,{mode:0o700});
  await fs.writeFile(path.join(dir,'owner'),JSON.stringify(info),{mode:0o600});
 }catch(e){if(e.code==='EEXIST')fail('Another operation is changing or using this Hermes session binding');throw e}
 return async()=>{const actual=await readJson(path.join(dir,'owner'),null);
  if(actual?.nonce===info.nonce)await fs.rm(dir,{recursive:true,force:true})};
}
function noUnresolved(state){
 return !state||!['preparing','sending','pending','uncertain'].includes(state.status)
}
async function bindProject(sessionId,args,cdp,{silent=false}={}) {
 if(!args.project&&!args.project_id)fail('bind_project requires project or project_id');
 if(args.route||args.request_id||args.conversation_id||args.text||args.use_attached||args.images?.length)
   fail('bind_project only accepts project/project_id; it does not send messages');
 const prev=await loadSessionBinding(sessionId);
 const browser=await chromium.connectOverCDP(cdp,{timeout:14000});
 try{
  const project=await resolveProject(browser,args);
  const nextRoute=sessionRoute(sessionId);
  if(prev&&prev.project_id!==project.id){
   const state=await readJson(routePath(routeKey(prev.project_id,prev.route)),null);
   if(!noUnresolved(state))fail('Current bound Project still has an in-flight request; read it before switching Projects');
  }
  await saveBinding(sessionId,{bound:true,project_id:project.id,project_name:project.name,route:nextRoute});
  const state=await readJson(routePath(routeKey(project.id,nextRoute)),null);
  if(!silent)process.stdout.write(JSON.stringify({success:true,status:'bound',
    binding:'hermes_session',project:project.name,project_id:project.id,
    conversation_id:state?.conversation_id||null,
    conversation_url:state?.conversation_id?'https://chatgpt.com/g/'+project.id+'/c/'+state.conversation_id:null,
    request_status:state?.status||'idle',
    note:'Project bound for this Hermes session; subsequent chatgpt_chat calls inherit it.'})+'\n');
 }finally{await browser.close().catch(()=>{})}
}
export async function runSessionBound({action,args,cdp,sessionId}) {
 if(!valid(sessionId))fail('Hermes session context unavailable; cannot persist a session binding');
 if(action==='list_projects')return await runRouted({action,args,cdp});
 const isRead=['read','status'].includes(action);
 const release=isRead?null:await mutex(sessionId);
 try{
  const binding=await loadSessionBinding(sessionId);
  if(action==='bind_project')return await bindProject(sessionId,args,cdp);
  if(action==='unbind_project'){
   if(!binding){
     process.stdout.write(JSON.stringify({success:true,status:'unbound',binding:'hermes_session',note:'No Project binding existed'})+'\n');return;
   }
   const current=await readJson(routePath(routeKey(binding.project_id,binding.route)),null);
   if(!noUnresolved(current))fail('Current Project reply is in-flight; cannot unbind until it completes');
   await saveBinding(sessionId,{bound:false,previous_project_id:binding.project_id});
   process.stdout.write(JSON.stringify({success:true,status:'unbound',binding:'hermes_session',note:'Binding cleared; previous ChatGPT chats remain unchanged'})+'\n');
   return;
  }
  if(!binding){
   if(!args.project&&!args.project_id)fail('No ChatGPT Project bound to this Hermes conversation. Select once with bind_project or supply a Project in the first ask/send.');
   if(action==='read'||action==='status'||action==='switch_chat')fail('Bind a Project first before using this action');
   if(args.route)fail('Cannot establish automatic session binding with explicit route. Use bind_project or remove route.');
   await bindProject(sessionId,{project:args.project,project_id:args.project_id},cdp,{silent:true});
  }
  const selected=await loadSessionBinding(sessionId);
  if(!selected)fail('Session binding did not persist');
  if(args.project && String(args.project).normalize('NFKC').trim().toLowerCase()!==selected.project_name.normalize('NFKC').trim().toLowerCase())
    fail('This Hermes session is bound to a different Project. Use bind_project explicitly to change.');
  if(args.project_id && args.project_id!==selected.project_id)
    fail('This Hermes session is bound to a different Project. Use bind_project explicitly to change.');
  if(args.route && args.route!==selected.route)
    fail('Session-bound conversations do not accept route overrides. Use new_chat to start a fresh conversation.');
  // Request receipts remain usable after an explicit Project switch, but only
  // if they belong to THIS Hermes session's private route.
  if(['read','status'].includes(action)&&args.request_id){
    if(!/^[0-9a-f-]{36}$/i.test(args.request_id))fail('Invalid request_id');
    const receipt=await readJson(path.join(dataDir,'routes-v07','receipts',args.request_id+'.json'),null);
    if(!receipt||receipt.lane!==selected.route)
      fail('Request ID does not belong to this Hermes session binding');
    return await runRouted({action,args:{request_id:args.request_id},cdp});
  }
  // The route is owned by this Hermes session. Model-visible args cannot override it.
  return await runRouted({action,args:{...args,project_id:selected.project_id,route:selected.route,
       project:undefined},cdp});
 }finally{if(release)await release()}
}
