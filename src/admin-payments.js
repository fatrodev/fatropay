import {formatUnits} from 'ethers';
import {failure,canCheckReportedPayment} from './chain-utils.js';

export function installAdminPayments(app,{db,admin,settlements,safe,assetFor,now}){
 const privateResponse=(req,res,next)=>{res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer'});next();};
 app.get('/admin',privateResponse,(req,res)=>res.sendFile(new URL('../public/admin.html',import.meta.url).pathname));
 app.get('/api/admin/payments',admin,privateResponse,async(req,res)=>{
  const search=typeof req.query.search==='string'?req.query.search.trim():'';
  if(search.length>200)throw failure(400,'Search is too long');
  const rows=search?await db.prepare('SELECT * FROM payments WHERE id=? OR address=? OR reference=? OR merchant_id=? ORDER BY created_at DESC LIMIT 100').all(search,search,search,search):await db.prepare('SELECT * FROM payments ORDER BY created_at DESC LIMIT 100').all();
  res.json({data:await Promise.all(rows.map(safe))});
 });
 app.post('/api/admin/payments/:id/check',admin,privateResponse,async(req,res)=>{
  let p=await db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if(!p)throw failure(404,'Payment not found');
  if(!canCheckReportedPayment(p,now()))
   throw failure(409,'The 24-hour manual check window has ended. Use individual payment recovery if a later deposit was reported.');
  const balances=await settlements.refresh(p);
  p=await db.prepare('SELECT * FROM payments WHERE id=?').get(p.id);
  const reconciliationRow = await db.prepare('SELECT value FROM app_meta WHERE key=?').get('admin_reconcile:'+p.id);
  const reconciliation = reconciliationRow ? JSON.parse(reconciliationRow.value) : null;
  const settled=['swept','sweeping','sweep_failed'].includes(p.status),asset=assetFor(p),requested=BigInt(p.amount);
  const live=balances.latest>balances.confirmed?balances.latest:balances.confirmed;
  const received=reconciliation ? reconciliation.rounds.reduce((total,round)=>total+BigInt(round.received_units),0n) : settled&&p.received_amount!==null?BigInt(p.received_amount):live;
  const confirmed=reconciliation ? received : settled&&p.confirmed_received_amount!==null?BigInt(p.confirmed_received_amount):balances.confirmed;
  const checkedAt=now(),inside=checkedAt>=Date.parse(p.created_at)&&checkedAt<=Date.parse(p.expires_at);
  res.json({payment:await safe(p),reconciliation,checked_at:new Date(checkedAt).toISOString(),has_received_funds:received>0n,
   funding_status:received===0n?'unpaid':received<requested?'underpaid':received>requested?'overpaid':'exact',
   received_amount:formatUnits(received,asset.decimals),confirmed_received_amount:formatUnits(confirmed,asset.decimals),difference:formatUnits(received-requested,asset.decimals),
   live_address_balance:formatUnits(live,asset.decimals),payment_window:{starts_at:p.created_at,expires_at:p.expires_at},
   observed_within_window:received>0n&&(inside||Boolean(p.received_at&&Date.parse(p.received_at)>=Date.parse(p.created_at)&&Date.parse(p.received_at)<=Date.parse(p.expires_at))),
   full_funding_observed_at:p.received_at,
   timing_note:'Checks report observed balances, not a complete transaction history. A check after expiry cannot prove when an unobserved deposit arrived. Underpayments are not automatically marked paid.'});
 });
}
