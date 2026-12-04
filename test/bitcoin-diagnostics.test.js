import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';
import {client} from './helpers/client.js';
import {sdkImport} from '../src/chain-utils.js';
import {httpRpc} from '../src/rpc.js';
import {utxoDriver} from '../src/utxo-driver.js';
const txid='11'.repeat(32),password='bitcoin diagnostics passphrase';
async function setup(){
 let paymentAddress='',indexDenied=true,confirmations=7;const bitcoin=await sdkImport('bitcoinjs-lib');
 const rpc={url:'https://bitcoin-mainnet.g.alchemy.com/v2/test',call:async(method)=>{
  if(method==='getblockchaininfo')return {chain:'main'};
  const script=paymentAddress?Buffer.from(bitcoin.address.toOutputScript(paymentAddress)).toString('hex'):'';
  if(method==='getrawtransaction')return {txid,confirmations,vout:[{n:0,value:'0.1',scriptPubKey:{hex:script}}]};
  if(method==='gettxout')return {confirmations,value:'0.1',scriptPubKey:{hex:script}};
  throw Error(method);
 },get:async()=>{if(indexDenied)throw Object.assign(Error('denied'),{status:503,upstreamStatus:403});return [{txid,vout:0,value:'10000000',confirmations}];}};
 const s=await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:'a'.repeat(40),tokens:[],bitcoinBackend:'alchemy',bitcoinAlchemyRpc:rpc}),request=client(s.app);
 const registration=await request('/api/auth/register','','POST',{email:'diag@example.com',name:'Bitcoin store',password},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});assert.equal(registration.status,201);
 const headers={authorization:'',cookie:registration.headers['set-cookie'][0].split(';')[0],'x-csrf-token':registration.body.csrf_token};
 const call=(path,method='GET',body)=>request(path,'',method,body,headers);
 // The helper passes headers explicitly for idempotent payment creation.
 const p=(await request('/api/v1/payments','','POST',{asset_id:'bitcoin:BTC',amount:'0.1'},{...headers,'idempotency-key':'btc'})).body;assert.ok(p.id);paymentAddress=p.address;
 return {...s,call,p,enableIndexer:()=>indexDenied=false,setConfirmations:n=>confirmations=n};
}

test('RPC-visible Bitcoin transfers do not mark a payment paid while the address indexer is unavailable',async()=>{
 const s=await setup();try{
  const r=await s.call('/api/v1/payments/'+s.p.id+'/bitcoin-check','POST',{txid});assert.equal(r.status,200);assert.equal(r.body.received_btc,'0.1');assert.equal(r.body.confirmations,7);assert.equal(r.body.covers_requested_amount,true);assert.equal(r.body.checks.at(-1).ok,false);assert.match(r.body.checks.at(-1).message,/UTXO add-on/);assert.equal((await s.db.prepare('SELECT status FROM payments WHERE id=?').get(s.p.id)).status,'pending');
  s.enableIndexer();s.setConfirmations(1);assert.equal((await s.call('/api/v1/payments/'+s.p.id+'/bitcoin-check','POST',{txid})).body.enough_confirmations,false);assert.equal((await s.db.prepare('SELECT status FROM payments WHERE id=?').get(s.p.id)).status,'paid');
  s.setConfirmations(7);const verified=await s.call('/api/v1/payments/'+s.p.id+'/bitcoin-check','POST',{txid});assert.equal(verified.body.payment_status,'paid');
 }finally{await s.db.close();}
});

test('indexer permission failures give actionable errors without exposing endpoint credentials or response bodies',async()=>{
 const rpc=httpRpc('https://bitcoin-mainnet.g.alchemy.com/v2/SECRET',{fetcher:async()=>({ok:false,status:403,json:async()=>{throw Error('SECRET');}})});
 const driver=utxoDriver({network:'bitcoin',rpc});await assert.rejects(()=>driver.balances('bc1qexample'),e=>e.status===503&&e.message.includes('UTXO add-on')&&!e.message.includes('SECRET'));
});

test('Bitcoin balances verify output ownership and confirmations against the live node, not just indexer claims',async()=>{
 const bitcoin=await sdkImport('bitcoinjs-lib'),identity=await utxoDriver({network:'bitcoin'}).identity(),script=Buffer.from(bitcoin.address.toOutputScript(identity.address)).toString('hex');
 let actual={confirmations:1,value:'0.1',scriptPubKey:{hex:script}};
 const driver=utxoDriver({network:'bitcoin',rpc:{url:'https://bitcoin-mainnet.g.alchemy.com/v2/test',get:async()=>[{txid,vout:0,value:'10000000',confirmations:99}],call:async()=>actual}});
 assert.deepEqual(await driver.balances(identity.address),{latest:10000000n,confirmed:0n,available:10000000n});
 actual={...actual,confirmations:0};
 assert.deepEqual(await driver.balances(identity.address),{latest:10000000n,confirmed:0n,available:0n});
 actual={...actual,confirmations:1,coinbase:true};
 assert.deepEqual(await driver.balances(identity.address),{latest:10000000n,confirmed:0n,available:0n});
 actual=null;assert.deepEqual(await driver.balances(identity.address),{latest:0n,confirmed:0n,available:0n});
 actual={confirmations:99,value:'0.1',scriptPubKey:{hex:'wrong-address-script'}};await assert.rejects(()=>driver.balances(identity.address),/does not match the live/);
});

test('stale indexer confirmations cannot hide live confirmed funds from withdrawal selection',async()=>{
 const bitcoin=await sdkImport('bitcoinjs-lib');let script;
 const rpc={url:'https://bitcoin-mainnet.g.alchemy.com/v2/test',get:async()=>[{txid,vout:0,value:'10000000',confirmations:0}],call:async(method)=>{
  if(method==='getblockchaininfo')return {chain:'main',blocks:1000,headers:1000,initialblockdownload:false};
  if(method==='gettxout')return {confirmations:10,value:'0.1',scriptPubKey:{hex:script}};
  if(method==='estimatesmartfee')return {feerate:'0.00001'};
  throw Error(method);
 }};
 const driver=utxoDriver({network:'bitcoin',rpc}),owner=await driver.identity(),destination=(await driver.identity()).address;script=Buffer.from(bitcoin.address.toOutputScript(owner.address)).toString('hex');
 assert.deepEqual(await driver.balances(owner.address),{latest:10000000n,confirmed:10000000n,available:10000000n});
 const details=await driver.confirmationDetails(owner.address);assert.equal(details.confirmed_balance,'0.1');assert.equal(details.outputs[0].confirmations,10);assert.equal(details.outputs[0].indexer_confirmations,0);assert.equal(details.node_height,1000);assert.equal(details.outputs[0].eligible,true);
 const quote=await driver.prepareWithdrawal({wallet:owner,amount:1000000n,destination});assert.ok(quote.networkFee>0n);
});

test('wallet confirmation diagnostics use the signed-in merchant account address, not a payment deposit address',async()=>{
 const identityDriver=utxoDriver({network:'bitcoin'}),seen=[];
 const driver={identity:identityDriver.identity,ready:async()=>{},balances:async()=>({latest:0n,confirmed:0n}),confirmationDetails:async address=>{seen.push(address);return {address,required_confirmations:6,balance:'0.1',confirmed_balance:'0.1',outputs:[]};}};
 const service=await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:'a'.repeat(40),tokens:[],chainDrivers:{bitcoin:driver}}),request=client(service.app);
 try{
  assert.equal((await request('/api/v1/wallet/bitcoin-status','')).status,401);
  const reg=await request('/api/auth/register','','POST',{email:'wallet-confirm@example.com',name:'Wallet',password},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});assert.equal(reg.status,201);
  const headers={authorization:'',cookie:reg.headers['set-cookie'][0].split(';')[0],'x-csrf-token':reg.body.csrf_token};
  const payment=(await request('/api/v1/payments','','POST',{asset_id:'bitcoin:BTC',amount:'0.1'},{...headers,'idempotency-key':'wallet-payment'})).body;
  const result=await request('/api/v1/wallet/bitcoin-status','','GET',undefined,headers);assert.equal(result.status,200);assert.equal(result.body.address,payment.settlement_wallet);assert.notEqual(result.body.address,payment.address);assert.deepEqual(seen,[payment.settlement_wallet]);
 }finally{await service.db.close();}
});
