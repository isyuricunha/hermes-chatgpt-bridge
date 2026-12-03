import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// flock operates on an inherited open file description. The parent retains
// the lock until its descriptor closes, including on SIGKILL. Never unlink
// lock files: replacing an inode would allow two simultaneous owners.
export async function tryFileLock(legacyPath) {
  const file=legacyPath+'.flock';
  await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
  // A prior implementation may have left an unresolved directory mutex.
  const legacy=await fs.lstat(legacyPath).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
  if(legacy) throw new Error('Legacy directory lock present; reconcile offline before operating');
  const handle=await fs.open(file,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try {
    const result=spawnSync('flock',['-n','-E','75','3'],{stdio:['ignore','ignore','pipe',handle.fd],timeout:5000});
    if(result.error)throw new Error('Unable to acquire operating-system lock',{cause:result.error});
    if(result.status===75){await handle.close();return null;}
    if(result.status!==0)throw new Error('Operating-system lock failed');
    return async()=>{await handle.close();};
  }catch(e){await handle.close().catch(()=>{});throw e;}
}
export async function fileLock(legacyPath,message) {
  const release=await tryFileLock(legacyPath);
  if(!release)throw new Error(message);
  return release;
}
