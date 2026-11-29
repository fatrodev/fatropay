import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
export function vault(hex) {
 if (!/^[a-f0-9]{64}$/i.test(hex || '')) throw Error('MASTER_KEY must be 32 bytes in hex');
 const key=Buffer.from(hex,'hex');
 return {
 encrypt(value,context) { const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',key,iv); c.setAAD(Buffer.from(context)); const ciphertext=Buffer.concat([c.update(value,'utf8'),c.final()]); return JSON.stringify({v:1,iv:iv.toString('hex'),tag:c.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex')}); },
 decrypt(value,context) { const e=JSON.parse(value); if(e.v!==1) throw Error('Unknown key version'); const d=createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'hex')); d.setAAD(Buffer.from(context)); d.setAuthTag(Buffer.from(e.tag,'hex')); return Buffer.concat([d.update(Buffer.from(e.ciphertext,'hex')),d.final()]).toString('utf8'); }
 };
}
