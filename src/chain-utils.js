import {createHash,createPrivateKey,createPublicKey,randomBytes} from 'node:crypto';
import {computeAddress,encodeBase58,decodeBase58,Wallet} from 'ethers';
export const failure=(status,message)=>Object.assign(Error(message),{status});
export const sha256=bytes=>createHash('sha256').update(bytes).digest();
export function base58Bytes(value){
 if(typeof value!=='string'||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(value))throw failure(400,'Invalid base58 address');
 const number=decodeBase58(value),hex=number===0n?'':number.toString(16).padStart(Math.ceil(number.toString(16).length/2)*2,'0');
 return Buffer.concat([Buffer.alloc(value.match(/^1*/)[0].length),Buffer.from(hex,'hex')]);
}
export function solanaIdentity(seed=randomBytes(32)){
 const privateKey=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed]),format:'der',type:'pkcs8'});
 const pub=createPublicKey(privateKey).export({format:'der',type:'spki'}).subarray(-32);
 return {address:encodeBase58(pub),secret:seed.toString('hex')};
}
export function tronIdentity(secret=Wallet.createRandom().privateKey.slice(2)){
 const body=Buffer.concat([Buffer.from([0x41]),Buffer.from(computeAddress('0x'+secret).slice(2),'hex')]);
 return {address:encodeBase58(Buffer.concat([body,sha256(sha256(body)).subarray(0,4)])),secret};
}
export function tronHex(address){
 const bytes=base58Bytes(address);
 if(bytes.length!==25||bytes[0]!==0x41||!sha256(sha256(bytes.subarray(0,21))).subarray(0,4).equals(bytes.subarray(21)))throw failure(400,'Invalid Tron mainnet address');
 return bytes.subarray(0,21).toString('hex');
}
// Literal imports let Vercel's file tracer include each SDK and its dependencies.
// Keep loading lazy: a failure on one chain must not prevent other chains starting.
const signingSdks=Object.freeze({
 '@bitpay-labs/bitcore-lib-cash':()=>import('@bitpay-labs/bitcore-lib-cash'),
 'bitcoinjs-lib':()=>import('bitcoinjs-lib'),
 'ecpair':()=>import('ecpair'),
 'tiny-secp256k1':()=>import('tiny-secp256k1'),
 '@solana/web3.js':()=>import('@solana/web3.js'),
 '@solana/spl-token':()=>import('@solana/spl-token'),
 'tronweb':()=>import('tronweb'),
});
export async function sdkImport(name){
 if(!Object.hasOwn(signingSdks,name))throw Error('Unsupported signing SDK');
 try{return await signingSdks[name]();}
 catch(error){
  console.error('Chain signing SDK failed to load:',name,error.code||error.name);
  if(['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ENOENT','ERR_DLOPEN_FAILED'].includes(error.code))throw failure(503,'Payment signing is temporarily unavailable. Contact gateway support.');
  throw error;
 }
}
export function integer(value,label='chain amount'){
 if(typeof value==='number'&&!Number.isSafeInteger(value))throw failure(503,'Unsafe '+label);
 if(!/^(0|[1-9]\d*)$/.test(String(value)))throw failure(503,'Invalid '+label);
 return BigInt(value);
}
export function safeNumber(value){if(value<0n||value>BigInt(Number.MAX_SAFE_INTEGER))throw failure(409,'Amount exceeds supported signing range');return Number(value);}

export function canCheckReportedPayment(payment, now) {
    const knownFunding = payment.received_at || ['paid','sweeping','swept','sweep_failed'].includes(payment.status);
    return Boolean(knownFunding) || now <= Date.parse(payment.expires_at) + 24 * 60 * 60_000;
}

export function checkoutFunds(network, balances) {
    return network.family === 'utxo'
        ? balances.checkoutConfirmed ?? balances.available ?? balances.confirmed
        : balances.latest;
}
