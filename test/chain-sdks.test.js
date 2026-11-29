import {test} from 'node:test';
import assert from 'node:assert/strict';
import {solanaDriver} from '../src/solana-driver.js';
import {utxoDriver} from '../src/utxo-driver.js';
import {solanaIdentity} from '../src/chain-utils.js';
import {assetRegistry} from '../src/assets.js';
// These wire-format/signature checks run after npm install; mocked-driver tests always run.
const optional=async name=>{try{return await import(name);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND')return null;throw e;}};
const [web3,spl,bitcoin,pairs,ecc,cashModule]=await Promise.all(['@solana/web3.js','@solana/spl-token','bitcoinjs-lib','ecpair','tiny-secp256k1','@bitpay-labs/bitcore-lib-cash'].map(optional));

test('real Solana SDK signs the exact native SOL destination and amount',{skip:!web3||!spl},async()=>{
 const owner=solanaIdentity(Buffer.alloc(32,1)),receiver=solanaIdentity(Buffer.alloc(32,2));
 const rpc={call:async(method,args)=>{
  if(method==='getLatestBlockhash')return {value:{blockhash:'11111111111111111111111111111111',lastValidBlockHeight:1000}};
  if(method==='getMinimumBalanceForRentExemption')return 890880;
  if(method==='getFeeForMessage')return {value:5000};
  if(method==='getAccountInfo')return {value:{owner:'11111111111111111111111111111111'}};
  throw Error(method);
 }};
 const driver=solanaDriver({rpc}),q=await driver.prepare({p:{address:owner.address},asset:assetRegistry().find(a=>a.id==='solana:SOL'),b:{confirmed:1000000000n},destination:receiver.address,platformFee:5000000n,secret:owner.secret,payerSecret:receiver.secret});
 const tx=web3.Transaction.from(Buffer.from(q.raw,'base64'));assert.equal(tx.verifySignatures(),true);assert.equal(tx.feePayer.toBase58(),owner.address);
 const transfer=web3.SystemInstruction.decodeTransfer(tx.instructions[0]);assert.equal(transfer.toPubkey.toBase58(),receiver.address);assert.equal(BigInt(transfer.lamports),994995000n);
 assert.equal(q.networkFee,5000n);
});

test('real Solana SDK signs SPL transfers with the merchant paying rent and transaction fees',{skip:!web3||!spl},async()=>{
 const owner=solanaIdentity(Buffer.alloc(32,3)),receiver=solanaIdentity(Buffer.alloc(32,4)),source=solanaIdentity(Buffer.alloc(32,5));
 const asset=assetRegistry().find(a=>a.id==='solana:USDT'),ata=spl.getAssociatedTokenAddressSync(new web3.PublicKey(asset.contract),new web3.PublicKey(receiver.address));
 const rpc={call:async(method,args)=>{
  if(method==='getLatestBlockhash')return {value:{blockhash:'11111111111111111111111111111111',lastValidBlockHeight:1000}};
  if(method==='getMinimumBalanceForRentExemption')return 2039280;
  if(method==='getFeeForMessage')return {value:10000};
  if(method==='getBalance')return {value:1000000000};
  if(method==='getAccountInfo')return args[0]===asset.contract?{value:{owner:spl.TOKEN_PROGRAM_ID.toBase58(),data:{parsed:{info:{decimals:6}}}}}:{value:null};
  if(method==='getTokenAccountsByOwner')return {value:[{pubkey:source.address,account:{owner:spl.TOKEN_PROGRAM_ID.toBase58(),data:{parsed:{info:{owner:owner.address,mint:asset.contract,tokenAmount:{amount:'100000000',decimals:6}}}}}}]};
  throw Error(method);
 }};
 const q=await solanaDriver({rpc}).prepare({p:{address:owner.address},asset,b:{confirmed:100000000n},destination:receiver.address,platformFee:500000n,secret:owner.secret,payerSecret:receiver.secret});
 const tx=web3.Transaction.from(Buffer.from(q.raw,'base64'));assert.equal(tx.verifySignatures(),true);assert.equal(tx.feePayer.toBase58(),receiver.address);assert.equal(tx.signatures.length,2);
 const transfer=spl.decodeTransferCheckedInstruction(tx.instructions[1]);assert.equal(transfer.keys.destination.pubkey.toBase58(),ata.toBase58());assert.equal(transfer.data.amount,99500000n);assert.equal(q.rentReserve,2039280n);
});

test('real Bitcoin SDK produces a valid P2WPKH signature without exposing the WIF to RPC',{skip:!bitcoin||!pairs||!ecc},async()=>{
 let calls=[];const rpc={url:'https://bitcoin-mainnet.g.alchemy.com/v2/test',get:async()=>[{txid:'11'.repeat(32),vout:0,value:'10000000',confirmations:6}],call:async(method,args)=>{calls.push({method,args});if(method==='gettxout')return {confirmations:6,value:0.1,scriptPubKey:{hex:script.toString('hex')}};if(method==='estimatesmartfee')return {feerate:0.00001};throw Error(method);}};
 const driver=utxoDriver({network:'bitcoin',rpc}),owner=await driver.identity(),receiver=await driver.identity(),key=pairs.ECPairFactory(ecc).fromWIF(owner.secret),script=Buffer.from(bitcoin.payments.p2wpkh({pubkey:key.publicKey}).output);
 const q=await driver.prepare({p:{address:owner.address,amount:'10000000',fee_bps:50},destination:receiver.address,platformFee:50000n,secret:owner.secret});
 const tx=bitcoin.Transaction.fromHex(q.raw),signature=bitcoin.script.signature.decode(tx.ins[0].witness[0]),scriptCode=bitcoin.payments.p2pkh({pubkey:key.publicKey}).output;
 const hash=tx.hashForWitnessV0(0,scriptCode,10000000n,signature.hashType);assert.equal(ecc.verify(hash,key.publicKey,signature.signature),true);
 assert.equal(signature.hashType,bitcoin.Transaction.SIGHASH_ALL);assert.equal(JSON.stringify(calls).includes(owner.secret),false);
 assert.equal(tx.outs[0].value,9949858n);
});

test('real Bitcoin Cash SDK uses CashAddr, FORKID signatures and the intended fee outputs',{skip:!cashModule},async()=>{
 const cash=cashModule.default||cashModule;let script;
 const rpc={url:'https://bitcoincash-mainnet.g.alchemy.com/v2/test',get:async()=>[{txid:'22'.repeat(32),vout:0,value:'10000000',confirmations:6}],call:async method=>method==='gettxout'?{confirmations:6,value:0.1,scriptPubKey:{hex:script}}:{feerate:0.00001}};
 const driver=utxoDriver({network:'bitcoincash',rpc}),owner=await driver.identity(),receiver=await driver.identity();
 script=cash.Script.buildPublicKeyHashOut(cash.PrivateKey.fromWIF(owner.secret).toAddress()).toHex();
 const q=await driver.prepare({p:{address:owner.address,amount:'10000000',fee_bps:50},destination:receiver.address,platformFee:50000n,secret:owner.secret});
 const tx=new cash.Transaction(q.raw);assert.match(owner.address,/^bitcoincash:/);assert.equal(tx.outputs[0].satoshis,9949774);
 const signature=tx.inputs[0].script.chunks[0].buf;assert.equal(signature[signature.length-1]&0x40,0x40);assert.equal(q.networkFee,226n);
 // A wire transaction has no previous-output metadata for isFullySigned().
 // Verify the actual FORKID signature using the known input script and value.
 assert.equal(cash.Transaction.Sighash.verify(tx,cash.crypto.Signature.fromTxFormat(signature),cash.PrivateKey.fromWIF(owner.secret).toPublicKey(),0,cash.Script.fromHex(script),new cash.crypto.BN(10000000)),true);
});
