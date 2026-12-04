import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';

const fixed = {
    company:'Studio North', customer:'Acme', company_email:'billing@example.test',
    due_date:'2026-12-31', reference:'PO-17', notes:'Thank you.',
    items:[{ name:'Design', quantity:3, unit_cents:1999 }, { name:'Setup', quantity:1, unit_cents:2103 }],
    tax_bps:825, discount_cents:700, total_cents:1,
    theme:'light', appearance:{ surface:'#f3eee5', font:'serif', layout:'split', accent:'url(https://example.test)' }
};

async function setup(draftCheckout) {
    let time = Date.now(), balance=0n;
    const runtime = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:'invoice-admin-test'.repeat(3),
        provider:{ getNetwork:async () => ({ chainId:1n }), getBlockNumber:async()=>100, getBalance:async()=>balance }, draftCheckout, tokens:[], now:() => time,
        priceFeed:async () => ({ 'ethereum:ETH':{ usd:2500, updated_at:new Date(time).toISOString() } })
    });
    const request = client(runtime.app);
    const publicCall = (path, method='GET', body) => request(path, '', method, body, { authorization:'' });
    async function register(email) {
        const result = await request('/api/auth/register', '', 'POST',
            { name:'Studio', email, password:'a safe invoice test password' }, { authorization:'', 'x-fatropay-client':'dashboard', 'content-type':'application/json' });
        assert.equal(result.status, 201);
        const headers = { authorization:'', cookie:result.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':result.body.csrf_token };
        return (path, method='GET', body) => request(path, '', method, body, headers);
    }
    return { ...runtime, publicCall, register, fund:value=>{balance=value;}, advance:ms => { time += ms; } };
}

test('invoice publication persists calculated amounts, assigns numbers, and creates one matching checkout on demand', async () => {
    const s = await setup();
    try {
        const account = await s.register('invoice@example.test');
        const endpoint = '/api/v1/invoices', id = randomUUID(), input = { ...fixed, client_id:id };
        const approved = await account(endpoint, 'POST', input);
        assert.equal(approved.status, 201);
        assert.equal(approved.body.number, 'INV-000001');
        assert.equal(approved.body.total_cents, 8011);
        assert.equal(approved.body.appearance.accent, null);
        assert.equal((await account(endpoint, 'POST', input)).status, 200);
        assert.equal((await account(endpoint, 'POST', { ...input, customer:'Different' })).status, 409);
        assert.equal((await account(endpoint, 'POST', { ...fixed, customer:'', client_id:randomUUID() })).status, 400);
        const other = await s.register('other-invoices@example.test');
        assert.deepEqual((await other(endpoint)).body.data, []);
        const invoiceApi = '/api' + approved.body.invoice_url;
        const invoice = await s.publicCall(invoiceApi);
        assert.equal(invoice.body.customer, 'Acme');
        assert.equal(invoice.body.total_cents, 8011);
        assert.equal('merchant_id' in invoice.body, false);
        const pdf = await s.publicCall(invoiceApi + '/pdf');
        assert.equal(pdf.status, 200);
        assert.equal(pdf.headers['content-type'], 'application/pdf');
        assert.match(pdf.headers['content-disposition'], /attachment; filename="?INV-000001\.pdf"?$/);
        assert.match(pdf.body, /^%PDF-/);
        assert.match(pdf.body, /%%EOF/);
        assert.equal((await s.publicCall('/api/invoice/' + 'a'.repeat(48) + '/pdf')).status, 404);
        const start = () => s.publicCall(invoiceApi + '/checkout', 'POST', {});
        const [first, duplicate] = await Promise.all([start(), start()]);
        assert.equal(first.status, 200);
        assert.equal(duplicate.body.checkout_url, first.body.checkout_url);
        const readCheckout = path => s.publicCall('/api/usd-checkout/' + path.split('/').at(-1));
        assert.equal((await readCheckout(first.body.checkout_url)).body.usd_cents, 8011);
        s.advance(31 * 60000);
        const replacement = await start();
        assert.notEqual(replacement.body.checkout_url, first.body.checkout_url);
        const checkout = await readCheckout(replacement.body.checkout_url);
        assert.equal(checkout.body.usd_cents, 8011);
        const quote = checkout.body.assets[0];
        const selected = await s.publicCall('/api/usd-checkout/' + replacement.body.checkout_url.split('/').at(-1) + '/select', 'POST',
            { asset_id:quote.id, price_units:quote.price_units });
        assert.equal(selected.status, 200);
        assert.equal((await account(endpoint)).body.data[0].can_delete, true);
        s.advance(31 * 60000);
        assert.equal((await start()).body.checkout_url, selected.body.checkout_url);
        assert.equal((await s.db.prepare('SELECT count(*) AS n FROM payments').get()).n, 1);
        await s.db.prepare("UPDATE payments SET status='paid'").run();
        assert.equal((await s.publicCall(invoiceApi)).body.status, 'paid');
        assert.equal((await account('/api/v1' + approved.body.invoice_url.replace('/invoice/', '/invoices/'), 'DELETE')).status, 409);
        assert.equal((await account(endpoint)).body.data[0].can_delete, false);
        assert.equal((await account(endpoint, 'POST', { ...fixed, client_id:randomUUID() })).body.number, 'INV-000002');
    } finally { await s.db.close(); }
});

test('invoice AI asks for missing fields and revises an existing design without publishing', async () => {
    const s = await setup(async ({ prompt, conversation }) => {
        if (prompt === 'Create an invoice') return { operation:'invoice', invoice:{ company:'Studio North', items:[{ name:'Design' }] } };
        assert.equal(conversation.previous_invoice.company, 'Studio North');
        return { operation:'invoice', invoice:fixed, theme:'light', appearance:{ layout:'grid', font:'serif', surface:'#f3eee5' } };
    });
    try {
        const account = await s.register('invoice-ai@example.test');
        const ask = (prompt, conversation) => account('/api/v1/checkout-builder/draft', 'POST', { prompt, conversation });
        const incomplete = await ask('Create an invoice', {});
        assert.match(incomplete.body.message, /billing name.*Design: quantity, USD unit price/);
        const ready = await ask('Bill Acme and use a serif panel layout', { previous_invoice:incomplete.body.invoice });
        assert.equal(ready.body.invoice.appearance.layout, 'grid');
        assert.equal(ready.body.invoice.appearance.font, 'serif');
        assert.deepEqual((await account('/api/v1/invoices')).body.data, []);
    } finally { await s.db.close(); }
});

test('greetings and invoice how-to questions leave the working draft alone', async () => {
    let calls = 0;
    const s = await setup(async ({ conversation }) => {
        calls++;
        assert.equal(conversation.active_task, 'invoice');
        assert.equal(conversation.previous_invoice.customer, 'Acme');
        assert.equal(conversation.messages.length, 10);
        return { operation:'invoice', invoice:fixed, appearance:{ font:'serif' } };
    });
    try {
        const account = await s.register('invoice-followup@example.test');
        const context = { active_task:'invoice', previous_invoice:fixed, previous_draft:{ title:'Old checkout' },
            messages:Array.from({length:10}, (_, index) => ({role:'user', text:'Message ' + index})) };
        const ask = prompt => account('/api/v1/checkout-builder/draft', 'POST', { prompt, conversation:context });
        const hello = await ask('Hello');
        assert.equal(hello.status, 200);
        assert.deepEqual(Object.keys(hello.body), ['message']);
        const instructions = await ask('How do I create an invoice?');
        assert.match(instructions.body.message, /More → Invoices/);
        assert.deepEqual(Object.keys(instructions.body), ['message']);
        assert.equal(calls, 0);
        const response = await ask('HTML');
        assert.equal(response.status, 200);
        assert.equal(response.body.invoice.customer, 'Acme');
        assert.equal(response.body.draft, undefined);
        assert.equal(calls, 1);
    } finally { await s.db.close(); }
});


test('deleting an unpaid invoice revokes its invoice link and unselected checkout without reusing the number', async () => {
    const s = await setup();
    try {
        const account = await s.register('invoice-delete@example.test');
        const other = await s.register('invoice-delete-other@example.test');
        const endpoint = '/api/v1/invoices', input = {...fixed, client_id:randomUUID()};
        const created = (await account(endpoint, 'POST', input)).body;
        const invoiceApi = '/api' + created.invoice_url;
        const deletePath = endpoint + '/' + created.invoice_url.split('/').at(-1);
        assert.equal((await account(endpoint)).body.data[0].can_delete, true);
        const started = (await s.publicCall(invoiceApi + '/checkout', 'POST', {})).body.checkout_url;
        const checkout = '/api/usd-checkout/' + started.split('/').at(-1);
        const quote = (await s.publicCall(checkout)).body.assets[0];
        assert.equal((await other(deletePath, 'DELETE')).status, 404);
        assert.deepEqual((await account(deletePath, 'DELETE')).body, {deleted:true});
        assert.equal((await account(deletePath, 'DELETE')).status, 200);
        assert.deepEqual((await account(endpoint)).body.data, []);
        assert.equal((await s.publicCall(created.invoice_url)).status, 404);
        assert.equal((await s.publicCall(invoiceApi + '/checkout', 'POST', {})).status, 404);
        assert.equal((await s.publicCall(checkout)).body.expired, true);
        assert.equal((await s.publicCall(checkout + '/select', 'POST', {asset_id:quote.id, price_units:quote.price_units})).status, 410);
        assert.equal((await account(endpoint, 'POST', input)).status, 409);
        assert.equal((await account(endpoint, 'POST', {...input,client_id:randomUUID()})).body.number, 'INV-000002');
    } finally { await s.db.close(); }
});


test('unpaid invoice deletion checks an issued address and retains the payment record for late funds', async () => {
    const s = await setup();
    try {
        const account = await s.register('invoice-deposit@example.test');
        const invoice = (await account('/api/v1/invoices', 'POST', {...fixed,client_id:randomUUID()})).body;
        const invoiceToken = invoice.invoice_url.split('/').at(-1);
        const started = (await s.publicCall('/api' + invoice.invoice_url + '/checkout','POST',{})).body.checkout_url;
        const checkout = '/api/usd-checkout/' + started.split('/').at(-1);
        const quote = (await s.publicCall(checkout)).body.assets[0];
        const selected = await s.publicCall(checkout+'/select','POST',{asset_id:quote.id,price_units:quote.price_units});
        assert.equal(selected.status,200);
        const deletePath = '/api/v1/invoices/' + invoiceToken;
        s.fund(1n);
        assert.equal((await account(deletePath,'DELETE')).status,409);
        assert.equal((await s.publicCall(invoice.invoice_url)).status,200);
        s.fund(0n);
        assert.deepEqual((await account(deletePath,'DELETE')).body,{deleted:true});
        assert.equal((await s.publicCall(invoice.invoice_url)).status,404);
        assert.equal((await s.db.prepare('SELECT COUNT(*) n FROM payments').get()).n,1);
        const payment = await s.publicCall(selected.body.checkout_api.status_url);
        assert.equal(payment.body.status,'expired');
        assert.equal(payment.body.can_pay,false);
    } finally { await s.db.close(); }
});
