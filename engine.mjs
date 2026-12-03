#!/usr/bin/env node
/**
 * ChatGPT conversation bridge over the user's already-authenticated Chromium CDP.
 * This deliberately does NOT access ChatGPT's internal HTTP APIs or cookies.
 * One configured conversation, one in-flight request. No automatic retry of sends.
 * Playwright core is pinned by this plugin's own lockfile.
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import {readFileSync,constants as fsConstants} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {dataDir} from './state_path.mjs';
import {fileLock,tryFileLock} from './file_lock.mjs';
import {atomicJson as storeJson} from './atomic_json.mjs';
import {rawDraftDigest,draftProvenance,sourceConversation,withComposerDispatch} from './draft_recovery.mjs';

const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const fail = msg => { throw new Error(msg); };
const HOME = process.env.HOME || os.homedir();
const STORE = dataDir;
const ROOTS = JSON.parse(process.env.CHATGPT_IMAGE_ROOTS || JSON.stringify([path.join(HOME,'Downloads')]));
if(!Array.isArray(ROOTS)||ROOTS.some(x=>typeof x!=='string'||!path.isAbsolute(x)||path.resolve(x)===path.parse(x).root)) fail('Invalid image root configuration');
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const MIMES = {'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.bmp':'image/bmp','.avif':'image/avif'};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const now = () => new Date().toISOString();
const validId = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
function err(e) {
  let message=String(e?.message||e);
  const endpoint=process.env.BROWSER_CDP_URL;
  if(endpoint){
    message=message.split(endpoint).join('[CDP endpoint redacted]');
    try{
      const u=new URL(endpoint);
      if(u.host)message=message.split(u.host).join('[CDP host redacted]');
      if(u.username)message=message.split(u.username).join('[redacted]');
      if(u.password)message=message.split(u.password).join('[redacted]');
      for(const value of u.searchParams.values())if(value)message=message.split(value).join('[redacted]');
    }catch{}
  }
  message=message.replace(/((?:https?|wss?):\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1[redacted]@');
  return message.slice(0,1500);
}
const normalizedText = text => String(text||'').replace(/\s+/g,' ').trim();
const textDigest = text => crypto.createHash('sha256').update(normalizedText(text)).digest('hex');
// The UI may prefix authored text with known attachment chips. A prefix
// alone is not proof of authorship: require the full persisted text digest.
function matchesAttachmentChips(raw,names) {
  if(!Array.isArray(names)||!names.length)return false;
  let body=normalizedText(raw);
  for(const filename of names){
    const name=normalizedText(filename);
    const at=body.indexOf(name);
    if(!name||at<0)return false;
    body=(body.slice(0,at)+' '+body.slice(at+name.length)).trim();
  }
  return /^(?:(?:Document|File|Image|PDF|Video|Audio|Documento|Arquivo|Imagem|Planilha|Spreadsheet|Text)\s*)*$/i.test(body);
}
function matchesObservedUser(state,raw) {
  const observed=normalizedText(raw);
  const matchesDigest=value=>state.expectedTextDigest===textDigest(value) ||
    state.expectedTextDigest===textDigest(String(value).normalize('NFKC'));
  if(!state.expectedTextDigest)return false;
  if(matchesDigest(observed))return true;
  const names=state.expectedNames;
  const preview=normalizedText(state.expectedTextPreview||'');
  if(!preview||!Array.isArray(names)||!names.length)return false;
  const variants=[observed,observed.normalize('NFKC')];
  for(const body of variants){
    const needle=body===observed?preview:preview.normalize('NFKC');
    const pos=body.indexOf(needle);
    if(pos<=0||pos>300)continue;
    if(matchesAttachmentChips(body.slice(0,pos),names) && matchesDigest(body.slice(pos)))return true;
  }
  return false;
}
function verifiedSubmission(state,snap) {
  const newTurn=snap.mode==='turns'
    ? snap.lastHasUser && !!snap.lastTurnKey && snap.lastTurnKey!==state.baselineTurnKey
    : (snap.users??0)>(state.baselineUsers??0);
  if(!newTurn)return false;
  if(state.expectedTextDigest)return matchesObservedUser(state,snap.lastUserText);
  // Image-only requests cannot be inferred from an unrelated new turn.
  return snap.mode==='turns' && ((!!state.activeTurnKey && state.activeTurnKey===snap.lastTurnKey) ||
    (state.dispatchAttempted===true && matchesAttachmentChips(snap.lastUserText,state.expectedNames)));
}
async function visibleAttachments(page) {
  return page.locator('button[aria-label^="Remove "]').evaluateAll(nodes=>
    nodes.filter(e=>!e.disabled).map(e=>(e.getAttribute('aria-label')||'').slice('Remove '.length)).filter(Boolean));
}

function parse() {
  const [, , action, raw] = process.argv;
  if (!['ask','send','read','status','new_chat','switch_chat','list_projects','bind_project','unbind_project'].includes(action)) fail('Invalid action');
  const args = JSON.parse((raw ?? readFileSync(0,'utf8')) || '{}');
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('Arguments must be a JSON object');
  return {action,args};
}
function conversationUrl(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.origin !== 'https://chatgpt.com' || !/^\/c\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i.test(u.pathname) || u.search || u.hash || u.username || u.password)
    fail('Configured conversation URL must be https://chatgpt.com/c/<id>');
  return u.origin + u.pathname.replace(/\/$/, '');
}
function normalizeUrl(url) {
  try { return conversationUrl(url); } catch { return ''; }
}
const activeFile=path.join(STORE,'active.json');
function conversationId(url) {
  const normalized=conversationUrl(url);
  const id=normalized.split('/').at(-1);
  if(!validId(id)) fail('ChatGPT conversation ID is not a valid UUID');
  return id;
}
async function activeState(defaultUrl) {
  try {
    const a=JSON.parse(await fs.readFile(activeFile,'utf8'));
    if(!a || typeof a!=='object') fail('Corrupt active conversation state');
    if(a.active_conversation_id!==null && !validId(a.active_conversation_id))
      fail('Corrupt active conversation ID');
    if(a.pending_new_marker!==null && a.pending_new_marker!==undefined && !validId(a.pending_new_marker))
      fail('Corrupt pending new chat token');
    return a;
  } catch(e) {
    if(e.code!=='ENOENT') throw e;
    // Backward-compatible migration from the original fixed settings.json.
    const id=conversationId(defaultUrl);
    const state={active_conversation_id:id,pending_new_marker:null,updated_at:now()};
    const old=await load();
    if(old && normalizeUrl(old.conversation_url)==='https://chatgpt.com/c/'+id)
      await storeJson(path.join(STORE,'conversations',id+'.json'),old);
    await storeJson(activeFile,state);
    return state;
  }
}
async function saveActive(state) {
  state.updated_at=now();
  await storeJson(activeFile,state);
}
async function loadForActive(active) {
  if(!active.active_conversation_id) {
    const latest=await load();
    return active.pending_new_marker && latest?.conversation_url==='https://chatgpt.com/' ? latest:null;
  }
  const id=active.active_conversation_id;
  try {
    return JSON.parse(await fs.readFile(path.join(STORE,'conversations',id+'.json'),'utf8'));
  } catch(e) { if(e.code!=='ENOENT') throw e; }
  const legacy=await load();
  return legacy && normalizeUrl(legacy.conversation_url)==='https://chatgpt.com/c/'+id ? legacy:null;
}
function activeInfo(active) {
  return {conversation_id:active.active_conversation_id||null,
    conversation_url:active.active_conversation_id?'https://chatgpt.com/c/'+active.active_conversation_id:null,
    awaiting_first_message:!!active.pending_new_marker};
}
function isBlocked(state) {return !!state && ['pending','sending','uncertain','preparing'].includes(state.status);}
async function preserveConversation(active,state) {
  if(!active.active_conversation_id || !state ||
     normalizeUrl(state.conversation_url)!=='https://chatgpt.com/c/'+active.active_conversation_id) return;
  await storeJson(path.join(STORE,'conversations',active.active_conversation_id+'.json'),state);
}
async function save(obj) {
  await storeJson(path.join(STORE,'latest.json'),obj);
  if(obj.conversation_url && normalizeUrl(obj.conversation_url)) {
    const id=conversationId(obj.conversation_url);
    await storeJson(path.join(STORE,'conversations',id+'.json'),obj);
  }
}
async function load() {
  try { return JSON.parse(await fs.readFile(path.join(STORE,'latest.json'),'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function acquireLock() {
  return fileLock(path.join(STORE,'lock'),'Another chatgpt_chat operation is running; retry read/status after it finishes');
}
async function imagePayloads(files) {
  if (!Array.isArray(files) || files.length > 20 || files.some(x=>typeof x !== 'string')) fail('images must be a list of up to 20 absolute paths');
  let bytes=0; const out=[]; const seen=new Set();
  for (const file of files) {
    if (!path.isAbsolute(file)) fail('Image path must be absolute');
    if(file.split(path.sep).some(part=>part.startsWith('.') && part.length>1)) fail('Hidden/private image path blocked');
    const resolved=await fs.realpath(file);
    const roots=await Promise.all(ROOTS.map(root=>fs.realpath(root).catch(()=>null)));
    if (!roots.some(root=>root && root!==path.parse(root).root && resolved.startsWith(root+path.sep))) fail('Image outside allowed workspace directories');
    if (resolved.split(path.sep).some(part=>part.startsWith('.') && part.length>1)) fail('Hidden/private image path blocked');
    const ext=path.extname(resolved).toLowerCase();
    if (!MIMES[ext]) fail('Only image attachments are supported');
    const handle=await fs.open(resolved,fsConstants.O_RDONLY|fsConstants.O_NOFOLLOW|fsConstants.O_NONBLOCK);
    try{
      // Resolve the opened descriptor, not a pathname that can be replaced
      // between validation and reading. Linux procfs is required for this guard.
      const actual=await fs.realpath('/proc/self/fd/'+handle.fd);
      if(actual!==resolved||!roots.some(root=>root&&actual.startsWith(root+path.sep)))
        fail('Image path changed during validation');
      const s=await handle.stat();
      if(!s.isFile() || s.size<=0 || s.size>MAX_FILE_BYTES) fail('Image size must be 1 byte to 25 MiB');
      bytes+=s.size; if(bytes>MAX_TOTAL_BYTES) fail('Images exceed 80 MiB total');
      const name=path.basename(resolved);
      if(seen.has(name)) fail('Image filenames must be unique in one request');
      seen.add(name);
      const buffer=Buffer.alloc(s.size);
      let read=0;
      while(read<buffer.length){
        const chunk=await handle.read(buffer,read,buffer.length-read,read);
        if(!chunk.bytesRead)break;
        read+=chunk.bytesRead;
      }
      if(read!==s.size || (await handle.stat()).size!==s.size)fail('Image changed while reading; retry explicitly');
      out.push({name,mimeType:MIMES[ext],buffer});
    }finally{await handle.close();}

  }
  return out;
}
async function getPage(browser,url,mayOpen) {
  const contexts=browser.contexts();
  if (!contexts.length) fail('CDP has no persistent browser context');
  const all=contexts.flatMap(c=>c.pages()).filter(p=>!p.isClosed());
  const matches=all.filter(p=>normalizeUrl(p.url())===url);
  if(matches.length>1) fail('Multiple tabs have the configured conversation; close the duplicates');
  if(matches.length) return matches[0];
  if(!mayOpen) return null;
  // Never hijack another tab, including a manually opened ChatGPT page.
  const p=await contexts[0].newPage();
  await p.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
  if(normalizeUrl(p.url())!==url) fail('Conversation navigation redirected (login or unavailable chat)');
  await p.locator('#prompt-textarea, [data-testid="composer-text-input"], [role="textbox"][aria-label="Ask ChatGPT"]').first().waitFor({state:'attached',timeout:20000});
  return p;
}
// Only observe the turn that belongs to this bridge request. A virtualized
// transcript may expose neither the newest turn nor the preceding turns.
async function chatSnapshot(page, request=null) {
  const target=request ? {
    activeTurnKey:request.activeTurnKey||null,
    baselineTurnKey:request.baselineTurnKey||null,
    preview:request.expectedTextPreview||'',
    expectedNames:request.expectedNames||[],
    baselineUsers:request.baselineUsers??null,
    baselineAssistants:request.baselineAssistants??null
  } : null;
  return await page.evaluate(target => {
    const norm=s=>String(s||'').replace(/\s+/g,' ').trim();
    // Long user messages include a UI-only Show more/less button in their
    // outer wrapper. Remove its rendered suffix only when the unique message
    // body and a separate, visible control prove that it is not authored text.
    const authoredUserText=user=>{
      const raw=(user?.innerText||'').trim();
      if(!user)return raw;
      const bodies=user.querySelectorAll('[data-user-message-bubble] [data-search-result-target]');
      if(bodies.length!==1)return raw;
      const body=bodies[0];
      const controls=[...user.querySelectorAll('[data-user-message-bubble] button')].filter(button=>
        !body.contains(button) && button.getClientRects().length>0 &&
        /^(show more|show less|mostrar mais|mostrar menos)$/i.test((button.innerText||'').trim()));
      if(controls.length!==1)return raw;
      const label=controls[0].innerText.trim();
      if(!raw.endsWith(label))return raw;
      const before=raw.slice(0,-label.length);
      if(!/\s$/.test(before))return raw;
      const text=before.trimEnd(),authored=(body.innerText||'').trim();
      if(!authored || !norm(text).endsWith(norm(authored)))return raw;
      return text;
    };

    const matchesUser=(raw,prefix,files)=>{
      const text=norm(raw),needle=norm(prefix);
      if(!needle)return false;
      if(text.startsWith(needle))return true;
      if(!Array.isArray(files)||!files.length)return false;
      const pos=text.indexOf(needle);
      if(pos<=0||pos>300)return false;
      let header=text.slice(0,pos).trim();
      for(const filename of files){
        const name=norm(filename);
        if(!name||!header.includes(name))return false;
        header=header.replace(name,' ').trim();
      }
      return /^(?:(?:Document|File|Image|PDF|Video|Audio|Documento|Arquivo|Imagem|Planilha|Spreadsheet|Text)\s*)*$/i.test(header);
    };
    const turns=[...document.querySelectorAll('[data-turn-key]')];
    if(turns.length) {
      const latest=turns.at(-1);
      const key=t=>t?.getAttribute('data-turn-key')||null;
      let turn=latest;
      if(target) {
        turn=null;
        if(target.activeTurnKey) {
          turn=turns.find(t=>key(t)===target.activeTurnKey)||null;
        }
        // Stable turn keys can vanish when a huge transcript is rehydrated.
        // Fallback only to one uniquely identifiable original user turn.
        if(!turn && target.preview) {
          const prefix=norm(target.preview).slice(0,40);
          // Prefer a turn following the pre-send baseline; never guess based
          // on the last assistant message in an unrelated turn.
          const baseline=turns.findIndex(t=>key(t)===target.baselineTurnKey);
          const candidates=baseline>=0?turns.slice(baseline+1):turns;
          const found=candidates.filter(t=>{
            const user=t.querySelector('[class~="group/user-message"]');
            const body=norm(authoredUserText(user));
            return body && matchesUser(body,prefix,target.expectedNames);
          });
          turn=found.length===1?found[0]:null;
        } else if(!turn && target.baselineTurnKey!==null) {
          const baseline=turns.findIndex(t=>key(t)===target.baselineTurnKey);
          const following=baseline>=0?turns.slice(baseline+1):[];
          turn=following.length===1?following[0]:null;
        } else if(!turn && turns.length===1) {
          turn=turns[0];
        }
      }
      if(!turn) return {mode:'turns',targetMissing:true,
        latestTurnKey:key(latest),lastTurnKey:null,lastHasUser:false,
        generating:false};
      const user=turn.querySelector('[class~="group/user-message"]');
      const assistant=turn.querySelector('[data-chatgpt-selection-message-id]');
      const md=[...turn.querySelectorAll('[data-markdown-copy]')];
      const dil=[...turn.querySelectorAll('[data-dil-message-id]')];
      const segments=md.length?md:dil;
      const body=(assistant?.innerText||segments.map(el=>el.innerText||'').join('\n\n')).trim();
      const lifecycle=turn.querySelector('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state')||null;
      const stop=!!document.querySelector('button[aria-label="Stop"],button[aria-label="Stop generating"],button[aria-label="Parar de gerar"],button[data-testid="stop-button"]');
      return {mode:'turns',lastTurnKey:key(turn),latestTurnKey:key(latest),
        targetMissing:false,lastHasUser:!!user,
        lastUserText:authoredUserText(user),lastAssistant:body?{text:body}:null,
        lastTurnState:lifecycle,
        hasMore:[...turn.querySelectorAll('button')].some(btn=>
          /^(show more|mostrar mais)$/i.test((btn.innerText||btn.getAttribute('aria-label')||'').trim()) && !btn.disabled),
        generating:stop||(lifecycle!==null&&lifecycle!=='complete')};
    }
    const users=[...document.querySelectorAll('[data-message-author-role="user"]')];
    const assistants=[...document.querySelectorAll('[data-message-author-role="assistant"]')];
    const stop=!!document.querySelector('button[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="Parar de gerar"],button[aria-label="Stop streaming"]');
    const loading=!!document.querySelector('[data-testid="conversation-loading"],[data-testid="result-streaming"]');
    const userIndex=target?.baselineUsers!=null?target.baselineUsers:users.length-1;
    const assistantIndex=target?.baselineAssistants!=null?target.baselineAssistants:assistants.length-1;
    const foundAssistant=assistants[assistantIndex]||null;
    return {mode:'legacy',users:users.length,assistants:assistants.length,
      lastUserText:(users[userIndex]?.innerText||'').trim(),
      lastAssistant:foundAssistant?{text:foundAssistant.innerText||''}:null,
      generating:stop||loading};
  },target);
}

// DOM-only navigation for long/virtualized chats. Never opens a new message,
// never submits and only expands Show more controls inside the target turn.
async function ensureTargetMaterialized(page,state=null) {
  let expanded=0;
  for(let attempt=0;attempt<3;attempt++) {
    const result=await page.evaluate(request=>{
      const turns=[...document.querySelectorAll('[data-turn-key]')];
      const key=t=>t?.getAttribute('data-turn-key')||null;
      const norm=s=>String(s||'').replace(/\s+/g,' ').trim();
      const matchesUser=(raw,prefix,files)=>{
      const text=norm(raw),needle=norm(prefix);
      if(!needle)return false;
      if(text.startsWith(needle))return true;
      if(!Array.isArray(files)||!files.length)return false;
      const pos=text.indexOf(needle);
      if(pos<=0||pos>300)return false;
      let header=text.slice(0,pos).trim();
      for(const filename of files){
        const name=norm(filename);
        if(!name||!header.includes(name))return false;
        header=header.replace(name,' ').trim();
      }
      return /^(?:(?:Document|File|Image|PDF|Video|Audio|Documento|Arquivo|Imagem|Planilha|Spreadsheet|Text)\s*)*$/i.test(header);
    };
      let turn=null;
      if(request?.activeTurnKey)
        turn=turns.find(t=>key(t)===request.activeTurnKey)||null;
      // A recycled/virtualized turn key must not prevent a unique text match.
      if(!turn && request?.expectedTextPreview) {
        const prefix=norm(request.expectedTextPreview).slice(0,40);
        const after=turns.findIndex(t=>key(t)===request.baselineTurnKey);
        const matches=(after>=0?turns.slice(after+1):turns).filter(t=>{
          const u=t.querySelector('[class~="group/user-message"]');
          return !!u && matchesUser(u.innerText,prefix,request.expectedNames);
        });
        if(matches.length===1)turn=matches[0];
      } else if(!request) turn=turns.at(-1)||null;
      else if(!turn && request.baselineTurnKey) {
        const at=turns.findIndex(t=>key(t)===request.baselineTurnKey);
        const newer=at>=0?turns.slice(at+1):[];
        if(newer.length===1)turn=newer[0];
      }
      // Find an actual scroll container; document.body.scrollTo alone is
      // ineffective in ChatGPT's nested transcript viewport.
      const scrollerFrom=(node)=>{
        for(let el=node;el;el=el.parentElement) {
          const css=getComputedStyle(el);
          if(/auto|scroll/.test(css.overflowY) && el.scrollHeight>el.clientHeight+16)
            return el;
        }
        return document.scrollingElement;
      };
      if(!turn) {
        const root=document.querySelector('[class*="transcriptContent"]')||turns.at(-1)||document.querySelector('main');
        const scroller=scrollerFrom(root);
        if(scroller) scroller.scrollTop=scroller.scrollHeight;
        return {found:false,expanded:0};
      }
      const scroller=scrollerFrom(turn);
      if(scroller && (turn.getBoundingClientRect().bottom>innerHeight || turn.getBoundingClientRect().top<0))
        turn.scrollIntoView({block:'end',behavior:'instant'});
      const buttons=[...turn.querySelectorAll('button')].filter(btn=>{
        const t=norm(btn.innerText||btn.getAttribute('aria-label')||'');
        return /^(show more|mostrar mais)$/i.test(t) && !btn.disabled;
      });
      const max=Math.min(buttons.length,4);
      for(let i=0;i<max;i++)buttons[i].click();
      return {found:true,expanded:max};
    },state?{activeTurnKey:state.activeTurnKey||null,
      baselineTurnKey:state.baselineTurnKey||null,
      expectedTextPreview:state.expectedTextPreview||'',
      expectedNames:state.expectedNames||[]}:null);
    expanded+=result.expanded;
    if(!result.expanded && result.found)break;
    await sleep(result.expanded?220:200);
  }
  return {expanded};
}

// On a timeout, a user message may already have been submitted successfully.
// Read-only reconciliation requires a new turn plus matching user content.
// Do not clear uncertainty merely because some assistant reply is visible.
async function recoverUncertain(page,state,{persist=true}={}) {
  if(!['uncertain','sending'].includes(state?.status) || !state?.dispatchAttempted) return state;
  await ensureTargetMaterialized(page,state);
  const snap=await chatSnapshot(page,state);
  if(!verifiedSubmission(state,snap))return state;
  const result={...state,status:'pending',sentAt:state.sentAt||now(),
    activeTurnKey:snap.mode==='turns'?snap.lastTurnKey:state.activeTurnKey,
    recoveredFromUncertain:true,checkedAt:now()};
  delete result.error;
  if(persist)await save(result);
  return result;
}

async function responseStatus(page,state,mode) {
  await ensureTargetMaterialized(page,state);
  const snap=await chatSnapshot(page,state);
  if(snap.mode==='turns') {
    if(snap.targetMissing || !snap.lastTurnKey || snap.lastTurnKey===state.baselineTurnKey || !snap.lastHasUser)
      return {...state,status:'pending',observedAssistant:false,checkedAt:now(),
        waitingForTurn:!!snap.targetMissing};
    if(!verifiedSubmission(state,snap))
      return {...state,status:'uncertain',error:'Observed user turn does not match the dispatched request'};
    const common={...state,activeTurnKey:snap.lastTurnKey,waitingForTurn:false,checkedAt:now()};
    if(!snap.lastAssistant?.text.trim()) return {...common,status:'pending',observedAssistant:false};
    const body=snap.lastAssistant.text;
    const changed=body !== (state.lastSeenText||'');
    const stableSince=changed?Date.now():(state.stableSince||Date.now());
    const progress={...common,lastSeenText:body,stableSince,observedAssistant:true};
    if(snap.generating || snap.hasMore || (snap.lastTurnState!==null&&snap.lastTurnState!=='complete') || Date.now()-stableSince<5000)
      return {...progress,status:'pending'};
    return {...progress,status:'completed',response:body,completedAt:now()};
  }
  // A reloaded ChatGPT shell can render no transcript at all. Absence of
  // history is NOT evidence that a previously dispatched send was lost.
  if(snap.users===0 && snap.assistants===0)
    return {...state,status:'pending',observedAssistant:false,waitingForTurn:true,checkedAt:now()};
  if(snap.users < state.baselineUsers+1) return {...state,status:'uncertain',error:'Sent message is not visible; cannot safely resend'};
  if(!verifiedSubmission(state,snap))
    return {...state,status:'uncertain',error:'Observed user message does not match the dispatched request'};
  if(snap.assistants < state.baselineAssistants+1 || !snap.lastAssistant || !snap.lastAssistant.text.trim())
    return {...state,status:'pending',observedAssistant:false,checkedAt:now()};
  const body=snap.lastAssistant.text;
  const changed=body !== (state.lastSeenText||'');
  const stableSince=changed?Date.now():(state.stableSince||Date.now());
  const finished=!snap.generating && Date.now()-stableSince>=5000;
  const common={...state,checkedAt:now(),lastSeenText:body,stableSince};
  if(!finished) return {...common,status:'pending',observedAssistant:true};
  if(snap.users!==state.baselineUsers+1)
    return {...common,status:'uncertain',error:'Conversation changed outside the bridge while awaiting a reply'};
  return {...common,status:'completed',response:body,completedAt:now(),observedAssistant:true};
}
async function attachImages(page,payloads) {
  if(!payloads.length) return;
  // Proven method for remote Chromium: Playwright transports bytes through CDP.
  const inputs=page.locator('input[type="file"]');
  const n=await inputs.count();
  let index=-1;
  for(let i=0;i<n;i++) {
    const a=await inputs.nth(i).evaluate(el=>({multiple:el.multiple,disabled:el.disabled,accept:el.accept,aria:el.getAttribute('aria-label')||''}));
    if(!a.disabled && (payloads.length===1 || a.multiple) && (a.aria==='Attach files'||a.accept.includes('image'))) {index=i;break;}
  }
  if(index<0) fail('ChatGPT image file input not found or disabled');
  const names=payloads.map(p=>p.name);
  const existing=await page.locator('button[aria-label^="Remove "]').evaluateAll(els=>els.map(el=>el.getAttribute('aria-label')));
  if(names.some(x=>existing.includes('Remove '+x))) fail('Composer already contains an image with the same filename');
  await inputs.nth(index).setInputFiles(payloads,{timeout:30000});
  await page.waitForFunction(names=>names.every(name=>[...document.querySelectorAll('button[aria-label]')].some(b=>b.getAttribute('aria-label')==='Remove '+name)),names,{timeout:20000});
}
// Native CDP insertText is significantly more reliable than Playwright fill()
// for long ProseMirror drafts. Serialize block paragraphs faithfully; innerText
// adds extra layout newlines and cannot be used for byte-identical validation.
const EDITORS=[
 '[role="textbox"][aria-label="Ask ChatGPT"][contenteditable="true"]',
 '[role="textbox"][aria-label^="New chat in "][contenteditable="true"]',
 '[data-testid="composer-text-input"][contenteditable="true"]',
 '#prompt-textarea',
 '[contenteditable="true"][data-placeholder]'
];
async function getComposer(page) {
 const deadline=Date.now()+20000;
 do{
   for(const selector of EDITORS) {
     const loc=page.locator(selector);
     if(await loc.count()===1 && await loc.isVisible() && await loc.isEditable())return loc;
   }
   if(Date.now()>=deadline)break;
   await page.waitForTimeout(250);
 }while(true);
 fail('ChatGPT message composer not found or not editable after hydration');
}
async function composerText(editor) {
 return await editor.evaluate(el=>{
   if(!(el.textContent||'').trim())return '';
   const leaf=(n)=>{
     if(n.nodeType===3)return n.textContent||'';
     if(n.nodeType!==1)return '';
     if(n.tagName==='BR')return n.classList.contains('ProseMirror-trailingBreak') || n.parentElement?.childNodes.length===1 ? '' : '\n';
     return [...n.childNodes].map(leaf).join('');
   };
   const blocks=[...el.childNodes];
   return blocks.map(leaf).join('\n');
 });
}
// Only a bridge-owned, unsent landing tab can discard a proven, already
// submitted text draft. Never overwrite an existing conversation's composer.
async function recoverCompletedLandingDraft(page,marker,expectedUrl,editor){
 const owned=async()=>{
   const url=new URL(expectedUrl);
   const root=url.pathname==='/'&&/^chatgpt-bridge-new:[a-f0-9-]{36}$/i.test(marker);
   const project=/^\/g\/g-p-[a-f0-9]{32}(?:-[a-z0-9-]+)?\/project\/?$/i.test(url.pathname)&&
     /^chatgpt-bridge-v07:[a-f0-9-]{36}$/i.test(marker);
   return (root||project)&&url.origin==='https://chatgpt.com'&&!url.search&&!url.hash&&
     page.url()===expectedUrl&&await page.evaluate(()=>window.name)===marker;
 };
 const text=await composerText(editor);
 if(!text)return false;
 if(!marker||!await owned()||(await visibleAttachments(page)).length)
   fail('Composer contains a foreign text draft; no message sent');
 const provenance=await draftProvenance(text);
 if(provenance.blocked)fail('Composer draft matches an unresolved bridge request; no message sent');
 // Confirm the source in the currently authenticated browser, even with an
 // exact local digest: the CDP endpoint itself is not an account identity.
 // Older receipts must also match the exact original rendered text.
 const candidate=provenance.exact||provenance.candidates[0];
 const receipt=candidate&&await verifyCompletedSource(page,candidate,text)?candidate:null;
 if(!receipt)fail('Composer contains a foreign text draft; no message sent');
 if(!await owned()||(await visibleAttachments(page)).length||await composerText(editor)!==text)
   fail('Composer changed during draft recovery; no message sent');
 // Preserve a local audit reference to the original completed receipt.
 // The exact text is already available in that conversation; do not duplicate it.
 await storeJson(path.join(STORE,'draft-recovery',crypto.randomUUID()+'.json'),{
   request_id:receipt.request_id,source:sourceConversation(receipt),digest:rawDraftDigest(text),recovered_at:now()
 });
 if(!await owned()||(await visibleAttachments(page)).length||await composerText(editor)!==text)
   fail('Composer changed during draft recovery; no message sent');
 await editor.fill('',{timeout:8000});
 await page.waitForTimeout(250);
 if(await composerText(editor)!=='')fail('Completed bridge draft was restored by the UI; no message sent');
 return true;
}
async function verifyCompletedSource(page,receipt,text){
 const url=sourceConversation(receipt);if(!url)return false;
 const matches=p=>{
  try{
   const actual=new URL(p.url()),target=new URL(url);
   if(actual.origin!==target.origin||actual.search||actual.hash)return false;
   if(actual.pathname===target.pathname)return true;
   const m=target.pathname.match(/^\/g\/(g-p-[a-f0-9]{32})\/c\/([a-f0-9-]{36})$/i);
   return !!m&&new RegExp('^/g/'+m[1]+'(?:-[a-z0-9-]+)?/c/'+m[2]+'/?$','i').test(actual.pathname);
  }catch{return false;}
 };
 const exact=receipt.expectedRawTextDigest===rawDraftDigest(text);
 const verified=snap=>verifiedSubmission(receipt,snap)&&(exact||snap.lastUserText===text);
 const context=page.context();
 const existing=context.pages().filter(p=>p!==page&&!p.isClosed()&&matches(p));
 let probe;
 try{
  if(existing.length===1){
   const snap=await chatSnapshot(existing[0],receipt);
   if(verified(snap))return true;
  }
  // Use a disposable read-only tab, never modify another conversation's editor.
  probe=await context.newPage();
  await probe.goto(url,{waitUntil:'domcontentloaded',timeout:12000});
  if(!matches(probe))return false;
  await probe.locator('[data-turn-key],[data-message-author-role="user"]').first().waitFor({state:'attached',timeout:8000});
  await ensureTargetMaterialized(probe,receipt);
  const snap=await chatSnapshot(probe,receipt);
  return matches(probe)&&verified(snap);
 }catch{return false;}
 finally{if(probe)await probe.close().catch(()=>{});}
}
async function typeAndSend(page,text,onDispatch,options={}) {
 const editor=await getComposer(page);
 const existing=await composerText(editor);
 const permitRecover=options.recoverOwnDraft===true;
 if(text) {
   if(existing) {
     if(!permitRecover||existing!==text)
       fail('Composer contains a foreign draft; refusing to overwrite or send');
   }
   if(existing!==text) {
     await editor.focus();
     // Native Chromium insertion delivers the whole text as one input rather
     // than Playwright's fill action and preserves newline structure in TipTap.
     await page.keyboard.insertText(text);
   }
   // Give React one small render cycle before validating the final draft.
   await page.waitForTimeout(120);
   const actual=await composerText(editor);
   if(actual!==text) fail('Composer content differs from requested text; NOT SENT. Draft retained for safe recovery');
 } else if(existing) {
   fail('Composer has text but this request did not authorize it');
 }
 const selectors=['button[aria-label="Send"][type="submit"]','button[data-testid="send-button"]','button[aria-label="Send prompt"]','button[aria-label="Send message"]','button[aria-label="Enviar mensagem"]'];
 let send;let selector;
 for(const s of selectors) {const l=page.locator(s);if(await l.count()===1){send=l;selector=s;break;}}
 if(!send) fail('ChatGPT Send button not found; verified draft may remain in composer');
 await send.waitFor({state:'attached',timeout:20000});
 await page.waitForFunction(s=>{const b=document.querySelector(s);return b && !b.disabled && b.getAttribute('aria-disabled')!=='true';},selector,{timeout:20000}).catch(async()=>{
    if(await send.isDisabled()) fail('Send button remained disabled (attachment still processing?)');
 });
 // Recheck immediately before dispatch to catch UI edits or stale DOM swaps.
 if(await composerText(editor)!==text) fail('Composer changed before Send; NOT SENT');
 const checkAttachments=async()=>{
   if(!Array.isArray(options.expectedNames))return;
   const actual=await visibleAttachments(page);
   const expected=[...options.expectedNames].sort();
   if(JSON.stringify([...actual].sort())!==JSON.stringify(expected))
     fail('Composer attachment set changed before Send; NOT SENT');
 };
 await checkAttachments();
 const expectedUrl=options.expectedUrl||page.url();
 if(page.url()!==expectedUrl)fail('Conversation navigation changed before Send; NOT SENT');
 // Avoid Wayland Playwright click hang; record intent BEFORE the single DOM click.
 if(onDispatch) await onDispatch();
 if(await composerText(editor)!==text)fail('Composer changed while dispatch was being persisted; NOT SENT');
 await checkAttachments();
 const enabled=await send.evaluate((b,expected)=>{
   if(location.href!==expected||b.disabled||b.getAttribute('aria-disabled')==='true'||!b.isConnected)return false;
   b.click();return true;
 },expectedUrl);
 if(!enabled) fail('Send button disabled at dispatch time');
}

async function sendRequest(page,args,url,previous,marker=null) {
 return withComposerDispatch(()=>sendRequestLocked(page,args,url,previous,marker));
}
async function sendRequestLocked(page,args,url,previous,marker) {
  if(typeof args.text!=='string' || args.text.length>50000) fail('text must be a string up to 50k characters');
  if(!args.text.trim() && (!args.images || !args.images.length) && !args.use_attached) fail('Provide text, images, or use_attached=true');
  if(args.use_attached && args.images?.length) fail('Cannot mix images with use_attached in one request');
  const prev=previous===undefined?await load():previous;
  if(prev && ['pending','sending','uncertain','preparing'].includes(prev.status)) fail('Previous request is still pending/uncertain; read/status it before sending again');
  const payloads=await imagePayloads(args.images||[]);
  await page.locator('#prompt-textarea, [data-testid="composer-text-input"], [role="textbox"][aria-label="Ask ChatGPT"]').first().waitFor({state:'attached',timeout:20000});
  const snap=await chatSnapshot(page);
  if(snap.generating) fail('ChatGPT is still responding to another message; wait before sending');
  const editor=await getComposer(page);
  if(await composerText(editor)){
    if(url!=='https://chatgpt.com/'||!marker)fail('Composer contains an existing text draft; resolve it manually before sending');
    await recoverCompletedLandingDraft(page,'chatgpt-bridge-new:'+marker,url,editor);
  }
  const attached=await visibleAttachments(page);
  if(args.use_attached) {
    if(!attached.length) fail('use_attached=true but no ready attachments exist in active chat');
    if(attached.length>20) fail('Too many pre-attached files');
  } else if(attached.length) {
    fail('Composer has pre-attached files. Send intentionally with use_attached=true or clear manually');
  }
  const initialPageUrl=page.url();
  const state={request_id:crypto.randomUUID(),conversation_url:url,status:'preparing',createdAt:now(),
    baselineUsers:snap.users??0,baselineAssistants:snap.assistants??0,baselineTurnKey:snap.lastTurnKey||null,
    imageCount:payloads.length+attached.length,attachedNames:attached,
    expectedNames:[...attached,...payloads.map(p=>p.name)],
    expectedTextDigest:args.text.trim()?textDigest(args.text):null,
    expectedRawTextDigest:args.text?rawDraftDigest(args.text):null,
    expectedTextPreview:args.text.trim()?normalizedText(args.text).slice(0,128):null,
    dispatchAttempted:false,checkedAt:now()};
  await save(state);
  try {
    if(payloads.length) await attachImages(page,payloads);
    if(args.use_attached) {
      const current=await visibleAttachments(page);
      if(current.length!==attached.length || attached.some((name,i)=>name!==current[i]))
        fail('Composer attachments changed before sending; no submission performed');
    }
    await typeAndSend(page,args.text,async()=>{state.status='sending';state.dispatchAttempted=true;await save(state);},{expectedNames:state.expectedNames,expectedUrl:initialPageUrl});
    try {
      const observed=await chatSnapshot(page);
      if(observed.mode==='turns' && observed.lastTurnKey!==state.baselineTurnKey && observed.lastHasUser) {
        const matches=state.expectedTextDigest ? matchesObservedUser(state,observed.lastUserText) :
          matchesAttachmentChips(observed.lastUserText,state.expectedNames);
        if(matches) {state.activeTurnKey=observed.lastTurnKey;await save(state);}
      }
    } catch { /* navigation may briefly remove the turn */ }
    if(url==='https://chatgpt.com/') {
      // A first send navigates / -> /c/<uuid>. Waiting for the old page's turn
      // can time out even though the message was successfully submitted.
      await page.waitForURL(u=>normalizeUrl(u.href)!=='',{timeout:30000});
    } else {
      await page.waitForFunction(baseline=>{
        const turns=[...document.querySelectorAll('[data-turn-key]')];
        if(turns.length) {
          const latest=turns.at(-1);
          return latest.getAttribute('data-turn-key')!==baseline.turnKey &&
            !!latest.querySelector('[class~="group/user-message"]');
        }
        return document.querySelectorAll('[data-message-author-role="user"]').length>baseline.users;
      },{turnKey:snap.lastTurnKey||null,users:snap.users??0},{timeout:18000});
    }
    state.status='pending';state.sentAt=now();await save(state);
    return state;
  } catch(e) {
    // A click may have been dispatched before a timeout: DO NOT retry automatically.
    state.status=state.status==='sending'?'uncertain':'failed';
    state.error=err(e);await save(state);
    if(state.status==='uncertain') {
      try {state=await recoverUncertain(page,state);} catch { /* do not assume delivery */ }
    }
    return state;
  }
}
async function pendingPage(browser,token,mayOpen=true) {
  const contexts=browser.contexts();
  if(!contexts.length) fail('CDP browser context unavailable');
  const pages=contexts.flatMap(c=>c.pages()).filter(p=>!p.isClosed());
  const marked=[];
  for (const p of pages) {
    if(!p.url().startsWith('https://chatgpt.com/')) continue;
    try {
      if(await p.evaluate(()=>window.name)==='chatgpt-bridge-new:'+token) marked.push(p);
    }catch{}
  }
  if(marked.length>1) fail('Multiple browser tabs use the same pending-chat marker');
  if(marked.length===1) return marked[0];
  if(!mayOpen) return null;
  // Browser was restarted before the first message: recover an empty new tab.
  const page=await contexts[0].newPage();
  try {
    await page.goto('https://chatgpt.com/',{waitUntil:'domcontentloaded',timeout:30000});
    await page.locator('[role="textbox"][aria-label="Ask ChatGPT"],#prompt-textarea,[data-testid="composer-text-input"]').first().waitFor({state:'attached',timeout:20000});
    if(new URL(page.url()).pathname!=='/') fail('New chat redirected before the first message');
    await page.evaluate(value=>{window.name=value},'chatgpt-bridge-new:'+token);
    return page;
  } catch(e) {await page.close().catch(()=>{});throw e;}
}
async function finalizeNewChat(page,active,state) {
  try {
    await page.waitForURL(u=>normalizeUrl(u.href)!=='',{timeout:30000});
    const id=conversationId(page.url());
    const next={active_conversation_id:id,pending_new_marker:null,updated_at:now()};
    // State must point to the new ID before the active pointer changes.
    state.conversation_url='https://chatgpt.com/c/'+id;
    await save(state);
    await saveActive(next);
    return {active:next,state};
  } catch(e) {
    // Never resend the first message; preserve pending marker for inspection.
    state.status='uncertain';
    state.error='Message submitted, but new chat ID could not be established: '+err(e);
    await save(state);
    return {active,state};
  }
}
async function recoverPendingCreation(browser,active,state) {
  // Recovery is intentionally read-only in the browser. Never resend on timeout.
  if(!active.pending_new_marker || !state ||
     state.conversation_url!=='https://chatgpt.com/' ||
     !['uncertain','sending','pending','preparing'].includes(state.status)) return null;
  const page=await pendingPage(browser,active.pending_new_marker,false);
  if(!page || !normalizeUrl(page.url())) return null;
  const snap=await chatSnapshot(page);
  const submitted=state.dispatchAttempted && verifiedSubmission(state,snap);
  if(!submitted) return null;
  state.status='pending';
  state.sentAt=state.sentAt||now();
  delete state.error;
  const result=await finalizeNewChat(page,active,state);
  return {...result,page};
}
async function main({action,args}) {
  const cdp=process.env.BROWSER_CDP_URL;
  if(!cdp) fail('No browser.cdp_url configured');
  const defaultUrl=process.env.CHATGPT_CONVERSATION_URL||'';
  const sessionId=process.env.HERMES_CHATGPT_SESSION_ID||'';
  if(sessionId) {
    const {loadSessionBinding,runSessionBound}=await import('./session_binding.mjs');
    const bound=!!(await loadSessionBinding(sessionId));
    const initial=!bound&&['ask','send','new_chat'].includes(action)&&
      !!(args.project||args.project_id)&&!args.route;
    if(['bind_project','unbind_project'].includes(action)||bound||initial)
      return await runSessionBound({action,args,cdp,sessionId});
    if(args.request_id && !args.project && !args.project_id && !args.route &&
       validId(args.request_id) && await fs.stat(path.join(STORE,'routes-v07','receipts',args.request_id+'.json')).then(()=>true).catch(()=>false))
      fail('Bind the owning Project/session or supply an explicit authorized route before reading a routed receipt');
  } else if(['bind_project','unbind_project'].includes(action))
    fail('Hermes session context required to persist a Project binding');
  // Project routing is independent of the legacy active conversation.
  // request_id without a Project may resolve via the isolated receipt index.
  const routed=action==='list_projects'||!!args.project||!!args.project_id||!!args.route||
    (['read','status'].includes(action)&&validId(args.request_id)&&
     await fs.stat(path.join(STORE,'routes-v07','receipts',args.request_id+'.json')).then(()=>true).catch(()=>false));
  if(routed){
    const {runRouted}=await import('./project_router.mjs');
    return await runRouted({action,args,cdp,defaultUrl});
  }
  if(!defaultUrl) fail('Legacy conversation mode requires conversation_url in settings.json');
  conversationUrl(defaultUrl);
  if(['ask','send','new_chat'].includes(action)) {
    if(args.text===undefined) args.text='';
    if(typeof args.text!=='string'||args.text.length>50000) fail('text must be a string up to 50000 characters');
    if(args.images===undefined) args.images=[];
    if(!Array.isArray(args.images)) fail('images must be an array');
    if(args.use_attached!==undefined && typeof args.use_attached!=='boolean') fail('use_attached must be a boolean');
    if(action==='new_chat' && args.use_attached) fail('new_chat cannot reuse another conversation composer');
  }
  // Nonblocking reads never initialize or mutate state while a writer owns it.
  let release;
  if(action==='read'||action==='status') {
    release=await tryFileLock(path.join(STORE,'lock'));
    if(!release){
      const active=JSON.parse(await fs.readFile(activeFile,'utf8'));
      const current=await loadForActive(active);
      if(args.request_id && (!validId(args.request_id)||current?.request_id!==args.request_id))
        fail('Unknown request ID for the selected conversation');
      emit({...visible(current,action),...activeInfo(active),success:!['failed','uncertain'].includes(current?.status),note:'Another bridge operation is running; showing the last committed result'});
      return;
    }
  }else release=await acquireLock();
  let browser;
  try {
    let active=await activeState(defaultUrl);
    let state=await loadForActive(active);
    const info=()=>activeInfo(active);
    if(action==='switch_chat') {
      if(isBlocked(state)) fail('Cannot switch while the current conversation has a pending or uncertain response');
      const id=args.conversation_id;
      if(!validId(id)) fail('switch_chat requires a valid conversation_id (UUID)');
      const url='https://chatgpt.com/c/'+id;
      // Check actual browser access before saving a new active ID.
      browser=await chromium.connectOverCDP(cdp,{timeout:15000});
      const page=await getPage(browser,url,true);
      await page.waitForFunction(()=>document.querySelectorAll('[data-turn-key],[data-message-author-role="user"]').length>0,null,{timeout:15000})
        .catch(()=>fail('Conversation is inaccessible or has no messages; active conversation unchanged'));
      await preserveConversation(active,state);
      active={active_conversation_id:id,pending_new_marker:null};
      await saveActive(active);
      emit({success:true,status:'switched',...info()});
      return;
    }
    if(action==='new_chat') {
      if(isBlocked(state)) fail('Cannot create a new chat while the current reply is pending or uncertain');
      browser=await chromium.connectOverCDP(cdp,{timeout:15000});
      const marker=crypto.randomUUID();
      const page=await pendingPage(browser,marker);
      // Avoid losing the pending conversation by recording the tab before sending.
      await preserveConversation(active,state);
      active={active_conversation_id:null,pending_new_marker:marker};
      await saveActive(active);
      if(!args.text.trim()&&!args.images.length) {
        emit({success:true,status:'awaiting_first_message',...info(),
          note:'A new empty chat has no conversation ID yet. The first ask/send will create and automatically persist its ID.'});
        return;
      }
      // First user message also creates the new conversation.
      state=await sendRequest(page,args,'https://chatgpt.com/',null,active.pending_new_marker);
      if(state.status!=='pending'){
        emit({...visible(state,'new_chat'),success:false,...info()});return;
      }
      ({state,active}=await finalizeNewChat(page,active,state));
      emit({...visible(state,'new_chat'),success:state.status==='pending',...info()});
      return;
    }
    if(['read','status'].includes(action)) {
      if(active.pending_new_marker) {
        if(state && state.conversation_url==='https://chatgpt.com/' &&
           ['uncertain','sending','pending','preparing'].includes(state.status)) {
          browser=await chromium.connectOverCDP(cdp,{timeout:15000});
          const recovered=await recoverPendingCreation(browser,active,state);
          if(!recovered) {
            emit({...visible(state,action),success:false,...info(),
              note:'New-chat submission is not verified. Inspect the marked browser tab; never resend blindly.'});
            return;
          }
          ({state,active}=recovered);
        } else {
          emit({success:true,status:'awaiting_first_message',request_id:null,...info()});return;
        }
      }
      if(!state) {emit({success:true,status:'idle',request_id:null,...info()});return;}
      if(args.request_id && (!validId(args.request_id)||args.request_id!==state.request_id))
        fail('Unknown request ID for the selected conversation');
      if(['uncertain','sending'].includes(state.status)) {
        browser=await chromium.connectOverCDP(cdp,{timeout:15000});
        const recoveryPage=await getPage(browser,'https://chatgpt.com/c/'+active.active_conversation_id,false);
        if(recoveryPage) {
          state=await recoverUncertain(recoveryPage,state);
        }
        if(state.status==='uncertain') {
          emit({...visible(state,action),success:false,...info(),
            note:'Submission could not be confirmed; inspect the browser rather than resending'});
          return;
        }
      }
      if(['failed','completed','uncertain','preparing'].includes(state.status)) {
        emit({...visible(state,action),success:state.status!=='failed',...info()});return;
      }
    }
    browser=await chromium.connectOverCDP(cdp,{timeout:15000});
    const newPending=!!active.pending_new_marker;
    const url=newPending?'https://chatgpt.com/':'https://chatgpt.com/c/'+active.active_conversation_id;
    const page=newPending?await pendingPage(browser,active.pending_new_marker):
      await getPage(browser,url,['ask','send'].includes(action));
    if(!page) {emit({success:true,...visible(state,action),...info(),note:'Conversation tab closed; reopen it to refresh pending state'});return;}
    if(['ask','send'].includes(action)) {
      state=await sendRequest(page,args,url,state,newPending?active.pending_new_marker:null);
      if(state.status==='pending' && newPending)
        ({state,active}=await finalizeNewChat(page,active,state));
      if(state.status!=='pending'||action==='send'){
        emit({...visible(state,action),success:state.status==='pending',...info()});
        return;
      }
    }
    if(!state||!['pending','sending'].includes(state.status)) {
      emit({...visible(state,action),success:true,...info()});return;
    }
    const deadline=Date.now()+(action==='ask'?Number(process.env.CHATGPT_ASK_WAIT_MS||150000):0);
    do {
      state=await responseStatus(page,state,action);
      await save(state);
      if(['completed','uncertain'].includes(state.status))break;
      if(action!=='ask'||Date.now()>deadline)break;
      await sleep(2000);
    }while(true);
    emit({...visible(state,action),success:state.status!=='failed',...info()});
  }finally{if(browser)await browser.close().catch(()=>{});await release();}
}
function visible(state,action) {
  if(!state) return {status:'idle',request_id:null};
  const res={status:state.status,request_id:state.request_id,
    created_at:state.createdAt,sent_at:state.sentAt||null,completed_at:state.completedAt||null};
  // Omit null/empty errors: Hermes treats any string JSON containing
  // an 'error' key as a failed tool call, even if status is completed.
  if(state.error) res.error=state.error;
  if(state.status==='completed' && (action==='ask'||action==='read')) res.response=state.response;
  if(state.recoveredFromUncertain) res.recovered_from_uncertain=true;
  if(state.recoveredFromDetached) res.recovered_from_detached=true;
  if(state.status==='pending') {
    res.hint='Use action=read to retrieve the reply when ready; do not resend the request';
    if(state.waitingForTurn)res.waiting_for_turn=true;
    if(state.recovery_status)res.recovery_status=state.recovery_status;
  }
  return res;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  let parsed;
  try { parsed=parse(); } catch(e) { emit({success:false,status:'error',error:err(e)}); process.exit(1); }
  const {action,args}=parsed;
  // Hard end-of-life guard: detached CDP subprocesses must not live forever.
  // Project name discovery and first-chat navigation add setup time.
  // Keep legacy operation budgets unchanged.
  const projectRun=!!(process.env.HERMES_CHATGPT_SESSION_ID || args.project || args.project_id || args.route || args.request_id || action==='list_projects');
  const limitMs=action==='ask'?(projectRun?245000:190000):
    (action==='read'||action==='status')?(projectRun?110000:45000): (projectRun?110000:74000);
  const watchdog=setTimeout(()=>{
    // Kernel-owned locks are released automatically on exit.
    emit({success:false,status:'error',error:'Browser operation timed out; check status before trying to send again'});
    process.exit(124);
  },limitMs);
  main(parsed).then(()=>{clearTimeout(watchdog);})
    .catch(e=>{
      clearTimeout(watchdog);
      emit({success:false,status:'error',error:err(e)});
      process.exitCode=1;
    });
}

export {recoverCompletedLandingDraft,err,matchesObservedUser,matchesAttachmentChips,verifiedSubmission,chatSnapshot,responseStatus,attachImages,typeAndSend,composerText,getComposer,sendRequest,recoverUncertain,ensureTargetMaterialized,imagePayloads,visibleAttachments,visible};
