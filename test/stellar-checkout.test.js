import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Keypair} from '@stellar/stellar-sdk';
import {createApp} from '../src/app.js';
import {client} from './helpers/client.js';

test('Stellar requires a matching memo, issuer, amount and time before confirming once',async () => {
    let now=Date.now(), records=[];
    const address=Keypair.random().publicKey(), admin='local-test-admin'.repeat(3);
    const {app,db,webhooks}=await createApp({
        dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:admin,now:()=>now,
        stellar:{address,currency:'USDC',fetcher:async url=>{
            assert.equal(url.origin,'https://horizon-testnet.stellar.org');
            assert.equal(url.searchParams.get('join'),'transactions');
            return Response.json({_embedded:{records}});
        }}
    });
    const request=client(app);
    try {
        const merchant=(await request('/api/admin/merchants',admin,'POST',{name:'USDC Shop'})).body;
        const create=(amount='2.5')=>request('/api/v1/stellar-checkout',merchant.api_key,'POST',
            {amount,reference:'Stellar order'},{'idempotency-key':'a'});
        const checkout=await create();
        assert.equal(checkout.status,201);
        const row=checkout.body, endpoint='/api'+row.checkout_url, hash='a'.repeat(64);
        assert.equal((await create()).body.id,row.id);
        assert.equal((await create('3')).status,409);
        const operation={type:'payment',to:address,transaction_successful:true,transaction_hash:hash,
            amount:'2.5000000',asset_type:'credit_alphanum4',asset_code:'USDC',asset_issuer:row.asset_issuer,
            transaction:{successful:true,hash,memo_type:'text',memo:row.memo},created_at:new Date(now).toISOString()};
        records=[{...operation,asset_issuer:Keypair.random().publicKey()},
            {...operation,created_at:new Date(Date.parse(row.expires_at)+1000).toISOString()},
            {...operation,transaction:{...operation.transaction,memo:'another order'}},
            {...operation,amount:'2.49'}];
        assert.equal((await request(endpoint)).body.status,'open');
        await webhooks.tick();
        assert.equal((await webhooks.events(merchant.id)).length,0);
        records=[operation];now+=6000;
        await Promise.all([request(endpoint),request(endpoint)]);
        assert.equal((await request(endpoint)).body.payment_hash,hash);
        await webhooks.tick();await webhooks.tick();
        const signals=await db.prepare("SELECT * FROM webhook_signals WHERE type='payment.confirmed'").all();
        assert.equal(signals.length,1);
        assert.equal(JSON.parse(signals[0].snapshot).currency,'USDC');
    } finally {await db.close();}
});
