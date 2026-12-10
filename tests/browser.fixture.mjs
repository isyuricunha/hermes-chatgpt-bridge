import {test,after,before} from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-browser-'));
process.env.HERMES_HOME=tmp;
delete process.env.HERMES_CHATGPT_DATA_DIR;
const {typeAndSend,responseStatus,attachImages,composerText,getComposer}=await import('../engine.mjs');
let browser,context;
before(async()=>{
 browser=await chromium.launch({headless:true});
 context=await browser.newContext({serviceWorkers:'block'});
 await context.route('**/*',route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><title>Isolated fixture</title>'}));
});
after(async()=>{await browser?.close();await fs.rm(tmp,{recursive:true,force:true});});
const cid='12345678-1234-4321-8123-123456789abc';
const url='https://chatgpt.com/c/'+cid;
const fixture=async()=>{
 const page=await context.newPage();
 await page.goto(url);
 await page.setContent('<div id="prompt-textarea" role="textbox" aria-label="Ask ChatGPT" contenteditable="true"></div><input type="file" multiple aria-label="Attach files" accept="image/*"><button data-testid="send-button">Send</button><div id="attachments"></div><main id="history"></main>');
 await page.evaluate(()=>{
  window.sent=[];
  document.querySelector('input').addEventListener('change',event=>{
   for(const file of event.target.files){
    const button=document.createElement('button');button.setAttribute('aria-label','Remove '+file.name);
    document.querySelector('#attachments').append(button);
   }
  });
  document.querySelector('[data-testid="send-button"]').addEventListener('click',()=>{
   window.sent.push({text:document.querySelector('#prompt-textarea').innerText,
     files:[...document.querySelectorAll('[aria-label^="Remove "]')].map(b=>b.getAttribute('aria-label').slice(7))});
  });
 });
 return page;
};
test('real Chromium sends one verified text message',async()=>{
 const page=await fixture();
 try{
  let dispatches=0;
  await typeAndSend(page,'Synthetic message',async()=>{dispatches++;},{expectedNames:[],expectedUrl:url});
  assert.equal(dispatches,1);
  assert.deepEqual(await page.evaluate(()=>window.sent),[{text:'Synthetic message',files:[]}]);
 }finally{await page.close();}
});
test('real Chromium rejects a changed draft before clicking Send',async()=>{
 const page=await fixture();
 try{
  await assert.rejects(typeAndSend(page,'Approved',async()=>{await page.locator('#prompt-textarea').fill('Foreign');},{expectedNames:[],expectedUrl:url}),/Composer changed/);
  assert.deepEqual(await page.evaluate(()=>window.sent),[]);
 }finally{await page.close();}
});
test('real Chromium sends only explicitly authorized attachment names',async()=>{
 const page=await fixture();
 try{
  await attachImages(page,[{name:'synthetic.png',mimeType:'image/png',buffer:Buffer.from('test fixture')}]);
  await typeAndSend(page,'',async()=>{},{expectedNames:['synthetic.png'],expectedUrl:url});
  assert.deepEqual(await page.evaluate(()=>window.sent),[{text:'',files:['synthetic.png']}]);
 }finally{await page.close();}
});
test('real Chromium blocks extra attachment added during intent persistence',async()=>{
 const page=await fixture();
 try{
  await attachImages(page,[{name:'synthetic.png',mimeType:'image/png',buffer:Buffer.from('test fixture')}]);
  await assert.rejects(typeAndSend(page,'',async()=>{
   await page.evaluate(()=>{const b=document.createElement('button');b.setAttribute('aria-label','Remove foreign.png');document.querySelector('#attachments').append(b);});
  },{expectedNames:['synthetic.png'],expectedUrl:url}),/attachment set changed/);
  assert.deepEqual(await page.evaluate(()=>window.sent),[]);
 }finally{await page.close();}
});
test('real Chromium returns only the matching historical turn',async()=>{
 const page=await fixture();
 try{
  await page.locator('#history').evaluate(el=>{
   const add=(key,user,assistant)=>{
    const turn=document.createElement('section');turn.setAttribute('data-turn-key',key);
    const u=document.createElement('div');u.className='group/user-message';u.textContent=user;turn.append(u);
    const a=document.createElement('div');a.setAttribute('data-chatgpt-selection-message-id','synthetic');a.textContent=assistant;turn.append(a);el.append(turn);
   };
   add('before','Older','Old');
   add('target','Synthetic message','Correct response');
   add('newer','Unrelated prompt','Wrong response');
  });
  const message='Synthetic message';
  const state={status:'pending',baselineTurnKey:'before',activeTurnKey:'target',
   expectedTextPreview:message,expectedTextDigest:crypto.createHash('sha256').update(message).digest('hex'),
   expectedNames:[],lastSeenText:'Correct response',stableSince:Date.now()-6000};
  const result=await responseStatus(page,state,'read');
  assert.equal(result.status,'completed');assert.equal(result.response,'Correct response');
  const mismatch=await responseStatus(page,{...state,activeTurnKey:'newer'},'read');
  assert.equal(mismatch.status,'uncertain');
 }finally{await page.close();}
});
test('real Chromium preserves multiline message contents',async()=>{
 const page=await fixture();
 try{
  const text='First line\nSecond line\n\nFinal line';
  await typeAndSend(page,text,async()=>{},{expectedNames:[],expectedUrl:url});
  assert.equal((await page.evaluate(()=>window.sent)).length,1);
  assert.equal(await page.locator('#prompt-textarea').evaluate(el=>el.innerHTML),
   'First line<div>Second line</div><div><br></div><div>Final line</div>');
 }finally{await page.close();}
});

test('image-only recovery requires the exact visible attachment chips in a new turn',async()=>{
 const page=await fixture();
 try{
  await page.locator('#history').evaluate(el=>{
   el.innerHTML='<section data-turn-key="before"><div class="group/user-message">Older</div></section><section data-turn-key="image"><div class="group/user-message">sample.png Image</div><div data-chatgpt-selection-message-id="a">Image response</div></section>';
  });
  const state={status:'pending',baselineTurnKey:'before',dispatchAttempted:true,expectedNames:['sample.png'],
    lastSeenText:'Image response',stableSince:Date.now()-6000};
  const result=await responseStatus(page,state,'read');
  assert.equal(result.status,'completed');assert.equal(result.response,'Image response');
  const mismatch=await responseStatus(page,{...state,expectedNames:['other.png']},'read');
  assert.equal(mismatch.status,'uncertain');
 }finally{await page.close();}
});

test('real Chromium waits for a hydrated editable composer',async()=>{
 const page=await fixture();
 try{
  await page.locator('#prompt-textarea').evaluate(e=>{e.setAttribute('contenteditable','false');setTimeout(()=>e.setAttribute('contenteditable','true'),750);});
  const started=Date.now();
  const editor=await getComposer(page);
  assert.ok(Date.now()-started>=500);
  assert.equal(await editor.isEditable(),true);
 }finally{await page.close();}
});
test('real Chromium verifies the full content of a long Unicode multiline message',async()=>{
 const page=await fixture();
 try{
  const text=Array.from({length:300},(_,i)=>String(i).padStart(3,'0')+' | registro sintético de validação | '+'0123456789abcdef'.repeat(3)).join('\n');
  assert.ok(text.length>24000&&text.length<50000);
  await typeAndSend(page,text,async()=>{},{expectedNames:[],expectedUrl:url});
  assert.equal(await composerText(await getComposer(page)),text);
  assert.equal((await page.evaluate(()=>window.sent)).length,1);
 }finally{await page.close();}
});

test('real Chromium excludes a separate long-message expansion control from the exact digest',async()=>{
 const page=await fixture();
 try{
  const text=Array.from({length:300},(_,i)=>String(i).padStart(3,'0')+' | registro sintético de validação | '+'0123456789abcdef'.repeat(3)).join('\n')+'\nShow less';
  await page.locator('#history').evaluate((el,text)=>{
   const turn=document.createElement('section');turn.setAttribute('data-turn-key','target');
   const user=document.createElement('div');user.className='group/user-message';
   const bubble=document.createElement('div');bubble.setAttribute('data-user-message-bubble','');
   const body=document.createElement('div');body.setAttribute('data-search-result-target','');body.style.whiteSpace='pre-wrap';body.textContent=text;
   const toggle=document.createElement('button');toggle.textContent='Show less';
   bubble.append(body,toggle);user.append(bubble);
   const assistant=document.createElement('div');assistant.setAttribute('data-chatgpt-selection-message-id','a');assistant.textContent='Correct response';
   turn.append(user,assistant);el.append(turn);
  },text);
  const normalized=text.replace(/\s+/g,' ').trim();
  const state={status:'pending',baselineTurnKey:'before',expectedTextPreview:normalized.slice(0,128),expectedTextDigest:crypto.createHash('sha256').update(normalized).digest('hex'),expectedNames:[],lastSeenText:'Correct response',stableSince:Date.now()-6000};
  const result=await responseStatus(page,state,'read');
  assert.equal(result.status,'completed');assert.equal(result.response,'Correct response');
  // A changed body cannot be accepted merely because its prefix and toggle match.
  await page.locator('[data-search-result-target]').evaluate(el=>{el.textContent+=' unauthorized';});
  const mismatch=await responseStatus(page,state,'read');
  assert.equal(mismatch.status,'uncertain');
  // Do not strip a literal "Show less" when it is part of the user message.
  await page.locator('[data-search-result-target]').evaluate((el,text)=>{el.textContent=text;},text);
  await page.locator('[data-user-message-bubble] button').evaluate(b=>b.remove());
  const literal=await responseStatus(page,state,'read');
  assert.equal(literal.status,'completed');
 }finally{await page.close();}
});

test('real Chromium clears only an exactly proven completed bridge draft on a marked new Project tab',async()=>{
 const {recoverCompletedLandingDraft}=await import('../engine.mjs');
 const {rawDraftDigest}=await import('../draft_recovery.mjs');
 const {dataDir}=await import('../state_path.mjs');
 const {atomicJson}=await import('../atomic_json.mjs');
 const pid='g-p-'+'a'.repeat(32), other='g-p-'+'b'.repeat(32);
 const text='Synthetic completed text for cross-project draft recovery';
 const requestId=crypto.randomUUID(), marker='chatgpt-bridge-v07:'+crypto.randomUUID();
 const source=await context.newPage(),landing=await fixture();
 const file=path.join(dataDir,'routes-v07','requests',requestId+'.json');
 const receipt={request_id:requestId,project_id:pid,conversation_id:cid,status:'completed',dispatchAttempted:true,
  completedAt:new Date().toISOString(),baselineTurnKey:'before',activeTurnKey:'target',expectedTextPreview:text,
  expectedTextDigest:rawDraftDigest(text),expectedNames:[]};
 try{
  await source.goto('https://chatgpt.com/g/'+pid+'/c/'+cid);
  await source.setContent('<section data-turn-key="target"><div class="group/user-message"></div></section>');
  await source.locator('.group\\/user-message').evaluate((e,t)=>e.textContent=t,text);
  const landingUrl='https://chatgpt.com/g/'+other+'/project';
  // The fixture route is intercepted locally: no live web requests.
  await landing.goto(landingUrl);
  await landing.setContent('<div role="textbox" aria-label="New chat in Test" contenteditable="true"></div><button data-testid="send-button">Send</button>');
  await landing.evaluate(m=>window.name=m,marker);
  const editor=await getComposer(landing);
  await editor.fill(text);
  await atomicJson(file,receipt);
  assert.equal(await recoverCompletedLandingDraft(landing,marker,landingUrl,editor),true);
  assert.equal(await composerText(editor),'');
  assert.equal(await source.locator('.group\\/user-message').innerText(),text);
  const journals=await fs.readdir(path.join(dataDir,'draft-recovery'));
  assert.ok(journals.length>=1);
  // A receipt with an exact hash still needs the source in this authenticated context.
  await editor.fill(text);
  await atomicJson(file,{...receipt,expectedRawTextDigest:rawDraftDigest(text)});
  await landing.evaluate(()=>window.name='unowned');
  await assert.rejects(recoverCompletedLandingDraft(landing,marker,landingUrl,editor),/foreign text draft/);
  assert.equal(await composerText(editor),text);
  await landing.evaluate(m=>window.name=m,marker);
  await atomicJson(file,{...receipt,status:'uncertain',expectedRawTextDigest:rawDraftDigest(text)});
  await assert.rejects(recoverCompletedLandingDraft(landing,marker,landingUrl,editor),/unresolved bridge request/);
  assert.equal(await composerText(editor),text);
  await atomicJson(file,{...receipt,expectedRawTextDigest:rawDraftDigest(text)});
  await landing.evaluate(()=>{const b=document.createElement('button');b.setAttribute('aria-label','Remove human.png');document.body.append(b);});
  await assert.rejects(recoverCompletedLandingDraft(landing,marker,landingUrl,editor),/foreign text draft/);
  assert.equal(await composerText(editor),text);
  await landing.locator('button[aria-label="Remove human.png"]').evaluate(e=>e.remove());
  await editor.fill('Unknown human draft');
  await assert.rejects(recoverCompletedLandingDraft(landing,marker,landingUrl,editor),/foreign text draft/);
  assert.equal(await composerText(editor),'Unknown human draft');
  await editor.fill(text);
  assert.equal(await recoverCompletedLandingDraft(landing,marker,landingUrl,editor),true);
  assert.equal(await composerText(editor),'');
  // A normal conversation is not a disposable landing tab.
  await landing.goto('https://chatgpt.com/c/'+cid);
  await landing.setContent('<div id="prompt-textarea" contenteditable="true"></div>');
  await landing.evaluate(m=>window.name=m,marker);
  const existing=await getComposer(landing);await existing.fill(text);
  await assert.rejects(recoverCompletedLandingDraft(landing,marker,landing.url(),existing),/foreign text draft/);
  assert.equal(await composerText(existing),text);
 }finally{await fs.rm(file,{force:true});await source.close();await landing.close();}
});

test('verified Project landing is reused without a second navigation or losing route ownership',async()=>{
 const {resolveProject,getProjectChat}=await import('../project_router.mjs');
 const pid='g-p-'+'c'.repeat(32),name='Benchmark Project',root='https://chatgpt.com/',home=root+'g/'+pid,landing=home+'/project';
 const sidebar='<button aria-label="Add new project"></button><div data-app-action-sidebar-project-id="'+pid+'" data-app-action-sidebar-project-label="'+name+'"></div>';
 const markup=sidebar+'<button aria-label="Change icon and color for '+name+'"></button><div role="textbox" aria-label="New chat in '+name+'" contenteditable="true"></div>';
 const routes=[
  [root,r=>r.fulfill({status:200,contentType:'text/html',body:sidebar})],
  [home,r=>r.fulfill({status:200,contentType:'text/html',body:'<script>history.replaceState(null,"",'+JSON.stringify(landing)+')</script>'+markup})],
  [landing,r=>r.fulfill({status:200,contentType:'text/html',body:markup})]
 ];
 let opens=0;
 const wrapped={contexts:()=>[{pages:()=>context.pages(),newPage:async()=>{opens++;return context.newPage()}}]};
 const prepared={page:null};let adopted;
 try{
  for(const [url,handler] of routes)await context.route(url,handler);
  const project=await resolveProject(wrapped,{project:name},prepared);
  assert.deepEqual(project,{id:pid,name});
  assert.equal(opens,2);
  const verified=prepared.page;assert.ok(verified&&!verified.isClosed());
  const marker=crypto.randomUUID();
  adopted=await getProjectChat(wrapped,project,null,true,marker,prepared);
  assert.equal(adopted,verified);
  assert.equal(opens,2);
  assert.equal(prepared.page,null);
  assert.equal(await adopted.evaluate(()=>window.name),'chatgpt-bridge-v07:'+marker);
  assert.equal(await adopted.getByRole('textbox',{name:'New chat in '+name,exact:true}).count(),1);
  assert.equal(await getProjectChat(wrapped,project,null,true,marker,prepared),adopted);
  assert.equal(opens,2);
 }finally{
  await adopted?.close().catch(()=>{});await prepared.page?.close().catch(()=>{});
  for(const [url,handler] of routes)await context.unroute(url,handler);
 }
});


test('stable Project ID revalidates a renamed Project instead of using its cached title',async()=>{
 const {resolveProject,getProjectChat}=await import('../project_router.mjs');
 const {dataDir}=await import('../state_path.mjs');
 const pid='g-p-'+'d'.repeat(32),oldName='Former Project',name='Renamed Project';
 const home='https://chatgpt.com/g/'+pid,landing=home+'/project';
 const sidebar='<div data-app-action-sidebar-project-id="'+pid+'" data-app-action-sidebar-project-label="'+name+'"></div>';
 const markup=sidebar+'<button aria-label="Change icon and color for '+name+'"></button><div role="textbox" aria-label="New chat in '+name+'" contenteditable="true"></div>';
 const cache=path.join(dataDir,'routes-v07','projects.json');
 await fs.mkdir(path.dirname(cache),{recursive:true});
 await fs.writeFile(cache,JSON.stringify({projects:[{id:pid,name:oldName}]}));
 const handler=r=>r.fulfill({status:200,contentType:'text/html',body:'<script>history.replaceState(null,"",'+JSON.stringify(landing)+')</script>'+markup});
 const prepared={page:null};let adopted;
 try{
  await context.route(home,handler);
  const project=await resolveProject(browser,{project_id:pid},prepared);
  assert.deepEqual(project,{id:pid,name});
  const verified=prepared.page;assert.ok(verified);
  adopted=await getProjectChat(browser,project,null,true,crypto.randomUUID(),prepared);
  assert.equal(adopted,verified);
  assert.equal(await adopted.getByRole('textbox',{name:'New chat in '+name,exact:true}).count(),1);
  assert.deepEqual(await resolveProject(browser,{project_id:pid,project:name}),{id:pid,name});
  await assert.rejects(resolveProject(browser,{project_id:pid,project:oldName}),/Project name does not match project_id/);
 }finally{
  await adopted?.close().catch(()=>{});await prepared.page?.close().catch(()=>{});
  await context.unroute(home,handler);await fs.rm(cache,{force:true});
 }
});
