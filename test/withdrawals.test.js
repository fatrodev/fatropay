import {totpCode} from '../src/two-factor.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Wallet,Transaction,parseEther,keccak256} from 'ethers';
import {createApp} from '../src/app.js';
import {erc20} from '../src/assets.js';
import {client} from './helpers/client.js';

const pin='482706', pinPath='/api/v1/account/transaction-pin', password='a strong withdrawal passphrase',config={dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:'a'.repeat(40),tokens:[]};
async function setup({tokens=[],offline=false,dbPath=':memory:',existing=false,startTime=Date.now(),draftCheckout,sendAccountEmail,priceFeed,withPin=true}={}){
 let time=startTime,balance=parseEther('2'),gasPrice=1000000000n,failBroadcast=false;const sent=[],receipts=new Map();
 const provider={getNetwork:async()=>({chainId:1n}),getBlockNumber:async()=>100,getBalance:async()=>balance,getCode:async()=> '0x6000',getFeeData:async()=>({gasPrice}),estimateGas:async tx=>tx.data&&tx.data!=='0x'?60000n:21000n,getTransactionCount:async()=>0,getTransactionReceipt:async hash=>receipts.get(hash)||null,getTransaction:async()=>null,
 call:async tx=>tx.data.startsWith(erc20.getFunction('decimals').selector)?erc20.encodeFunctionResult('decimals',[6]):tx.data.startsWith(erc20.getFunction('balanceOf').selector)?erc20.encodeFunctionResult('balanceOf',[2000000n]):erc20.encodeFunctionResult('transfer',[true]),
 broadcastTransaction:async raw=>{sent.push(raw);if(failBroadcast)throw Error('RPC timeout');return {hash:keccak256(raw)};}};
 const service=await createApp({...config,dbPath,tokens,draftCheckout,sendAccountEmail,priceFeed,requireEmailVerification:false,provider:offline?null:provider,now:()=>time}),request=client(service.app);
 async function register(email){
  const r=await request('/api/auth/register','','POST',{email,name:'Withdrawal store',password},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});assert.equal(r.status,201);
  const headers={authorization:'',cookie:r.headers['set-cookie'][0].split(';')[0],'x-csrf-token':r.body.csrf_token};
  const call=(path,method='GET',body,extra={})=>request(path,'',method,body,{...headers,...extra});
  if(withPin) assert.equal((await call(pinPath,'POST',{password,pin})).status,200);
  return {merchant:r.body.merchant_id,request:call};
 }
 let user;
 if(existing){const r=await request('/api/auth/login','','POST',{email:'withdraw@example.com',password},{authorization:'','content-type':'application/json','x-fatropay-client':'dashboard'});assert.equal(r.status,200);const me=await request('/api/auth/me','','GET',undefined,{authorization:'',cookie:r.headers['set-cookie'][0].split(';')[0]});const headers={authorization:'',cookie:r.headers['set-cookie'][0].split(';')[0],'x-csrf-token':r.body.csrf_token};user={merchant:me.body.merchant_id,request:(path,method='GET',body,extra={})=>request(path,'',method,body,{...headers,...extra})};}
 else user=await register('withdraw@example.com');
 return {...service,user,register,request,sent,receipts,provider,clock:()=>time,advance:ms=>time+=ms,setBalance:v=>balance=v,setGas:v=>gasPrice=v,failBroadcast:()=>failBroadcast=true};
}
async function quote(s,body={}){return s.user.request('/api/v1/withdrawals/quote','POST',{asset_id:'ethereum:ETH',amount:'0.5',destination:Wallet.createRandom().address,...body});}
async function submit(s,id,credential=pin){return s.user.request('/api/v1/withdrawals','POST',{quote_id:id,pin:credential});}

test('recipient validation checks the selected network without creating a quote', async()=>{
 const s=await setup({withPin:false});
 const path='/api/v1/withdrawals/validate-recipient';
 try{
  const destination=Wallet.createRandom().address, body={asset_id:'ethereum:ETH',destination};
  assert.equal((await s.request(path,'','POST',body)).status,401);
  assert.equal((await s.user.request(path,'POST',body,{'x-csrf-token':''})).status,403);
  assert.deepEqual((await s.user.request(path,'POST',body)).body,{destination});
  assert.equal((await s.user.request(path,'POST',{...body,destination:'1BoatSLRHtKNngkdXEeobR76b53LETtpyT'})).status,400);
  assert.equal((await s.user.request(path,'POST',{...body,destination:'0x'+'0'.repeat(40)})).status,400);
  assert.equal((await s.db.prepare('SELECT COUNT(*) AS count FROM withdrawal_quotes').get()).count,0);
  assert.equal(s.sent.length,0);
 }finally{await s.db.close();}
});

test('withdrawal requires a session, CSRF and transaction PIN; integration keys cannot authorize spending',async()=>{
 const s=await setup();try{
  const key=(await s.user.request('/api/account/api-key','POST',{pin})).body.api_key;
  assert.equal((await s.request('/api/v1/withdrawals/quote',key,'POST',{})).status,401);
  assert.equal((await s.user.request('/api/v1/withdrawals/quote','POST',{}, {'x-csrf-token':''})).status,403);
  const q=await quote(s);assert.equal(q.status,201);assert.equal(s.sent.length,0);
  assert.equal((await submit(s,q.body.id,'wrong')).status,403);assert.equal((await submit(s,q.body.id,null)).status,403);assert.equal((await submit(s,q.body.id)).status,202);
  assert.equal(s.sent.length,1);assert.equal((await s.db.prepare('SELECT count(*) n FROM withdrawals').get()).n,1);
 }finally{await s.db.close();}
});

test('native withdrawal signs the exact reviewed amount and destination and returns no key or raw transaction',async()=>{
 const s=await setup();try{
  const destination=Wallet.createRandom().address,q=await quote(s,{destination});assert.equal(q.status,201);assert.equal(q.body.amount,'0.5');assert.equal(q.body.fee_currency,'ETH');
  const result=await submit(s,q.body.id);assert.equal(result.status,202);assert.equal(result.body.status,'broadcast');
  const tx=Transaction.from(s.sent[0]);assert.equal(tx.to,destination);assert.equal(tx.value,parseEther('0.5'));assert.equal(tx.chainId,1n);assert.equal(tx.from,q.body.source);
  for(const name of ['raw_tx','key_cipher','password','privateKey','meta'])assert.equal(Object.hasOwn(result.body,name),false);
  const list=await s.user.request('/api/v1/withdrawals');assert.equal(list.body.data.length,1);assert.equal(JSON.stringify(list.body).includes(s.sent[0]),false);
  s.receipts.set(tx.hash,{status:1,blockNumber:100});
  const included=await s.user.request('/api/v1/withdrawals/'+result.body.id+'/refresh','POST',{});
  assert.equal(included.body.status,'broadcast');
  assert.deepEqual(included.body.confirmation_progress,{count:1,required:12});
  assert.equal((await s.db.prepare('SELECT status FROM withdrawals WHERE id=?').get(result.body.id)).status,'broadcast');
  s.receipts.set(tx.hash,{status:1,blockNumber:80});
  const refreshed=await s.user.request('/api/v1/withdrawals/'+result.body.id+'/refresh','POST',{});assert.equal(refreshed.body.status,'confirmed');
 }finally{await s.db.close();}
});

test('an assigned Ethereum wallet can spend a deposit as soon as it is included', async () => {
 const s=await setup();
 try {
  s.provider.getBalance=async (_address,blockTag)=>typeof blockTag==='number'?0n:parseEther('2');
  const balance=await s.user.request('/api/v1/wallet/receive-balance/ethereum%3AETH');
  assert.equal(balance.status,200);
  assert.deepEqual(balance.body,{balance:'2.0',confirmed_balance:'0.0',available_balance:'2.0'});
  const q=await quote(s);
  assert.equal(q.status,201);
  assert.equal((await submit(s,q.body.id)).status,202);
  assert.equal(s.sent.length,1);
 } finally { await s.db.close(); }
});

test('an included ERC-20 deposit is available for Max before the full confirmation depth', async () => {
 const s=await setup({tokens:[{symbol:'USDC',name:'USD Coin',network:'ethereum',contract:'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',decimals:6}]});
 try {
  const call=s.provider.call;
  s.provider.call=async tx=>tx.data.startsWith(erc20.getFunction('balanceOf').selector)&&typeof tx.blockTag==='number'
   ? erc20.encodeFunctionResult('balanceOf',[0n]) : call(tx);
  const balance=await s.user.request('/api/v1/wallet/receive-balance/ethereum%3AUSDC');
  assert.deepEqual(balance.body,{balance:'2.0',confirmed_balance:'0.0',available_balance:'2.0'});
  const max=await quote(s,{asset_id:'ethereum:USDC',amount:undefined,send_all:true});
  assert.equal(max.status,201);
  assert.equal(max.body.amount,'2.0');
  assert.equal((await submit(s,max.body.id)).status,202);
 } finally { await s.db.close(); }
});

test('retry after an uncertain broadcast reuses the same signed transaction and quote',async()=>{
 const s=await setup();try{
  const q=await quote(s);s.failBroadcast();
  const first=await submit(s,q.body.id),second=await submit(s,q.body.id);
  assert.equal(first.body.id,second.body.id);assert.equal(first.body.status,'prepared');assert.equal(s.sent.length,2);assert.equal(s.sent[0],s.sent[1]);
  assert.equal((await s.db.prepare('SELECT count(*) n FROM withdrawals').get()).n,1);
  assert.equal((await quote(s)).status,409);
 }finally{await s.db.close();}
});

test('quotes are tenant-bound, expire and cannot authorize an increased network fee',async()=>{
 const s=await setup();try{
  const q=await quote(s),other=await s.register('other@example.com');
  assert.equal((await other.request('/api/v1/withdrawals','POST',{quote_id:q.body.id,pin})).status,404);
  s.setGas(2000000000n);assert.equal((await submit(s,q.body.id)).status,409);assert.equal(s.sent.length,0);
  s.advance(120001);assert.equal((await submit(s,q.body.id)).status,409);
  assert.equal((await other.request('/api/v1/withdrawals')).body.data.length,0);
 }finally{await s.db.close();}
});

test('destination, amount, confirmation balance and mainnet connection are validated',async()=>{
 const s=await setup();try{
  for(const destination of ['not-an-address','0x0000000000000000000000000000000000000000',s.user.merchant])assert.equal((await quote(s,{destination})).status,400);
  const own=(await s.wallets.get(s.user.merchant)).address;assert.equal((await quote(s,{destination:own})).status,400);
  for(const amount of ['0','-1','NaN','0.0000000000000000001'])assert.equal((await quote(s,{amount})).status,400);
  s.setBalance(0n);assert.equal((await quote(s)).status,409);
 }finally{await s.db.close();}
 const offline=await setup({offline:true});try{assert.equal((await quote(offline)).status,503);}finally{await offline.db.close();}
});

test('token withdrawal uses the registered contract, native gas and the precise token units',async()=>{
 const contract='0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
 const s=await setup({tokens:[{symbol:'USDC',name:'USD Coin',network:'ethereum',contract,decimals:6}]});try{
  const destination=Wallet.createRandom().address,q=await quote(s,{asset_id:'ethereum:USDC',amount:'1.25',destination});assert.equal(q.status,201);
  const result=await submit(s,q.body.id);assert.equal(result.status,202);const tx=Transaction.from(s.sent[0]),transfer=erc20.decodeFunctionData('transfer',tx.data);
  assert.equal(tx.to.toLowerCase(),contract.toLowerCase());assert.equal(tx.value,0n);assert.equal(transfer[0],destination);assert.equal(transfer[1],1250000n);assert.equal(result.body.fee_currency,'ETH');
  s.receipts.set(tx.hash,{status:1,blockNumber:80,logs:[{address:tx.to,...erc20.encodeEventLog(erc20.getEvent('Transfer'),[tx.from,destination,1250000n])}]});
  assert.equal((await s.user.request('/api/v1/withdrawals/'+result.body.id+'/refresh','POST',{})).body.status,'confirmed');
 }finally{await s.db.close();}
});

test('confirmation attempts are rate limited without signing any transaction',async()=>{
 const s=await setup();try{
  const q=await quote(s);for(let i=0;i<8;i++)assert.equal((await submit(s,q.body.id,'482707')).status,403);
  assert.equal((await submit(s,q.body.id)).status,429);assert.equal(s.sent.length,0);
 }finally{await s.db.close();}
});

test('saved withdrawals survive restarts and an expired quote retry cannot create a replacement',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'fatropay-withdraw-restart-')),dbPath=join(directory,'wallet.db');let service;
 try{
  service=await setup({dbPath});const q=await quote(service);service.failBroadcast();const submitted=await submit(service,q.body.id),raw=service.sent[0];assert.equal(submitted.body.status,'prepared');await service.db.close();
  service=await setup({dbPath,existing:true});service.advance(5*60000);const retried=await submit(service,q.body.id);
  assert.equal(retried.body.id,submitted.body.id);assert.equal(service.sent[0],raw);assert.equal((await service.db.prepare('SELECT count(*) n FROM withdrawals').get()).n,1);
 }finally{await service?.db.close();rmSync(directory,{recursive:true,force:true});}
});

test('concurrent withdrawals on one account cannot authorize two outgoing transactions',async()=>{
 const s=await setup();let release;
 try{
  const a=await quote(s),b=await quote(s);let started;const ready=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve),broadcast=s.provider.broadcastTransaction;
  s.provider.broadcastTransaction=async raw=>{started();await gate;return broadcast(raw);};
  const first=submit(s,a.body.id);await ready;const second=await submit(s,b.body.id);assert.equal(second.status,409);
  release();assert.equal((await first).status,202);assert.equal(s.sent.length,1);assert.equal((await s.db.prepare('SELECT count(*) n FROM withdrawals').get()).n,1);
 }finally{release?.();await s.db.close();}
});

test('pending settlement gas funding blocks withdrawal; confirmed funding reserves its nonce',async()=>{
 const s=await setup();try{
  const invoice=await s.user.request('/api/v1/payments','POST',{amount:'1',reference:'funding-order'},{'idempotency-key':'funding-order'});assert.equal(invoice.status,201);
  const signer=await s.wallets.signer(s.user.merchant),raw=await signer.signTransaction({to:invoice.body.address,value:parseEther('0.001'),gasPrice:1000000000n,gasLimit:21000n,nonce:0,chainId:1,type:0}),hash=keccak256(raw);
  await s.db.prepare('INSERT INTO gas_fundings VALUES(?,?,?,?)').run(invoice.body.id,raw,hash,'broadcast');
  assert.equal((await quote(s)).status,409);assert.equal(s.sent.length,0);
  s.receipts.set(hash,{status:1,blockNumber:80});const q=await quote(s);assert.equal(q.status,201);
  assert.equal((await submit(s,q.body.id)).status,202);assert.equal(Transaction.from(s.sent[0]).nonce,1);
 }finally{await s.db.close();}
});


test('Send all quotes confirmed native balance less gas and still requires PIN authorization',async()=>{
 const s=await setup();try{
  const destination=Wallet.createRandom().address;
  s.provider.getBalance=async(address,tag)=>tag==='pending'?parseEther('3'):parseEther('2');
  const q=await quote(s,{amount:undefined,send_all:true,destination});assert.equal(q.status,201);assert.equal(q.body.amount,'1.9999748');assert.equal(q.body.maximum_native_debit,'2.0');assert.equal(s.sent.length,0);
  assert.equal((await submit(s,q.body.id,'wrong')).status,403);assert.equal(s.sent.length,0);
  assert.equal((await submit(s,q.body.id)).status,202);
  const tx=Transaction.from(s.sent[0]);assert.equal(tx.value+tx.gasLimit*tx.gasPrice,parseEther('2'));assert.equal(tx.to,destination);
 }finally{await s.db.close();}
});

test('Send all rejects empty balances, invalid flags and increased fees without sending',async()=>{
 const s=await setup();try{
  assert.equal((await quote(s,{send_all:'true'})).status,400);
  s.setBalance(0n);assert.equal((await quote(s,{send_all:true})).status,409);
  s.setBalance(100n);assert.equal((await quote(s,{send_all:true})).status,409);
  s.setBalance(parseEther('2'));const q=await quote(s,{send_all:true});assert.equal(q.status,201);
  s.setGas(2000000000n);assert.equal((await submit(s,q.body.id)).status,409);assert.equal(s.sent.length,0);
 }finally{await s.db.close();}
});

test('Send all tokens sends the full confirmed token balance while reserving separate native gas',async()=>{
 const s=await setup({tokens:[{symbol:'USDC',name:'USD Coin',network:'ethereum',contract:'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',decimals:6}]});try{
  const q=await quote(s,{asset_id:'ethereum:USDC',send_all:true,amount:undefined});assert.equal(q.status,201);assert.equal(q.body.amount,'2.0');assert.equal(s.sent.length,0);
  assert.equal((await submit(s,q.body.id)).status,202);const tx=Transaction.from(s.sent[0]);assert.equal(erc20.decodeFunctionData('transfer',tx.data)[1],2000000n);assert.equal(tx.value,0n);
 }finally{await s.db.close();}
});

const schedulesPath = '/api/v1/transfer-schedules';
const scheduleStart = Date.parse('2027-01-31T09:00:00.000Z');
async function reviewSchedule(s, overrides = {}) {
    const response = await s.user.request(schedulesPath + '/review', 'POST', {
        asset_id:'ethereum:ETH', amount:'0.5', destination:Wallet.createRandom().address, label:'John',
        fee_cap:'0.0001', starts_at:new Date(scheduleStart).toISOString(), cadence:'monthly', ...overrides
    });
    assert.equal(response.status, 200);
    return { ...response.body, id:response.body.review_id };
}

async function enableAuthenticator(s) {
    const route = '/api/v1/security/two-factor';
    const setup = await s.user.request(route + '/setup', 'POST', { password });
    assert.equal(setup.status, 200);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', bytes = [];
    let bits = 0, value = 0;
    for (const char of setup.body.secret) {
        value = (value << 5) | alphabet.indexOf(char);
        bits += 5;
        if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
    }
    const code = () => totpCode(Buffer.from(bytes), Math.floor(s.clock() / 30000));
    assert.equal((await s.user.request(route + '/enable', 'POST', { code:code() })).status, 200);
    s.advance(30000);
    return code;
}

test('scheduled wallet payments require authorization, send once per occurrence, and advance monthly in UTC', async () => {
    const emails = [], s = await setup({ startTime:scheduleStart - 60000, withPin:false, sendAccountEmail:async email => emails.push(email) });
    try {
        assert.equal((await s.user.request(schedulesPath + '/review', 'POST', {})).status, 403);
        const code = await enableAuthenticator(s);
        assert.equal((await s.user.request(schedulesPath + '/review', 'POST', {})).status, 403);
        assert.equal((await s.user.request(pinPath,'POST',{pin,password})).status,200);
        const reviewed = await reviewSchedule(s, { fee_cap:undefined });
        const authorize = (value = pin, extra = {}) =>
            s.user.request(schedulesPath, 'POST', { review_id:reviewed.id, pin:value, ...extra });
        assert.equal((await authorize(null,{code:code()})).status, 403);
        assert.equal((await authorize(pin, { amount:'1' })).status, 201);
        assert.equal((await authorize()).status, 201);
        const other = await s.register('other-schedules@example.com');
        assert.deepEqual((await other.request(schedulesPath)).body.data, []);
        assert.equal((await other.request(pinPath,'POST',{pin,password})).status,200);
        assert.equal((await other.request(schedulesPath + '/' + reviewed.id + '/cancel', 'POST', {pin})).status, 404);
        await s.schedules.tick();
        assert.equal(s.sent.length, 0);
        s.advance(60000);
        await Promise.all([s.schedules.tick(), s.schedules.tick()]);
        await s.schedules.tick();
        assert.equal(s.sent.length, 1);
        // Recover the signed withdrawal if the worker did not record the occurrence.
        await s.db.prepare('DELETE FROM transfer_schedule_runs WHERE schedule_id=?').run(reviewed.id);
        await s.db.prepare('UPDATE transfer_schedules SET next_at=? WHERE id=?').run(reviewed.starts_at, reviewed.id);
        await s.schedules.tick();
        assert.equal(s.sent.length, 1);
        const tx = Transaction.from(s.sent[0]);
        assert.equal(tx.to, reviewed.destination);
        assert.equal(tx.value, parseEther('0.5'));
        const listing = await s.user.request(schedulesPath);
        assert.equal(listing.body.data[0].next_at, '2027-02-28T09:00:00.000Z');
        const history = await s.user.request(schedulesPath + '/' + reviewed.id + '/runs');
        assert.deepEqual(history.body.data.map(run => [run.status, run.tx_hash]), [['broadcast', tx.hash]]);
        s.receipts.set(tx.hash,{status:1,blockNumber:80});
        await s.withdrawals.tick();
        await s.alerts.tick();
        assert.ok(emails.some(email => email.subject === 'Transfer scheduled'));
        assert.ok(emails.some(email => email.subject === 'Scheduled transfer is due'));
        assert.ok(emails.some(email => email.subject === 'Scheduled transfer confirmed'));
        assert.equal(emails.filter(email => email.subject === 'Scheduled transfer is due').length, 1);
        assert.equal((await s.user.request(schedulesPath + '/' + reviewed.id + '/cancel', 'POST', {pin})).status, 200);
        s.advance(40 * 86400000);
        await s.schedules.tick();
        assert.equal(s.sent.length, 1);
    } finally { await s.db.close(); }
});

test('a scheduled transfer is skipped when fees exceed the authorized cap', async () => {
    const s = await setup({ startTime:scheduleStart - 60000 });
    try {
        const reviewed = await reviewSchedule(s, { cadence:'once', fee_cap:'0.000000001' });
        assert.equal((await s.user.request(schedulesPath, 'POST', { review_id:reviewed.id, pin })).status, 201);
        s.advance(60000);
        await s.schedules.tick();
        const history = await s.user.request(schedulesPath + '/' + reviewed.id + '/runs');
        assert.equal(history.body.data[0].error, 'Estimated fees exceed the authorized cap.');
        assert.equal(s.sent.length, 0);
        assert.equal((await s.user.request(schedulesPath)).body.data[0].next_at, null);
    } finally { await s.db.close(); }
});

test('AI wallet queries use account data and AI schedule drafts cannot authorize transfers', async () => {
    const draftCheckout = async ({ prompt }) => prompt.startsWith('Balance')
        ? { operation:'balance', query:{ symbol:'ETH', network:'ethereum' }, assistant_message:'Invented balance' }
        : { operation:'prepare_schedule', schedules:[{ label:'John', destination:Wallet.createRandom().address,
            asset_id:'ethereum:ETH', amount:'0.5', cadence:'monthly' }] };
    const s = await setup({ draftCheckout });
    try {
        const ask = prompt => s.user.request('/api/v1/checkout-builder/draft', 'POST', { prompt, conversation:{} });
        const balance = await ask('Balance of ETH on Ethereum');
        assert.match(balance.body.message, /ETH · Ethereum · 2\.0/);
        assert.doesNotMatch(balance.body.message, /Invented balance/);
        const result = await ask('Schedule 0.5 ETH for John each month');
        assert.equal(result.body.schedules[0].label, 'John');
        assert.equal(result.body.schedules[0].destination, '');
        assert.deepEqual((await s.user.request(schedulesPath)).body.data, []);
        assert.equal(s.sent.length, 0);
    } finally { await s.db.close(); }
});

test('AI schedule drafts preserve a stated GMT offset and review the correct UTC instant', async () => {
    const destination = Wallet.createRandom().address;
    const draftCheckout = async () => ({ operation:'prepare_schedule', schedules:[{
        destination, asset_id:'ethereum:ETH', amount:'0.5', cadence:'once',
        local_date:'2027-01-31', local_time:'20:00', utc_offset:'+00:00'
    }] });
    const s = await setup({ startTime:scheduleStart - 60000, draftCheckout });
    try {
        await enableAuthenticator(s);
        const { body } = await s.user.request('/api/v1/checkout-builder/draft', 'POST', {
            prompt:'Schedule 0.5 ETH to ' + destination + ' on January 31 at 10 pm GMT +1',
            conversation:{}
        });
        const [draft] = body.schedules;
        assert.equal(draft.starts_at, '2027-01-31T22:00:00+01:00');
        const review = await s.user.request(schedulesPath + '/review', 'POST', {
            ...draft, fee_cap:'0.0001', starts_at:new Date(draft.starts_at).toISOString()
        });
        assert.equal(review.status, 200);
        assert.equal(review.body.starts_at, '2027-01-31T21:00:00.000Z');
        assert.equal(s.sent.length, 0);
    } finally { await s.db.close(); }
});

test('schedule form uses the device zone and keeps the local hour after a clock change', async () => {
    const before = Date.parse('2027-03-13T14:00:00.000Z');
    const s = await setup({ startTime:before - 60000 });
    try {
        const reviewed = await reviewSchedule(s, {
            starts_at:undefined, local_start:'2027-03-13T09:00', time_zone:'America/New_York',
            cadence:'daily', fee_cap:'0.0001'
        });
        assert.equal(reviewed.starts_at, '2027-03-13T14:00:00.000Z');
        assert.equal(reviewed.time_zone, 'America/New_York');
        const creation = await s.user.request(schedulesPath, 'POST', { review_id:reviewed.id, pin });
        assert.equal(creation.status, 201);
        assert.equal(creation.body.time_zone, 'America/New_York');
        s.advance(60000);
        await s.schedules.tick();
        assert.equal(s.sent.length, 1);
        const { body } = await s.user.request(schedulesPath);
        assert.equal(body.data[0].next_at, '2027-03-14T13:00:00.000Z');
        const skipped = await s.user.request(schedulesPath + '/review', 'POST', {
            asset_id:'ethereum:ETH', amount:'0.5', destination:Wallet.createRandom().address,
            fee_cap:'0.0001', cadence:'once', local_start:'2027-03-14T02:30', time_zone:'America/New_York'
        });
        assert.equal(skipped.status, 400);
        assert.match(skipped.body.error, /clock change/);
    } finally { await s.db.close(); }
});

test('AI schedule uses the browser time zone when the prompt leaves the zone implicit', async () => {
    const destination = Wallet.createRandom().address;
    const draftCheckout = async ({ timeZone, currentLocalTime }) => {
        assert.equal(timeZone, 'Africa/Lagos');
        assert.equal(currentLocalTime, '2027-02-01T00:30:00.000');
        return { operation:'prepare_schedule', schedules:[{
            destination, asset_id:'ethereum:ETH', amount:'0.5', cadence:'once',
            local_date:'2027-02-01', local_time:'22:00', utc_offset:null
        }] };
    };
    const s = await setup({ startTime:Date.parse('2027-01-31T23:30:00.000Z'), draftCheckout });
    try {
        const result = await s.user.request('/api/v1/checkout-builder/draft', 'POST', {
            prompt:'Schedule 0.5 ETH to ' + destination + ' at 10 pm today',
            conversation:{}, time_zone:'Africa/Lagos'
        });
        assert.equal(result.status, 200);
        assert.equal(result.body.schedules[0].starts_at, '2027-02-01T21:00:00.000Z');
        assert.equal(result.body.schedules[0].time_zone, 'Africa/Lagos');
    } finally { await s.db.close(); }
});

test('AI cannot offer a review for a bare 8:08 until the merchant clarifies the clock', async () => {
    const destination = Wallet.createRandom().address;
    const draftCheckout = async ({ prompt }) => ({ operation:'prepare_schedule', schedules:[{
        destination, asset_id:'ethereum:ETH', amount:'0.5', cadence:'once',
        local_date:'2027-02-01', local_time:prompt === '8:08 pm tomorrow' ? '20:08' : '08:08',
        time_zone:'Africa/Lagos'
    }] });
    const s = await setup({ startTime:Date.parse('2027-01-31T19:07:00.000Z'), draftCheckout });
    try {
        const prompt = 'Schedule 0.5 ETH to ' + destination + ' for 8:08';
        const ask = (message, conversation) => s.user.request('/api/v1/checkout-builder/draft', 'POST', {
            prompt:message, conversation, time_zone:'Africa/Lagos'
        });
        const first = await ask(prompt, {});
        assert.equal(first.status, 200);
        assert.match(first.body.message, /8:08 a\.m\. or p\.m\./);
        assert.equal(first.body.schedules[0].starts_at, '');
        const context = {
            active_task:'schedule', previous_schedules:first.body.schedules, messages:[{ role:'user', text:prompt }]
        };
        const followUp = await ask('The recipient is my contractor', context);
        assert.equal(followUp.body.schedules[0].starts_at, '');
        const clarified = await ask('8:08 pm tomorrow', context);
        assert.equal(clarified.body.schedules[0].starts_at, '2027-02-01T19:08:00.000Z');
        assert.deepEqual((await s.user.request(schedulesPath)).body.data, []);
    } finally { await s.db.close(); }
});

test('optional 2FA protects sign-in and a consumed code cannot authorize a new schedule', async () => {
    const s = await setup({ startTime:scheduleStart - 120000 });
    try {
        const code = await enableAuthenticator(s);
        const reviewed = await reviewSchedule(s);
        const login = value => s.request('/api/auth/login', '', 'POST',
            { email:'withdraw@example.com', password, totp_code:value },
            { authorization:'', 'content-type':'application/json', 'x-fatropay-client':'dashboard' });
        assert.equal((await login()).body.two_factor_required, true);
        const signedIn = await login(code());
        assert.equal(signedIn.status, 200);
        assert.equal((await login(code())).status, 403);
        assert.equal((await s.user.request(schedulesPath, 'POST', { review_id:reviewed.id, code:code() })).status, 403);
        s.advance(30000);
        const otherSession = await s.request(schedulesPath, '', 'POST', { review_id:reviewed.id, code:code() }, {
            cookie:signedIn.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':signedIn.body.csrf_token
        });
        assert.equal(otherSession.status, 409);
        assert.equal((await s.user.request(schedulesPath, 'POST', { review_id:reviewed.id, pin })).status, 201);
        assert.equal(s.sent.length, 0);
        const disable = '/api/v1/security/two-factor/disable';
        assert.equal((await s.user.request(disable,'POST',{password,code:code()})).status,403);
        assert.equal((await s.user.request(disable,'POST',{password,pin})).status,200);
    } finally { await s.db.close(); }
});

test('transaction PIN unlocks an idle session and authorizes the exact USD quote and schedule', async () => {
    const startTime = scheduleStart - 3600000;
    const priceFeed = async () => ({ ETH:{usd:2000,updated_at:new Date(startTime + 15 * 60000).toISOString()} });
    const s = await setup({startTime, priceFeed, withPin:false});
    const pin = '482706', pinPath = '/api/v1/account/transaction-pin';
    const auth = (action, body) => s.user.request('/api/auth/' + action,'POST',body,{'x-fatropay-client':'dashboard','content-type':'application/json'});
    try {
        assert.equal((await s.user.request(pinPath,'POST',{pin,password:'wrong'})).status,403);
        assert.equal((await s.user.request(pinPath,'POST',{pin,password})).status,200);
        assert.equal((await s.user.request(pinPath,'POST',{pin:'482707',password})).status,403);
        assert.notEqual((await s.db.prepare('SELECT pin_hash FROM transaction_pins').get()).pin_hash,pin);
        s.advance(15 * 60000);
        assert.equal((await s.user.request('/api/v1/wallet')).status,423);
        assert.equal((await auth('activity',{})).status,423);
        assert.equal((await auth('unlock',{pin:'482707'})).status,403);
        assert.equal((await auth('unlock',{pin})).status,200);
        const reviewed = await reviewSchedule(s);
        assert.equal(reviewed.authorization,'pin');
        assert.equal((await s.user.request(schedulesPath,'POST',{review_id:reviewed.id,code:pin})).status,403);
        assert.equal((await s.user.request(schedulesPath,'POST',{review_id:reviewed.id,pin})).status,201);
        assert.equal((await s.user.request('/api/account/api-key','POST',{})).status,403);
        assert.equal((await s.user.request('/api/account/api-key','POST',{pin})).status,200);
        const usdQuote = await quote(s,{amount:undefined,usd_amount:'50.00'});
        assert.equal(usdQuote.status,201);
        assert.equal(usdQuote.body.authorization,'pin');
        assert.equal(usdQuote.body.amount,'0.025');
        assert.equal((await s.user.request('/api/v1/withdrawals','POST',{quote_id:usdQuote.body.id,password})).status,403);
        const broadcast=s.provider.broadcastTransaction;
        s.provider.broadcastTransaction=async raw=>{
            const result=await broadcast(raw);
            s.receipts.set(result.hash,{status:1,blockNumber:80});
            return result;
        };
        const transfer = await s.user.request('/api/v1/withdrawals','POST',{quote_id:usdQuote.body.id,pin});
        assert.equal(transfer.status,202);
        assert.equal(transfer.body.status,'confirmed');
        assert.equal(Transaction.from(s.sent[0]).value,parseEther('0.025'));
        assert.equal(s.sent.length,1);
        await s.db.prepare('UPDATE sessions SET expires_at=0').run();
        assert.equal((await auth('unlock',{pin})).status,401);
    } finally { await s.db.close(); }
});

test('prepared exchange funding requires the PIN and retries reuse one signed transfer',async()=>{
 const s=await setup();
 try{
  const me=await s.user.request('/api/auth/me'), user=(await s.db.prepare('SELECT id FROM users WHERE merchant_id=?').get(s.user.merchant)).id;
  assert.equal(me.status,200);
  const quoteId='wq_'+'a'.repeat(64), destination=Wallet.createRandom().address, order={id:'order-123',tracking:'tracking-token'};
  const prepared=await s.withdrawals.quote(s.user.merchant,user,{asset_id:'ethereum:ETH',amount:'0.5',destination},
   false,s.clock()+60000,true,undefined,{quoteId,order});
  assert.deepEqual(await s.withdrawals.exchangeReview(s.user.merchant,user,quoteId),{...order,transfer:prepared});
  assert.equal(s.sent.length,0);
  assert.equal((await submit(s,quoteId,'000000')).status,403);
  assert.equal(s.sent.length,0);
  const first=await submit(s,quoteId);
  assert.equal(first.status,202);
  const tx=Transaction.from(s.sent[0]);
  assert.equal(tx.to,destination);
  assert.equal(tx.value,parseEther('0.5'));
  const retry=await submit(s,quoteId);
  assert.equal(retry.status,202);
  assert.equal(retry.body.transaction_hash,first.body.transaction_hash);
  assert.equal(new Set(s.sent).size,1);
  const broadcasts=s.sent.length;
  s.advance(61000);
  const afterExpiry=await submit(s,quoteId);
  assert.equal(afterExpiry.body.status,'review');
  assert.match(afterExpiry.body.last_error,/funding window expired/);
  assert.equal(s.sent.length,broadcasts);
  assert.equal((await s.db.prepare('SELECT count(*) n FROM withdrawals').get()).n,1);
 }finally{await s.db.close();}
});
