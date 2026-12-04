import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, parseEther, Transaction } from 'ethers';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';
test('USD checkout keeps merchant credentials private, quotes tokens and creates one immutable payment', async () => {
    let at = Date.now(), price = 600;
    const admin = 'usd-checkout-admin-'.repeat(3), service = await createApp({ dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: admin, tokens: [], providers: { bsc: { getNetwork: async () => ({ chainId: 56n }) } }, now: () => at, priceFeed: async () => ({ 'bsc:BNB': { usd: price, updated_at: new Date(at).toISOString() } }) }), request = client(service.app);
    try {
        const merchant = (await request('/api/admin/merchants', admin, 'POST', { name: 'Bank checkout' })).body, other = (await request('/api/admin/merchants', admin, 'POST', { name: 'Other merchant' })).body;
        const body = { usd_cents: 6000, reference: 'bank:owner-fees', allowed_asset_ids: ['bsc:BNB'] }, headers = { 'idempotency-key': 'usd-order-one' };
        assert.equal((await request('/api/v1/checkout-sessions', 'invalid', 'POST', body, headers)).status, 401);
        const result = await request('/api/v1/checkout-sessions', merchant.api_key, 'POST', body, headers);
        assert.equal(result.status, 201);
        const session = result.body;
        assert.match(session.checkout_url, /^\/checkout\/[a-f0-9]{48}$/);
        assert.equal(session.checkout_origin, null);
        assert.equal(session.payment, null);
        assert.equal((await request('/api/v1/checkout-sessions', merchant.api_key, 'POST', body, headers)).body.id, session.id);
        assert.equal((await request('/api/v1/checkout-sessions', merchant.api_key, 'POST', { ...body, usd_cents: 7000 }, headers)).status, 409);
        assert.equal((await request('/api/v1/checkout-sessions/' + session.id, other.api_key)).status, 404);
        const publicPath = '/api/usd-checkout/' + session.checkout_url.split('/').pop(), preview = (await request(publicPath, '')).body;
        assert.deepEqual(session.checkout_api, { session_url: publicPath, select_url: publicPath + '/select' });
        assert.equal(preview.usd_cents, 6000);
        assert.equal(preview.reference,body.reference);
        assert.equal(Object.hasOwn(preview,'fee_bps'),false);
        const page=await request(session.checkout_url,'');
        assert.equal(page.status,200);assert.equal(page.body.includes('fee-note'),false);
        assert.equal(Date.parse(preview.server_time),at);
        assert.equal(preview.assets[0].amount, '0.1', 'Customer pays the requested USD value without a platform-fee surcharge');
        assert(!JSON.stringify(preview).includes(merchant.api_key));
        assert(!JSON.stringify(preview).includes('merchant_id'));
        const quote = preview.assets[0];
        price = 500;
        assert.equal((await request(publicPath + '/select', '', 'POST', { asset_id: quote.id, price_units: quote.price_units })).status, 409);
        const updated = (await request(publicPath, '')).body.assets[0];
        assert.equal(updated.amount, '0.12');
        assert.equal((await request(publicPath + '/select', '', 'POST', { asset_id: 'ethereum:ETH', price_units: updated.price_units })).status, 400);
        at+=5*60000; // Choosing a token must not restart the session deadline.
        const select = () => request(publicPath + '/select', '', 'POST', { asset_id: updated.id, price_units: updated.price_units });
        const [first, second] = await Promise.all([select(), select()]);
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.equal(first.body.checkout_url, second.body.checkout_url);
        assert.deepEqual(first.body.checkout_api, second.body.checkout_api);
        assert.equal((await service.db.prepare('SELECT count(*) n FROM payments').get()).n, 1);
        const selected = (await request('/api/v1/checkout-sessions/' + session.id, merchant.api_key)).body;
        assert.equal(selected.payment.reference, body.reference);
        assert.equal(selected.payment.expires_at,session.expires_at);
        assert.equal(Date.parse(selected.payment.expires_at)-at,25*60000);
        assert.equal(selected.quote.amount, '0.12');
        assert.equal(selected.payment.network, 'bsc');
        assert.equal(selected.quote.price_units, updated.price_units);
        await service.db.prepare('UPDATE usd_checkout_sessions SET payment_id=NULL WHERE id=?').run(session.id);
        assert.equal((await request('/api/v1/checkout-sessions/' + session.id, merchant.api_key)).body.payment.id, selected.payment.id, 'Recover a crash after payment creation without creating a second payment');
        assert.equal((await request(publicPath, '')).body.checkout_url, first.body.checkout_url);
        assert.equal((await request(publicPath + '/select', '', 'POST', { asset_id: 'ethereum:ETH' })).status, 409);
        const next = (await request('/api/v1/checkout-sessions', merchant.api_key, 'POST', body, { 'idempotency-key': 'usd-order-two' })).body, path = '/api/usd-checkout/' + next.checkout_url.split('/').pop();
        at += 31 * 60000;
        assert.equal((await request(path, '')).body.expired, true);
        assert.equal((await request(path + '/select', '', 'POST', { asset_id: updated.id, price_units: updated.price_units })).status, 410);
        assert.equal((await service.db.prepare('SELECT count(*) n FROM payments').get()).n, 1);
    }
    finally {
        await service.db.close();
    }
});

test('merchant-designed USD checkout grants browser access only to its configured origin', async () => {
    const admin = 'custom-checkout-admin-'.repeat(3);
    const service = await createApp({
        dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: admin, tokens: [],
        providers: { bsc: { getNetwork: async () => ({ chainId: 56n }) } },
        priceFeed: async () => ({ 'bsc:BNB': { usd: 600, updated_at: new Date().toISOString() } })
    });
    const request = client(service.app);
    try {
        const merchant = (await request('/api/admin/merchants', admin, 'POST', { name: 'Custom store' })).body;
        const origin = 'https://shop.example';
        const order = { usd_cents: 6000, reference: 'custom:101', allowed_asset_ids: ['bsc:BNB'] };
        const headers = { 'idempotency-key': 'custom:101' };
        const create = body => request('/api/v1/checkout-sessions', merchant.api_key, 'POST', body, headers);
        assert.equal((await create({ ...order, checkout_origin: 'https://shop.example/checkout' })).status, 400);
        const created = await create({ ...order, checkout_origin: origin });
        assert.equal(created.status, 201);
        assert.equal(created.body.checkout_origin, origin);
        assert.equal((await create({ ...order, checkout_origin: 'https://other.example' })).status, 409);
        const { session_url: url, select_url: select } = created.body.checkout_api;
        const allowed = { origin, 'content-type': 'application/json' };
        const blocked = { ...allowed, origin: 'https://other.example' };
        const preflight = await request(select, '', 'OPTIONS', undefined, { origin, 'access-control-request-method': 'POST' });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers['access-control-allow-origin'], origin);
        assert.equal((await request(select, '', 'OPTIONS', undefined, { origin: blocked.origin, 'access-control-request-method': 'POST' })).status, 403);
        const preview = await request(url, '', 'GET', undefined, { origin });
        assert.equal(preview.headers['access-control-allow-origin'], origin);
        assert.equal((await request(url, '', 'GET', undefined, blocked)).status, 403);
        const quote = preview.body.assets[0], selection = { asset_id: quote.id, price_units: quote.price_units };
        assert.equal((await request(select, '', 'POST', selection, blocked)).status, 403);
        assert.equal((await request(select, '', 'POST', selection, { origin })).status, 415);
        const selected = await request(select, '', 'POST', selection, allowed);
        assert.equal(selected.status, 200);
        assert.equal(selected.headers['access-control-allow-origin'], origin);
        const status = await request(selected.body.checkout_api.status_url, '', 'GET', undefined, { origin });
        assert.equal(status.status, 200);
        assert.equal(status.headers['access-control-allow-origin'], '*');
        assert.equal(status.body.reference, order.reference);
        assert.equal((await request(url, '', 'GET', undefined, { origin })).body.checkout_api.qr_url, selected.body.checkout_api.qr_url);
    } finally {
        await service.db.close();
    }
});

test('new USD orders round stablecoins to cents and BNB by its price while old sessions retain precision', async () => {
    const admin = 'usd-precision-admin-'.repeat(3);
    const service = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:admin,
        provider:{getNetwork:async () => ({chainId:1n})}, providers:{bsc:{getNetwork:async () => ({chainId:56n})}},
        priceFeed:async () => ({
            'ethereum:USDC':{usd:1,updated_at:new Date().toISOString()},
            'bsc:BNB':{usd:600,updated_at:new Date().toISOString()}
        })
    });
    const request = client(service.app);
    try {
        const merchant = (await request('/api/admin/merchants', admin, 'POST', {name:'Quote Shop'})).body;
        const order = {usd_cents:1234,allowed_asset_ids:['ethereum:USDC','bsc:BNB']};
        const created = await request('/api/v1/checkout-sessions', merchant.api_key,'POST',order,{'idempotency-key':'rounded-quote'});
        assert.equal(created.status,201);
        const { session_url, select_url } = created.body.checkout_api;
        const { assets } = (await request(session_url,'')).body;
        assert.equal(assets.find(asset=>asset.symbol==='USDC').amount,'12.34');
        const quote = assets.find(asset=>asset.symbol==='BNB');
        assert.equal(quote.amount,'0.02057');
        assert.equal((await request(select_url,'','POST',{asset_id:quote.id,price_units:quote.price_units,expected_amount:'0.02056'})).status,409);
        await service.db.prepare('DELETE FROM app_meta WHERE key=?').run('usd_checkout_precision:'+created.body.id);
        const oldQuote = (await request(session_url,'')).body.assets.find(asset=>asset.symbol==='BNB');
        assert.equal(oldQuote.amount,'0.020566666666666667');
    } finally { await service.db.close(); }
});

test('small checkout fees are quoted, locked, and used for settlement', async () => {
    const admin = 'small-payment-admin-'.repeat(3), at = Date.now();
    const broadcasts = [];
    const service = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:admin,
        tokens:[], minimumFeeCents:2, now:()=>at,
        priceFeed:async()=>({'ethereum:ETH':{usd:2000,updated_at:new Date(at).toISOString()}}),
        provider:{getNetwork:async()=>({chainId:1n}),getBlockNumber:async()=>100,
            getBalance:async()=>parseEther('0.0005'),getFeeData:async()=>({gasPrice:1000000000n}),
            getTransactionCount:async()=>0,
            broadcastTransaction:async raw=>{broadcasts.push(raw);return {hash:keccak256(raw)};}},
    });
    const request = client(service.app);
    try {
        const {body:merchant} = await request('/api/admin/merchants',admin,'POST',{name:'Pricing test'});
        const create = (cents, key = 'tier-' + cents) => request('/api/v1/checkout-sessions',merchant.api_key,'POST',
            {usd_cents:cents,reference:'Pricing',allowed_asset_ids:['ethereum:ETH']},{'idempotency-key':key});
        const small = (await create(100)).body;
        assert.equal(small.fee_bps,200);
        assert.equal((await create(200)).body.fee_bps,100);
        assert.equal((await create(400)).body.fee_bps,50);
        assert.equal((await create(1000)).body.fee_bps,50);
        assert.equal((await create(2000)).body.fee_bps,50);
        assert.equal((await create(100)).body.id,small.id);
        const publicPath = small.checkout_api.session_url;
        const option = (await request(publicPath,'')).body.assets[0];
        assert.equal(option.amount,'0.0005');
        const selected = await request(publicPath + '/select','','POST',{asset_id:option.id,price_units:option.price_units});
        assert.equal(selected.status,200);
        const { payment } = (await request('/api/v1/checkout-sessions/' + small.id,merchant.api_key)).body;
        assert.equal(payment.fee_bps,200);
        assert.equal(payment.platform_fee,'0.00001');
        const fees = await request('/api/v1/payments/' + payment.id + '/fees',merchant.api_key);
        assert.equal(fees.status,200);
        assert.equal(fees.body.platform_fee,'0.00001');
        const sweep = await request('/api/v1/payments/' + payment.id + '/sweep',merchant.api_key,'POST',{});
        assert.equal(sweep.status,202);
        assert.equal(Transaction.from(broadcasts[0]).value,parseEther('0.000469'));
        const reserved = await service.db.prepare('SELECT value FROM app_meta WHERE key=?').get('sweep-platform-fee:' + payment.id);
        assert.equal(reserved.value,parseEther('0.00001').toString());
        const direct = await request('/api/v1/payments',merchant.api_key,'POST',{amount:'0.0005'},{'idempotency-key':'direct-small'});
        assert.equal(direct.body.fee_bps,200);
        assert.equal(direct.body.platform_fee,'0.00001');
    } finally { await service.db.close(); }
});
