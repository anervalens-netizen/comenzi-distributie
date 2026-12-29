// Service identities are available only in the Node deployment.
export async function observerRequest(req:Request):Promise<Response|undefined>{
  if(req.headers.has('x-report-observer')||/(?:^|;\s*)__Host-report-observer\s*=/.test(req.headers.get('cookie')||''))
    return new Response(null,{status:403,headers:{'Cache-Control':'no-store'}});
}
