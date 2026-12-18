import 'dotenv/config';
import {readFileSync} from 'node:fs';
import {postgresPool} from '../src/database.js';
import {networks} from '../src/networks.js';
const environment=process.env.FATROPAY_NETWORK||'mainnet';
const network=networks[environment];
if(environment!=='mainnet'&&!network?.testnet)throw Error('FATROPAY_NETWORK must be mainnet, sepolia or qietestnet');
const databaseKey=network?.testnet?network.rpc_env.replace(/RPC_URL$/, 'DATABASE_URL'):'DATABASE_URL';
const connection=process.env[databaseKey];
if(network?.testnet&&(!connection||connection===process.env.DATABASE_URL))
 throw Error('Set a separate '+databaseKey+' for the testnet migration');
const pool=postgresPool(connection);
const client=await pool.connect();
try{
 await client.query('BEGIN');
 await client.query("SELECT pg_advisory_xact_lock(hashtext('fatropay-schema-migration'))");
 const exists=await client.query("SELECT to_regclass('fatropay.app_meta') AS name");
 if(exists.rows[0].name){
  const rows=await client.query("SELECT key,value FROM fatropay.app_meta WHERE key IN ('environment','schema_version')");
  const meta=Object.fromEntries(rows.rows.map(r=>[r.key,r.value]));
  if(meta.environment!==environment||!['1','2'].includes(meta.schema_version))throw Error('Existing Fatropay schema is incompatible; refusing migration');
 }else{
  const occupied=await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema='fatropay' LIMIT 1");
  if(occupied.rowCount)throw Error('Fatropay schema contains unmarked tables; refusing migration');
  await client.query(readFileSync(new URL('../supabase/migrations/202611050001_fatropay.sql',import.meta.url),'utf8'));
  await client.query("UPDATE fatropay.app_meta SET value=$1 WHERE key='environment'",[environment]);
  console.log('Fatropay '+environment+' schema installed.');
 }
 const installed=await client.query("SELECT value FROM fatropay.app_meta WHERE key='schema_version'");
 if(installed.rows[0].value==='1'){
  await client.query(readFileSync(new URL('../supabase/migrations/202611060001_withdrawals.sql',import.meta.url),'utf8'));
  console.log('Withdrawal schema installed; existing application data preserved.');
 }
 const emailSchema=await client.query("SELECT to_regclass('fatropay.auth_email_verifications') AS verification, to_regclass('fatropay.auth_email_tokens') AS tokens");
 if(!emailSchema.rows[0].verification||!emailSchema.rows[0].tokens){
  await client.query(readFileSync(new URL('../supabase/migrations/202611220001_email_auth.sql',import.meta.url),'utf8'));
  console.log('Email authentication schema installed; existing accounts preserved.');
 }
 const supportSchema=await client.query("SELECT to_regclass('fatropay.support_messages') AS name");
 if(!supportSchema.rows[0].name){
  await client.query(readFileSync(new URL('../supabase/migrations/202611230001_support_chat.sql',import.meta.url),'utf8'));
  console.log('Support chat schema installed.');
 }
 const builderSchema=await client.query("SELECT to_regclass('fatropay.checkout_builder_sites') AS name");
 if(!builderSchema.rows[0].name){
  await client.query(readFileSync(new URL('../supabase/migrations/202611230002_checkout_builder.sql',import.meta.url),'utf8'));
  console.log('Checkout builder schema installed.');
 }
 const chatSchema=await client.query("SELECT to_regclass('fatropay.checkout_builder_chats') AS name");
 if(!chatSchema.rows[0].name){
  await client.query(readFileSync(new URL('../supabase/migrations/202611250001_checkout_builder_chats.sql',import.meta.url),'utf8'));
  console.log('AI chat history schema installed.');
 }
 const scheduleSchema=await client.query("SELECT to_regclass('fatropay.transfer_schedules') AS schedules, to_regclass('fatropay.transfer_schedule_runs') AS runs");
 if(!scheduleSchema.rows[0].schedules||!scheduleSchema.rows[0].runs){
  await client.query(readFileSync(new URL('../supabase/migrations/202611250002_transfer_schedules.sql',import.meta.url),'utf8'));
  console.log('Scheduled transfers schema installed.');
 }
 const invoiceSchema=await client.query("SELECT to_regclass('fatropay.invoices') AS name");
 if(!invoiceSchema.rows[0].name){
  await client.query(readFileSync(new URL('../supabase/migrations/202611250003_invoices.sql',import.meta.url),'utf8'));
  console.log('Invoicing schema installed.');
 }
 const securitySchema=await client.query("SELECT to_regclass('fatropay.auth_totp') AS auth, to_regclass('fatropay.transfer_schedule_reviews') AS reviews, to_regclass('fatropay.email_alerts') AS alerts");
 if(Object.values(securitySchema.rows[0]).some(value=>!value)){
  await client.query(readFileSync(new URL('../supabase/migrations/202611250004_security_alerts.sql',import.meta.url),'utf8'));
  console.log('Two-factor authorization and email alert schemas installed.');
 }
 const accounts=await client.query("SELECT to_regclass('fatropay.account_usernames') AS usernames, to_regclass('fatropay.qie_id_accounts') AS qie_accounts, to_regclass('fatropay.qie_id_challenges') AS qie_challenges");
 if(!accounts.rows[0].usernames){
  await client.query(readFileSync(new URL('../supabase/migrations/202611280001_account_usernames.sql',import.meta.url),'utf8'));
  console.log('Merchant usernames schema installed.');
 }
 if(!accounts.rows[0].qie_accounts||!accounts.rows[0].qie_challenges){
  await client.query(readFileSync(new URL('../supabase/migrations/202611280002_qie_id_auth.sql',import.meta.url),'utf8'));
  console.log('QIE ID sign-in schema installed.');
 }
 const accountTypeSchema=await client.query("SELECT to_regclass('fatropay.account_types') AS name");
 if(!accountTypeSchema.rows[0].name){
  await client.query(readFileSync(new URL('../supabase/migrations/202612050001_account_types.sql',import.meta.url),'utf8'));
  console.log('Personal and business account types installed.');
 }
 const pinSchema=await client.query("SELECT to_regclass('fatropay.transaction_pins') AS pins, to_regclass('fatropay.session_activity') AS activity");
 if(!pinSchema.rows[0].pins||!pinSchema.rows[0].activity){
  await client.query(readFileSync(new URL('../supabase/migrations/202611280003_transaction_pin.sql',import.meta.url),'utf8'));
  console.log('Transaction PIN and session activity schema installed.');
 }
 const fiberSchema=await client.query("SELECT to_regclass('fatropay.fiber_invoices') AS name");
 if(!fiberSchema.rows[0].name) {
  await client.query(readFileSync(new URL('../supabase/migrations/202612140001_fiber_checkout.sql',import.meta.url),'utf8'));
  console.log('Fiber checkout schema installed.');
 }
 const fiberFulfillment = await client.query("SELECT to_regclass('fatropay.fiber_fulfillments') AS name");
 if (!fiberFulfillment.rows[0].name) {
  await client.query(readFileSync(new URL('../supabase/migrations/202612180001_fiber_fulfillment.sql',import.meta.url),'utf8'));
  console.log('Fiber fulfillment schema installed.');
 }
 await client.query('COMMIT');
}catch(error){await client.query('ROLLBACK');console.error('Migration failed:',error.code||error.message);process.exitCode=1;}
finally{client.release();await pool.end();}
