import {erc20} from './assets.js';
import {failure,integer,safeNumber,sdkImport,tronIdentity,tronHex} from './chain-utils.js';
export function tronDriver({url,apiKey,loadSdk=sdkImport,now=Date.now}){
 let clientTask;
 async function client(){
  if(!url)throw failure(503,'Set TRON_RPC_URL to a Tron mainnet HTTP endpoint');
  if(!clientTask)clientTask=loadSdk('tronweb').then(({TronWeb,utils})=>({TronWeb,utils:utils||TronWeb.utils,web:new TronWeb({fullHost:url,headers:apiKey?{'TRON-PRO-API-KEY':apiKey}:{}})}));
  try{return await clientTask;}catch(e){clientTask=null;throw e;}
 }
 async function ready(){const {web}=await client();const genesis=await web.trx.getBlockByNumber(0);if(!genesis.blockID?.toLowerCase().endsWith('2b6653dc'))throw failure(503,'Tron endpoint is not mainnet');}
 async function account(address,solid=false){const {web}=await client();return (solid?web.solidityNode:web.fullNode).request((solid?'walletsolidity':'wallet')+'/getaccount',{address,visible:true},'post');}
 async function constant(asset,address,confirmed,name='balanceOf(address)',params=[{type:'address',value:address}]){
  const {web}=await client(),method=confirmed?'triggerConfirmedConstantContract':'triggerConstantContract';
  const result=await web.transactionBuilder[method](asset.contract,name,{},params,asset.contract);
  if(result.result?.result!==true||!result.constant_result?.[0])throw failure(503,'Tron token read failed');return BigInt('0x'+result.constant_result[0]);
 }
 async function balances(address,asset){
  if(!asset.contract){const [latest,confirmed]=await Promise.all([account(address),account(address,true)]);return {latest:integer(latest.balance||0),confirmed:integer(confirmed.balance||0)};}
  if(await constant(asset,address,true,'decimals()',[])!==BigInt(asset.decimals))throw failure(503,'TRC-20 decimals mismatch');
  const [latest,confirmed]=await Promise.all([constant(asset,address,false),constant(asset,address,true)]);return {latest,confirmed};
 }
 async function parameters(){
  const {web}=await client();
  let list;
  try { ({chainParameter:list}=await web.fullNode.request('wallet/getchainparameters',{},'get')); }
  catch { throw failure(503,'The Tron provider could not return network fee parameters'); }
  if(!Array.isArray(list))throw failure(503,'Tron fee parameters are unavailable');
  const map=Object.fromEntries(list.map(p=>[p.key,p.value??0]));
  for(const key of ['getTransactionFee','getEnergyFee','getCreateAccountFee','getCreateNewAccountFeeInSystemContract'])if(map[key]===undefined)throw failure(503,'Tron fee parameters are unavailable');
  return {bandwidth:integer(map.getTransactionFee),energy:integer(map.getEnergyFee),activation:integer(map.getCreateAccountFee)+integer(map.getCreateNewAccountFeeInSystemContract)};
 }
 async function sign(unsigned,secret,expected){
  const {web,utils}=await client(),raw=unsigned.raw_data,contract=raw?.contract?.[0],value=contract?.parameter?.value;
  if(raw?.contract?.length!==1||raw.data||contract.Permission_id||!utils.transaction.txCheck(unsigned)||value?.owner_address?.toLowerCase()!==tronHex(expected.from)||raw.expiration<=now()||raw.expiration>now()+24*60*60000)throw failure(503,'Tron unsigned transaction failed integrity checks');
  if(expected.token){
   const data=erc20.encodeFunctionData('transfer',['0x'+tronHex(expected.to).slice(2),expected.amount]).slice(2);
   if(contract.type!=='TriggerSmartContract'||value.contract_address?.toLowerCase()!==tronHex(expected.token)||value.data?.toLowerCase()!==data.toLowerCase()||Number(value.call_value||0)!==0||value.token_id||Number(raw.fee_limit)!==safeNumber(expected.feeLimit))throw failure(503,'Tron token transaction does not match the quote');
  }else if(contract.type!=='TransferContract'||value.to_address?.toLowerCase()!==tronHex(expected.to)||integer(value.amount)!==expected.amount)throw failure(503,'Tron transfer does not match the quote');
  if(tronIdentity(secret).address!==expected.from)throw failure(503,'Tron private key does not match sender');
  const signed=await web.trx.sign(unsigned,secret);
  if(signed.raw_data_hex.length/2+100>(expected.token?600:500))throw failure(503,'Tron transaction exceeds its bandwidth budget');
  if(!utils.transaction.txCheck(signed)||signed.txID!==unsigned.txID||signed.signature?.length!==1)throw failure(503,'Tron signed transaction failed integrity checks');
  return {raw:JSON.stringify(signed),hash:signed.txID,meta:{expiration:raw.expiration,...expected,amount:expected.amount.toString(),feeLimit:expected.feeLimit?.toString()}};
 }
 async function native(from,to,amount,secret){const {web}=await client();return sign(await web.transactionBuilder.sendTrx(to,safeNumber(amount),from),secret,{from,to,amount});}
 async function funding({p,destination,payerSecret,amount,stage,params}){
  if(amount>200000000n)throw failure(409,'TRX gas funding exceeds the 200 TRX limit');
  const balance=integer((await account(destination,true)).balance||0),reserve=params.activation+params.bandwidth*500n;
  if(balance<amount+reserve)throw failure(409,'Add TRX to the assigned Tron wallet for account activation and token resources');
  return {...await native(destination,p.address,amount,payerSecret),stage,networkFee:reserve};
 }
 async function prepare({p,asset,b,destination,platformFee,secret,payerSecret}){
  const {web}=await client(),params=await parameters(),value=b.confirmed-platformFee;
  if(asset.contract){
   const sender=await account(p.address),gasBalance=integer(sender.balance||0);
   if(!sender.address){const f=await funding({p,destination,payerSecret,amount:1000000n,stage:'activation',params});return {value,networkFee:params.activation+params.bandwidth*500n,gasTopup:1000000n,funding:f};}
   const args=[{type:'address',value:destination},{type:'uint256',value:value.toString()}];
   const estimate=await web.transactionBuilder.estimateEnergy(asset.contract,'transfer(address,uint256)',{},args,p.address);
   if(!estimate.result?.result||!estimate.energy_required)throw failure(503,'Tron energy estimate is unavailable');
   const feeLimit=(integer(estimate.energy_required)*params.energy*120n+99n)/100n;
   if(feeLimit>200000000n)throw failure(409,'TRC-20 energy budget exceeds 200 TRX');
   const networkFee=feeLimit+params.bandwidth*600n;
   if(gasBalance<networkFee){const amount=networkFee-gasBalance;return {value,networkFee,gasTopup:amount,funding:await funding({p,destination,payerSecret,amount,stage:'energy',params})};}
   const result=await web.transactionBuilder.triggerSmartContract(asset.contract,'transfer(address,uint256)',{feeLimit:safeNumber(feeLimit),callValue:0},args,p.address);
   if(!result.result?.result||!result.transaction)throw failure(503,'Tron could not build token settlement');
   return {value,networkFee,...await sign(result.transaction,secret,{from:p.address,to:destination,token:asset.contract,amount:value,feeLimit})};
  }
  const recipient=await account(destination),networkFee=params.bandwidth*500n+(recipient.address?0n:params.activation),recipientValue=value-networkFee;
  if(networkFee>200000000n||recipientValue<=0n)throw failure(409,'TRX payment cannot cover activation and bandwidth fees');
  return {value:recipientValue,networkFee,...await native(p.address,destination,recipientValue,secret)};
 }
 async function validateWithdrawalDestination(destination){
  try{const hex=tronHex(destination);if(/^410{40}$/i.test(hex))throw 0;return destination;}catch{throw failure(400,'Enter a valid nonzero Tron address');}
 }
 async function prepareWithdrawal({wallet,asset,amount,destination,secret,sendAll=false}){
  await ready();const {web}=await client(),params=await parameters(),b=await balances(wallet.address,asset);
  if(sendAll)amount=b.confirmed<b.latest?b.confirmed:b.latest;
  if(amount<=0n)throw failure(409,'No confirmed balance is available to send');
  if(b.confirmed<amount||b.latest<amount)throw failure(409,'Insufficient confirmed withdrawal balance');
  const sender=await account(wallet.address,true),recipient=await account(destination,true);
  if(!sender.address)throw failure(409,'Activate your Tron account before withdrawing');
  if(asset.contract&&!recipient.address)throw failure(409,'Activate the recipient Tron wallet with TRX before sending tokens');
  let networkFee,unsigned,feeLimit;
  if(asset.contract){
   const args=[{type:'address',value:destination},{type:'uint256',value:amount.toString()}];
   const estimate=await web.transactionBuilder.estimateEnergy(asset.contract,'transfer(address,uint256)',{},args,wallet.address);
   if(!estimate.result?.result||!estimate.energy_required)throw failure(503,'TRC-20 energy estimate is unavailable');
   feeLimit=(integer(estimate.energy_required)*params.energy*120n+99n)/100n;networkFee=feeLimit+params.bandwidth*600n;
   if(feeLimit>200000000n)throw failure(409,'TRC-20 energy budget exceeds 200 TRX');
   const built=await web.transactionBuilder.triggerSmartContract(asset.contract,'transfer(address,uint256)',{feeLimit:safeNumber(feeLimit),callValue:0},args,wallet.address);
   if(!built.result?.result||!built.transaction)throw failure(503,'Could not prepare TRC-20 withdrawal');unsigned=built.transaction;
  }else{
   networkFee=params.bandwidth*500n+(recipient.address?0n:params.activation);
   if(sendAll){amount-=networkFee;if(amount<=0n)throw failure(409,'Confirmed TRX balance cannot cover the network fee');}
   unsigned=await web.transactionBuilder.sendTrx(destination,safeNumber(amount),wallet.address);
  }
  if(networkFee>200000000n)throw failure(409,'Tron withdrawal network fee exceeds 200 TRX');
  const required=networkFee+(asset.contract?0n:amount),pending=await account(wallet.address);
  if(integer(sender.balance||0)<required||integer(pending.balance||0)<required)throw failure(409,'Add TRX to cover the withdrawal and maximum network fee');
  if(!secret)return {amount,networkFee,rentReserve:0n};
  const signed=await sign(unsigned,secret,{from:wallet.address,to:destination,token:asset.contract||undefined,amount,...(feeLimit?{feeLimit}:{})});
  return {networkFee,rentReserve:0n,...signed,meta:{...signed.meta,withdrawal:true}};
 }
 async function status(hash,meta={}){
  const {web}=await client();const receipt=await web.solidityNode.request('walletsolidity/gettransactioninfobyid',{value:hash},'post');
  if(receipt.id){
   if(receipt.result==='FAILED'||(receipt.receipt?.result&&receipt.receipt.result!=='SUCCESS'))return 'failed';
   if(meta.token){
    const expectedData=BigInt(meta.amount),from=tronHex(meta.from).slice(2).padStart(64,'0'),to=tronHex(meta.to).slice(2).padStart(64,'0');
    if(!(receipt.log||[]).some(log=>log.address?.toLowerCase()===tronHex(meta.token).slice(2)&&log.topics?.[0]?.toLowerCase()===erc20.getEvent('Transfer').topicHash.slice(2)&&log.topics[1]?.toLowerCase()===from&&log.topics[2]?.toLowerCase()===to&&BigInt('0x'+log.data)===expectedData))return 'failed';
   }
   return 'success';
  }
  const pending=await web.fullNode.request('wallet/gettransactionbyid',{value:hash},'post');
  if(pending.txID){if(pending.ret?.[0]?.contractRet&&pending.ret[0].contractRet!=='SUCCESS')return meta.withdrawal?'pending':'failed';return 'pending';}
  const solid=await web.solidityNode.request('walletsolidity/getnowblock',{},'post');if(meta.expiration&&solid.block_header?.raw_data?.timestamp>meta.expiration)return 'expired';return 'unknown';
 }
 async function broadcast(raw){const {web}=await client(),tx=JSON.parse(raw),result=await web.trx.sendRawTransaction(tx);if(!result.result)throw failure(503,'Tron did not accept the saved transaction');return result.txid||result.transaction?.txID||tx.txID;}
 return {identity:async()=>tronIdentity(),ready,balances,prepare,validateWithdrawalDestination,prepareWithdrawal,status,broadcast};
}
