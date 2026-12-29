import {ApiError,DATA_FRESHNESS_EVENT} from './client-api';

// Never enter the business session, durable snapshot, offline replay or usage paths.
export async function observerRead<T>(userId:string,path:string,signal:AbortSignal):Promise<T>{
  const response=await fetch('/api/'+path,{credentials:'same-origin',cache:'no-store',redirect:'error',signal,
    headers:{'X-Report-Observer':userId}});
  if(!response.ok)throw new ApiError(response.status,'Raport indisponibil.',null);
  const result=await response.json() as {observerId:string;data:T};
  signal.throwIfAborted();
  if(result?.observerId!==userId||!result.data)throw new ApiError(403,'Profilul s-a schimbat.',null);
  window.dispatchEvent(new CustomEvent(DATA_FRESHNESS_EVENT,{detail:{userId,path,source:'network',at:Date.now()}}));
  return result.data;
}
