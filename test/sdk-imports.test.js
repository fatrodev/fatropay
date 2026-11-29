import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sdkImport} from '../src/chain-utils.js';

test('deployment SDK loader imports the real Bitcoin, BCH, Solana and Tron libraries',async()=>{
 const [bitcoin,pairs,ecc,cash,solana,spl,tron]=await Promise.all([
  sdkImport('bitcoinjs-lib'),sdkImport('ecpair'),sdkImport('tiny-secp256k1'),
  sdkImport('@bitpay-labs/bitcore-lib-cash'),sdkImport('@solana/web3.js'),
  sdkImport('@solana/spl-token'),sdkImport('tronweb'),
 ]);
 assert.equal(typeof bitcoin.Transaction,'function');
 const secp=ecc.default||ecc,keys=pairs.ECPairFactory(secp);
 const key=keys.fromPrivateKey(Buffer.alloc(32,1)),digest=Buffer.alloc(32,2);
 assert.equal(secp.verify(digest,key.publicKey,key.sign(digest)),true);
 assert.equal(typeof (cash.default||cash).Transaction,'function');
 assert.equal(typeof solana.Transaction,'function');
 assert.equal(typeof spl.createTransferInstruction,'function');
 assert.equal(typeof tron.TronWeb,'function');
});

test('SDK loader rejects unknown packages and inherited object properties',async()=>{
 for(const name of ['node:fs','toString','__proto__','missing-sdk'])await assert.rejects(()=>sdkImport(name),/Unsupported signing SDK/);
});
