/**
 * v0.7 project router. UI-only CDP; never calls private ChatGPT endpoints.
 * Per-project + per-lane state and lock, independent of v0.6 legacy active.json.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {dataDir} from './state_path.mjs';
import {fileLock,tryFileLock} from './file_lock.mjs';
import {atomicJson as atomic} from './atomic_json.mjs';
import crypto from 'node:crypto';
import {chromium} from 'playwright-core';
import {err,chatSnapshot,responseStatus,recoverUncertain,matchesObservedUser,matchesAttachmentChips,attachImages,typeAndSend,imagePayloads,visibleAttachments,visible,composerText,getComposer} from './engine.mjs';

const ROOT=dataDir;
const ROUTES=path.join(ROOT,'routes-v07');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const now=()=>new Date().toISOString();
const fail=s=>{throw new Error(s)};
const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
const projectId=s=>typeof s==='string'&&/^g-p-[a-f0-9]{32}$/i.test(s);
const tidy=s=>String(s||'').normalize('NFKC').replace(/\s+/g,' ').trim();
const fold=s=>tidy(s).toLocaleLowerCase('en');
const digest=s=>crypto.createHash('sha256').update(String(s)).digest('hex');
const shortHash=s=>digest(s).slice(0,30);
const projectHome=id=>'https://chatgpt.com/g/'+id;
const chatUrl=(pid,cid)=>projectHome(pid)+'/c/'+cid;
const chatIdFromPath=(raw,pid)=>{
 try{const u=new URL(raw);const m=u.pathname.match(/^\/g\/(g-p-[a-f0-9]{32})(?:-[a-z0-9-]+)?\/c\/([0-9a-f-]{36})\/?$/i);
 if(u.origin!=='https://chatgpt.com'||u.search||u.hash||!m||m[1]!==pid||!uuid(m[2]))return null;
 return m[2];}catch{return null;}
};
const unique=(arr)=>[...new Set(arr)];
async function readJson(file,fallback=null){
 try{return JSON.parse(await fs.readFile(file,'utf8'))}catch(e){if(e.code==='ENOENT')return fallback;throw e}
}
const routeKey=(pid,lane)=>pid+'--'+shortHash(fold(lane));
const routePath=(key)=>path.join(ROUTES,key+'.json');
const receiptPath=(id)=>path.join(ROUTES,'receipts',id+'.json');
const requestPath=(id)=>path.join(ROUTES,'requests',id+'.json');
async function saveRoute(state){
 state.checkedAt=now();
 const previous=await readJson(routePath(state.route_key),null);
 // Preserve the previous request before advancing the lane to another send.
 // This also backfills the last v0.7.1 request at the first v0.7.2 send.
 if(uuid(previous?.request_id)&&previous.request_id!==state.request_id)
   await atomic(requestPath(previous.request_id),previous);
 await atomic(routePath(state.route_key),state);
 if(uuid(state.request_id)){
   await atomic(requestPath(state.request_id),state);
   await atomic(receiptPath(state.request_id),{
    request_id:state.request_id,route_key:state.route_key,project_id:state.project_id,lane:state.lane,
    conversation_id:state.conversation_id||null,status:state.status,checked_at:state.checkedAt});
 }
}
const lockPath=key=>path.join(ROUTES,'locks',key);
async function lock(key) {
 return fileLock(lockPath(key),'This project lane already has a bridge operation running; use status/read later');
}
async function tryRouteLock(key){return tryFileLock(lockPath(key));}
async function candidateIds(browser) {
 const result=[];
 for(const ctx of browser.contexts()){
  for(const p of ctx.pages()){
   if(p.isClosed()||!p.url().startsWith('https://chatgpt.com/'))continue;
   try{
    const ids=await p.evaluate(()=>[
      ...[...document.querySelectorAll('[data-app-action-sidebar-project-id]')].map(
        a=>a.getAttribute('data-app-action-sidebar-project-id')),
      ...[...document.querySelectorAll('a[href]')].map(a=>
        (a.getAttribute('href')||'').match(/\/g\/(g-p-[a-f0-9]{32})(?:-[a-z0-9-]+)?(?:\/|$)/i)?.[1]||null)
    ].filter(Boolean));
    result.push(...ids);
    const current=new URL(p.url()).pathname.match(/^\/g\/(g-p-[a-f0-9]{32})(?:-[a-z0-9-]+)?(?:\/|$)/i);
    if(current)result.push(current[1]);
   }catch{}
  }
 }
 // Existing tabs can hold a stale sidebar snapshot after the user creates
 // Projects elsewhere. Read a newly loaded authenticated tab, UI-only.
 const context=browser.contexts()[0];
 if(context){
  const page=await context.newPage();
  try{
   await page.goto('https://chatgpt.com/',{waitUntil:'domcontentloaded',timeout:25000});
   await page.locator('button[aria-label="Add new project"]').first()
     .waitFor({state:'attached',timeout:20000});
   const current=await page.locator('[data-app-action-sidebar-project-id]').evaluateAll(nodes=>
     nodes.map(n=>n.getAttribute('data-app-action-sidebar-project-id')).filter(Boolean));
   result.push(...current);
  }finally{await page.close().catch(()=>{})}
 }
 return unique(result).filter(projectId).slice(0,40);
}
async function inspectProject(browser,id) {
 if(!projectId(id))fail('Invalid project_id');
 const ctx=browser.contexts()[0];if(!ctx)fail('No authenticated browser context');
 const page=await ctx.newPage();
 try {
  await page.goto(projectHome(id),{waitUntil:'domcontentloaded',timeout:25000});
  // Valid Projects redirect to /g/<id>-<slug>/project. Invalid IDs may
  // render a generic "GPT not found" while displaying a stale sidebar name.
  const verified=new RegExp('^/g/'+id+'(?:-[a-z0-9-]+)?/project/?$','i');
  await page.waitForURL(url=>url.origin==='https://chatgpt.com' && verified.test(url.pathname),{timeout:16000})
    .catch(()=>fail('Project page inaccessible or project_id does not exist'));
  // Multiple Projects expose multiple sidebar action buttons. They are NOT
  // the opened Project toolbar: identify the exact sidebar row by stable ID.
  const row=page.locator('[data-app-action-sidebar-project-id="'+id+'"]');
  await row.first().waitFor({state:'attached',timeout:12000});
  if(await row.count()!==1)fail('Project ID has ambiguous sidebar entries');
  const name=tidy(await row.getAttribute('data-app-action-sidebar-project-label'));
  if(!name)fail('Project title unavailable in its verified sidebar entry');
  // If the project-specific header has loaded, cross-check it as well.
  const icons=await page.locator('button[aria-label^="Change icon and color for "]')
    .evaluateAll(nodes=>nodes.map(x=>(x.getAttribute('aria-label')||'')
      .slice('Change icon and color for '.length)));
  if(icons.length && (icons.length!==1||icons[0]!==name))
    fail('Project header and sidebar identity disagree');
  return {id,name};
 }finally{await page.close().catch(()=>{})}
}
async function discover(browser) {
 const saved=await readJson(path.join(ROUTES,'projects.json'),{projects:[]});
 const ids=unique([...(saved.projects||[]).map(p=>p.id),...await candidateIds(browser)]).filter(projectId).slice(0,24);
 const confirmed=[...(saved.projects||[])].filter(p=>projectId(p.id)&&typeof p.name==='string'&&tidy(p.name));
 for(const id of ids) {
   try {
     const actual=await inspectProject(browser,id);
     const index=confirmed.findIndex(p=>p.id===id);
     if(index>=0)confirmed[index]=actual; else confirmed.push(actual);
   }catch{} // Retain previously UI-verified cache when a transient page load fails.
 }
 await atomic(path.join(ROUTES,'projects.json'),{projects:confirmed,updated_at:now()});
 return confirmed;
}
async function freshProjectRows(browser){
 const context=browser.contexts()[0];
 if(!context)fail('No authenticated browser context');
 const page=await context.newPage();
 try{
  await page.goto('https://chatgpt.com/',{waitUntil:'domcontentloaded',timeout:25000});
  if(new URL(page.url()).origin!=='https://chatgpt.com')fail('Project discovery redirected outside ChatGPT');
  await page.locator('button[aria-label="Add new project"]').first().waitFor({state:'attached',timeout:20000});
  const rows=await page.locator('[data-app-action-sidebar-project-id]').evaluateAll(nodes=>nodes.map(node=>({
    id:node.getAttribute('data-app-action-sidebar-project-id'),
    name:node.getAttribute('data-app-action-sidebar-project-label')
  })));
  return rows.filter(row=>projectId(row.id)&&typeof row.name==='string'&&tidy(row.name));
 }finally{await page.close().catch(()=>{})}
}
function selectProjectByName(rows,name){
 const matches=rows.filter(p=>fold(p.name)===fold(name));
 const ids=unique(matches.map(p=>p.id));
 if(ids.length!==1)fail(ids.length?'Ambiguous project name; use project_id':
   'Project name not found in current authenticated UI. Open the Project or specify its project_id; never guess.');
 return matches.find(p=>p.id===ids[0]);
}
export {selectProjectByName};
async function resolveProject(browser,args){
 if(args.project_id && !projectId(args.project_id))fail('project_id must be a verified g-p-* ID');
 if(args.project && (typeof args.project!=='string'||!tidy(args.project)||args.project.length>120))
   fail('project must be a nonempty name up to 120 characters');
 if(!args.project&&!args.project_id)fail('Project mode requires project or project_id');
 if(args.project_id){
  const cache=await readJson(path.join(ROUTES,'projects.json'),{projects:[]});
  const p=(!args.project&&(cache.projects||[]).find(x=>x.id===args.project_id))||await inspectProject(browser,args.project_id);
  if(args.project&&fold(p.name)!==fold(args.project))fail('Project name does not match project_id');
  return p;
 }
 const selected=selectProjectByName(await freshProjectRows(browser),args.project);
 const verified=await inspectProject(browser,selected.id);
 if(fold(verified.name)!==fold(args.project))fail('Project name changed during discovery; retry explicitly');
 return verified;
}
async function getProjectChat(browser,project,conversationId,create=false,routeKeyValue='') {
 const ctx=browser.contexts()[0];if(!ctx)fail('No browser context');
 if(conversationId) {
   const url=chatUrl(project.id,conversationId);
   const matches=ctx.pages().filter(p=>!p.isClosed() && chatIdFromPath(p.url(),project.id)===conversationId);
   if(matches.length>1)fail('Duplicate tabs for routed conversation');
   if(matches.length)return matches[0];
   const page=await ctx.newPage();
   try{
    await page.goto(url,{waitUntil:'domcontentloaded',timeout:25000});
    if(chatIdFromPath(page.url(),project.id)!==conversationId)
      fail('Routed conversation does not belong to expected Project');
    return page;
   }catch(e){await page.close().catch(()=>{});throw e}
 }
 // Only this route's pending-first-message tab may be reused.
 const marker='chatgpt-bridge-v07:'+routeKeyValue;
 const existing=[];
 for(const p of ctx.pages()){
   if(p.isClosed()||!p.url().startsWith('https://chatgpt.com/'))continue;
   if(await p.evaluate(()=>window.name).catch(()=>null)!==marker)continue;
   const url=new URL(p.url());
   const landing=url.origin==='https://chatgpt.com' &&
     new RegExp('^/g/'+project.id+'(?:-[a-z0-9-]+)?/project/?$','i').test(url.pathname);
   // Recovery only: after a first send the same marked tab can now have
   // a scoped conversation URL. Never reuse a completed chat for new sends.
   if(landing||(!create&&chatIdFromPath(p.url(),project.id)))existing.push(p);
 }
 if(existing.length>1)fail('Duplicate pending tabs for project route');
 if(existing.length===1)return existing[0];
 if(!create)return null;
 const page=await ctx.newPage();
 try{
   await page.goto(projectHome(project.id),{waitUntil:'domcontentloaded',timeout:25000});
   const verified=new RegExp('^/g/'+project.id+'(?:-[a-z0-9-]+)?/project/?$','i');
   await page.waitForURL(url=>url.origin==='https://chatgpt.com' && verified.test(url.pathname),{timeout:16000})
     .catch(()=>fail('Project page inaccessible; no chat created'));
   // The Project landing page already has its own project-bound composer.
   // It is a textbox ("New chat in NAME"), not a clickable New chat button.
   const label='New chat in '+project.name;
   const editor=page.getByRole('textbox',{name:label,exact:true}).first();
   await editor.waitFor({state:'attached',timeout:15000});
   if(await page.getByRole('textbox',{name:label,exact:true}).count()!==1)
     fail('Project editor is missing or ambiguous');
   await page.evaluate(value=>{window.name=value},marker);
   return page;
 }catch(e){await page.close().catch(()=>{});throw e}
}
const canSend=s=>!s||!['preparing','sending','pending','uncertain'].includes(s.status);
const hasPrepared=async p=>visibleAttachments(p);
async function dispatch(page,args,rec,project) {
 if(!canSend(rec))fail('Previous request in this Project lane is still pending/uncertain; do not resend');
 if(typeof args.text!=='string'||args.text.length>50000)fail('Invalid text');
 if(!Array.isArray(args.images)||args.images.length>20)fail('Invalid images');
 const imageData=await imagePayloads(args.images);
 if(args.use_attached&&imageData.length)fail('Cannot combine use_attached with images');
 const attachments=await hasPrepared(page);
 if(args.use_attached) {
   if(!attachments.length)fail('use_attached=true but no composer attachments are ready');
   if(attachments.length>20)fail('Too many pre-attached files');
 }else if(attachments.length)fail('Composer has attachments; use_attached=true is required');
 if(!args.text.trim()&&!imageData.length&&!attachments.length)fail('Provide text or image attachments');
 const snap=await chatSnapshot(page);
 if(snap.generating)fail('A ChatGPT response is already generating in this conversation');
 const draft=await composerText(await getComposer(page));
 // Only recover a previously failed attempt with the SAME exact message.
 // An uncertain/sending request is NEVER retried, nor is an unrelated draft.
 const recoverOwnDraft=rec.status==='failed' && rec.dispatchAttempted===false &&
   rec.expectedTextDigest && rec.expectedTextDigest===digest(tidy(args.text));
 if(draft && !(recoverOwnDraft &&
   (draft===args.text || (draft.length>=32 && args.text.startsWith(draft)))))
     fail('Composer contains a foreign text draft; no message sent');
 const initialPageUrl=page.url();
 const state={route_key:rec.route_key,project_id:project.id,project_name:project.name,lane:rec.lane,
  request_id:crypto.randomUUID(),status:'preparing',createdAt:now(),conversation_id:rec.conversation_id||null,
  baselineTurnKey:snap.lastTurnKey||null,baselineUsers:snap.users??0,baselineAssistants:snap.assistants??0,
  expectedTextDigest:args.text.trim()?digest(tidy(args.text)):null,
  expectedTextPreview:args.text.trim()?tidy(args.text).slice(0,128):null,
  expectedNames:[...attachments,...imageData.map(x=>x.name)],
  dispatchAttempted:false,imageCount:attachments.length+imageData.length,pending_marker:rec.pending_marker||null};
 await saveRoute(state);
 try{
  if(imageData.length)await attachImages(page,imageData);
  if(args.use_attached){
    const actual=await hasPrepared(page);
    if(actual.length!==attachments.length||attachments.some((a,i)=>a!==actual[i]))
      fail('Prepared attachments changed before dispatch');
  }
  await typeAndSend(page,args.text,async()=>{
    state.status='sending';state.dispatchAttempted=true;await saveRoute(state)},
    {recoverOwnDraft,expectedNames:state.expectedNames,expectedUrl:initialPageUrl});
  // Preserve receipt before attempting route materialization; never retry click.
  await page.waitForFunction(({pid,old})=>{
    const pat=new RegExp('^/g/'+pid+'(?:-[a-z0-9-]+)?/c/[0-9a-f-]{36}/?$','i');
    if(!old)return pat.test(location.pathname);
    const turns=[...document.querySelectorAll('[data-turn-key]')];
    return pat.test(location.pathname) && turns.some(t=>t.getAttribute('data-turn-key')!==old&&t.querySelector('[class~="group/user-message"]'));
  },{pid:project.id,old:state.baselineTurnKey},{timeout:22000});
  const id=chatIdFromPath(page.url(),project.id);
  if(!id)fail('Submitted message has no verified project-scoped chat URL');
  state.conversation_id=id;
  state.sentAt=now();state.status='pending';
  try{
    const observed=await chatSnapshot(page,state);
    const matched=state.expectedTextDigest?matchesObservedUser(state,observed.lastUserText):
      matchesAttachmentChips(observed.lastUserText,state.expectedNames);
    if(observed.lastTurnKey&&observed.lastHasUser&&observed.lastTurnKey!==state.baselineTurnKey&&matched)
      state.activeTurnKey=observed.lastTurnKey;
  }catch{}
  await saveRoute(state);
 }catch(e){
  state.status=state.dispatchAttempted?'uncertain':'failed';state.error=err(e).slice(0,700);
  // If dispatch happened but the project URL was not confirmed, avoid re-sending.
  if(state.dispatchAttempted) {
    const id=chatIdFromPath(page.url(),project.id);
    if(id)state.conversation_id=id;
  }
  await saveRoute(state);
 }
 return state;
}
function show(rec,action,project){
 const data=visible(rec,action);
 return {...data,success:!['error','failed','uncertain'].includes(data.status),
   project:project.name,project_id:project.id,route:rec?.lane||'main',
   conversation_id:rec?.conversation_id||null,
   conversation_url:rec?.conversation_id?chatUrl(project.id,rec.conversation_id):null};
}
// Read-only fallback for a broken/idle ChatGPT SPA tab. Keep the original
// tab untouched, never click Send, and close only this temporary probe page.
// Rate-limit probes per receipt so the watcher cannot create a tab storm.
async function detachedRecovery(browser,rec,project){
 const started=Date.now();
 const next={...rec,lastRecoveryAttemptAt:started,recovery_status:'history_unavailable'};
 if(!rec.conversation_id)return next;
 const ctx=browser.contexts()[0];if(!ctx)return next;
 let probe;
 try {
  probe=await ctx.newPage();
  await probe.goto(chatUrl(project.id,rec.conversation_id),{waitUntil:'domcontentloaded',timeout:18000});
  if(chatIdFromPath(probe.url(),project.id)!==rec.conversation_id)
   fail('Detached recovery redirected outside original Project/conversation');
  // No DOM transcript is not a completed response. Wait briefly for hydration.
  await probe.waitForFunction(()=>document.querySelector('[data-turn-key], [data-message-author-role="user"]'),
    null,{timeout:9000}).catch(()=>{});
  let candidate=await responseStatus(probe,next,'read');
  if(candidate.status==='pending' && candidate.observedAssistant && !candidate.waitingForTurn){
   await sleep(5100);
   candidate=await responseStatus(probe,candidate,'read');
  }
  if(candidate.status==='completed')
   return {...candidate,recovery_status:'detached_recovered',recoveredFromDetached:true};
  if(candidate.status==='pending' && !candidate.waitingForTurn)
   return {...candidate,recovery_status:'detached_pending'};
  return {...next,recovery_status:'history_not_materialized'};
 }catch(e){
  return {...next,recovery_status:'detached_probe_failed'};
 }finally{
  if(probe)await probe.close().catch(()=>{});
 }
}
async function readRoute(browser,rec,project,action){
 if(!rec.request_id)return rec;
 const page=await getProjectChat(browser,project,rec.conversation_id,false,rec.pending_marker||rec.route_key);
 if(page && !rec.conversation_id){
   const id=chatIdFromPath(page.url(),project.id);
   if(id){rec={...rec,conversation_id:id};await saveRoute(rec)}
 }
 if(['uncertain','sending'].includes(rec.status)) {
  if(!page)return rec;
  const recovered=await recoverUncertain(page,rec,{persist:false});
  if(recovered===rec)return rec;
  rec=recovered;await saveRoute(rec);
 }
 if(!['pending','sending'].includes(rec.status)||!page)return rec;
 rec=await responseStatus(page,rec,action);
 if(rec.status==='pending' && rec.waitingForTurn && rec.conversation_id &&
    Date.now()-Number(rec.lastRecoveryAttemptAt||0)>=120000)
  rec=await detachedRecovery(browser,rec,project);
 if(rec.status==='completed'){
  delete rec.recovery_status;
  delete rec.lastRecoveryAttemptAt;
 }
 await saveRoute(rec);
 return rec;
}
async function lookupReceipt(id) {
 if(!uuid(id))fail('Invalid request_id');
 return await readJson(receiptPath(id));
}
async function claimConversation(projectId,conversationId,key){
 if(!projectId||!uuid(conversationId))fail('Invalid conversation ownership metadata');
 const release=await fileLock(path.join(ROUTES,'conversation-locks',projectId+'--'+conversationId),
   'Another bridge operation is using this ChatGPT conversation');
 try{
  const entries=await fs.readdir(ROUTES,{withFileTypes:true});
  for(const entry of entries){
   if(!entry.isFile()||!entry.name.startsWith(projectId+'--')||!entry.name.endsWith('.json'))continue;
   const state=await readJson(path.join(ROUTES,entry.name),null);
   if(state?.project_id===projectId && state.conversation_id===conversationId && state.route_key!==key)
     fail('Conversation is already assigned to another route; use that route or create a new chat');
  }
  return release;
 }catch(e){await release();throw e;}
}
export {claimConversation};
async function loadRouteRecord({key,project,lane,requestId}){
 const record=await readJson(routePath(key),{route_key:key,project_id:project.id,project_name:project.name,lane,
   conversation_id:null,status:'idle'});
 if(record.project_id!==project.id||record.route_key!==key||fold(record.lane)!==fold(lane))fail('Corrupt route metadata');
 if(!requestId||record.request_id===requestId)return {record,archived:false};
 const historic=await readJson(requestPath(requestId),null);
 if(!historic||historic.request_id!==requestId||historic.route_key!==key||historic.project_id!==project.id||fold(historic.lane)!==fold(lane))
   fail('Historical request predates archived snapshots or has mismatched identity');
 if(!['completed','failed','uncertain'].includes(historic.status))
   fail('Historical request has unresolved status; inspect its conversation without resending');
 return {record:historic,archived:true};
}
export {routeKey,chatIdFromPath,resolveProject,discover,inspectProject,getProjectChat,candidateIds,lock,saveRoute,readJson,routePath,detachedRecovery,loadRouteRecord};
function assertRouteOwner(lane,ownerRoute){
 if(/^hermes-[a-f0-9]{32}$/i.test(fold(lane)) && fold(lane)!==ownerRoute)
   fail('Session-owned route requires its verified Hermes session binding');
}
export {assertRouteOwner};
export async function runRouted({action,args,cdp,ownerRoute=null}) {
 const info={...args};
 if(action==='list_projects'){
  const b=await chromium.connectOverCDP(cdp,{timeout:12000});
  try{const projects=await discover(b);
   process.stdout.write(JSON.stringify({success:true,status:'ok',projects})+'\n');
  }finally{await b.close().catch(()=>{})}
  return;
 }
 if(args.route!==undefined&&(typeof args.route!=='string'||!tidy(args.route)||args.route.length>100))
   fail('route must be a nonempty task/lane key up to 100 characters');
 if(args.project_id!==undefined&&!projectId(args.project_id))fail('Invalid project_id');
 const lane=tidy(args.route||'main');
 const receipt=args.request_id?await lookupReceipt(args.request_id):null;
 if(args.request_id && !receipt)fail('Unknown routed request_id');
 assertRouteOwner(receipt?.lane||lane,ownerRoute);
 const b=await chromium.connectOverCDP(cdp,{timeout:12000});
 let release=null,releaseConversation=null;
 try{
  let project;
  if(receipt&&!args.project&&!args.project_id)
    project=await inspectProject(b,receipt.project_id);
  else project=await resolveProject(b,args);
  if(receipt&&receipt.project_id!==project.id)fail('request_id belongs to another Project');
  const effectiveLane=receipt?.lane||lane;
  assertRouteOwner(effectiveLane,ownerRoute);
  if(receipt && args.route && fold(args.route)!==fold(receipt.lane))fail('request_id belongs to another route');
  const key=routeKey(project.id,effectiveLane);
  if(receipt && key!==receipt.route_key)fail('Receipt routing mismatch');
  const reading=['status','read'].includes(action);
  release=reading?await tryRouteLock(key):await lock(key);
  const {record:initial,archived}=await loadRouteRecord({key,project,lane:effectiveLane,requestId:args.request_id});
  let record=initial;
  if(archived){
    if(!reading)fail('request_id is read-only');
    process.stdout.write(JSON.stringify({...show(record,action,project),archived:true})+'\n');
    return;
  }
  if(reading){
    if(!release){
      process.stdout.write(JSON.stringify({...show(record,action,project),note:'Lane is processing; last committed state'})+'\n');return;
    }
    if(record.conversation_id)releaseConversation=await claimConversation(project.id,record.conversation_id,key);
    record=await readRoute(b,record,project,action);
    process.stdout.write(JSON.stringify(show(record,action,project))+'\n');return;
  }
  if(action==='switch_chat'){
    if(!uuid(args.conversation_id))fail('switch_chat requires conversation_id UUID');
    if(!canSend(record))fail('Cannot switch while this route is pending/uncertain');
    releaseConversation=await claimConversation(project.id,args.conversation_id,key);
    const page=await getProjectChat(b,project,args.conversation_id,false,key);
    if(!page)fail('Chat not found');
    const snap=await chatSnapshot(page);
    if(!snap.lastTurnKey && !snap.users)fail('Conversation is empty or inaccessible');
    record={route_key:key,project_id:project.id,project_name:project.name,lane:effectiveLane,
      conversation_id:args.conversation_id,status:'idle'};
    await saveRoute(record);
    process.stdout.write(JSON.stringify({...show(record,action,project),status:'switched'})+'\n');return;
  }
  if(action==='new_chat'){
    if(!canSend(record))fail('Cannot create a new chat while this route is pending/uncertain');
    record={route_key:key,project_id:project.id,project_name:project.name,lane:effectiveLane,
      conversation_id:null,status:'awaiting_first_message',pending_marker:crypto.randomUUID()};
    await saveRoute(record);
    if(!args.text&&!args.images?.length){
      process.stdout.write(JSON.stringify({...show(record,action,project),note:'Next ask/send creates a chat inside the Project'})+'\n');return;
    }
  }
  if(!['ask','send','new_chat'].includes(action))fail('Unsupported routed operation');
  if(!canSend(record))fail('Previous project request still pending/uncertain; read before sending');
  if(record.conversation_id)releaseConversation=await claimConversation(project.id,record.conversation_id,key);
  const fresh=!record.conversation_id;
  if(fresh&&!record.pending_marker){
    record={...record,pending_marker:crypto.randomUUID()};
    await saveRoute(record);
  }
  const page=await getProjectChat(b,project,record.conversation_id,fresh,record.pending_marker||key);
  record=await dispatch(page,{text:args.text||'',images:args.images||[],use_attached:!!args.use_attached},record,project);
  if(record.status!=='pending'||action==='send'){
   process.stdout.write(JSON.stringify(show(record,action,project))+'\n');return;
  }
  const end=Date.now()+Math.min(Number(process.env.CHATGPT_ASK_WAIT_MS||150000),150000);
  do{
   record=await readRoute(b,record,project,'ask');
   if(['completed','uncertain'].includes(record.status)||Date.now()>end)break;
   await sleep(2000);
  }while(true);
  process.stdout.write(JSON.stringify(show(record,action,project))+'\n');
 }finally{if(releaseConversation)await releaseConversation();if(release)await release();await b.close().catch(()=>{})}
}
