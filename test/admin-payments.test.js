import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseEther} from 'ethers';
import {createApp} from '../src/app.js';
import {client} from './helpers/client.js';

test('admin browser session expires and cannot issue a replacement session', async () => {
 const adminToken = 'admin-session-'.repeat(4);
 let at = Date.now();
 const s = await createApp({dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken, tokens:[], now:() => at});
 const request = client(s.app), sessionPath = '/api/admin/session', protectedPath = '/api/admin/payments';
 try {
  assert.equal((await request(sessionPath, 'invalid', 'POST', {})).status, 401);
  const result = await request(sessionPath, adminToken, 'POST', {});
  assert.equal(result.status, 200);
  const session = result.body.token;
  assert.notEqual(session, adminToken);
  assert.equal((await request(protectedPath, session)).status, 200);
  assert.equal((await request(protectedPath, session + '0')).status, 401);
  assert.equal((await request(sessionPath, session, 'POST', {})).status, 401);
  at += 60 * 60 * 1000;
  assert.equal((await request(protectedPath, session)).status, 401);
  assert.equal((await request(protectedPath, adminToken)).status, 200);
 } finally { await s.db.close(); }
});

test('admin checks report any amount, isolate admin authorization and preserve receipt amounts after sweep',async()=>{
 let at=Date.now(),balance=0n;
 const token='admin-control-'.repeat(4),provider={getNetwork:async()=>({chainId:1n}),getBlockNumber:async()=>100,getBalance:async()=>balance};
 const s=await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:token,tokens:[],provider,now:()=>at}),request=client(s.app);
 try{
  const m=(await request('/api/admin/merchants',token,'POST',{name:'Admin checks'})).body;
  const p=(await request('/api/v1/payments',m.api_key,'POST',{amount:'1',reference:'amount-check'},{'idempotency-key':'admin-check'})).body;
  const path='/api/admin/payments/'+p.id+'/check';
  assert.equal((await request(path,m.api_key,'POST',{})).status,401);
  assert.equal((await request('/api/admin/payments',m.api_key)).status,401);
  let r=await request(path,token,'POST',{});assert.equal(r.status,200);assert.equal(r.body.funding_status,'unpaid');assert.equal(r.body.has_received_funds,false);
  balance=parseEther('0.2');r=await request(path,token,'POST',{});assert.equal(r.body.funding_status,'underpaid');assert.equal(r.body.received_amount,'0.2');assert.equal(r.body.confirmed_received_amount,'0.2');assert.equal(r.body.difference,'-0.8');assert.equal(r.body.observed_within_window,true);assert.notEqual(r.body.payment.status,'paid');
  balance=parseEther('1.25');r=await request(path,token,'POST',{});assert.equal(r.body.funding_status,'overpaid');assert.equal(r.body.received_amount,'1.25');assert.equal(r.body.difference,'0.25');assert.equal(r.body.observed_within_window,true);
  await s.db.prepare("UPDATE payments SET status='swept' WHERE id=?").run(p.id);balance=0n;
  r=await request(path,token,'POST',{});assert.equal(r.body.received_amount,'1.25');assert.equal(r.body.live_address_balance,'0.0');assert.equal(r.body.funding_status,'overpaid');
  const list=await request('/api/admin/payments?search='+encodeURIComponent(p.address),token);assert.equal(list.body.data.length,1);assert.equal(list.body.data[0].id,p.id);assert.equal(JSON.stringify(list.body).includes('key_cipher'),false);
  assert.match(r.headers['cache-control'],/no-store/);
  const late=(await request('/api/v1/payments',m.api_key,'POST',{amount:'1'},{'idempotency-key':'late-admin-check'})).body;
  at+=31*60000;balance=parseEther('0.4');r=await request('/api/admin/payments/'+late.id+'/check',token,'POST',{});assert.equal(r.body.has_received_funds,true);assert.equal(r.body.funding_status,'underpaid');assert.equal(r.body.observed_within_window,false);assert.match(r.body.timing_note,/cannot prove/);
  balance=parseEther('1');r=await request('/api/admin/payments/'+late.id+'/check',token,'POST',{});assert.equal(r.body.funding_status,'exact');assert.equal(r.body.observed_within_window,false);
 }finally{await s.db.close();}
});
