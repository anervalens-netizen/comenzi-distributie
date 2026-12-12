// Preloaded only by the synthetic parity subprocess, never by a real benchmark or build.
import fs from 'node:fs';
import child from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {resolve,sep} from 'node:path';
const parent=fs.realpathSync(process.argv[process.argv.indexOf('--base')+1]);
if(process.argv[1]!==resolve(import.meta.dirname,'bench-business-import-phases.mjs') ||
   !process.argv.includes('golden-parity') || !fs.existsSync(resolve(parent,'preexisting.txt')))
  throw Error('Expected the isolated parity fixture');
const realStat=fs.statfsSync;
fs.statfsSync=(path,options)=>{
  const stat=realStat(path,options);
  if(options?.bigint && fs.realpathSync(path).startsWith(parent+sep))
    stat.bavail=64n*1024n**3n/stat.bsize;
  return stat;
};
const run=child.spawn;
child.spawn=(cmd,args,options)=>{
  const script=args.at(-1);
  if(cmd==='timeout' && ['business_import_stage.py','business_import_delta_entry.py'].some(name=>resolve(import.meta.dirname,name)===script) && args.at(-2)==='python3' &&
     fs.realpathSync(options.env.MOBIUP_DATA_DIR).startsWith(parent+sep)){
    const fixture=`import runpy,shutil,sys
from pathlib import Path
sys.argv=sys.argv[1:]
sys.path.insert(0,str(Path(sys.argv[0]).parent))
usage=shutil.disk_usage
def capacity(path):
    value=usage(path)
    return value._replace(free=64*1024**3) if Path(path).resolve().is_relative_to(sys.argv[1]) else value
shutil.disk_usage=capacity
runpy.run_path(sys.argv[0],run_name="__main__")`;
    args=[...args.slice(0,-1),'-c',fixture,script,parent];
  }
  return run(cmd,args,options);
};
syncBuiltinESMExports();
