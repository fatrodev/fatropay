import {Wallet,encodeBase58} from 'ethers';
import {sdkImport,solanaIdentity,tronIdentity,failure} from './chain-utils.js';
import {networks} from './networks.js';

export function installPaymentRecovery(app,{db,keys,admin}){
 app.post('/api/v1/payments/:id/recovery-key',(req,res)=>res.status(404).json({error:'Not found'}));
 app.post('/api/admin/payments/:id/recovery-key',admin,async(req,res)=>{
  res.set({'Cache-Control':'private, no-store, max-age=0','Pragma':'no-cache','Expires':'0','X-Robots-Tag':'noindex, nofollow'});
  const payment=await db.prepare('SELECT id,merchant_id,network,address,key_cipher FROM payments WHERE id=?').get(req.params.id);
  if(!payment)throw failure(404,'Payment not found');
  if(!payment.key_cipher||payment.key_cipher==='bitcoin-core')throw failure(409,'This Bitcoin address is managed by Bitcoin Core. Its private key is not stored in Fatropay; use the original Core wallet backup or its operator recovery tools.');
  const secret=keys.decrypt(payment.key_cipher,`${payment.merchant_id}:${payment.id}`);let privateKey=secret,format;
  if(networks[payment.network]?.family==='evm'){
   if(new Wallet(secret).address!==payment.address)throw failure(503,'Stored key does not match the payment address');format='EVM private key (hex)';
  }else if(payment.network==='bitcoin'){
   const [bitcoin,pairs,ecc]=await Promise.all([sdkImport('bitcoinjs-lib'),sdkImport('ecpair'),sdkImport('tiny-secp256k1')]);
   const key=pairs.ECPairFactory(ecc.default||ecc).fromWIF(secret);
   if(bitcoin.payments.p2wpkh({pubkey:key.publicKey}).address!==payment.address)throw failure(503,'Stored key does not match the Bitcoin payment address');format='Bitcoin mainnet WIF (native SegWit / P2WPKH)';
  }else if(payment.network==='bitcoincash'){
   const sdk=await sdkImport('@bitpay-labs/bitcore-lib-cash');if((sdk.default||sdk).PrivateKey.fromWIF(secret).toAddress().toCashAddress()!==payment.address)throw failure(503,'Stored key does not match the Bitcoin Cash payment address');format='Bitcoin Cash mainnet WIF';
  }else if(payment.network==='solana'){
   if(solanaIdentity(Buffer.from(secret,'hex')).address!==payment.address)throw failure(503,'Stored seed does not match the Solana payment address');
   const sdk=await sdkImport('@solana/web3.js');privateKey=encodeBase58(sdk.Keypair.fromSeed(Buffer.from(secret,'hex')).secretKey);format='Solana secret key (base58, 64 bytes)';
  }else if(payment.network==='tron'){
   if(tronIdentity(secret).address!==payment.address)throw failure(503,'Stored key does not match the Tron payment address');format='Tron private key (hex)';
  }else throw failure(409,'Recovery key export is unavailable for this network');
  console.info('Payment recovery key authorized:',payment.id,'by admin');
  res.json({payment_id:payment.id,address:payment.address,network:payment.network,format,private_key:privateKey,seed_phrase:null});
 });
}
