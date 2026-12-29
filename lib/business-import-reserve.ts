import {constants,chmodSync,createReadStream,createWriteStream,existsSync,lstatSync,mkdirSync,
  readFileSync,realpathSync,renameSync,rmSync,statfsSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import type {BusinessProjection} from './business-projection-node';
import {PROJECTION_PATHS} from './business-projection-contract';

type ReserveSource=Pick<BusinessProjection,'directory'|'components'>;
const keys=['vodafone_ledger','vodafone_report'] as const;
const gib=1024**3;
const boot='/proc/sys/kernel/random/boot_id';
function folder(path:string){
  const info=lstatSync(path);
  if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw Error('Unsafe reserve directory');
}
function root(){
  const path=process.env.MOBIUP_PG_PROJECTION_DIR;
  if(!path||!isAbsolute(path)||resolve(path)==='/')throw Error('Missing projection root');
  folder(path);
  return path;
}
function identity(path:string){
  const s=lstatSync(path,{bigint:true});
  if(!s.isFile()||s.nlink!==BigInt(1)||s.uid!==BigInt(process.getuid!())||(s.mode&BigInt(0o7777))!==BigInt(0o400))
    throw Error('Unsafe reserve component');
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('.');
}
function evidence(projection:ReserveSource,path:string){
  folder(path);
  return JSON.stringify([readFileSync(boot,'utf8'),...keys.map(key=>{
    const item=projection.components.find(c=>c.key===key);
    const name=PROJECTION_PATHS[key],source=realpathSync(join(projection.directory,name));
    if(!item||item.path!==source||!Number.isSafeInteger(item.bytes)||item.bytes<=0||
        !/^[a-f0-9]{64}$/.test(item.sha256)||!/^[a-f0-9]{64}$/.test(item.version))throw Error('Invalid reserve component');
    // Bind both files to the freshly verified projection. Directory renames
    // preserve file identities. A reboot or any changed file invalidates reuse.
    return [key,item.version,item.sha256,item.bytes,identity(source),identity(join(path,name))];
  })]);
}
function matches(projection:ReserveSource,path:string){
  try{
    const memo=join(path,'proof.json');
    const expected=evidence(projection,path);
    identity(memo);
    return lstatSync(memo).size===Buffer.byteLength(expected)&&readFileSync(memo,'utf8')===expected;
  }catch{return false;}
}

// A single systemd warmup writer owns this bounded, expendable cache.
// The consumer can atomically move a complete pair into one job only.
export async function warmImportReserve(projection:BusinessProjection,signal?:AbortSignal){
  const base=root(),slot=join(base,'sim-reserve-v1'),building=join(base,'.sim-reserve-building-v1');
  if(matches(projection,slot))return 'current';
  const entries=keys.map(key=>projection.components.find(c=>c.key===key)!);
  const bytes=entries.reduce((sum,c)=>sum+c.bytes,0);
  if(!Number.isSafeInteger(bytes)||bytes<=0||bytes>8*gib||!existsSync(boot))return 'skipped';
  // Never remove a concurrent writer's partial pair. A terminated warmup
  // can leave at most one bounded directory beyond its service timeout.
  signal?.throwIfAborted();
  const prior=lstatSync(building,{throwIfNoEntry:false});
  if(prior){
    folder(building);
    if(Date.now()-prior.mtimeMs<60*60_000)return 'busy';
    rmSync(building,{recursive:true});
  }
  mkdirSync(building,{mode:0o700});
  try{
    if(existsSync(slot)){
      // Race the consumer by rename, never by unlinking individual files
      // from a directory the consumer could move into a private preview.
      const retired=join(building,'retired');
      try{folder(slot);renameSync(slot,retired);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      rmSync(retired,{force:true,recursive:true});
    }
    const free=()=>{const disk=statfsSync(base,{bigint:true});return disk.bavail*disk.bsize;};
    if(free()<BigInt(48*gib+bytes))return 'skipped';
    const verified:[string,string][]=[];
    for(const entry of entries){
      const target=join(building,PROJECTION_PATHS[entry.key]);
      const source=identity(entry.path);
      await pipeline(createReadStream(entry.path,{highWaterMark:1024**2}),
        createWriteStream(target,{flags:'wx',mode:0o600}),{signal});
      chmodSync(target,0o400);
      const file=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{await file.sync();}finally{await file.close();}
      const stamp=identity(target),sha=createHash('sha256');
      for await(const chunk of createReadStream(target,{highWaterMark:1024**2,signal}))sha.update(chunk);
      if(sha.digest('hex')!==entry.sha256||lstatSync(target).size!==entry.bytes||
          source!==identity(entry.path)||stamp!==identity(target))throw Error('Invalid SIM reserve copy');
      verified.push([entry.path,source],[target,stamp]);
      if(free()<BigInt(48*gib))return 'skipped';
    }
    signal?.throwIfAborted();
    const proof=evidence(projection,building);
    if(verified.some(([path,stamp])=>identity(path)!==stamp))throw Error('Reserve changed before publication');
    writeFileSync(join(building,'proof.json'),proof,{mode:0o400,flag:'wx',flush:true});
    renameSync(building,slot);
    return 'ready';
  }finally{rmSync(building,{force:true,recursive:true});}
}

export function claimImportReserve(projection:ReserveSource,directory:string){
  const slot=join(root(),'sim-reserve-v1'),claimed=join(directory,'reserve');
  if(!matches(projection,slot))return;
  try{renameSync(slot,claimed);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(!matches(projection,claimed)){
    // A replacement may have won the race after the initial check.
    // Drop only our private claim and copy the verified source instead.
    rmSync(claimed,{recursive:true,force:true});
    return;
  }
  return claimed;
}
