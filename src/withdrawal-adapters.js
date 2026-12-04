import {sdkImport,failure} from './chain-utils.js';
import {encodeBase58} from 'ethers';

// Check saved transaction identity again before any retry broadcast.
async function checkSaved(w){
 let hash;
 if(w.network==='bitcoin'){const sdk=await sdkImport('bitcoinjs-lib');hash=sdk.Transaction.fromHex(w.raw_tx).getId();}
 else if(w.network==='bitcoincash'){const sdk=await sdkImport('@bitpay-labs/bitcore-lib-cash');hash=new (sdk.default||sdk).Transaction(w.raw_tx).hash;}
 else if(w.network==='solana'){const sdk=await sdkImport('@solana/web3.js'),tx=sdk.Transaction.from(Buffer.from(w.raw_tx,'base64'));if(!tx.verifySignatures())throw failure(503,'Saved Solana signature is invalid');hash=encodeBase58(tx.signature);}
 else if(w.network==='tron'){const sdk=await sdkImport('tronweb'),tx=JSON.parse(w.raw_tx);if(!(sdk.utils||sdk.TronWeb.utils).transaction.txCheck(tx))throw failure(503,'Saved Tron transaction is invalid');hash=tx.txID;}
 if(hash!==w.tx_hash)throw failure(503,'Saved withdrawal transaction failed integrity checks');
}
export function chainWithdrawalAdapter(driver){
 if(!driver?.prepareWithdrawal||!driver.validateWithdrawalDestination)throw failure(503,'Withdrawals are unavailable on this network');
 return {
  validateDestination:driver.validateWithdrawalDestination,
  prepareWithdrawal:driver.prepareWithdrawal,
  maximumWithdrawal:options=>driver.prepareWithdrawal({...options,sendAll:true}),
  state:async w=>{await checkSaved(w);return driver.status(w.tx_hash,JSON.parse(w.meta));},
  ...(driver.inspectWithdrawal ? {inspect:async w=>{await checkSaved(w);return driver.inspectWithdrawal(w.tx_hash);}} : {}),
  broadcast:async w=>{await checkSaved(w);return driver.broadcast(w.raw_tx);},
 };
}
export function coreWithdrawalAdapter(service){return {
 validateDestination:service.validateWithdrawalDestination,
 prepareWithdrawal:service.prepareWithdrawal,
 maximumWithdrawal:options=>service.prepareWithdrawal({...options,sendAll:true}),
 state:async w=>{await checkSaved(w);return service.withdrawalState(w);},
 inspect:async w=>{await checkSaved(w);return service.inspectWithdrawal(w);},
 broadcast:async w=>{await checkSaved(w);return service.withdrawalBroadcast(w);},
};}
