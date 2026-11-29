import {failure} from './chain-utils.js';
export function httpRpc(url,{fetcher=fetch,headers={}}={}){
 if(!url)return null;const endpoint=new URL(url);if(!['https:','http:'].includes(endpoint.protocol)||endpoint.username||endpoint.password)throw Error('RPC endpoint must be HTTP(S) without inline credentials');
 let id=0;
 async function request(target,options){
  try{const r=await fetcher(target,{...options,headers:{'Content-Type':'application/json',...headers,...options.headers},signal:AbortSignal.timeout(15000)});if(!r.ok)throw Object.assign(failure(503,'Chain service unavailable'),{upstreamStatus:r.status});return await r.json();}
  catch(error){if(error.status)throw error;throw failure(503,'Chain connection unavailable');}
 }
 return {url:endpoint.toString().replace(/\/$/,''),call:async(method,params=[])=>{
  const body=await request(endpoint,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})});
  if(body.error)throw Object.assign(failure(503,'Chain RPC operation failed'),{rpcCode:body.error.code});
  if(!Object.hasOwn(body,'result'))throw failure(503,'Invalid chain RPC response');return body.result;
 },get:path=>request(endpoint.toString().replace(/\/$/,'')+path,{method:'GET'})};
}
