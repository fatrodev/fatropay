import {Wallet,Transaction,getAddress,keccak256} from 'ethers';
import {erc20} from './assets.js';
import {networks} from './networks.js';
import {hasQiePayoutReceipt,isNativeQie,payoutData,validateQiePayout} from './qie-payout.js';
import {failure} from './chain-utils.js';

export function evmWithdrawalDriver({db,rpc,confirmations}){
 async function validateDestination(destination){
  try{const address=getAddress(destination);if(address==='0x0000000000000000000000000000000000000000')throw 0;return address;}
  catch{throw failure(400,'Enter a valid nonzero address on the selected network');}
 }
 async function validatePayout(asset,contract,destination){
  await validateQiePayout(await rpc(asset.network),contract,destination);
 }
 async function spendingBlock(provider, useLatest){
  return useLatest ? 'latest' : Math.max(0,(await provider.getBlockNumber())-confirmations+1);
 }
 async function prepareWithdrawal({wallet,asset,amount,destination,secret,payout,swap,useLatest=false}){
  const r=await rpc(asset.network),tag=await spendingBlock(r,useLatest);
  const [confirmed,pending]=await Promise.all([r.getBalance(wallet.address,tag),r.getBalance(wallet.address,'pending')]);
  let to=destination,data=swap?.data || '0x',value=amount;
  if(payout){
   if(!isNativeQie(asset))throw failure(503,'QIE payout requires a native QIE asset');
   await validateQiePayout(r,payout.contract,destination);
   to=payout.contract;
   data=payoutData(payout.executionId,destination);
  }
  if(asset.contract){
   if(destination.toLowerCase()===asset.contract.toLowerCase())throw failure(400,'Use the recipient wallet address, not the token contract');
   if(await r.getCode(asset.contract)==='0x')throw failure(503,'Token contract is unavailable');
   const decimals=erc20.decodeFunctionResult('decimals',await r.call({to:asset.contract,data:erc20.encodeFunctionData('decimals')}))[0];
   if(Number(decimals)!==asset.decimals)throw failure(503,'Token precision does not match the registry');
   for(const blockTag of [tag,'pending']){
    const balance=erc20.decodeFunctionResult('balanceOf',await r.call({to:asset.contract,data:erc20.encodeFunctionData('balanceOf',[wallet.address]),blockTag}))[0];
    if(balance<amount)throw failure(409,useLatest?'Insufficient available token balance':'Insufficient confirmed token balance');
   }
   to=asset.contract;value=0n;data=erc20.encodeFunctionData('transfer',[destination,amount]);
   const result=await r.call({from:wallet.address,to,data,value});
   if(!(result==='0x'&&asset.transfer_returns==='optional')&&!erc20.decodeFunctionResult('transfer',result)[0])throw failure(409,'Token transfer simulation was rejected');
  }
  const gasPrice=(await r.getFeeData()).gasPrice;
  if(!gasPrice||gasPrice<=0n)throw failure(503,'Network fee estimate is unavailable');
  const insufficient=()=>failure(409,`Insufficient ${networks[asset.network].native_symbol} for the amount and maximum network fee`);
  if(swap&&(confirmed<value||pending<value))throw insufficient();
  let estimated;
  try{
   estimated=await r.estimateGas({from:wallet.address,to,data,value});
  }catch(error){
   if(swap&&error.code==='INSUFFICIENT_FUNDS')throw insufficient();
   throw error;
  }
  const gas=estimated*120n/100n;
  if(gas<21000n||gas>500000n)throw failure(409,'Transfer exceeds the supported gas budget');
  const networkFee=gas*gasPrice,required=value+networkFee;
  if(confirmed<required||pending<required)throw insufficient();
  const result={networkFee,rentReserve:0n,meta:{gas:gas.toString(),gasPrice:gasPrice.toString(),...(payout?{payout_contract:payout.contract}:{}),...(swap?{swap_data_hash:keccak256(data)}:{})}};
  if(secret){
   const signer=new Wallet(secret);if(signer.address!==wallet.address)throw failure(503,'Withdrawal signing key does not match the account');
   let nonce=await r.getTransactionCount(wallet.address,'pending');
   for(const row of await db.prepare('SELECT f.raw_tx FROM gas_fundings f JOIN payments p ON p.id=f.payment_id WHERE p.merchant_id=? AND p.network=?').all(wallet.merchant_id,asset.network)){
    const tx=Transaction.from(row.raw_tx);
    if(tx.from===wallet.address)nonce=Math.max(nonce,tx.nonce+1);
   }
   for(const row of await db.prepare('SELECT raw_tx FROM withdrawals WHERE merchant_id=? AND network=? AND source=?').all(wallet.merchant_id,asset.network,wallet.address))nonce=Math.max(nonce,Transaction.from(row.raw_tx).nonce+1);
   const raw=await signer.signTransaction({to,data,value,gasLimit:gas,gasPrice,nonce,chainId:asset.chain_id,type:0});
   return {...result,raw,hash:keccak256(raw),meta:{...result.meta,nonce}};
  }
  return result;
 }
 // A read-only, bounded gas quote for admin recovery. It never signs or sends.
 async function reconciliationGas({wallet,asset,amount,destination,reserve=0n}){
  await validateDestination(destination);
  const r=await rpc(asset.network),tag=Math.max(0,(await r.getBlockNumber())-confirmations+1);
  const [confirmed,pending]=await Promise.all([r.getBalance(wallet.address,tag),r.getBalance(wallet.address,'pending')]);
  const balance=confirmed<pending?confirmed:pending;
  const gasPrice=(await r.getFeeData()).gasPrice;
  if(!gasPrice||gasPrice<=0n)throw failure(503,'Network fee estimate is unavailable');
  let gas=25200n;
  if(asset.contract){
   if(await r.getCode(asset.contract)==='0x')throw failure(503,'Token contract is unavailable');
   const decimals=erc20.decodeFunctionResult('decimals',await r.call({to:asset.contract,data:erc20.encodeFunctionData('decimals')}))[0];
   if(Number(decimals)!==asset.decimals)throw failure(503,'Token precision does not match the registry');
   for(const blockTag of [tag,'pending']){
    const units=erc20.decodeFunctionResult('balanceOf',await r.call({to:asset.contract,data:erc20.encodeFunctionData('balanceOf',[wallet.address]),blockTag}))[0];
    if(units<amount+reserve)throw failure(409,'Insufficient confirmed token balance');
   }
   const data=erc20.encodeFunctionData('transfer',[destination,amount]);
   const result=await r.call({from:wallet.address,to:asset.contract,data,value:0n});
   if(!(result==='0x'&&asset.transfer_returns==='optional')&&!erc20.decodeFunctionResult('transfer',result)[0])throw failure(409,'Token transfer simulation was rejected');
   // Match the normal settlement's bounded budget when the source cannot yet estimate gas.
   gas=120000n;
   if(balance>0n){
    try{gas=await r.estimateGas({from:wallet.address,to:asset.contract,data,value:0n})*120n/100n;}
    catch(error){const message=[error.code,error.shortMessage,error.message,error.info?.error?.message].filter(Boolean).join(' ');if(balance>=gas*gasPrice||!/INSUFFICIENT_FUNDS|insufficient.*(?:fund|balance)|funds.*gas/i.test(message))throw error;}
   }
   if(gas>120000n)throw failure(409,'Token transfer exceeds supported gas funding budget');
  }
  const networkFee=gas*gasPrice;
  if(!asset.contract&&balance<amount+reserve)throw failure(409,'Payment balance no longer covers recorded proceeds; review this address before gas funding');
  // Native proceeds normally pay their own fee. Sponsor only when otherwise uneconomic.
  const sponsored=!asset.contract&&amount<=networkFee;
  const required=asset.contract?networkFee:(sponsored?amount+networkFee+reserve:amount+reserve);
  return {shortfall:required>balance?required-balance:0n,networkFee,sponsored};
 }
 async function reconciliationRemainder({asset,opening,funded,transfers}){
  if(asset.contract)throw failure(503,'Native gas remainder requires a native asset');
  const r=await rpc(asset.network);let remaining=opening+funded;
  for(const w of transfers){
   checkSaved(w,asset);
   const receipt=await r.getTransactionReceipt(w.tx_hash),tx=Transaction.from(w.raw_tx);
   if(!receipt||receipt.status!==1||typeof receipt.gasUsed!=='bigint'||receipt.gasUsed<0n||receipt.gasUsed>tx.gasLimit)throw failure(503,'Confirmed network fee details are unavailable; retry reconciliation');
   if(!Number.isInteger(receipt.blockNumber)||(await r.getBlockNumber())-receipt.blockNumber+1<confirmations)throw failure(409,'Network fee receipt is awaiting confirmations');
   remaining-=tx.value+receipt.gasUsed*tx.gasPrice;
  }
  if(remaining<0n)throw failure(409,'Native balance accounting needs operator review');
  return remaining;
 }
 async function maximumWithdrawal({wallet,asset,destination,payout,useLatest=false}){
  const r=await rpc(asset.network),tag=await spendingBlock(r,useLatest);
  const read=async blockTag=>asset.contract?erc20.decodeFunctionResult('balanceOf',await r.call({to:asset.contract,data:erc20.encodeFunctionData('balanceOf',[wallet.address]),blockTag}))[0]:r.getBalance(wallet.address,blockTag);
  const [confirmed,pending]=await Promise.all([read(tag),read('pending')]),available=confirmed<pending?confirmed:pending;
  if(available<=0n)throw failure(409,useLatest?'No balance is available to send':'No confirmed balance is available to send');
  if(asset.contract)return {amount:available,...await prepareWithdrawal({wallet,asset,destination,amount:available,useLatest})};
  const first=await prepareWithdrawal({wallet,asset,destination,amount:1n,payout,useLatest});
  let amount=available-first.networkFee;
  for(let attempt=0;attempt<3;attempt++){
   if(amount<=0n)throw failure(409,'Confirmed balance cannot cover the network fee');
   const prepared=await prepareWithdrawal({wallet,asset,destination,amount,payout,useLatest}),maximum=available-prepared.networkFee;
   if(maximum===amount)return {amount,...prepared};amount=maximum;
  }
  throw failure(409,'Network fee changed while calculating Send all. Please retry.');
 }
 function checkSaved(w,asset){
  const tx=Transaction.from(w.raw_tx),amount=BigInt(w.amount_units);
  const {payout_contract:contract,swap_data_hash}=JSON.parse(w.meta);
  if(contract&&(!isNativeQie(asset)||!/^(?:scheduled:|wq_)/.test(w.quote_id)))throw failure(503,'Saved payout has an invalid route');
  const data=contract?payoutData(w.quote_id,w.destination):asset.contract?erc20.encodeFunctionData('transfer',[w.destination,amount]):'0x';
  if(swap_data_hash && (contract || asset.contract || tx.data==='0x' || keccak256(tx.data)!==swap_data_hash))
   throw failure(503,'Saved swap failed integrity checks');
  if(tx.hash!==w.tx_hash||tx.from!==w.source||tx.chainId!==BigInt(asset.chain_id)||tx.to!==(contract||asset.contract||w.destination)||tx.value!==(asset.contract?0n:amount)||(!swap_data_hash&&tx.data!==data)||!tx.gasPrice||tx.gasPrice*tx.gasLimit>BigInt(w.fee_units))throw failure(503,'Saved withdrawal failed integrity checks');
  return contract;
 }
 async function inspect(w,asset){
  const contract=checkSaved(w,asset);const r=await rpc(asset.network),receipt=await r.getTransactionReceipt(w.tx_hash);
  if(!receipt)return {state:(r.getTransaction&&await r.getTransaction(w.tx_hash))?'pending':'unknown'};
  if(!Number.isInteger(receipt.blockNumber))return {state:'pending'};
  const count=(await r.getBlockNumber())-receipt.blockNumber+1;
  const ready=count>=confirmations;
  if(receipt.status!==1)return {state:ready?'failed':'pending'};
  if(contract&&!hasQiePayoutReceipt(receipt.logs,w,contract))return {state:ready?'review':'pending'};
  if(asset.contract&&!receipt.logs?.some(log=>{try{if(log.address.toLowerCase()!==asset.contract.toLowerCase())return false;const e=erc20.parseLog(log);return e?.name==='Transfer'&&e.args.from.toLowerCase()===w.source.toLowerCase()&&e.args.to.toLowerCase()===w.destination.toLowerCase()&&e.args.value===BigInt(w.amount_units);}catch{return false;}}))return {state:ready?'review':'pending'};
  return {state:ready?'success':'pending',...(count>0?{confirmation_progress:{count:Math.min(count,confirmations),required:confirmations}}:{})};
 }
 async function state(w,asset){return (await inspect(w,asset)).state;}
 async function broadcast(w,asset){checkSaved(w,asset);const r=await rpc(asset.network);await r.broadcastTransaction(w.raw_tx);return w.tx_hash;}
 return {validateDestination,validatePayout,prepareWithdrawal,maximumWithdrawal,reconciliationGas,reconciliationRemainder,state,inspect,broadcast};
}
