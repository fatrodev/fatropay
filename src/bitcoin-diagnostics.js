import {formatUnits} from 'ethers';
import {btcSats} from './bitcoin.js';
import {sdkImport,failure} from './chain-utils.js';

export function installBitcoinDiagnostics(app,{db,requireSession,settlements,rpc,confirmations=6}){
 app.post('/api/v1/payments/:id/bitcoin-check',requireSession,async(req,res)=>{
  const p=await db.prepare('SELECT * FROM payments WHERE id=? AND merchant_id=?').get(req.params.id,req.merchant.id);
  if(!p)throw failure(404,'Payment not found');
  if(p.network!=='bitcoin')throw failure(400,'Select a Bitcoin payment for this check');
  const txid=req.body.txid;
  if(typeof txid!=='string'||!/^[a-fA-F0-9]{64}$/.test(txid))throw failure(400,'Enter the 64-character Bitcoin transaction ID');
  const result={payment_id:p.id,address:p.address,transaction_id:txid.toLowerCase(),transaction_url:'https://mempool.space/tx/'+txid.toLowerCase(),required_confirmations:confirmations,checks:[],payment_status:p.status};
  if(!rpc){result.checks.push({stage:'bitcoin_rpc',ok:false,message:'Bitcoin mainnet RPC is not configured on this deployment.'});return res.json(result);}
  let chain;
  try{chain=await rpc.call('getblockchaininfo');if(chain?.chain!=='main')throw failure(503,'Bitcoin RPC must be mainnet');result.checks.push({stage:'bitcoin_rpc',ok:true});}
  catch(error){result.checks.push({stage:'bitcoin_rpc',ok:false,message:error.status?error.message:'Bitcoin RPC is unreachable. Check the provider endpoint and permissions.'});return res.json(result);}
  try{
   let tx;
   try{tx=await rpc.call('getrawtransaction',[txid,true]);}
   catch(error){if(error.rpcCode!==-5)throw error;const own=await rpc.call('gettransaction',[txid]);tx={...await rpc.call('decoderawtransaction',[own.hex]),confirmations:own.confirmations};}
   if(tx.txid?.toLowerCase()!==txid.toLowerCase()||!Array.isArray(tx.vout))throw failure(503,'Provider returned an inconsistent transaction');
   const bitcoin=await sdkImport('bitcoinjs-lib'),script=Buffer.from(bitcoin.address.toOutputScript(p.address)).toString('hex');
   const outputs=tx.vout.filter(o=>o.scriptPubKey?.hex===script);
   if(!outputs.length){result.checks.push({stage:'transaction',ok:false,message:'This transaction has no output to this payment address.'});return res.json(result);}
   const received=outputs.reduce((sum,o)=>sum+btcSats(o.value),0n);
   const count=Number.isSafeInteger(tx.confirmations)?Math.max(0,tx.confirmations):0;
   result.received_btc=formatUnits(received,8);result.confirmations=count;result.covers_requested_amount=received>=BigInt(p.amount);result.enough_confirmations=count>=confirmations;
   result.checks.push({stage:'transaction',ok:true,message:'The configured mainnet RPC reports outputs paying this exact deposit address.'});
   const unspent=[];
   for(const output of outputs){
    if(!Number.isSafeInteger(output.n)||output.n<0)throw failure(503,'Invalid Bitcoin transaction output index');
    const current=await rpc.call('gettxout',[txid,output.n,true]);
    if(current){if(current.scriptPubKey?.hex!==script||btcSats(current.value)!==btcSats(output.value))throw failure(503,'Bitcoin output changed during verification');unspent.push({vout:output.n,amount:formatUnits(btcSats(current.value),8)});}
   }
   result.unspent_outputs=unspent;
  }catch(error){result.checks.push({stage:'transaction',ok:false,message:error.status?error.message:'Unable to verify this Bitcoin transaction with the configured provider.'});return res.json(result);}
  // Use the normal address-indexing/confirmation path; a submitted hash alone
  // never credits a payment or changes the settlement confirmation requirement.
  try{const updated=await settlements.refresh(p);result.payment_status=updated.payment.status;result.checks.push({stage:'address_verification',ok:true,message:updated.confirmed>=BigInt(p.amount)?'Address verification is working and sufficient confirmed unspent funds are available. Use Settle or the scheduler to process them.':'Address verification is working, but confirmed unspent funds are below the requested amount. Check pending or already-spent outputs.'});}
  catch(error){result.checks.push({stage:'address_verification',ok:false,message:error.status?error.message:'Address verification is unavailable; check the indexer and RPC settings.'});}
  res.json(result);
 });
}
