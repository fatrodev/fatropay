import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Wallet} from 'ethers';
import {createApp} from '../src/app.js';
import {client} from './helpers/client.js';
import {vault} from '../src/vault.js';
import {utxoDriver} from '../src/utxo-driver.js';
import {sdkImport,solanaIdentity,tronIdentity} from '../src/chain-utils.js';
const password='private recovery passphrase',config={dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:'a'.repeat(40),tokens:[]};
async function setup(){
 const s=await createApp(config),request=client(s.app);
 async function user(email){const registration=await request('/api/auth/register','','POST',{email,name:'Recovery store',password},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});assert.equal(registration.status,201);const headers={authorization:'',cookie:registration.headers['set-cookie'][0].split(';')[0],'x-csrf-token':registration.body.csrf_token};return {merchant:registration.body.merchant_id,headers,request:(path,method='GET',body,extra={})=>request(path,'',method,body,{...headers,...extra})};}
 return {...s,request,user};
}
async function payment(s,user){const r=await user.request('/api/v1/payments','POST',{amount:'1',reference:'recover'},{'idempotency-key':'recover'});assert.equal(r.status,201);return r.body;}
async function rewrite(s,p,network,address,secret){await s.db.prepare('UPDATE payments SET network=?,address=?,key_cipher=? WHERE id=?').run(network,address,vault(config.masterKey).encrypt(secret,`${p.merchant_id}:${p.id}`),p.id);}

test('payment recovery is admin-only; merchant sessions and API keys cannot reveal deposit keys',async()=>{
 const s=await setup();try{
  const owner=await s.user('owner@example.com'),other=await s.user('other@example.com'),p=await payment(s,owner),path='/api/admin/payments/'+p.id+'/recovery-key';
  const pin='482706';
  assert.equal((await owner.request('/api/v1/account/transaction-pin','POST',{password,pin})).status,200);
  const key=(await owner.request('/api/account/api-key','POST',{pin})).body.api_key;
  assert.equal((await s.request(path,key,'POST',{})).status,401);
  assert.equal((await owner.request(path,'POST',{password})).status,401);
  assert.equal((await other.request(path,'POST',{password})).status,401);
  assert.equal((await s.request(path,'wrong','POST',{})).status,401);
  assert.equal((await owner.request('/api/v1/payments/'+p.id+'/recovery-key','POST',{password})).status,404);
  const result=await s.request(path,config.adminToken,'POST',{});assert.equal(result.status,200);assert.equal(new Wallet(result.body.private_key).address,p.address);assert.equal(result.body.seed_phrase,null);assert.match(result.headers['cache-control'],/private, no-store/);
  assert.equal(JSON.stringify((await s.request('/api/checkout/'+p.checkout_url.split('/').pop(),'')).body).includes(result.body.private_key),false);
  assert.equal(JSON.stringify((await owner.request('/api/v1/payments')).body).includes(result.body.private_key),false);
  const dashboard=await owner.request('/dashboard');assert.equal(dashboard.body.includes('recovery-modal'),false);assert.equal(dashboard.body.includes('recovery-reveal'),false);
  assert.equal((await s.request('/api/checkout/'+p.checkout_url.split('/').pop()+'/recovery-key','','POST',{password})).status,405);
 }finally{await s.db.close();}
});

for(const network of ['bitcoin','bitcoincash','solana','tron'])test(network+' exports a recoverable key for that exact stored payment address without RPC',async()=>{
 const s=await setup();try{
  const owner=await s.user(network+'@example.com'),p=await payment(s,owner),identity=['bitcoin','bitcoincash'].includes(network)?await utxoDriver({network}).identity():network==='solana'?solanaIdentity():tronIdentity();
  await rewrite(s,p,network,identity.address,identity.secret);
  const result=await s.request('/api/admin/payments/'+p.id+'/recovery-key',config.adminToken,'POST',{});assert.equal(result.status,200);assert.equal(result.body.address,identity.address);assert.equal(result.body.seed_phrase,null);
  if(network!=='solana')assert.equal(result.body.private_key,identity.secret);
  else{const {Keypair}=await sdkImport('@solana/web3.js');const {base58Bytes}=await import('../src/chain-utils.js');assert.equal(Keypair.fromSecretKey(base58Bytes(result.body.private_key)).publicKey.toBase58(),identity.address);}
 }finally{await s.db.close();}
});

test('recovery never fabricates a Core private key and refuses a mismatched stored key',async()=>{
 const s=await setup();try{
  const owner=await s.user('core@example.com'),p=await payment(s,owner),path='/api/admin/payments/'+p.id+'/recovery-key';
  await s.db.prepare("UPDATE payments SET key_cipher='bitcoin-core',network='bitcoin' WHERE id=?").run(p.id);
  const core=await s.request(path,config.adminToken,'POST',{});assert.equal(core.status,409);assert.match(core.body.error,/not stored in Fatropay/);
  await rewrite(s,p,'ethereum',p.address,Wallet.createRandom().privateKey);assert.equal((await s.request(path,config.adminToken,'POST',{})).status,503);
 }finally{await s.db.close();}
});
