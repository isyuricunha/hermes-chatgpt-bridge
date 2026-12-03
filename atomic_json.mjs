import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export async function atomicJson(file,value){
 await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
 const temp=file+'.'+crypto.randomUUID()+'.tmp';
 let handle;
 try{
  handle=await fs.open(temp,'wx',0o600);
  await handle.writeFile(JSON.stringify(value),'utf8');
  await handle.sync();
  await handle.close();handle=null;
  await fs.rename(temp,file);
  // Persist the directory entry as well as the bytes, especially before Send.
  const dir=await fs.open(path.dirname(file),'r');
  try{await dir.sync();}finally{await dir.close();}
 }finally{
  if(handle)await handle.close().catch(()=>{});
  await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});
 }
}
