import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-test-'));
const allowed=path.join(tmp,'allowed');
await fs.mkdir(allowed);
process.env.HOME=tmp;
process.env.HERMES_HOME=path.join(tmp,"profile");
delete process.env.HERMES_CHATGPT_DATA_DIR;
process.env.CHATGPT_IMAGE_ROOTS=JSON.stringify([allowed]);
const {imagePayloads,visible}=await import('../engine.mjs');
const {routeKey,routePath,chatIdFromPath,saveRoute,readJson,lock}=await import('../project_router.mjs');
const {loadSessionBinding}=await import('../session_binding.mjs');
const pid='g-p-'+'a'.repeat(32);
const cid='12345678-1234-4321-8123-123456789abc';
after(async()=>fs.rm(tmp,{recursive:true,force:true}));
test('completed responses omit error and status omits response text',()=>{
 const state={status:'completed',request_id:cid,response:'ok'};
 assert.equal(visible(state,'read').response,'ok');
 assert.equal('error' in visible(state,'read'),false);
 assert.equal('response' in visible(state,'status'),false);
});
test('uncertain recovery and pending hints remain visible',()=>{
 assert.equal(visible({status:'completed',recoveredFromUncertain:true},'read').recovered_from_uncertain,true);
 assert.match(visible({status:'pending'},'status').hint,/do not resend/);
});
test('project URL must match exact verified project and origin',()=>{
 const url='https://chatgpt.com/g/'+pid+'/c/'+cid;
 assert.equal(chatIdFromPath(url,pid),cid);
 assert.equal(chatIdFromPath(url,'g-p-'+'b'.repeat(32)),null);
 assert.equal(chatIdFromPath(url+'?x=1',pid),null);
 assert.equal(chatIdFromPath(url.replace('chatgpt.com','example.com'),pid),null);
});
test('route keys are deterministic, normalized and separated',()=>{
 assert.equal(routeKey(pid,'Audit'),routeKey(pid,' audit '));
 assert.notEqual(routeKey(pid,'Audit'),routeKey(pid,'Other'));
 assert.notEqual(routeKey(pid,'Audit'),routeKey('g-p-'+'b'.repeat(32),'Audit'));
});
test('persisted route archives previous request and receipts',async()=>{
 const key=routeKey(pid,'archive');
 const r1=crypto.randomUUID(),r2=crypto.randomUUID();
 await saveRoute({route_key:key,project_id:pid,lane:'archive',request_id:r1,conversation_id:cid,status:'completed',response:'first'});
 await saveRoute({route_key:key,project_id:pid,lane:'archive',request_id:r2,conversation_id:cid,status:'pending'});
 assert.equal((await readJson(routePath(key))).request_id,r2);
 const dir=path.dirname(routePath(key));
 assert.equal((await readJson(path.join(dir,'requests',r1+'.json'))).response,'first');
 assert.equal((await readJson(path.join(dir,'receipts',r2+'.json'))).route_key,key);
});
test('same lane cannot lock twice but independent lanes can',async()=>{
 const a=routeKey(pid,'lock-a'),b=routeKey(pid,'lock-b');
 const release=await lock(a);
 try{
  await assert.rejects(lock(a),/already has/);
  const other=await lock(b);await other();
 }finally{await release();}
 const again=await lock(a);await again();
});
test('missing session binding returns null',async()=>{
 assert.equal(await loadSessionBinding('synthetic-test'),null);
 assert.equal(await loadSessionBinding(''),null);
});
test('session binding rejects incorrect route',async()=>{
 const sid='synthetic-session',hash=crypto.createHash('sha256').update(sid).digest('hex');
 const dir=path.join(tmp,'profile','plugin-data','chatgpt-bridge','session-bindings');
 await fs.mkdir(dir,{recursive:true});
 const file=path.join(dir,hash+'.json');
 await fs.writeFile(file,JSON.stringify({bound:true,session_hash:hash,project_id:pid,route:'wrong'}));
 await assert.rejects(loadSessionBinding(sid),/Corrupt or mismatched/);
 await fs.writeFile(file,JSON.stringify({bound:true,session_hash:hash,project_id:pid,route:'hermes-'+hash.slice(0,32)}));
 assert.equal((await loadSessionBinding(sid)).project_id,pid);
});
test('image allowlist accepts approved images and blocks escapes and hidden paths',async()=>{
 const inside=path.join(allowed,'sample.png'),outside=path.join(tmp,'outside.png');
 await fs.writeFile(inside,Buffer.from('synthetic'));
 await fs.writeFile(outside,Buffer.from('synthetic'));
 assert.equal((await imagePayloads([inside]))[0].mimeType,'image/png');
 await assert.rejects(imagePayloads([outside]),/outside allowed/);
 const link=path.join(allowed,'link.png');await fs.symlink(outside,link);
 await assert.rejects(imagePayloads([link]),/outside allowed/);
 const hidden=path.join(allowed,'.private.png');await fs.writeFile(hidden,'x');
 await assert.rejects(imagePayloads([hidden]),/Hidden/);
 await assert.rejects(imagePayloads(['relative.png']),/absolute/);
 const bad=path.join(allowed,'sample.txt');await fs.writeFile(bad,'x');
 await assert.rejects(imagePayloads([bad]),/Only image/);
});
test('duplicate filenames and empty files are rejected',async()=>{
 const one=path.join(allowed,'one'),two=path.join(allowed,'two');
 await fs.mkdir(one);await fs.mkdir(two);
 for(const dir of [one,two])await fs.writeFile(path.join(dir,'dup.jpg'),'x');
 await assert.rejects(imagePayloads([path.join(one,'dup.jpg'),path.join(two,'dup.jpg')]),/unique/);
 const empty=path.join(allowed,'empty.png');await fs.writeFile(empty,'');
 await assert.rejects(imagePayloads([empty]),/Image size/);
});

test('state root follows named profiles and rejects conflicting legacy roots',async()=>{
 const a=path.join(tmp,'profile-a'),b=path.join(tmp,'profile-b');
 const resolve=(profile)=>spawnSync(process.execPath,['--input-type=module','-e',
  'import {dataDir} from "./state_path.mjs";console.log(dataDir)'],
  {cwd:new URL('..',import.meta.url),env:{...process.env,HERMES_HOME:profile},encoding:'utf8'});
 assert.equal(resolve(a).stdout.trim(),path.join(a,'plugin-data','chatgpt-bridge'));
 assert.equal(resolve(b).stdout.trim(),path.join(b,'plugin-data','chatgpt-bridge'));
 await fs.mkdir(path.join(a,'chatgpt-bridge'),{recursive:true});
 assert.equal(resolve(a).stdout.trim(),path.join(a,'chatgpt-bridge'));
 await fs.mkdir(path.join(a,'plugin-data','chatgpt-bridge'),{recursive:true});
 assert.notEqual(resolve(a).status,0);
});

test('kernel locks survive independent contenders and release on process death',async()=>{
 const {tryFileLock}=await import('../file_lock.mjs');
 const file=path.join(tmp,'kernel-lock');
 const release=await tryFileLock(file);
 assert.ok(release);
 assert.equal(await tryFileLock(file),null);
 await release();
 const again=await tryFileLock(file);
 assert.ok(again);await again();
 await fs.mkdir(file);
 await assert.rejects(tryFileLock(file),/Legacy directory lock/);
});

test('request archive lookup validates identity and observes the latest locked state',async()=>{
 const {loadRouteRecord}=await import('../project_router.mjs');
 const lane='race-test',key=routeKey(pid,lane),project={id:pid,name:'Example'};
 const old=crypto.randomUUID(),fresh=crypto.randomUUID();
 const release=await lock(key);
 await saveRoute({route_key:key,project_id:pid,lane,request_id:old,status:'completed',response:'old'});
 await saveRoute({route_key:key,project_id:pid,lane,request_id:fresh,status:'pending'});
 await release();
 const next=await lock(key);
 try{
  const active=await loadRouteRecord({key,project,lane});
  assert.equal(active.record.request_id,fresh);
  const prior=await loadRouteRecord({key,project,lane,requestId:old});
  assert.equal(prior.archived,true);assert.equal(prior.record.response,'old');
  await assert.rejects(loadRouteRecord({key,project,lane,requestId:crypto.randomUUID()}),/Historical request/);
 }finally{await next();}
});

test('response identification requires complete text digest, not a matching prefix',async()=>{
 const {matchesObservedUser,verifiedSubmission}=await import('../engine.mjs');
 const text='A sufficiently long common prefix in two different messages, followed by the exact payload.';
 const state={expectedTextDigest:crypto.createHash('sha256').update(text).digest('hex'),
  expectedTextPreview:text.slice(0,40),expectedNames:['sample.md'],baselineTurnKey:'before',activeTurnKey:'after'};
 assert.equal(matchesObservedUser(state,text),true);
 assert.equal(matchesObservedUser(state,'sample.md Document '+text),true);
 assert.equal(matchesObservedUser(state,'other.md Document '+text),false);
 assert.equal(matchesObservedUser(state,text.slice(0,60)+' DIFFERENT'),false);
 assert.equal(verifiedSubmission(state,{mode:'turns',lastHasUser:true,lastTurnKey:'after',lastUserText:'wrong'}),false);
 assert.equal(verifiedSubmission(state,{mode:'turns',lastHasUser:true,lastTurnKey:'new-key',lastUserText:text}),true);
 assert.equal(verifiedSubmission({...state,expectedTextDigest:null,activeTurnKey:null},{mode:'turns',lastHasUser:true,lastTurnKey:'new-key'}),false);
});

test('first-send recovery finds the marked Project chat without reusing it for creation',async()=>{
 const {getProjectChat}=await import('../project_router.mjs');
 const route='example',marker='chatgpt-bridge-v07:'+route;
 const p={isClosed:()=>false,url:()=>('https://chatgpt.com/g/'+pid+'/c/'+cid),evaluate:async()=>marker};
 const b={contexts:()=>[{pages:()=>[p],newPage:async()=>{throw Error('new page')}}]};
 assert.equal(await getProjectChat(b,{id:pid,name:'Example'},null,false,route),p);
 await assert.rejects(getProjectChat(b,{id:pid,name:'Example'},null,true,route),/new page/);
 assert.equal(await getProjectChat(b,{id:'g-p-'+'b'.repeat(32),name:'Other'},null,false,route),null);
});

test('fresh conversations do not recover tabs carrying older marker generations',async()=>{
 const {getProjectChat}=await import('../project_router.mjs');
 const previous=crypto.randomUUID(),current=crypto.randomUUID();
 const page={isClosed:()=>false,url:()=>('https://chatgpt.com/g/'+pid+'/c/'+cid),evaluate:async()=>('chatgpt-bridge-v07:'+previous)};
 const browser={contexts:()=>[{pages:()=>[page]}]};
 assert.equal(await getProjectChat(browser,{id:pid,name:'Example'},null,false,current),null);
 assert.equal(await getProjectChat(browser,{id:pid,name:'Example'},null,false,previous),page);
});

test('session-owned routes cannot be entered by explicit legacy lane parameters',async()=>{
 const {assertRouteOwner}=await import('../project_router.mjs');
 const owner='hermes-'+'a'.repeat(32),other='hermes-'+'b'.repeat(32);
 assert.doesNotThrow(()=>assertRouteOwner('ordinary-route',null));
 assert.doesNotThrow(()=>assertRouteOwner(owner,owner));
 assert.throws(()=>assertRouteOwner(owner,null),/verified Hermes session/);
 assert.throws(()=>assertRouteOwner(other,owner),/verified Hermes session/);
 assert.throws(()=>assertRouteOwner(owner.toUpperCase(),null),/verified Hermes session/);
});

test('a live ChatGPT conversation cannot be claimed by multiple routes',async()=>{
 const {claimConversation}=await import('../project_router.mjs');
 const conversation=crypto.randomUUID(),lane='owner',key=routeKey(pid,lane),other=routeKey(pid,'other');
 const release=await claimConversation(pid,conversation,key);
 try{
  await assert.rejects(claimConversation(pid,conversation,other),/Another bridge operation/);
  await saveRoute({route_key:key,project_id:pid,lane,conversation_id:conversation,status:'idle'});
 }finally{await release();}
 await assert.rejects(claimConversation(pid,conversation,other),/already assigned/);
 const again=await claimConversation(pid,conversation,key);await again();
});

test('send refuses a foreign draft introduced while dispatch intent is persisted',async()=>{
 const {typeAndSend}=await import('../engine.mjs');
 let text='',clicks=0;
 const editor={count:async()=>1,isVisible:async()=>true,isEditable:async()=>true,evaluate:async()=>text,focus:async()=>{}};
 const button={count:async()=>1,waitFor:async()=>{},evaluate:async()=>{clicks++;return true;}};
 const page={
  locator:s=>s.startsWith('[role=')?editor:button,
  keyboard:{insertText:async t=>{text=t;}},
  waitForTimeout:async()=>{},waitForFunction:async()=>{},
  url:()=>('https://chatgpt.com/c/'+cid),
 };
 await assert.rejects(typeAndSend(page,'approved',async()=>{text='unrelated';}),/Composer changed while dispatch/);
 assert.equal(clicks,0);
});

test('kernel locks are released when their owning process is killed',async()=>{
 const {tryFileLock}=await import('../file_lock.mjs');
 const file=path.join(tmp,'crash-lock');
 const program='import {tryFileLock} from "./file_lock.mjs"; const release=await tryFileLock(process.argv[1]); if(!release)process.exit(75); process.kill(process.pid,"SIGKILL");';
 const run=()=>spawnSync(process.execPath,['--input-type=module','-e',program,file],{
  cwd:new URL('..',import.meta.url),encoding:'utf8',timeout:10000});
 const held=await tryFileLock(file);
 assert.equal(run().status,75);
 await held();
 assert.equal(run().signal,'SIGKILL');
 const afterDeath=await tryFileLock(file);assert.ok(afterDeath);await afterDeath();
});

test('image reads reject hidden aliases and non-regular files without blocking',async()=>{
 const real=path.join(allowed,'regular.png'),hidden=path.join(allowed,'.alias.png');
 await fs.writeFile(real,'synthetic');await fs.symlink(real,hidden);
 await assert.rejects(imagePayloads([hidden]),/Hidden/);
 const fifo=path.join(allowed,'pipe.png');
 const result=spawnSync('mkfifo',[fifo]);
 assert.equal(result.status,0);
 await assert.rejects(imagePayloads([fifo]),/Image size/);
});

test('browser errors redact configured endpoint and credential components',async()=>{
 const {err}=await import('../engine.mjs');
 const previous=process.env.BROWSER_CDP_URL;
 process.env.BROWSER_CDP_URL='ws://synthetic-user:synthetic-password@example.invalid:9222/path?key=synthetic-key';
 try{
  const message=err(Error('Connection failed '+process.env.BROWSER_CDP_URL+' example.invalid:9222 synthetic-password synthetic-key http://another-user:another-password@other.invalid'));
  for(const secret of ['synthetic-user','synthetic-password','synthetic-key','example.invalid:9222','another-password'])assert.equal(message.includes(secret),false);
  assert.match(message,/redacted/);
 }finally{
  if(previous===undefined)delete process.env.BROWSER_CDP_URL;else process.env.BROWSER_CDP_URL=previous;
 }
});

test('atomic JSON writes preserve old records and remove failed temporary files',async()=>{
 const {atomicJson}=await import('../atomic_json.mjs');
 const root=path.join(tmp,'atomic-test'),file=path.join(root,'record.json');
 await atomicJson(file,{old:true});
 assert.equal((await fs.stat(file)).mode&0o777,0o600);
 const cyclic={};cyclic.self=cyclic;
 await assert.rejects(atomicJson(file,cyclic),/circular/i);
 assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),{old:true});
 assert.deepEqual(await fs.readdir(root),['record.json']);
 await atomicJson(file,{new:true});
 assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),{new:true});
});

test('project name selection is exact, rejects ambiguous current labels, and deduplicates repeated rows',async()=>{
 const {selectProjectByName}=await import('../project_router.mjs');
 const other='g-p-'+'b'.repeat(32);
 const rows=[{id:pid,name:'Example'},{id:other,name:'Example renamed'}];
 assert.equal(selectProjectByName(rows,' example ').id,pid);
 assert.equal(selectProjectByName([...rows,rows[0]],'Example').id,pid);
 assert.throws(()=>selectProjectByName(rows,'Examp'),/not found/);
 assert.throws(()=>selectProjectByName([...rows,{id:other,name:'EXAMPLE'}],'Example'),/Ambiguous/);
});

test('project listing uses a single fresh sidebar and does not navigate every cached project',async()=>{
 const {discover,normalizeProjectRows}=await import('../project_router.mjs');
 const other='g-p-'+'b'.repeat(32);
 const rows=[{id:pid,name:'Example'},{id:pid,name:'Example'},{id:other,name:'Second'},{id:'bad',name:'Invalid'}];
 let opened=0,closed=0,navigations=0;
 const page={goto:async()=>{navigations++;},url:()=> 'https://chatgpt.com/',
  locator:()=>({first:()=>({waitFor:async()=>{}}),evaluateAll:async()=>rows}),close:async()=>{closed++;}};
 const browser={contexts:()=>[{newPage:async()=>{opened++;return page;}}]};
 assert.deepEqual(await discover(browser),[{id:pid,name:'Example'},{id:other,name:'Second'}]);
 assert.equal(opened,1);assert.equal(navigations,1);assert.equal(closed,1);
 assert.throws(()=>normalizeProjectRows([{id:pid,name:'A'},{id:pid,name:'B'}]),/Conflicting labels/);
});

test('draft provenance rejects unknown, partial, attachment-bearing and unresolved text',async()=>{
 const {classifyDraft,rawDraftDigest,sourceConversation,withComposerDispatch}=await import('../draft_recovery.mjs');
 const text='A complete submitted message',hash=rawDraftDigest(text);
 const receipt={request_id:cid,project_id:pid,conversation_id:cid,status:'completed',dispatchAttempted:true,
  completedAt:new Date().toISOString(),expectedTextDigest:hash,expectedRawTextDigest:hash,expectedNames:[]};
 assert.equal(classifyDraft(text,[receipt]).exact,receipt);
 assert.equal(classifyDraft(text.slice(0,-1),[receipt]).candidates.length,0);
 assert.equal(classifyDraft(text,[{...receipt,expectedNames:['file.png']}]).candidates.length,0);
 assert.equal(classifyDraft(text,[{...receipt,dispatchAttempted:false}]).candidates.length,0);
 assert.equal(classifyDraft(text,[receipt,{...receipt,status:'pending'}]).blocked,true);
 assert.equal(classifyDraft(text,[receipt,{...receipt,status:'uncertain',expectedRawTextDigest:rawDraftDigest(text+' ')}]).blocked,true);
 const old={...receipt,expectedRawTextDigest:undefined};
 assert.equal(classifyDraft(text,[old]).exact,null);
 assert.equal(classifyDraft(text,[old]).candidates.length,1);
 assert.equal(sourceConversation({...receipt,conversation_id:'../invalid'}),null);
 await withComposerDispatch(async()=>{
  await assert.rejects(withComposerDispatch(async()=>{}),/Another bridge send/);
 });
 await withComposerDispatch(async()=>{});
});
