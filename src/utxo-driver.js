import {randomBytes} from 'node:crypto';
import {formatUnits} from 'ethers';
import {failure,integer,sdkImport,safeNumber} from './chain-utils.js';
import {btcSats} from './bitcoin.js';

export function utxoDriver({network,rpc,confirmations=6,loadSdk=sdkImport,db}){
 const cash=network==='bitcoincash',host=cash?'bitcoincash-mainnet.g.alchemy.com':'bitcoin-mainnet.g.alchemy.com';
 let modules;
 async function sdk(){
  if(!modules)modules=cash?loadSdk('@bitpay-labs/bitcore-lib-cash').then(m=>({cash:m.default||m})):Promise.all([loadSdk('bitcoinjs-lib'),loadSdk('ecpair'),loadSdk('tiny-secp256k1')]).then(([bitcoin,pairs,ecc])=>{
   const curve=ecc.default||ecc;
   bitcoin.initEccLib(curve);
   return {bitcoin,pairs:pairs.ECPairFactory(curve)};
  });
  try{return await modules;}catch(e){modules=null;throw e;}
 }
 async function identity(){const s=await sdk();if(cash){const key=new s.cash.PrivateKey();return {address:key.toAddress().toCashAddress(),secret:key.toString()};}const key=s.pairs.makeRandom({rng:size=>randomBytes(size)});return {address:s.bitcoin.payments.p2wpkh({pubkey:key.publicKey}).address,secret:key.toWIF()};}
 async function ready(){
  if(!rpc)throw failure(503,`Set ${cash?'BCH_RPC_URL':'BTC_RPC_URL'} to an Alchemy mainnet endpoint`);
  if(new URL(rpc.url).hostname!==host)throw failure(503,'Hosted UTXO signing currently requires the matching Alchemy mainnet endpoint');
  const info=await rpc.call('getblockchaininfo');if(info.chain!=='main')throw failure(503,'UTXO RPC is not mainnet');return info;
 }
 async function rows(address){
  let result;
  try{result=await rpc.get('/api/v2/utxo/'+encodeURIComponent(address));}
  catch(error){
   if([401,403,404].includes(error.upstreamStatus))throw Object.assign(failure(503,`${cash?'Bitcoin Cash':'Bitcoin'} address indexing is unavailable. Enable the Alchemy UTXO add-on for this network and check the API key's access permissions.`),{upstreamStatus:error.upstreamStatus});
   if(error.upstreamStatus===429)throw failure(503,`${cash?'Bitcoin Cash':'Bitcoin'} provider rate limit reached. Wait and retry verification.`);
   throw error;
  }
  if(!Array.isArray(result))throw failure(503,'Invalid UTXO response');
  const seen=new Set();return result.map(r=>{const outpoint=r.txid+':'+r.vout;
   if(!/^[a-f0-9]{64}$/.test(r.txid)||!Number.isSafeInteger(r.vout)||r.vout<0||!Number.isSafeInteger(r.confirmations)||r.confirmations<0||seen.has(outpoint))throw failure(503,'Invalid or duplicate UTXO');
   seen.add(outpoint);const value=integer(r.value);if(value>21000000n*100000000n)throw failure(503,'Invalid UTXO value');return {...r,value};
  });
 }
 async function verifiedRows(address){
  const list=await rows(address);if(list.length>1000)throw failure(503,'Too many UTXOs to verify safely; operator consolidation is required');
  if(!list.length)return [];
  const s=await sdk(),script=cash?s.cash.Script.buildPublicKeyHashOut(address).toHex():Buffer.from(s.bitcoin.address.toOutputScript(address)).toString('hex'),verified=[];
  for(let offset=0;offset<list.length;offset+=4){
   for(const {row,actual} of await Promise.all(list.slice(offset,offset+4).map(async row=>({row,actual:await rpc.call('gettxout',[row.txid,row.vout,true])})))){
    if(!actual)continue;
    if(actual.scriptPubKey?.hex!==script||btcSats(actual.value)!==row.value||!Number.isSafeInteger(actual.confirmations)||actual.confirmations<0)throw failure(503,'Address indexer output does not match the live Bitcoin-family chain');
    verified.push({...row,indexer_confirmations:row.confirmations,confirmations:actual.confirmations,coinbase:!!actual.coinbase});
   }
  }
  return verified;
 }
 const eligible=(row,minimum)=>row.confirmations>=minimum&&(!row.coinbase||row.confirmations>=100);
 const spendable=row=>eligible(row,confirmations);
 async function balances(address){const verified=await verifiedRows(address);return {latest:verified.reduce((sum,r)=>sum+r.value,0n),confirmed:verified.filter(spendable).reduce((sum,r)=>sum+r.value,0n),
  [cash?'checkoutConfirmed':'available']:verified.filter(row=>eligible(row,1)).reduce((sum,r)=>sum+r.value,0n)};}
 async function confirmationDetails(address){
  const info=await ready(),verified=await verifiedRows(address);
  return {address,node_height:Number.isSafeInteger(info.blocks)?info.blocks:null,node_headers:Number.isSafeInteger(info.headers)?info.headers:null,node_syncing:info.initialblockdownload===true,required_confirmations:confirmations,balance:formatUnits(verified.reduce((sum,r)=>sum+r.value,0n),8),confirmed_balance:formatUnits(verified.filter(spendable).reduce((sum,r)=>sum+r.value,0n),8),outputs:verified.map(row=>({transaction_id:row.txid,vout:row.vout,amount:formatUnits(row.value,8),confirmations:row.confirmations,indexer_confirmations:row.indexer_confirmations,coinbase:row.coinbase,eligible:spendable(row),reason:spendable(row)?'Confirmed':row.coinbase&&row.confirmations<100?'Coinbase maturity requires 100 confirmations':`Awaiting ${confirmations} confirmations`}))};
 }
 async function prepare({p,destination,platformFee,secret,firstBlock=false}){
  const minimum=firstBlock?1:confirmations;
  const s=await sdk(),key=cash?s.cash.PrivateKey.fromWIF(secret):s.pairs.fromWIF(secret);
  const script=cash?Buffer.from(s.cash.Script.buildPublicKeyHashOut(key.toAddress()).toHex(),'hex'):Buffer.from(s.bitcoin.payments.p2wpkh({pubkey:key.publicKey}).output);
  const own=cash?key.toAddress().toCashAddress():s.bitcoin.payments.p2wpkh({pubkey:key.publicKey}).address;
  if(own!==p.address)throw failure(503,'Deposit key does not match its UTXO address');
  const candidates=(await verifiedRows(p.address)).filter(row=>eligible(row,minimum));
  if(candidates.length>100)throw failure(409,'Too many payment inputs; operator consolidation required');
  const list=[];
  for(const row of candidates){
   const actual=await rpc.call('gettxout',[row.txid,row.vout,true]);
   if(!actual||actual.confirmations<minimum||actual.scriptPubKey?.hex!==script.toString('hex')||btcSats(actual.value)!==row.value||(actual.coinbase&&actual.confirmations<100))throw failure(409,'Indexed payment output no longer matches the confirmed chain');
   list.push(row);
  }
  const total=list.reduce((sum,row)=>sum+row.value,0n);if(total<BigInt(p.amount))throw failure(409,'Payment has insufficient confirmed funds');
  // Recompute against the verified, live UTXO set rather than stale indexer balances.
  const quotedFee=total*BigInt(p.fee_bps)/10000n;
  if(p.fee_bps!==undefined)platformFee=quotedFee;
  let rate;
  try{rate=(await rpc.call('estimatesmartfee',[Math.max(2,confirmations)])).feerate;}
  catch(error){if(cash&&error.rpcCode===-32601)rate=await rpc.call('estimatefee',[]);else throw error;}
  if(!rate||Number(rate)<=0)throw failure(503,'UTXO fee estimate unavailable');
  const satKvb=btcSats(rate);if(satKvb>1000000n)throw failure(409,'UTXO fee rate exceeds the configured limit');
  const dust=cash?546n:294n;if(platformFee>0n&&platformFee<dust)throw failure(409,'Platform fee would create a dust output; use a larger payment');
  const bytes=(cash?10:11)+(cash?148:69)*list.length+(cash?34:31)*(platformFee>0n?2:1);
  const networkFee=(BigInt(bytes)*satKvb+999n)/1000n,value=total-platformFee-networkFee;
  if(value<dust||networkFee>1000000n)throw failure(409,'Payment cannot cover the UTXO settlement fees');
  let raw,hash;
  if(cash){
   const tx=new s.cash.Transaction().from(list.map(r=>({txId:r.txid,outputIndex:r.vout,script:script.toString('hex'),satoshis:safeNumber(r.value)}))).to(destination,safeNumber(value));
   if(platformFee>0n)tx.to(p.address,safeNumber(platformFee));tx.fee(safeNumber(networkFee)).sign(key,0x41);raw=tx.serialize();hash=tx.hash;
   if(tx.inputs.length!==list.length||tx.outputs.length!==(platformFee>0n?2:1))throw failure(503,'Unexpected BCH transaction structure');
  }else{
   const psbt=new s.bitcoin.Psbt();for(const row of list)psbt.addInput({hash:row.txid,index:row.vout,witnessUtxo:{script,value:row.value}});
   psbt.addOutput({address:destination,value});if(platformFee>0n)psbt.addOutput({address:p.address,value:platformFee});
   psbt.signAllInputs(key);psbt.finalizeAllInputs();const tx=psbt.extractTransaction();
   if(tx.virtualSize()>bytes||psbt.getFee()!==networkFee)throw failure(503,'Unexpected Bitcoin transaction fee');raw=tx.toHex();hash=tx.getId();
  }
  return {raw,hash,value,networkFee,platformFee,meta:{inputs:list.map(r=>({txid:r.txid,vout:r.vout})),destination,amount:value.toString()}};
 }
 async function validateWithdrawalDestination(destination){
  const s=await sdk();
  try{
   if(cash){const address=s.cash.Address.fromString(destination);if(address.network.name!=='livenet'||!destination.toLowerCase().startsWith('bitcoincash:'))throw 0;return address.toCashAddress();}
   return s.bitcoin.address.fromOutputScript(s.bitcoin.address.toOutputScript(destination));
  }catch{throw failure(400,`Enter a valid ${cash?'Bitcoin Cash CashAddr':'Bitcoin mainnet'} destination`);}
 }
 async function prepareWithdrawal({wallet,amount,destination,secret,sendAll=false,useLatest=false}){
  const minimum=useLatest&&!cash?1:confirmations;
  await ready();const s=await sdk(),script=cash?Buffer.from(s.cash.Script.buildPublicKeyHashOut(wallet.address).toHex(),'hex'):Buffer.from(s.bitcoin.address.toOutputScript(wallet.address));
  const target=cash?Buffer.from(s.cash.Script.fromAddress(destination).toHex(),'hex'):Buffer.from(s.bitcoin.address.toOutputScript(destination));
  const list=[];
  for(const row of (await verifiedRows(wallet.address)).filter(row=>eligible(row,minimum))){
   if(db&&await db.prepare('SELECT 1 FROM chain_utxo_inputs WHERE network=? AND txid=? AND vout=?').get(network,row.txid,row.vout))continue;
   const actual=await rpc.call('gettxout',[row.txid,row.vout,true]);
   if(!actual||actual.confirmations<minimum||actual.scriptPubKey?.hex!==script.toString('hex')||btcSats(actual.value)!==row.value||(actual.coinbase&&actual.confirmations<100))throw failure(409,'UTXO balance changed. Refresh the withdrawal quote.');
   list.push(row);
  }
  if(list.length>100)throw failure(409,'Too many wallet inputs. Operator consolidation is required');
  const total=list.reduce((sum,r)=>sum+r.value,0n);let rate;
  try{rate=(await rpc.call('estimatesmartfee',[Math.max(2,confirmations)])).feerate;}catch(error){if(cash&&error.rpcCode===-32601)rate=await rpc.call('estimatefee',[]);else throw error;}
  if(!rate||Number(rate)<=0)throw failure(503,'Network fee estimate is unavailable');
  const satKvb=btcSats(rate);if(satKvb>1000000n)throw failure(409,'UTXO network fee rate exceeds the supported limit');
  const dust=546n;
  const base=(cash?10:11)+(cash?148:69)*list.length+9+target.length;
  const fee1=(BigInt(base)*satKvb+999n)/1000n,fee2=(BigInt(base+9+script.length)*satKvb+999n)/1000n;
  if(sendAll)amount=total-fee1;
  if(amount<dust)throw failure(400,'Withdrawal amount is below the supported dust limit');
  let networkFee=fee2,change=total-amount-fee2;
  if(change<dust){change=0n;networkFee=total-amount;}
  if(!list.length||networkFee<fee1||total<amount+networkFee||networkFee>1000000n||change<0n)throw failure(409,'Insufficient available balance for this withdrawal and network fee');
  const meta={inputs:list.map(r=>({txid:r.txid,vout:r.vout})),destination,amount:amount.toString()};
  if(!secret)return {amount,networkFee,rentReserve:0n,meta};
  let raw,hash;
  if(cash){
   const key=s.cash.PrivateKey.fromWIF(secret);if(key.toAddress().toCashAddress()!==wallet.address)throw failure(503,'Account signing key mismatch');
   const tx=new s.cash.Transaction().from(list.map(r=>({txId:r.txid,outputIndex:r.vout,script:script.toString('hex'),satoshis:safeNumber(r.value)}))).to(destination,safeNumber(amount));
   if(change)tx.to(wallet.address,safeNumber(change));tx.fee(safeNumber(networkFee)).sign(key,0x41);
   if(!tx.isFullySigned()||tx.outputs.length!==(change?2:1)||tx.outputs[0].satoshis!==safeNumber(amount)||tx.outputs[0].script.toHex()!==target.toString('hex')||BigInt(tx.outputs.reduce((sum,o)=>sum+o.satoshis,0))+networkFee!==total)throw failure(503,'BCH withdrawal failed integrity checks');
   raw=tx.serialize();hash=tx.hash;
  }else{
   const key=s.pairs.fromWIF(secret);if(s.bitcoin.payments.p2wpkh({pubkey:key.publicKey}).address!==wallet.address)throw failure(503,'Account signing key mismatch');
   const psbt=new s.bitcoin.Psbt();for(const row of list)psbt.addInput({hash:row.txid,index:row.vout,witnessUtxo:{script,value:row.value}});
   psbt.addOutput({address:destination,value:amount});if(change)psbt.addOutput({address:wallet.address,value:change});
   psbt.signAllInputs(key);psbt.finalizeAllInputs();const tx=psbt.extractTransaction();
   if(tx.virtualSize()>base+(change?9+script.length:0)||psbt.getFee()!==networkFee||tx.outs[0].value!==amount||!Buffer.from(tx.outs[0].script).equals(target))throw failure(503,'Bitcoin withdrawal failed integrity checks');
   raw=tx.toHex();hash=tx.getId();
  }
  return {networkFee,rentReserve:0n,raw,hash,meta};
 }
 async function inspect(hash){
  try{
   const tx=await rpc.call('getrawtransaction',[hash,true]),count=tx.confirmations;
   if(count<0)return {state:'failed'};
   return {state:count>=confirmations?'success':'pending',
    ...(!cash&&Number.isSafeInteger(count)&&count>0?{confirmation_progress:{count:Math.min(count,confirmations),required:confirmations}}:{})};
  }catch(error){if(error.rpcCode===-5)return {state:'unknown'};throw error;}
 }
 async function status(hash){return (await inspect(hash)).state;}
 return {identity,ready,balances,confirmationDetails,prepare,validateWithdrawalDestination,prepareWithdrawal,status,...(!cash?{inspectWithdrawal:inspect}:{}),broadcast:raw=>rpc.call('sendrawtransaction',[raw])};
}
