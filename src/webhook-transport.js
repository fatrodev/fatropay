import {lookup as dnsLookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';

const bad4=new BlockList(),bad6=new BlockList(),global6=new BlockList();
for(const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])bad4.addSubnet(ip,bits,'ipv4');
bad4.addSubnet('192.88.99.0',24,'ipv4');bad4.addAddress('168.63.129.16','ipv4');
global6.addSubnet('2000::',3,'ipv6');
for(const [ip,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])bad6.addSubnet(ip,bits,'ipv6');
const invalid=message=>Object.assign(Error(message),{status:400});
export function publicWebhookAddress(address){
 const family=isIP(address);return family===4?!bad4.check(address,'ipv4'):family===6&&global6.check(address,'ipv6')&&!bad6.check(address,'ipv6');
}
export function webhookUrl(input){
 let url;try{if(typeof input!=='string'||input.length>2048||/[\s\x00-\x1f\x7f]/.test(input))throw Error();url=new URL(input);}catch{throw invalid('Enter a valid public HTTPS webhook URL');}
 const hostname=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'').toLowerCase();
 if(url.protocol!=='https:'||url.username||url.password||url.hash||(url.port&&url.port!=='443')||!hostname||hostname==='localhost'||/\.(localhost|local|internal|lan|home)$/.test(hostname))throw invalid('Webhook URL must use public HTTPS on port 443, without credentials or a fragment');
 if(isIP(hostname)&&!publicWebhookAddress(hostname))throw invalid('Webhook endpoint must resolve to public addresses');
 return url;
}
export async function resolveWebhookTarget(input,{lookup=dnsLookup,timeoutMs=5000}={}){
 const url=webhookUrl(input),hostname=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');let timer;
 try{
  const records=isIP(hostname)?[{address:hostname,family:isIP(hostname)}]:await Promise.race([
   lookup(hostname,{all:true,verbatim:true}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(invalid('Webhook DNS lookup timed out')),timeoutMs);timer.unref();})]);
  if(!Array.isArray(records)||!records.length||records.some(r=>!publicWebhookAddress(r.address)))throw invalid('Webhook endpoint must resolve exclusively to public addresses');
  const record=records.find(r=>r.family===4)||records[0];return {url,hostname,address:record.address,family:isIP(record.address)};
 }catch(error){if(error.status)throw error;throw invalid('Unable to resolve a public webhook endpoint');}finally{clearTimeout(timer);}
}
export function webhookSender({resolve=resolveWebhookTarget,request=httpsRequest,timeoutMs=5000}={}){
 return async({url,body,headers,signal})=>{
  const target=await resolve(url);signal?.throwIfAborted();
  return new Promise((resolveResult,reject)=>{
   let req,timer,finished=false;const finish=(error,value)=>{if(finished)return;finished=true;clearTimeout(timer);error?reject(error):resolveResult(value);};
   try{
    req=request(target.url,{method:'POST',agent:false,maxHeaderSize:16384,signal,servername:target.hostname,
     lookup:(host,options,callback)=>options?.all?callback(null,[{address:target.address,family:target.family}]):callback(null,target.address,target.family),
     headers:{...headers,'Content-Length':Buffer.byteLength(body)}},response=>{
      let bytes=0;response.on('data',chunk=>{bytes+=chunk.length;if(bytes>65536)req.destroy(Error('Webhook response exceeded limit'));});
      response.on('end',()=>finish(null,{status:response.statusCode}));response.on('error',error=>finish(error));response.on('aborted',()=>finish(Error('Webhook response interrupted')));
     });
    req.on('error',error=>finish(error));timer=setTimeout(()=>req.destroy(Error('Webhook request timed out')),timeoutMs);timer.unref();req.end(body);
   }catch(error){finish(error);}
  });
 };
}
