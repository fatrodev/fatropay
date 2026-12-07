import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Transaction,Wallet,getAddress} from 'ethers';
import {evmWithdrawalDriver} from '../src/withdrawal-evm.js';
import {sdkImport,solanaIdentity,tronIdentity,tronHex} from '../src/chain-utils.js';
import {assetRegistry,erc20} from '../src/assets.js';
import {utxoDriver} from '../src/utxo-driver.js';
import {solanaDriver} from '../src/solana-driver.js';
import {tronDriver} from '../src/tron-driver.js';
const assets=assetRegistry();

for(const network of ['bitcoin','bitcoincash'])test(network+' withdrawal preserves the exact output, change and a valid mainnet signature',async()=>{
 const bitcoin=await sdkImport('bitcoinjs-lib'),cashModule=await sdkImport('@bitpay-labs/bitcore-lib-cash'),cash=cashModule.default||cashModule;
 let script;const depth=network==='bitcoin'?1:6,calls=[];
 const rpc={url:'https://'+(network==='bitcoin'?'bitcoin':'bitcoincash')+'-mainnet.g.alchemy.com/v2/test',get:async()=>[{txid:'11'.repeat(32),vout:0,value:'10000000',confirmations:6}],call:async(method,args)=>{
  calls.push({method,args});if(method==='getblockchaininfo')return {chain:'main'};if(method==='gettxout')return {confirmations:depth,value:0.1,scriptPubKey:{hex:script}};if(method==='getrawtransaction')return {confirmations:depth};if(method==='estimatesmartfee')return {feerate:0.00001};throw Error(method);
 }};
 const driver=utxoDriver({network,rpc}),owner=await driver.identity(),recipient=await driver.identity();
 script=network==='bitcoin'?Buffer.from(bitcoin.address.toOutputScript(owner.address)).toString('hex'):cash.Script.buildPublicKeyHashOut(owner.address).toHex();
 assert.equal(await driver.validateWithdrawalDestination(recipient.address),recipient.address);
 const options={wallet:owner,amount:1000000n,destination:recipient.address,asset:assets.find(a=>a.network===network),useLatest:network==='bitcoin'};
 if(network==='bitcoin'){
  await assert.rejects(driver.prepareWithdrawal({...options,useLatest:false}),{status:409});
  assert.deepEqual(await driver.inspectWithdrawal('test'),{state:'pending',confirmation_progress:{count:1,required:6}});
 }
 const quote=await driver.prepareWithdrawal(options);assert.equal(quote.raw,undefined);
 const maximum=await driver.prepareWithdrawal({...options,sendAll:true,amount:undefined});assert.equal(maximum.amount+maximum.networkFee,10000000n);assert.equal(maximum.raw,undefined);
 const allSigned=await driver.prepareWithdrawal({...options,amount:maximum.amount,secret:owner.secret});
 const allOutputs=network==='bitcoin'?bitcoin.Transaction.fromHex(allSigned.raw).outs:new cash.Transaction(allSigned.raw).outputs;
 assert.equal(allOutputs.length,1);assert.equal(BigInt(network==='bitcoin'?allOutputs[0].value:allOutputs[0].satoshis),maximum.amount);assert.equal(allSigned.networkFee,maximum.networkFee);

 const signed=await driver.prepareWithdrawal({...options,secret:owner.secret});assert.equal(signed.networkFee,quote.networkFee);
 if(network==='bitcoin'){
  const tx=bitcoin.Transaction.fromHex(signed.raw),pairs=await sdkImport('ecpair'),ecc=await sdkImport('tiny-secp256k1'),key=pairs.ECPairFactory(ecc).fromWIF(owner.secret);
  assert.equal(tx.outs[0].value,1000000n);assert.equal(bitcoin.address.fromOutputScript(tx.outs[0].script),recipient.address);assert.equal(tx.outs[1].value+tx.outs[0].value+signed.networkFee,10000000n);
  const signature=bitcoin.script.signature.decode(tx.ins[0].witness[0]),hash=tx.hashForWitnessV0(0,bitcoin.payments.p2pkh({pubkey:key.publicKey}).output,10000000n,signature.hashType);
  assert.equal(ecc.verify(hash,key.publicKey,signature.signature),true);
  const taprootKey=Buffer.from('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798','hex');
  const taproot=bitcoin.address.toBech32(taprootKey,1,'bc');
  assert.equal(await driver.validateWithdrawalDestination(taproot),taproot);
  assert.equal(await driver.validateWithdrawalDestination(taproot.toUpperCase()),taproot);
  const toTaproot=await driver.prepareWithdrawal({...options,destination:taproot,secret:owner.secret});
  const taprootOutput=bitcoin.Transaction.fromHex(toTaproot.raw).outs[0];
  assert.equal(bitcoin.address.fromOutputScript(taprootOutput.script),taproot);
  assert.equal(taprootOutput.value,1000000n);
  await assert.rejects(()=>driver.validateWithdrawalDestination(bitcoin.address.toBech32(taprootKey,1,'tb')),/mainnet/);
  await assert.rejects(()=>driver.validateWithdrawalDestination('tb1qinvalid'),/mainnet/);
 }else{
  const tx=new cash.Transaction(signed.raw);assert.equal(tx.outputs[0].satoshis,1000000);assert.equal(tx.outputs[0].script.toHex(),cash.Script.fromAddress(recipient.address).toHex());assert.equal(BigInt(tx.outputs[0].satoshis+tx.outputs[1].satoshis)+signed.networkFee,10000000n);
  // Reattach previous-output information removed by wire deserialization, then
  // independently verify the actual BCH FORKID signature against its sighash.
  const signature=cash.crypto.Signature.fromTxFormat(tx.inputs[0].script.chunks[0].buf),publicKey=cash.PrivateKey.fromWIF(owner.secret).toPublicKey();
  const hash=cash.Transaction.Sighash.sighash(tx,signature.nhashtype,0,cash.Script.fromHex(script),new cash.crypto.BN(10000000));
  assert.equal(cash.crypto.ECDSA.verify(hash,signature,publicKey,{endian:'little'}),true);
  await assert.rejects(()=>driver.validateWithdrawalDestination(owner.address.replace('bitcoincash:','bchtest:')),/CashAddr/);
 }
 assert.equal(JSON.stringify(calls).includes(owner.secret),false);
});

for(const id of ['solana:SOL','solana:USDT'])test(id+' withdrawal signs the exact amount with the assigned wallet as fee payer',async()=>{
 const web3=await sdkImport('@solana/web3.js'),spl=await sdkImport('@solana/spl-token'),owner=solanaIdentity(Buffer.alloc(32,1)),recipient=solanaIdentity(Buffer.alloc(32,2)),source=solanaIdentity(Buffer.alloc(32,3)),asset=assets.find(a=>a.id===id),amount=asset.contract?1250000n:500000000n;
 const rpc={call:async(method,args)=>{
  if(method==='getGenesisHash')return '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  if(method==='getBalance')return {value:2000000000};
  if(method==='getLatestBlockhash')return {value:{blockhash:'11111111111111111111111111111111',lastValidBlockHeight:1000}};
  if(method==='getMinimumBalanceForRentExemption')return 2039280;
  if(method==='getFeeForMessage')return {value:5000};
  if(method==='getAccountInfo')return args[0]===asset.contract?{value:{owner:spl.TOKEN_PROGRAM_ID.toBase58(),data:{parsed:{info:{decimals:6}}}}}:args[0]===recipient.address?{value:{owner:web3.SystemProgram.programId.toBase58()}}:{value:null};
  if(method==='getTokenAccountsByOwner')return {value:[{pubkey:source.address,account:{owner:spl.TOKEN_PROGRAM_ID.toBase58(),data:{parsed:{info:{owner:owner.address,mint:asset.contract,tokenAmount:{amount:'2000000',decimals:6}}}}}}]};
  throw Error(method);
 }};
 const driver=solanaDriver({rpc});assert.equal(await driver.validateWithdrawalDestination(recipient.address),recipient.address);
 const options={wallet:owner,asset,amount,destination:recipient.address},q=await driver.prepareWithdrawal(options);assert.equal(q.raw,undefined);

 const maximum=await driver.prepareWithdrawal({...options,amount:undefined,sendAll:true});assert.equal(maximum.amount,asset.contract?2000000n:1999995000n);
 const allSigned=await driver.prepareWithdrawal({...options,amount:maximum.amount,secret:owner.secret}),allTx=web3.Transaction.from(Buffer.from(allSigned.raw,'base64'));assert.equal(allTx.verifySignatures(),true);
 assert.equal(asset.contract?spl.decodeTransferCheckedInstruction(allTx.instructions.at(-1)).data.amount:BigInt(web3.SystemInstruction.decodeTransfer(allTx.instructions[0]).lamports),maximum.amount);
 const signed=await driver.prepareWithdrawal({...options,secret:owner.secret}),tx=web3.Transaction.from(Buffer.from(signed.raw,'base64'));assert.equal(tx.verifySignatures(),true);assert.equal(tx.feePayer.toBase58(),owner.address);assert.equal(tx.signatures.length,1);assert.equal(signed.networkFee,5000n);
 if(asset.contract){const instruction=spl.decodeTransferCheckedInstruction(tx.instructions.at(-1));assert.equal(instruction.data.amount,amount);assert.equal(instruction.keys.destination.pubkey.toBase58(),spl.getAssociatedTokenAddressSync(new web3.PublicKey(asset.contract),new web3.PublicKey(recipient.address)).toBase58());assert.equal(signed.rentReserve,2039280n);}
 else{const instruction=web3.SystemInstruction.decodeTransfer(tx.instructions[0]);assert.equal(BigInt(instruction.lamports),amount);assert.equal(instruction.toPubkey.toBase58(),recipient.address);}
 await assert.rejects(()=>driver.validateWithdrawalDestination('bad'),/Solana/);
});

for(const id of ['tron:TRX','tron:USDT'])test(id+' withdrawal uses real Tron signing and verifies the exact destination and amount',async()=>{
 const {TronWeb,utils}=await sdkImport('tronweb'),owner=tronIdentity('1'.padStart(64,'0')),recipient=tronIdentity('2'.padStart(64,'0')),asset=assets.find(a=>a.id===id),at=Date.now();
 class FixtureWeb extends TronWeb{
  constructor(options){
   super(options);
   this.trx.getBlockByNumber=async()=>({blockID:'00'.repeat(28)+'2b6653dc'});
   this.trx.getCurrentRefBlockParams=async()=>({ref_block_bytes:'abcd',ref_block_hash:'12'.repeat(8),timestamp:at,expiration:at+60000});
   this.fullNode.request=this.solidityNode.request=async (path,body,method)=>{
    if(path==='wallet/getchainparameters'){
     assert.equal(method,'get');
     return {chainParameter:[{key:'getTransactionFee',value:1000},{key:'getEnergyFee',value:100},{key:'getCreateAccountFee',value:100000},{key:'getCreateNewAccountFeeInSystemContract',value:1000000}]};
    }
    if(path.endsWith('/getaccount'))return {address:tronHex(owner.address),balance:1000000000};
    throw Error(path);
   };
   this.transactionBuilder.triggerConstantContract=this.transactionBuilder.triggerConfirmedConstantContract=async(contract,name)=>({result:{result:true},constant_result:[(name==='decimals()'?6:2000000).toString(16).padStart(64,'0')]});
   this.transactionBuilder.estimateEnergy=async()=>({result:{result:true},energy_required:10000});
   this.transactionBuilder.triggerSmartContract=async(contract,name,options,args,from)=>{
    const tx={visible:false,txID:'',raw_data_hex:'',raw_data:{contract:[{type:'TriggerSmartContract',parameter:{type_url:'type.googleapis.com/protocol.TriggerSmartContract',value:{owner_address:tronHex(from),contract_address:tronHex(contract),data:erc20.encodeFunctionData('transfer',['0x'+tronHex(args[0].value).slice(2),BigInt(args[1].value)]).slice(2),call_value:0}}}],...await this.trx.getCurrentRefBlockParams(),fee_limit:options.feeLimit}};
    const pb=utils.transaction.txJsonToPb(tx);tx.txID=utils.transaction.txPbToTxID(pb).replace(/^0x/,'');tx.raw_data_hex=utils.transaction.txPbToRawDataHex(pb).toLowerCase();return {result:{result:true},transaction:tx};
   };
  }
 }
 const driver=tronDriver({url:'https://tron.mock.invalid',now:()=>at,loadSdk:async()=>({TronWeb:FixtureWeb,utils})}),amount=1250000n;
 assert.equal(await driver.validateWithdrawalDestination(recipient.address),recipient.address);
 const options={wallet:owner,asset,amount,destination:recipient.address};assert.equal((await driver.prepareWithdrawal(options)).raw,undefined);

 const maximum=await driver.prepareWithdrawal({...options,amount:undefined,sendAll:true});assert.equal(asset.contract?maximum.amount:maximum.amount+maximum.networkFee,asset.contract?2000000n:1000000000n);
 const allSigned=await driver.prepareWithdrawal({...options,amount:maximum.amount,secret:owner.secret}),allTx=JSON.parse(allSigned.raw),allValue=allTx.raw_data.contract[0].parameter.value;
 assert.equal(utils.transaction.txCheck(allTx),true);assert.equal(asset.contract?erc20.decodeFunctionData('transfer','0x'+allValue.data)[1]:BigInt(allValue.amount),maximum.amount);
 const signed=await driver.prepareWithdrawal({...options,secret:owner.secret}),tx=JSON.parse(signed.raw),value=tx.raw_data.contract[0].parameter.value;
 assert.equal(utils.transaction.txCheck(tx),true);assert.equal(tx.signature.length,1);assert.equal(value.owner_address,tronHex(owner.address));
 if(asset.contract){const transfer=erc20.decodeFunctionData('transfer','0x'+value.data);assert.equal(transfer[0].toLowerCase(),'0x'+tronHex(recipient.address).slice(2));assert.equal(transfer[1],amount);assert.ok(tx.raw_data.fee_limit>0);}
 else{assert.equal(value.to_address,tronHex(recipient.address));assert.equal(BigInt(value.amount),amount);}
 assert.equal(signed.raw.includes(owner.secret),false);
});

test('Bitcoin Core withdrawal signs only assigned-wallet inputs and exact recipient/change outputs',async()=>{
 const {bitcoinService}=await import('../src/bitcoin.js'),{sqliteDatabase}=await import('../src/database.js'),{default:Database}=await import('better-sqlite3');
 const bitcoin=await sdkImport('bitcoinjs-lib'),pairs=await sdkImport('ecpair'),ecc=await sdkImport('tiny-secp256k1'),factory=pairs.ECPairFactory(ecc),key=factory.fromPrivateKey(Buffer.alloc(32,1)),recipientKey=factory.fromPrivateKey(Buffer.alloc(32,2));
 const source=bitcoin.payments.p2wpkh({pubkey:key.publicKey}),recipient=bitcoin.payments.p2wpkh({pubkey:recipientKey.publicKey}).address,inputId='11'.repeat(32);
 const db=sqliteDatabase(new Database(':memory:'));let tamper=false;
 const provider={call:async(method,args=[])=>{
  if(method==='getblockchaininfo')return {chain:'main',initialblockdownload:false};
  if(method==='getwalletinfo')return {descriptors:true,private_keys_enabled:true,scanning:false};
  if(method==='getnewaddress')return source.address;
  if(method==='getaddressinfo')return {ismine:true,scriptPubKey:Buffer.from(source.output).toString('hex')};
  if(method==='validateaddress'){try{return {isvalid:true,address:args[0],scriptPubKey:Buffer.from(bitcoin.address.toOutputScript(args[0])).toString('hex')};}catch{return {isvalid:false};}}
  if(method==='listunspent')return [{txid:inputId,vout:0,address:source.address,amount:'0.1',confirmations:1,scriptPubKey:Buffer.from(source.output).toString('hex'),spendable:true,solvable:true,safe:true}];
  if(method==='gettransaction')return {confirmations:1};
  if(method==='gettxout')return {confirmations:1,value:'0.1',scriptPubKey:{hex:Buffer.from(source.output).toString('hex')}};
  if(method==='estimatesmartfee')return {feerate:'0.00001'};
  if(method==='createrawtransaction'){const tx=new bitcoin.Transaction();for(const i of args[0])tx.addInput(Buffer.from(i.txid,'hex').reverse(),i.vout,i.sequence);for(const o of args[1]){const [address,amount]=Object.entries(o)[0];tx.addOutput(bitcoin.address.toOutputScript(address),BigInt(Math.round(Number(amount)*1e8)));}return tx.toHex();}
  if(method==='signrawtransactionwithwallet'){const tx=bitcoin.Transaction.fromHex(args[0]),psbt=new bitcoin.Psbt();for(const i of tx.ins)psbt.addInput({hash:i.hash,index:i.index,sequence:i.sequence,witnessUtxo:{script:source.output,value:10000000n}});for(const o of tx.outs)psbt.addOutput({script:o.script,value:o.value});psbt.signAllInputs(key);psbt.finalizeAllInputs();return {complete:true,hex:psbt.extractTransaction().toHex()};}
  if(method==='decoderawtransaction'){const tx=bitcoin.Transaction.fromHex(args[0]);return {txid:tx.getId(),vsize:tx.virtualSize(),vin:tx.ins.map(i=>({txid:Buffer.from(i.hash).reverse().toString('hex'),vout:i.index})),vout:tx.outs.map((o,index)=>({value:Number(o.value+(tamper&&index===0?1n:0n))/1e8,scriptPubKey:{address:bitcoin.address.fromOutputScript(o.script)}}))};}
  throw Error(method);
 }};
 try{
  const service=await bitcoinService({db,provider,confirmations:3,feeBps:50,asset:assets.find(a=>a.id==='bitcoin:BTC')}),wallet=await service.accountWallet('m');
  assert.equal(await service.validateWithdrawalDestination(recipient),recipient);
  const options={wallet,amount:1000000n,destination:recipient,useLatest:true};
  await assert.rejects(service.prepareWithdrawal({...options,useLatest:false}),{status:409});
  assert.deepEqual(await service.balances(source.address),{latest:10000000n,confirmed:0n,available:10000000n});
  assert.deepEqual(await service.inspectWithdrawal({tx_hash:'test'}),{state:'pending',confirmation_progress:{count:1,required:3}});
  const quote=await service.prepareWithdrawal(options);assert.equal(quote.raw,undefined);
  const signed=await service.prepareWithdrawal({...options,secret:'bitcoin-core'}),tx=bitcoin.Transaction.fromHex(signed.raw);assert.equal(tx.outs[0].value,1000000n);assert.equal(bitcoin.address.fromOutputScript(tx.outs[0].script),recipient);assert.equal(tx.outs[0].value+tx.outs[1].value+signed.networkFee,10000000n);assert.equal(signed.meta.core,true);

  const maximum=await service.prepareWithdrawal({...options,amount:undefined,sendAll:true});assert.equal(maximum.amount+maximum.networkFee,10000000n);
  const allSigned=await service.prepareWithdrawal({...options,amount:maximum.amount,secret:'bitcoin-core'}),allTx=bitcoin.Transaction.fromHex(allSigned.raw);assert.equal(allTx.outs.length,1);assert.equal(allTx.outs[0].value,maximum.amount);assert.equal(allSigned.networkFee,maximum.networkFee);
  tamper=true;await assert.rejects(()=>service.prepareWithdrawal({...options,secret:'bitcoin-core'}),/output verification/);
 }finally{await db.close();}
});

test('managed native swap signs and broadcasts the reviewed router calldata unchanged', async () => {
 const signer=Wallet.createRandom(), destination=getAddress('0x111111125421ca6dc452d289314280a0f8842a65');
 const asset=assets.find(a=>a.id==='ethereum:ETH'), amount=100n, data='0xabcdef01';
 let broadcasts=0;
 const driver=evmWithdrawalDriver({
  confirmations:12, db:{prepare:()=>({all:async()=>[]})},
  rpc:async()=>({
   getBalance:async()=>1000000n, getFeeData:async()=>({gasPrice:1n}), getTransactionCount:async()=>0,
   estimateGas:async(tx)=>{assert.equal(tx.data,data);return 50000n;},
   broadcastTransaction:async(raw)=>{assert.equal(Transaction.from(raw).data,data);broadcasts++;}
  })
 });
 const signed=await driver.prepareWithdrawal({wallet:{address:signer.address,merchant_id:'merchant'},asset,amount,destination,
  secret:signer.privateKey,useLatest:true,swap:{data}});
 const saved={raw_tx:signed.raw,tx_hash:signed.hash,source:signer.address,destination,amount_units:String(amount),
  fee_units:String(signed.networkFee),meta:JSON.stringify(signed.meta),quote_id:'wq_test'};
 assert.equal(await driver.broadcast(saved,asset),signed.hash);
 await assert.rejects(driver.broadcast({...saved,meta:'{}'},asset),/integrity checks/);
 assert.equal(broadcasts,1);
});

test('managed BNB swap reports insufficient gas as a balance error', async () => {
 const asset=assets.find(a=>a.id==='bsc:BNB'), destination=Wallet.createRandom().address;
 const driver=evmWithdrawalDriver({confirmations:12,rpc:async()=>({
  getBalance:async()=>1000n,getFeeData:async()=>({gasPrice:1n}),
  estimateGas:async()=>{throw Object.assign(Error('insufficient gas funds'),{code:'INSUFFICIENT_FUNDS'});}
 })});
 await assert.rejects(driver.prepareWithdrawal({wallet:{address:Wallet.createRandom().address},asset,amount:1000n,destination,
  useLatest:true,swap:{data:'0xabcdef01'}}),{status:409,message:/Insufficient BNB for the amount and maximum network fee/});
});
