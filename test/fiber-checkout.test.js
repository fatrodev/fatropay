import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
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

test('Fiber fulfillment gates downloads, grants credit metadata and authorizes hold resolution', async () => {
    let now = Date.now();
    const invoices = new Map(), paymentSecrets = new Map();
    const fetcher = async (_url,options) => {
        const {id,method,params:[params]} = JSON.parse(options.body);
        let result;
        if (method === 'new_invoice') {
            const hash = params.payment_hash ?? '0x'+createHash('sha256').update(Buffer.from(params.payment_preimage.slice(2),'hex')).digest('hex');
            assert.equal(Boolean(params.payment_hash),!params.payment_preimage);
            result = {invoice_address:'fibt1'+hash.slice(2),status:'Open',
                invoice:{currency:'Fibt',amount:params.amount,data:{timestamp:'0x'+now.toString(16),payment_hash:hash}}};
            invoices.set(hash,result);
            if (params.payment_preimage) paymentSecrets.set(hash,params.payment_preimage.slice(2));
        } else if (method === 'get_invoice') {
            result = invoices.get(params.payment_hash);
        } else {
            const invoice = invoices.get(params.payment_hash);
            if (method === 'settle_invoice') {
                assert.equal(invoice.status,'Received');
                assert.equal('0x'+createHash('sha256').update(Buffer.from(params.payment_preimage.slice(2),'hex')).digest('hex'),params.payment_hash);
                invoice.status = 'Paid';
            } else {
                assert.equal(method,'cancel_invoice');
                assert.equal(params.payment_preimage,undefined);
                invoice.status = 'Cancelled';
            }
            result = null;
        }
        return Response.json({jsonrpc:'2.0',id,result});
    };
    const admin = 'admin'.repeat(12);
    const {app,db,webhooks,fiberCheckout} = await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:admin,
        now:()=>now,fiber:{url:'http://127.0.0.1:8227',fetcher}});
    const request = client(app);
    try {
        const merchant = (await request('/api/admin/merchants',admin,'POST',{name:'Shop'})).body;
        const other = (await request('/api/admin/merchants',admin,'POST',{name:'Other'})).body;
        const create = (key,details) => request('/api/v1/fiber-checkout',merchant.api_key,'POST',
            {amount:'5',reference:key,...details},{'idempotency-key':key});
        const file = Buffer.from('Paid report').toString('base64');
        const download = (await create('report',{kind:'download',filename:'report.txt',file})).body;
        const path = '/api'+download.checkout_url;
        const encrypted = (await request(path+'/encrypted-file')).body;
        assert.equal(encrypted.algorithm,'aes-256-gcm');
        assert.notEqual(encrypted.ciphertext,file);
        assert.equal((await create('report',{kind:'download',filename:'report.txt',file})).body.id,download.id);
        const credits = (await create('credits',{kind:'credits',quantity:10})).body;
        invoices.get(download.payment_hash).status = 'Paid';
        invoices.get(credits.payment_hash).status = 'Paid';
        now += 4000;
        await fiberCheckout.tick();
        const walletSecret = Buffer.from(paymentSecrets.get(download.payment_hash),'hex');
        const decipher = createDecipheriv('aes-256-gcm',walletSecret,Buffer.from(encrypted.nonce,'hex'));
        decipher.setAuthTag(Buffer.from(encrypted.tag,'hex'));
        assert.equal(Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext,'base64')),decipher.final()]).toString(),'Paid report');
        await webhooks.tick();
        const events = await db.prepare('SELECT snapshot FROM webhook_signals WHERE payment_id=?').all(credits.id);
        assert.deepEqual(JSON.parse(events[0].snapshot).fulfillment,{type:'credits',quantity:10});
        const hold = (await create('hold',{kind:'hold'})).body;
        const resolve = (invoice,key,action) => request('/api/v1/fiber-checkout/'+invoice.id+'/resolve',key,'POST',{action});
        assert.equal((await resolve(hold,other.api_key,'cancel')).status,404);
        assert.equal((await resolve(hold,merchant.api_key,'settle')).status,422);
        invoices.get(hold.payment_hash).status = 'Received';
        assert.equal((await resolve(hold,merchant.api_key,'settle')).body.status,'paid');
        const canceled = (await create('cancel',{kind:'hold'})).body;
        invoices.get(canceled.payment_hash).status = 'Received';
        assert.equal((await resolve(canceled,merchant.api_key,'cancel')).body.status,'cancelled');
    } finally { await db.close(); }
});
