import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { verifyWebhook } from '../src/webhook-signatures.js';
import { client } from './helpers/client.js';

test('Fiber testnet confirms only a settled invoice and queues one signed webhook', async () => {
    let at = Date.now(), interrupt = true;
    const sent = [], invoices = new Map();
    const response = (id,result,error) => Response.json({jsonrpc:'2.0',id,result,error});
    const fetcher = async (_url,options) => {
        const {id,method,params:[value]} = JSON.parse(options.body);
        if (method === 'new_invoice') {
            assert.equal(value.currency,'Fibt');
            assert.equal(value.hash_algorithm,'sha256');
            const hash = '0x'+createHash('sha256').update(Buffer.from(value.payment_preimage.slice(2),'hex')).digest('hex');
            assert(!invoices.has(hash),'Unexpected duplicate node invoice');
            const result = {invoice_address:'fibt1'+hash.slice(2),
                invoice:{currency:'Fibt',amount:value.amount,data:{timestamp:'0x'+at.toString(16),payment_hash:hash}},status:'Open'};
            invoices.set(hash,result);
            if (interrupt) {
                interrupt = false;
                throw Error('Response interrupted after node committed');
            }
            return response(id,result);
        }
        assert.equal(method,'get_invoice');
        const invoice = invoices.get(value.payment_hash);
        return invoice ? response(id,invoice) : response(id,null,{code:-32000,message:'Not found'});
    };
    const admin = 'admin'.repeat(12);
    const {app,db,webhooks,fiberCheckout} = await createApp({
        dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:admin,now:()=>at,
        fiber:{url:'http://127.0.0.1:8227',fetcher},
        webhookOptions:{validateTarget:async url=>({url}),sender:async message=>{sent.push(message);return {status:204};}}
    });
    const request = client(app);
    try {
        const merchant = (await request('/api/admin/merchants',admin,'POST',{name:'Digital shop'})).body;
        const other = (await request('/api/admin/merchants',admin,'POST',{name:'Other shop'})).body;
        const hooks = await request('/api/v1/webhooks',merchant.api_key,'PUT',{url:'https://hooks.example.com/fiber',enabled:true});
        assert.equal(hooks.status,200);
        const create = (key,amount='2.50') => request('/api/v1/fiber-checkout',merchant.api_key,'POST',
            {amount,reference:'Order 42'},{'idempotency-key':key});
        const first = await create('order-42');
        assert.equal(first.status,201);
        assert.equal(first.body.amount,'2.5');
        assert.equal((await create('order-42')).body.id,first.body.id);
        assert.equal((await create('order-42','3')).status,409);
        assert.equal((await request('/api/v1/fiber-checkout',other.api_key)).body.data.length,0);
        assert.equal(invoices.size,1);
        const endpoint = '/api'+first.body.checkout_url;
        const node = invoices.get(first.body.payment_hash);
        node.status = 'Received';
        assert.equal((await request(endpoint)).body.status,'received');
        await webhooks.tick();
        assert.equal(sent.length,0);

        node.status = 'Paid';
        at += 4000;
        node.invoice.amount = '0x1';
        assert.equal((await request(endpoint)).status,503);
        node.invoice.amount = '0xee6b280';
        at += 4000;
        await Promise.all([request(endpoint),fiberCheckout.tick()]);
        assert.equal((await request(endpoint)).body.status,'paid');
        await webhooks.tick();
        await webhooks.tick();
        assert.equal(sent.length,1);
        const event = JSON.parse(sent[0].body);
        assert.equal(event.type,'payment.confirmed');
        assert.equal(event.livemode,false);
        assert.equal(event.data.payment.payment_hash,first.body.payment_hash);
        assert.equal(event.data.payment.confirmed_received_amount,'2.5');
        assert.ok(verifyWebhook(sent[0].body,sent[0].headers['X-Fatropay-Signature'],hooks.body.signing_secret,{now:at}));

        const expired = (await create('expired')).body;
        invoices.get(expired.payment_hash).status = 'Expired';
        assert.equal((await request('/api'+expired.checkout_url)).body.status,'expired');
        await webhooks.tick();
        assert.equal(sent.length,1);
    } finally {await db.close();}
});
