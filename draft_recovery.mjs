import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {dataDir} from './state_path.mjs';
import {fileLock} from './file_lock.mjs';

const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
export const rawDraftDigest=sha;
const normalized=text=>String(text).replace(/\s+/g,' ').trim();
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);
const pid=x=>typeof x==='string'&&/^g-p-[a-f0-9]{32}$/i.test(x);
const blocked=new Set(['preparing','sending','pending','uncertain']);
export async function withComposerDispatch(fn){
 const release=await fileLock(path.join(dataDir,'composer-dispatch'),
   'Another bridge send is preparing or dispatching; no message sent by this operation');
 try{return await fn();}finally{await release();}
}
async function recordsIn(dir,accept){
 const entries=await fs.readdir(dir,{withFileTypes:true}).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
 const records=[];
 for(const entry of entries){
  if(!entry.isFile()||!accept(entry.name))continue;
  const record=JSON.parse(await fs.readFile(path.join(dir,entry.name),'utf8'));
  if(record&&typeof record==='object')records.push(record);
 }
 return records;
}
export function sourceConversation(record){
 if(pid(record.project_id)&&uuid(record.conversation_id))
   return 'https://chatgpt.com/g/'+record.project_id+'/c/'+record.conversation_id;
 if(typeof record.conversation_url==='string'&&/^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(record.conversation_url))
   return record.conversation_url;
 return null;
}
export function classifyDraft(text,records){
 if(typeof text!=='string'||!text||text.length>50000)return {blocked:true,candidates:[]};
 const raw=sha(text),digests=new Set([sha(normalized(text)),sha(normalized(text.normalize('NFKC')))]);
 const match=r=>r.expectedRawTextDigest? r.expectedRawTextDigest===raw:digests.has(r.expectedTextDigest);
 const matching=records.filter(match);
 // An unresolved request wins over any older completed receipt with the same text.
 if(records.some(r=>blocked.has(r.status)&&(match(r)||digests.has(r.expectedTextDigest))))return {blocked:true,candidates:[]};
 const candidates=matching.filter(r=>r.status==='completed'&&r.dispatchAttempted===true&&
   uuid(r.request_id)&&typeof r.completedAt==='string'&&!!sourceConversation(r)&&
   Array.isArray(r.expectedNames)&&r.expectedNames.length===0)
  .sort((a,b)=>String(b.completedAt).localeCompare(String(a.completedAt)));
 return {blocked:false,candidates,exact:candidates.find(r=>r.expectedRawTextDigest===raw)||null};
}
export async function draftProvenance(text){
 const root=path.join(dataDir,'routes-v07');
 // Current lane records include unresolved requests even before their archive exists.
 const records=[
  ...await recordsIn(root,n=>/^g-p-[a-f0-9]{32}--[a-f0-9]{30}\.json$/i.test(n)),
  ...await recordsIn(path.join(root,'requests'),n=>uuid(n.slice(0,-5))&&n.endsWith('.json')),
  ...await recordsIn(path.join(dataDir,'conversations'),n=>uuid(n.slice(0,-5))&&n.endsWith('.json')),
  ...await recordsIn(dataDir,n=>n==='latest.json')
 ];
 return classifyDraft(text,records);
}
