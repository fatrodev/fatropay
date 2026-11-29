import {createHmac,timingSafeEqual} from 'node:crypto';
export function signWebhook(rawBody,secret,timestamp){
 const digest=createHmac('sha256',secret).update(String(timestamp)+'.').update(rawBody).digest('hex');return `t=${timestamp},v1=${digest}`;
}
export function verifyWebhook(rawBody,header,secret,{now=Date.now(),toleranceSeconds=300}={}){
 if(!(typeof rawBody==='string'||Buffer.isBuffer(rawBody))||typeof header!=='string'||typeof secret!=='string')return false;
 const match=/^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(header);if(!match||!Number.isFinite(now)||!Number.isFinite(toleranceSeconds)||toleranceSeconds<0||Math.abs(Math.floor(now/1000)-Number(match[1]))>toleranceSeconds)return false;
 const expected=Buffer.from(signWebhook(rawBody,secret,match[1]).split('v1=')[1],'hex');return timingSafeEqual(expected,Buffer.from(match[2],'hex'));
}
