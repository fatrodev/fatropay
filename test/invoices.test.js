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
    let time = Date.now();
    const runtime = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:'invoice-admin-test'.repeat(3),
        provider:{ getNetwork:async () => ({ chainId:1n }) }, draftCheckout, tokens:[], now:() => time,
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
    return { ...runtime, publicCall, register, advance:ms => { time += ms; } };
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
        s.advance(31 * 60000);
        assert.equal((await start()).body.checkout_url, selected.body.checkout_url);
        assert.equal((await s.db.prepare('SELECT count(*) AS n FROM payments').get()).n, 1);
        await s.db.prepare("UPDATE payments SET status='paid'").run();
        assert.equal((await s.publicCall(invoiceApi)).body.status, 'paid');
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
