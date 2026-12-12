// Fixed route labels only. No raw paths, query strings, actor identifiers,
// headers, bodies, SQL, or exception text enter the aggregate or its output.
const routes = new Map([
  ['/api/partner/search','search'], ['/api/partner/lookup','lookup'],
  ['/api/partner/browse','browse'], ['/api/partner/map','map'],
  ['/api/partner/summary','summary'], ['/api/partner/portfolio','portfolio'],
  ['/api/activations','activations'], ['/api/vodafone/bonuses','bonuses'],
]);
const limits = [10,25,50,100,150,200,300,400,500,750,1000,1500,2000,3000,5000,7500,10000,15000,20000,30000,60000];
const bucketMs = 300_000;
type Fault = 'sql' | 'connect' | 'server';
function faultOf(err: unknown): Fault {
  try {
    if (err instanceof Error) {
      if (/^canceling statement due to statement timeout$/i.test(err.message)) return 'sql';
      if (/^(timeout exceeded when trying to connect|connection terminated due to connection timeout)$/i.test(err.message)) return 'connect';
    }
  } catch { /* An exception accessor must not affect application handling. */ }
  return 'server';
}
function counters() {
  return {ok:Array<number>(limits.length+1).fill(0),pending:0,denied:0,client:0,sql:0,connect:0,server:0,other:0};
}

// One bounded aggregate per process. Flush on the next completed API response
// (including a health check). Never hold a request context in a background timer.
export function createRequestMeter(emit:(message:string)=>void, now=Date.now) {
  let slot:number | undefined;
  let rows:Record<string,ReturnType<typeof counters>> = Object.create(null);
  let partial = true;
  return (req:Request,status:number,ms:number,fault:Fault) => {
    try {
      const current = Math.floor(now()/bucketMs)*bucketMs;
      if (slot===undefined) slot=current;
      if (current<slot) return;
      if (current>slot) {
        const previous = {start:slot,partial,rows};
        partial = current-slot>bucketMs;
        slot=current;
        rows=Object.create(null);
        try { emit('ComenziPerfV1 '+JSON.stringify(previous)); } catch { /* fail open */ }
      }
      if (req.method!=='GET'||!Number.isFinite(ms)||ms<0) return;
      const name=routes.get(new URL(req.url).pathname);
      if (!name) return;
      const bin = rows[name] ??= counters();
      if (status===202) bin.pending++;
      else if (status>=200 && status<300) {
        const index=limits.findIndex(limit=>ms<=limit);
        bin.ok[index===-1?limits.length:index]++;
      } else if (status===401 || status===403) bin.denied++;
      else if (status>=400 && status<500) bin.client++;
      else if (status>=500 && status<600) bin[fault]++;
      else bin.other++;
    } catch { /* Telemetry must not change response status or delivery. */ }
  };
}
const record = createRequestMeter(message=>console.info(message));

export async function timedResponse(
  read:(noteError:(err:unknown)=>void)=>Promise<Response>, req?:Request
):Promise<Response> {
  const started=performance.now();
  let fault:Fault='server';
  const result=await read(err=>{if(req)fault=faultOf(err);});
  const ms=Math.max(0,performance.now()-started);
  result.headers.append('Server-Timing',`app;dur=${ms.toFixed(1)}`);
  if(req) record(req,result.status,ms,fault);
  return result;
}
