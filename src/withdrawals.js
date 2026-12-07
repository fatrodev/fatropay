import {randomUUID} from 'node:crypto';
import {formatUnits,parseUnits} from 'ethers';
import {amountUnits} from './assets.js';
import {isNativeQie} from './qie-payout.js';
import {networks} from './networks.js';
import {failure} from './chain-utils.js';
import {withDatabaseLease,assertDatabaseLease} from './workers.js';

const active="('prepared','broadcast','review')";
export async function withdrawalService({db,assets,account,adapter,alerts,payoutContract,now=Date.now,checkFunding=async()=>{}}){
 await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS withdrawal_quotes(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,user_id TEXT NOT NULL,asset_id TEXT NOT NULL,network TEXT NOT NULL,asset_config TEXT NOT NULL,amount_units TEXT NOT NULL,source TEXT NOT NULL,destination TEXT NOT NULL,fee_units TEXT NOT NULL,rent_units TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS withdrawals(id TEXT PRIMARY KEY,quote_id TEXT NOT NULL UNIQUE,merchant_id TEXT NOT NULL,user_id TEXT NOT NULL,asset_id TEXT NOT NULL,network TEXT NOT NULL,currency TEXT NOT NULL,decimals INTEGER NOT NULL,amount_units TEXT NOT NULL,source TEXT NOT NULL,destination TEXT NOT NULL,fee_units TEXT NOT NULL,rent_units TEXT NOT NULL,status TEXT NOT NULL,raw_tx TEXT NOT NULL,tx_hash TEXT NOT NULL,meta TEXT NOT NULL,last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,confirmed_at TEXT);
 CREATE INDEX IF NOT EXISTS withdrawal_owner ON withdrawals(merchant_id,created_at);
 CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_account_active ON withdrawals(merchant_id,network) WHERE status IN ('prepared','broadcast','review');`);
 const config=(a,payout)=>JSON.stringify({id:a.id,network:a.network,chain_id:a.chain_id,contract:a.contract,decimals:a.decimals,...(payout?{payout_contract:payout.contract,payout_execution:payout.executionId}:{})});
 const assetFor=id=>{const a=assets.find(a=>a.id===id);if(!a)throw failure(400,'Select a supported token and network');return a;};
 const txUrl=w=>{const base=networks[w.network].explorer;return base.replace('/address/',['tron','bitcoincash'].includes(w.network)?'/transaction/':'/tx/').replace('/account/','/tx/')+w.tx_hash;};
 const view=w=>({id:w.id,quote_id:w.quote_id,asset_id:w.asset_id,network:w.network,network_name:networks[w.network].name,currency:w.currency,amount:formatUnits(w.amount_units,w.decimals),source:w.source,destination:w.destination,maximum_network_fee:formatUnits(w.fee_units,networks[w.network].native_decimals),account_rent:formatUnits(w.rent_units,networks[w.network].native_decimals),fee_currency:networks[w.network].native_symbol,status:w.status,transaction_hash:w.tx_hash,transaction_url:txUrl(w),last_error:w.last_error,created_at:w.created_at,updated_at:w.updated_at,confirmed_at:w.confirmed_at,...(w.confirmation_progress?{confirmation_progress:w.confirmation_progress}:{})});
 async function ensureAvailable(merchant,network){if(await db.prepare(`SELECT 1 FROM withdrawals WHERE merchant_id=? AND network=? AND status IN ${active}`).get(merchant,network))throw failure(409,'A withdrawal on this network is still processing or needs review. Check its status before sending again.');}
 function quoteView(q){const a=assetFor(q.asset_id),n=networks[a.network];const route=JSON.parse(q.asset_config).payout_contract;return {...(route?{payout_contract:route}:{}),id:q.id,asset_id:a.id,currency:a.symbol,network:a.network,network_name:n.name,amount:formatUnits(q.amount_units,a.decimals),source:q.source,destination:q.destination,maximum_network_fee:formatUnits(q.fee_units,n.native_decimals),account_rent:formatUnits(q.rent_units,n.native_decimals),fee_currency:n.native_symbol,maximum_native_debit:formatUnits(BigInt(q.fee_units)+BigInt(q.rent_units)+(a.contract?0n:BigInt(q.amount_units)),n.native_decimals),expires_at:q.expires_at};}
 async function validateRecipient(asset, driver, input){
  if(typeof input!=='string'||!input||input.length>200||input.trim()!==input)throw failure(400,'Enter a valid destination address');
  const destination=await driver.validateDestination(input);
  const comparesAsEvm=networks[asset.network].family==='evm';
  const matchesContract=asset.contract && (comparesAsEvm
   ? destination.toLowerCase()===asset.contract.toLowerCase()
   : destination===asset.contract);
  if(matchesContract)throw failure(400,'Use the recipient wallet address, not the token contract');
  return destination;
 }
 async function withdrawalTerms(body){
  const a=assetFor(body.asset_id),driver=adapter(a);
  if(body.send_all!==undefined&&typeof body.send_all!=='boolean')throw failure(400,'send_all must be a boolean');
  const amount=body.send_all?null:amountUnits(body.amount,a);
  const destination=await validateRecipient(a,driver,body.destination);
  return {a,driver,amount,destination};
 }
 async function checkRecipient(assetId,input){
  const asset=assetFor(assetId);
  return validateRecipient(asset,adapter(asset),input);
 }
 async function sourceWallet(merchant,a,destination,source){
  if(source!==undefined && (typeof source!=='string' || !source || source.length>200))throw failure(400,'Invalid source wallet');
  const wallet=await account(merchant,a.network,source);
  if((networks[a.network].family==='evm'&&destination.toLowerCase()===wallet.address.toLowerCase())||destination===wallet.address)throw failure(400,'Choose a recipient address other than your assigned wallet');
  return wallet;
 }
 async function scheduleTerms(merchant,body){
  const {a,driver,amount,destination}=await withdrawalTerms({...body,send_all:false});
  const wallet=await sourceWallet(merchant,a,destination);
  const network=networks[a.network];
  let cap;
  try{
   if(typeof body.fee_cap!=='string'||!/^[0-9]{1,20}(\.[0-9]{1,18})?$/.test(body.fee_cap))throw Error();
   cap=parseUnits(body.fee_cap,network.native_decimals);
   if(cap<=0n)throw Error();
  }catch{throw failure(400,'Enter a positive fee cap in '+network.native_symbol+' with valid precision');}
  const contract = isNativeQie(a) ? payoutContract : null;
  if(contract) await driver.validatePayout(a, contract, destination);
  return {...(contract ? {payout_contract:contract} : {}),asset_id:a.id,asset_config:config(a),network:a.network,network_name:network.name,currency:a.symbol,
   amount:formatUnits(amount,a.decimals),destination,source:wallet.address,
   fee_cap:formatUnits(cap,network.native_decimals),fee_currency:network.native_symbol};
 }
 function walletSwapInvalid(swap,asset,amount,destination){
  return networks[asset.network].family!=='evm' || swap.to!==destination ||
   typeof swap.data!=='string' || !/^0x(?:[0-9a-f]{2}){1,14999}$/i.test(swap.data) || BigInt(swap.value)!==amount;
 }
 async function quote(merchant,user,body,scheduledPayout=null,fundingDeadline=Infinity,useLatest=true,swap,exchange){
  let {a,driver,amount,destination}=await withdrawalTerms(body);
  if(swap && (a.contract || walletSwapInvalid(swap,a,amount,destination))) throw failure(409,'Invalid managed swap transaction');
  const quoteId=exchange?.quoteId || 'wq_'+randomUUID();
  const payout=scheduledPayout===null && isNativeQie(a) && payoutContract
   ? {contract:payoutContract,executionId:quoteId} : scheduledPayout;
  return withDatabaseLease(db,`account:${merchant}:${a.network}`,async()=>{
   await ensureAvailable(merchant,a.network);await checkFunding(merchant,a.network);const wallet=await sourceWallet(merchant,a,destination,body.source_address);
   if(swap && swap.from!==wallet.address) throw failure(409,'The assigned wallet changed. Get a fresh swap quote.');
   if(body.send_all&&!driver.maximumWithdrawal)throw failure(503,'Max is unavailable for this network');
   const prepared=body.send_all?await driver.maximumWithdrawal({wallet,asset:a,destination,payout,useLatest}):await driver.prepareWithdrawal({wallet,asset:a,amount,destination,payout,useLatest,swap});
   if(body.send_all){if(typeof prepared.amount!=='bigint'||prepared.amount<=0n)throw failure(409,'No confirmed balance remains after network fees');amount=prepared.amount;}
   const q={id:quoteId,merchant_id:merchant,user_id:user,asset_id:a.id,network:a.network,asset_config:swap||exchange?JSON.stringify({...JSON.parse(config(a,payout)),...(swap?{swap}:{exchange:exchange.order})}):config(a,payout),amount_units:amount.toString(),source:wallet.address,destination,fee_units:prepared.networkFee.toString(),rent_units:(prepared.rentReserve||0n).toString(),created_at:new Date(now()).toISOString(),expires_at:new Date(Math.min(now()+120000,fundingDeadline)).toISOString()};
   await db.prepare('INSERT INTO withdrawal_quotes VALUES(@id,@merchant_id,@user_id,@asset_id,@network,@asset_config,@amount_units,@source,@destination,@fee_units,@rent_units,@created_at,@expires_at)').run(q);
   return quoteView(q);
  });
 }
 async function exchangeReview(merchant,user,quoteId){
  const q=await db.prepare('SELECT * FROM withdrawal_quotes WHERE id=? AND merchant_id=? AND user_id=?').get(quoteId,merchant,user);
  if(!q)return null;
  const {exchange}=JSON.parse(q.asset_config);
  return exchange ? {...exchange,transfer:quoteView(q)} : null;
 }
 async function process(w, checkImmediately = false){
  if(!['prepared','broadcast','review'].includes(w.status))return w;
  const a=assetFor(w.asset_id),driver=adapter(a);let state;
  const inspect=async()=>driver.inspect ? driver.inspect(w,a) : {state:await driver.state(w,a)};
  try{
   let result=await inspect();
   state=result.state;
   const {exchange_fund_by,swap_fund_by}=JSON.parse(w.meta);
   const fundingDeadline=exchange_fund_by ?? swap_fund_by;
   const fundingExpired=state==='unknown' && Number.isFinite(fundingDeadline) && now()>=fundingDeadline;
   if(fundingExpired)state='review';
   if(state==='unknown' && w.status!=='review'){
    await assertDatabaseLease();
    const hash=await driver.broadcast(w,a);
    if(hash!==w.tx_hash)throw failure(503,'The network returned an unexpected transaction identifier');
    w.status='broadcast';w.last_error=null;
    let timer;
    if (checkImmediately) try {
     result=await Promise.race([inspect(),new Promise(resolve=>{timer=setTimeout(()=>resolve({state:'pending'}),750);})]);
     state=result.state;
    } catch { result={state:'pending'};state=result.state; }
    finally { clearTimeout(timer); }
   }
   w.confirmation_progress=result.confirmation_progress;
   if(state==='success'||state==='failed'){
    w.status=state==='success'?'confirmed':'failed';w.confirmed_at=new Date(now()).toISOString();w.last_error=state==='failed'?'The network rejected this transaction. Network fees may still apply.':null;
   }else if(state==='expired'||state==='review'){
    w.status='review';w.last_error=fundingExpired
     ? exchange_fund_by ? 'The exchange funding window expired. Check the transaction and exchange status before retrying.'
       : 'The swap deadline expired. Check the transaction status before retrying.'
     : 'The transaction needs reconciliation. No replacement transaction will be created automatically.';
   }else if(w.status!=='review'){
    w.status='broadcast';w.last_error=null;
   }
  }catch{w.last_error='Unable to verify submission. This withdrawal is saved; checking and retrying the same transaction.';}
  w.updated_at=new Date(now()).toISOString();
  await db.transaction(async()=>{
   await db.prepare('UPDATE withdrawals SET status=?,last_error=?,updated_at=?,confirmed_at=? WHERE id=?').run(w.status,w.last_error,w.updated_at,w.confirmed_at,w.id);
   if(alerts&&['confirmed','failed','review'].includes(w.status)){
    const scheduled=w.quote_id.startsWith('scheduled:'), heading=scheduled?'Scheduled transfer':'Withdrawal';
    const subject=heading+({confirmed:' confirmed',failed:' failed',review:' needs review'}[w.status]);
    const detail=formatUnits(w.amount_units,w.decimals)+' '+w.currency+' on '+networks[w.network].name+' to '+w.destination+'.';
    await alerts.enqueue(w.user_id,w.id+':'+w.status,subject,detail+' '+(w.last_error||'Transaction: '+w.tx_hash));
   }
  })();
  return w;
 }
 async function submit(merchant,user,quoteId,executionId=quoteId,checkImmediately=false){
  if(typeof quoteId!=='string'||quoteId.length>100)throw failure(400,'Review a withdrawal quote first');
  const q=await db.prepare('SELECT * FROM withdrawal_quotes WHERE id=? AND merchant_id=? AND user_id=?').get(quoteId,merchant,user);
  if(!q)throw failure(404,'Withdrawal quote not found');
  return withDatabaseLease(db,`account:${merchant}:${q.network}`,async()=>{
   const prior=await db.prepare('SELECT * FROM withdrawals WHERE quote_id=? AND merchant_id=?').get(executionId,merchant);
   if(prior)return view(await process(prior,checkImmediately));
   if(now()>=Date.parse(q.expires_at))throw failure(409,'The quote expired. Review a new fee estimate before confirming.');
   const a=assetFor(q.asset_id), route=JSON.parse(q.asset_config);
   const payout=route.payout_contract ? {contract:route.payout_contract,executionId} : undefined;
   const {swap,exchange,...savedConfig}=route;
   if(config(a,payout)!==JSON.stringify(savedConfig) || (exchange && (payout || swap || executionId!==quoteId)) || (swap && (a.contract || swap.from!==q.source || walletSwapInvalid(swap,a,BigInt(q.amount_units),q.destination))) || (payout && (!isNativeQie(a) || payout.contract!==payoutContract)))
    throw failure(409,'Transfer configuration changed. Review a new withdrawal quote.');
   await ensureAvailable(merchant,a.network);await checkFunding(merchant,a.network);const wallet=await account(merchant,a.network,q.source);
   if(wallet.address!==q.source)throw failure(409,'The assigned wallet changed. Review a new quote.');
   const driver=adapter(a),amount=BigInt(q.amount_units);
   await assertDatabaseLease();
   const prepared=await driver.prepareWithdrawal({wallet,asset:a,amount,destination:q.destination,payout,swap,useLatest:executionId===quoteId,secret:await wallet.secret()});
   if(prepared.networkFee>BigInt(q.fee_units)||(prepared.rentReserve||0n)>BigInt(q.rent_units))throw failure(409,'Fees increased. Review a new estimate before confirming.');
   if(!prepared.raw||!prepared.hash)throw failure(503,'The network could not prepare the withdrawal');
   await assertDatabaseLease();
   const w={id:'wdr_'+randomUUID(),quote_id:executionId,merchant_id:merchant,user_id:user,asset_id:a.id,network:a.network,currency:a.symbol,decimals:a.decimals,amount_units:q.amount_units,source:q.source,destination:q.destination,fee_units:q.fee_units,rent_units:q.rent_units,status:'prepared',raw_tx:prepared.raw,tx_hash:prepared.hash,meta:JSON.stringify({...prepared.meta,...(exchange?{exchange_fund_by:Date.parse(q.expires_at)}:{}),...(swap?.deadline?{swap_fund_by:swap.deadline}:{})}),last_error:null,created_at:new Date(now()).toISOString(),updated_at:new Date(now()).toISOString(),confirmed_at:null};
   await db.transaction(async()=>{
    for(const input of prepared.meta?.inputs||[]){
     const table=prepared.meta.core?'bitcoin_sweep_inputs':'chain_utxo_inputs';
     if(table==='bitcoin_sweep_inputs')await db.prepare('INSERT INTO bitcoin_sweep_inputs VALUES(?,?,?)').run(input.txid,input.vout,w.id);
     else await db.prepare('INSERT INTO chain_utxo_inputs VALUES(?,?,?,?)').run(a.network,input.txid,input.vout,w.id);
    }
    await db.prepare('INSERT INTO withdrawals VALUES(@id,@quote_id,@merchant_id,@user_id,@asset_id,@network,@currency,@decimals,@amount_units,@source,@destination,@fee_units,@rent_units,@status,@raw_tx,@tx_hash,@meta,@last_error,@created_at,@updated_at,@confirmed_at)').run(w);
   })();
   return view(await process(w,checkImmediately));
  });
 }
 async function estimateScheduleFee(merchant,user,input){
  const asset=assetFor(input.asset_id);
  const payout=isNativeQie(asset) && payoutContract ? {contract:payoutContract,executionId:'scheduled:'+randomUUID()} : false;
  const estimate=await quote(merchant,user,{...input,send_all:false},payout,Infinity,false);
  const decimals=networks[estimate.network].native_decimals;
  const cap=parseUnits(estimate.maximum_network_fee,decimals)+parseUnits(estimate.account_rent,decimals);
  const feeCap=payout ? (cap*125n+99n)/100n : cap;
  return formatUnits(feeCap>0n?feeCap:1n,decimals);
 }
 async function scheduledResult(merchant,executionId){
  const saved=await db.prepare('SELECT * FROM withdrawals WHERE quote_id=? AND merchant_id=?').get(executionId,merchant);
  return saved?view(saved):null;
 }
 async function executeSchedule(merchant,user,terms,executionId){
  const existing=await scheduledResult(merchant,executionId);
  if(existing)return existing;
  const a=assetFor(terms.asset_id),network=networks[a.network];
  if(config(a)!==terms.asset_config)throw failure(409,'Scheduled asset configuration changed.');
  if(terms.payout_contract && (!isNativeQie(a) || terms.payout_contract!==payoutContract))
   throw failure(409,'The authorized QIE payout contract changed. Review and authorize a new schedule.');
  const payout=terms.payout_contract ? {contract:terms.payout_contract,executionId} : false;
  const estimate=await quote(merchant,user,{...terms,source_address:terms.source},payout,Infinity,false);
  if(estimate.source!==terms.source||estimate.destination!==terms.destination)throw failure(409,'Scheduled wallet details changed.');
  const units=value=>parseUnits(value,network.native_decimals);
  if(units(estimate.maximum_network_fee)+units(estimate.account_rent)>units(terms.fee_cap))
   throw failure(409,'Estimated fees exceed the authorized cap.');
  return submit(merchant,user,estimate.id,executionId);
 }
 async function list(merchant){return (await db.prepare('SELECT * FROM withdrawals WHERE merchant_id=? ORDER BY created_at DESC,id DESC LIMIT 50').all(merchant)).map(view);}
 async function refresh(merchant,id){const w=await db.prepare('SELECT * FROM withdrawals WHERE id=? AND merchant_id=?').get(id,merchant);if(!w)throw failure(404,'Withdrawal not found');return withDatabaseLease(db,`account:${merchant}:${w.network}`,async()=>view(await process(await db.prepare('SELECT * FROM withdrawals WHERE id=?').get(w.id))));}
 async function tick({budgetMs=15000}={}){
  const started=Date.now();
  for(const w of await db.prepare(`SELECT id,merchant_id FROM withdrawals WHERE status IN ${active} ORDER BY updated_at,id LIMIT 10`).all()){
   if(Date.now()-started>budgetMs)break;try{await refresh(w.merchant_id,w.id);}catch{/* Saved transfers retry on the next scan. */}
  }
 }
 return {checkRecipient,quote,exchangeReview,submit,list,refresh,tick,ensureAvailable,scheduleTerms,executeSchedule,scheduledResult,estimateScheduleFee};
}

export function installWithdrawalRoutes(app,{requireSession,requireTransactionPin,authorizeTransaction,withdrawals,getQuotes,changellyFunding}){
 app.post('/api/v1/withdrawals/validate-recipient',requireSession,async(req,res)=>{
  const destination=await withdrawals.checkRecipient(req.body.asset_id,req.body.destination);
  res.json({destination});
 });
 app.post('/api/v1/withdrawals/quote',requireSession,async(req,res)=>{
  requireTransactionPin(req);
  const body={...req.body};
  if(body.usd_amount!==undefined){
   if(body.send_all || body.amount!==undefined || typeof body.usd_amount!=='string' || !/^\d{1,10}(\.\d{1,2})?$/.test(body.usd_amount))
    throw failure(400,'Enter a USD amount with up to two decimal places');
   const cents=parseUnits(body.usd_amount,2);
   if(cents<=0n)throw failure(400,'Enter a positive USD amount');
   const asset=(await getQuotes(req.merchant.id)).data.find(asset=>asset.id===body.asset_id);
   if(!asset?.price_usd)throw failure(409,'A current USD price is unavailable. Enter an amount in tokens.');
   const price=parseUnits(asset.price_usd.toFixed(18),18);
   if(price<=0n)throw failure(409,'A usable USD price is unavailable. Enter an amount in tokens.');
   const units=cents*10n**BigInt(16+asset.decimals)/price;
   if(units<=0n)throw failure(400,'This USD amount is below the smallest transferable unit');
   body.amount=formatUnits(units,asset.decimals);
  }
  const fundingDeadline = body.funding_ticket === undefined ? undefined : changellyFunding(body.funding_ticket,req.session,body);
  const quote=await withdrawals.quote(req.merchant.id,req.session.user_id,body,fundingDeadline === undefined ? null : false,fundingDeadline);
  res.status(201).json({...quote,usd_amount:body.usd_amount,authorization:'pin'});
 });
 app.post('/api/v1/withdrawals',requireSession,async(req,res)=>{await authorizeTransaction(req);res.status(202).json(await withdrawals.submit(req.merchant.id,req.session.user_id,req.body.quote_id,undefined,true));});
 app.get('/api/v1/withdrawals',requireSession,async(req,res)=>res.json({data:await withdrawals.list(req.merchant.id)}));
 app.post('/api/v1/withdrawals/:id/refresh',requireSession,async(req,res)=>res.json(await withdrawals.refresh(req.merchant.id,req.params.id)));
}
