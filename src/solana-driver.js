import {encodeBase58} from 'ethers';
import {failure,integer,safeNumber,sdkImport,solanaIdentity} from './chain-utils.js';
const GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TOKEN_PROGRAM='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export function solanaDriver({rpc,loadSdk=sdkImport}){
 let modules;
 async function sdk(){if(!modules)modules=Promise.all([loadSdk('@solana/web3.js'),loadSdk('@solana/spl-token')]).then(([web3,spl])=>({web3,spl}));try{return await modules;}catch(e){modules=null;throw e;}}
 async function ready(){if(!rpc)throw failure(503,'Set SOLANA_RPC_URL to a Solana mainnet endpoint');if(await rpc.call('getGenesisHash')!==GENESIS)throw failure(503,'Solana RPC must be mainnet-beta');}
 async function accounts(address,asset,commitment){
  const mint=await rpc.call('getAccountInfo',[asset.contract,{encoding:'jsonParsed',commitment}]);
  if(mint.value?.owner!==TOKEN_PROGRAM||mint.value.data?.parsed?.info?.decimals!==asset.decimals)throw failure(503,'SPL mint program or decimals do not match the configured asset');
  const list=(await rpc.call('getTokenAccountsByOwner',[address,{mint:asset.contract},{encoding:'jsonParsed',commitment}])).value;
  if(!Array.isArray(list)||list.length>16)throw failure(409,'Too many SPL token accounts; operator consolidation required');
  return list.map(row=>{const info=row.account?.data?.parsed?.info;
   if(row.account.owner!==TOKEN_PROGRAM||info?.owner!==address||info.mint!==asset.contract||info.tokenAmount?.decimals!==asset.decimals)throw failure(503,'Invalid SPL token account');
   return {address:row.pubkey,value:integer(info.tokenAmount.amount)};
  });
 }
 async function balances(address,asset){
  if(!asset.contract){const [latest,confirmed]=await Promise.all(['confirmed','finalized'].map(commitment=>rpc.call('getBalance',[address,{commitment}])));return {latest:integer(latest.value),confirmed:integer(confirmed.value)};}
  const [latest,confirmed]=await Promise.all(['confirmed','finalized'].map(c=>accounts(address,asset,c)));return {latest:latest.reduce((s,a)=>s+a.value,0n),confirmed:confirmed.reduce((s,a)=>s+a.value,0n)};
 }
 async function prepare({p,asset,b,destination,platformFee,secret,payerSecret,firstBlock=false}){
  const commitment=firstBlock?'confirmed':'finalized';
  const {web3,spl}=await sdk(),owner=web3.Keypair.fromSeed(Buffer.from(secret,'hex')),payer=asset.contract?web3.Keypair.fromSeed(Buffer.from(payerSecret,'hex')):owner;
  if(owner.publicKey.toBase58()!==p.address)throw failure(503,'Solana signing key does not match deposit address');
  if(asset.contract&&payer.publicKey.toBase58()!==destination)throw failure(503,'Solana fee payer does not match assigned wallet');
  const latest=await rpc.call('getLatestBlockhash',[{commitment}]);
  const tx=new web3.Transaction({feePayer:payer.publicKey,recentBlockhash:latest.value.blockhash});
  let value=b.confirmed-platformFee,rentReserve=0n;
  if(asset.contract){
   const mint=new web3.PublicKey(asset.contract),destinationKey=new web3.PublicKey(destination),ata=spl.getAssociatedTokenAddressSync(mint,destinationKey);
   const existing=await rpc.call('getAccountInfo',[ata.toBase58(),{encoding:'base64',commitment}]);
   if(!existing.value){rentReserve=integer(await rpc.call('getMinimumBalanceForRentExemption',[spl.ACCOUNT_SIZE,{commitment}]));tx.add(spl.createAssociatedTokenAccountIdempotentInstruction(payer.publicKey,ata,destinationKey,mint));}
   else if(existing.value.owner!==TOKEN_PROGRAM)throw failure(503,'Destination token account has the wrong program owner');
   let remaining=value;
   for(const source of await accounts(p.address,asset,commitment)){const amount=source.value<remaining?source.value:remaining;if(amount>0n)tx.add(spl.createTransferCheckedInstruction(new web3.PublicKey(source.address),mint,ata,owner.publicKey,amount,asset.decimals));remaining-=amount;if(!remaining)break;}
   if(remaining>0n)throw failure(409,'SPL token balance changed; retry');
  }else{
   const minimum=integer(await rpc.call('getMinimumBalanceForRentExemption',[0,{commitment}]));
   if(platformFee>0n&&platformFee<minimum)rentReserve=minimum-platformFee;
   value-=rentReserve;if(value<=0n)throw failure(409,'SOL payment cannot cover the rent reserve');
   tx.add(web3.SystemProgram.transfer({fromPubkey:owner.publicKey,toPubkey:new web3.PublicKey(destination),lamports:safeNumber(value)}));
  }
  const fee=await rpc.call('getFeeForMessage',[Buffer.from(tx.serializeMessage()).toString('base64'),{commitment}]);
  if(fee.value===null)throw failure(503,'Solana fee quote is unavailable');const networkFee=integer(fee.value);
  if(networkFee>1000000n||rentReserve>10000000n)throw failure(409,'Solana fee or rent budget exceeded');
  if(asset.contract){
   const available=integer((await rpc.call('getBalance',[destination,{commitment}])).value);
   if(available<networkFee+rentReserve)throw failure(409,'Add SOL to the assigned Solana wallet for token fees and account rent');
  }else{
   value-=networkFee;if(value<=0n)throw failure(409,'SOL payment cannot cover fees');
   const destinationInfo=await rpc.call('getAccountInfo',[destination,{encoding:'base64',commitment}]);
   const minimum=integer(await rpc.call('getMinimumBalanceForRentExemption',[0,{commitment}]));
   if(!destinationInfo.value&&value<minimum)throw failure(409,'SOL recipient amount is below the minimum account rent');
   tx.instructions[0]=web3.SystemProgram.transfer({fromPubkey:owner.publicKey,toPubkey:new web3.PublicKey(destination),lamports:safeNumber(value)});
  }
  tx.sign(...(payer.publicKey.equals(owner.publicKey)?[owner]:[owner,payer]));
  const raw=Buffer.from(tx.serialize()).toString('base64'),hash=encodeBase58(tx.signature);
  return {value,networkFee,rentReserve,raw,hash,meta:{commitment,lastValidBlockHeight:latest.value.lastValidBlockHeight,destination,amount:value.toString()}};
 }
 async function validateWithdrawalDestination(destination){
  const {web3}=await sdk();try{const key=new web3.PublicKey(destination);if(!web3.PublicKey.isOnCurve(key.toBytes())||key.equals(web3.SystemProgram.programId))throw 0;return key.toBase58();}
  catch{throw failure(400,'Enter a valid Solana wallet address on mainnet');}
 }
 async function prepareWithdrawal({wallet,asset,amount,destination,secret,sendAll=false}){
  await ready();const {web3,spl}=await sdk(),from=new web3.PublicKey(wallet.address),recipient=new web3.PublicKey(destination);
  const available=await balances(wallet.address,asset);if(sendAll)amount=available.confirmed<available.latest?available.confirmed:available.latest;
  if(amount<=0n)throw failure(409,'No finalized balance is available to send');
  if(available.confirmed<amount||available.latest<amount)throw failure(409,'Insufficient finalized balance');
  const latest=await rpc.call('getLatestBlockhash',[{commitment:'finalized'}]);
  const tx=new web3.Transaction({feePayer:from,recentBlockhash:latest.value.blockhash});let rentReserve=0n;
  const recipientInfo=await rpc.call('getAccountInfo',[destination,{encoding:'base64',commitment:'finalized'}]);
  if(recipientInfo.value&&recipientInfo.value.owner!==web3.SystemProgram.programId.toBase58())throw failure(400,'Solana destination must be a wallet account');
  if(asset.contract){
   const mint=new web3.PublicKey(asset.contract),ata=spl.getAssociatedTokenAddressSync(mint,recipient);
   const info=await rpc.call('getAccountInfo',[ata.toBase58(),{encoding:'jsonParsed',commitment:'finalized'}]);
   if(info.value){const parsed=info.value.data?.parsed?.info;if(info.value.owner!==TOKEN_PROGRAM||parsed?.owner!==destination||parsed.mint!==asset.contract)throw failure(409,'Destination token account does not match the recipient');}
   else{rentReserve=integer(await rpc.call('getMinimumBalanceForRentExemption',[spl.ACCOUNT_SIZE,{commitment:'finalized'}]));tx.add(spl.createAssociatedTokenAccountIdempotentInstruction(from,ata,recipient,mint));}
   let remaining=amount;
   for(const source of await accounts(wallet.address,asset,'finalized')){const value=source.value<remaining?source.value:remaining;if(value)tx.add(spl.createTransferCheckedInstruction(new web3.PublicKey(source.address),mint,ata,from,value,asset.decimals));remaining-=value;if(!remaining)break;}
   if(remaining)throw failure(409,'Token balance changed. Refresh the withdrawal quote.');
  }else{
   const minimum=integer(await rpc.call('getMinimumBalanceForRentExemption',[0,{commitment:'finalized'}]));
   if(!recipientInfo.value&&amount<minimum)throw failure(409,'Withdrawal is below the recipient account rent minimum');
   tx.add(web3.SystemProgram.transfer({fromPubkey:from,toPubkey:recipient,lamports:safeNumber(amount)}));
  }
  const fee=await rpc.call('getFeeForMessage',[Buffer.from(tx.serializeMessage()).toString('base64'),{commitment:'finalized'}]);
  if(fee.value===null)throw failure(503,'Solana network fee is unavailable');const networkFee=integer(fee.value);
  if(networkFee>1000000n||rentReserve>10000000n)throw failure(409,'Solana fee or rent budget exceeded');
  if(sendAll&&!asset.contract){
   amount-=networkFee;if(amount<=0n)throw failure(409,'Finalized SOL balance cannot cover the network fee');
   const minimum=integer(await rpc.call('getMinimumBalanceForRentExemption',[0,{commitment:'finalized'}]));
   if(!recipientInfo.value&&amount<minimum)throw failure(409,'Amount after fees is below the recipient account rent minimum');
   tx.instructions[0]=web3.SystemProgram.transfer({fromPubkey:from,toPubkey:recipient,lamports:safeNumber(amount)});
  }
  const native=await balances(wallet.address,{contract:null});const required=networkFee+rentReserve+(asset.contract?0n:amount);
  if(native.confirmed<required||native.latest<required)throw failure(409,'Add SOL for the withdrawal amount, network fee and account rent');
  if(!asset.contract&&native.confirmed-required>0n){const min=integer(await rpc.call('getMinimumBalanceForRentExemption',[0,{commitment:'finalized'}]));if(native.confirmed-required<min)throw failure(409,'Withdrawal would leave the Solana wallet below its rent minimum. Use a smaller amount.');}
  const meta={withdrawal:true,lastValidBlockHeight:latest.value.lastValidBlockHeight,destination,amount:amount.toString()};
  if(!secret)return {amount,networkFee,rentReserve,meta};
  const key=web3.Keypair.fromSeed(Buffer.from(secret,'hex'));if(!key.publicKey.equals(from))throw failure(503,'Solana account signing key mismatch');
  tx.sign(key);return {networkFee,rentReserve,raw:Buffer.from(tx.serialize()).toString('base64'),hash:encodeBase58(tx.signature),meta};
 }
 async function status(hash,meta={}){
  const result=(await rpc.call('getSignatureStatuses',[[hash],{searchTransactionHistory:true}])).value?.[0];
  if(result){if(result.err)return meta.withdrawal&&result.confirmationStatus!=='finalized'?'pending':'failed';return result.confirmationStatus==='finalized'?'success':'pending';}
  if(meta.lastValidBlockHeight!==undefined&&(await rpc.call('getBlockHeight',[{commitment:'finalized'}]))>meta.lastValidBlockHeight)return 'expired';return 'unknown';
 }
 return {identity:async()=>solanaIdentity(),ready,balances,prepare,validateWithdrawalDestination,prepareWithdrawal,status,broadcast:(raw,meta)=>rpc.call('sendTransaction',[raw,{encoding:'base64',skipPreflight:false,preflightCommitment:meta?.commitment==='confirmed'?'confirmed':'finalized',maxRetries:3}])};
}
