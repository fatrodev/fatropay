import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,openSync,closeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const binaries=process.env.POSTGRES_BIN||'/usr/lib/postgresql/16/bin';
const available=existsSync(join(binaries,'postgres'))&&process.getuid?.()!==0;

test('real PostgreSQL validates schema, atomic webhook triggers, deduplication and rollback',{skip:!available},()=>{
 const dir=mkdtempSync(join(tmpdir(),'fatropay-postgres-test-'));
 try{
  const init=spawnSync(join(binaries,'initdb'),['-D',dir,'--auth=trust','--no-locale','-E','UTF8'],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});assert.equal(init.status,0,init.error?.message||init.stderr);
  const migration=(readFileSync(new URL('../supabase/migrations/202611050001_fatropay.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611060001_withdrawals.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611220001_email_auth.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611230001_support_chat.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611230002_checkout_builder.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250001_checkout_builder_chats.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250002_transfer_schedules.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250003_invoices.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250004_security_alerts.sql',import.meta.url),'utf8'));
  const checks=`
BEGIN;
INSERT INTO fatropay.merchants VALUES('m','Store',NULL,'hash');
INSERT INTO fatropay.webhook_endpoints VALUES('m','https://example.com',1,1,'cipher',0,0);
INSERT INTO fatropay.payments(id,merchant_id,reference,amount,address,key_cipher,created_at,idempotency,expires_at,checkout_token) VALUES('p','m','order','1000000000000000000','0x123','secret',now()::text,'key',(now()+interval '30 minutes')::text,'token');
UPDATE fatropay.payments SET received_at=now()::text,status='paid' WHERE id='p';
UPDATE fatropay.payments SET status='paid' WHERE id='p';
INSERT INTO fatropay.sweeps VALUES('s','p','RAW_TRANSACTION','hash','broadcast','0.99','0.01',now()::text,'990000000000000000');
UPDATE fatropay.sweeps SET status='confirmed' WHERE id='s';
DO $$ BEGIN
 IF (SELECT count(*) FROM fatropay.webhook_signals WHERE payment_id='p')<>4 THEN RAISE EXCEPTION 'Missing or duplicate webhook transitions'; END IF;
 IF (SELECT count(*) FROM fatropay.webhook_signals WHERE snapshot LIKE '%secret%' OR snapshot LIKE '%RAW_TRANSACTION%')<>0 THEN RAISE EXCEPTION 'Snapshot leaked secrets'; END IF;
 IF (SELECT snapshot::jsonb->'settlement'->>'status' FROM fatropay.webhook_signals WHERE type='settlement.confirmed')<>'confirmed' THEN RAISE EXCEPTION 'Wrong settlement snapshot'; END IF;
 IF NOT EXISTS(SELECT 1 FROM fatropay.webhook_signals WHERE endpoint_version=1) THEN RAISE EXCEPTION 'Endpoint configuration was not captured'; END IF;
 BEGIN
  INSERT INTO fatropay.payments(id,merchant_id,idempotency) VALUES('duplicate','m','key');
  RAISE EXCEPTION 'Duplicate idempotency key was allowed';
 EXCEPTION WHEN unique_violation THEN NULL; END;
END $$;
ROLLBACK;
DO $$ BEGIN IF EXISTS(SELECT 1 FROM fatropay.webhook_signals) THEN RAISE EXCEPTION 'Rolled-back outbox survived'; END IF; END $$;
`;
  writeFileSync(join(dir,'checks.sql'),migration+'\n\n'+checks);
  const input=openSync(join(dir,'checks.sql'),'r');
  const run=spawnSync(join(binaries,'postgres'),['--single','-D',dir,'-j','postgres'],{stdio:[input,'pipe','pipe'],encoding:'utf8',maxBuffer:4*1024*1024,timeout:20000,killSignal:'SIGKILL'});
  closeSync(input);
  assert.equal(run.status,0,run.error?.message||run.stderr);assert.doesNotMatch(run.stderr,/ERROR:|FATAL:/,run.stderr);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

// Replay an actual mocked-chain application flow against PostgreSQL, including
// the compiled statements used by invoices, expiry, delivery claims and retries.
// Single-user mode uses a regular input file: no network sockets are required.
test('real PostgreSQL accepts the application payment, checkout and webhook SQL',{skip:!available},async()=>{
 const {createApp}=await import('../src/app.js');
 const {client}=await import('./helpers/client.js');
 const {postgresStatement}=await import('../src/database.js');
 const {parseEther}=await import('ethers');
 const statements=[];let funded=0n;
 const provider={getNetwork:async()=>({chainId:1n}),getBlockNumber:async()=>100,getBalance:async()=>funded,getFeeData:async()=>({gasPrice:1000000000n}),getTransactionCount:async()=>0,estimateGas:async()=>21000n,broadcastTransaction:async()=>({}),getTransactionReceipt:async()=>null};
 const s=await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:'a'.repeat(40),provider,tokens:[],priceFeed:async()=>({ETH:{usd:2000,updated_at:new Date().toISOString()}}),webhookOptions:{validateTarget:async url=>({url:new URL(url)}),sender:async()=>({status:204})}});
 const prepare=s.db.prepare.bind(s.db);
 s.db.prepare=sql=>{
  const stmt=prepare(sql);return Object.fromEntries(['get','all','run'].map(method=>[method,async(...args)=>{
   const result=await stmt[method](...args);statements.push(postgresStatement(sql,args));return result;
  }]));
 };
 const dir=mkdtempSync(join(tmpdir(),'fatropay-postgres-flow-'));
 try{
  const request=client(s.app),merchant=(await request('/api/admin/merchants','a'.repeat(40),'POST',{name:'Postgres store'})).body;
  assert.ok(merchant.api_key);
  assert.equal((await request('/api/v1/webhooks',merchant.api_key,'PUT',{url:'https://example.com/hook',enabled:true})).status,200);
  const payment=(await request('/api/v1/payments',merchant.api_key,'POST',{amount:'1',reference:'pg-order'},{'idempotency-key':'pg-key'})).body;
  assert.ok(payment.id);assert.equal((await request('/api/checkout/'+payment.checkout_url.split('/').pop(),'')).status,200);
  assert.equal((await request('/api/v1/checkout-sessions',merchant.api_key,'POST',{usd_cents:2000,reference:'usd-order',allowed_asset_ids:['ethereum:ETH']},{'idempotency-key':'usd-key'})).status,201);
  funded=parseEther('1');assert.equal((await request('/api/v1/payments/'+payment.id,merchant.api_key)).status,200);
  assert.equal((await request('/api/v1/payments/'+payment.id+'/sweep',merchant.api_key,'POST')).status,202);
  await s.webhooks.tick();
  assert.equal((await request('/api/v1/webhooks/events',merchant.api_key)).status,200);
  assert.equal((await request('/api/v1/webhooks/deliveries',merchant.api_key)).status,200);
  const {Wallet}=await import('ethers');
  const reviewed=await s.withdrawals.quote(merchant.id,'test-user',{asset_id:'ethereum:ETH',amount:'0.01',destination:Wallet.createRandom().address});
  const outgoing=await s.withdrawals.submit(merchant.id,'test-user',reviewed.id);assert.equal(outgoing.status,'broadcast');
  assert.equal((await s.withdrawals.list(merchant.id)).length,1);
  assert.equal((await request('/api/admin/support/'+merchant.id,'a'.repeat(40),'POST',{client_id:'support-postgres',body:'PostgreSQL support fixture'})).status,200);
  assert.equal((await request('/api/admin/support','a'.repeat(40))).body.data[0].id,merchant.id);
  assert.equal((await request('/api/admin/support/'+merchant.id,'a'.repeat(40))).body.messages.length,1);

  const literal=value=>value===null||value===undefined?'NULL':typeof value==='number'?String(value):"'"+String(value).replaceAll("'","''")+"'";
  const rendered=statements.map(({text,values})=>text.replace(/\$(\d+)/g,(_,n)=>literal(values[Number(n)-1]))+';').join('\n');
  const init=spawnSync(join(binaries,'initdb'),['-D',dir,'--auth=trust','--no-locale','-E','UTF8'],{encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});assert.equal(init.status,0,init.error?.message||init.stderr);
  const migration=(readFileSync(new URL('../supabase/migrations/202611050001_fatropay.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611060001_withdrawals.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611220001_email_auth.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611230001_support_chat.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611230002_checkout_builder.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250001_checkout_builder_chats.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250002_transfer_schedules.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250003_invoices.sql',import.meta.url),'utf8')+'\n'+readFileSync(new URL('../supabase/migrations/202611250004_security_alerts.sql',import.meta.url),'utf8'));
  writeFileSync(join(dir,'flow.sql'),migration+'\n\n'+rendered);
  const input=openSync(join(dir,'flow.sql'),'r');
  const run=spawnSync(join(binaries,'postgres'),['--single','-D',dir,'-j','postgres'],{stdio:[input,'pipe','pipe'],encoding:'utf8',timeout:20000,killSignal:'SIGKILL',maxBuffer:8*1024*1024});
  closeSync(input);assert.equal(run.status,0,run.error?.message||run.stderr);assert.doesNotMatch(run.stderr,/ERROR:|FATAL:/,run.stderr);
 }finally{await s.db.close();rmSync(dir,{recursive:true,force:true});}
});
