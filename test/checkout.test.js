import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther } from 'ethers';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), tokens: [], confirmations: 3 };
async function setup({ online = true } = {}) {
    let time = Date.now(), latest = 0n, confirmed = 0n;
    const provider = { getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 100,
        getBalance: async (address, tag) => typeof tag === 'number' ? confirmed : latest };
    const service = await createApp({ ...config, provider: online ? provider : null, now: () => time });
    return { ...service, request: client(service.app), advance: ms => { time += ms; }, fund: (a, b = a) => { latest = parseEther(a); confirmed = parseEther(b); }, now: () => time };
}
async function invoice(service) {
    const m = (await service.request('/api/admin/merchants', config.adminToken, 'POST', { name: 'Test merchant' })).body;
    const create = () => service.request('/api/v1/payments', m.api_key, 'POST', { amount: '1', reference: 'Order #100' }, { 'idempotency-key': 'order' });
    const response = await create();
    assert.equal(response.status, 201);
    const payment = response.body, token = payment.checkout_url.split('/').pop();
    return { m, payment, create, publicPath: '/api/checkout/' + token };
}
test('dashboard-created payments have a private shareable checkout and an immutable 30-minute deadline', async () => {
    const s = await setup();
    try {
        const { m, payment, create, publicPath } = await invoice(s);
        assert.match(payment.checkout_url, /^\/pay\/[a-f0-9]{48}$/);
        assert.equal(Date.parse(payment.expires_at) - s.now(), 30 * 60000);
        const page = await s.request(payment.checkout_url, '');
        assert.equal(page.status, 200);
        assert.match(page.body, /id="timer"/);
        assert.match(page.body, /id="amount"/);
        assert.equal(page.headers['cache-control'], 'no-store');
        const response = await s.request(publicPath, '');
        assert.equal(response.status, 200);
        assert.equal(response.body.amount, '1.0');
        assert.equal(response.body.currency, 'ETH');
        assert.equal(response.body.merchant, 'Test merchant');
        assert.equal(response.body.status, 'pending');
        assert.equal(response.body.can_pay, true);
        for (const field of ['key_cipher', 'merchant_id', 'settlement_wallet', 'api_key', 'settlement_error', 'idempotency', 'checkout_token'])
            assert.equal(Object.hasOwn(response.body, field), false);
        assert.equal(response.body.payment_uri, 'ethereum:' + payment.address + '@1?value=1000000000000000000');
        s.advance(10 * 60000);
        const repeat = await create();
        assert.equal(repeat.body.checkout_url, payment.checkout_url);
        assert.equal(repeat.body.expires_at, payment.expires_at);
        assert.equal((await s.request('/api/v1/payments/' + payment.id, '')).status, 401);
        assert.equal((await s.request('/api/v1/payments', m.api_key)).body.data[0].checkout_url, payment.checkout_url);
    }
    finally {
        await s.db.close();
    }
});
test('a payment mined after expiry is recorded as late without redirecting', async () => {
    const s = await setup();
    try {
        const { m, payment, publicPath } = await invoice(s);
        const success_url = 'https://store.example/payment-confirmed';
        await s.request('/api/v1/checkout-settings', m.api_key, 'PUT', { success_url });
        s.advance(30 * 60000);
        let response = (await s.request(publicPath, '')).body;
        assert.equal(response.status, 'expired');
        assert.equal(response.can_pay, false);
        assert.equal((await s.db.prepare('SELECT status FROM payments').get()).status, 'pending');
        s.fund('1', '0');
        s.advance(6000);
        response = (await s.request(publicPath, '')).body;
        assert.equal(response.status, 'expired');
        assert.equal(response.monitoring_active, false);
        const manual = await s.request('/api/v1/payments/' + payment.id, m.api_key);
        assert.equal(manual.status, 200);
        response = (await s.request(publicPath, '')).body;
        assert.equal(response.status, 'late_payment');
        assert.equal(response.success_url, null);
        assert.equal((await s.request(payment.checkout_url + '/confirmed', '')).status, 404);
        assert.equal(response.can_pay, false);
        assert.equal((await s.db.prepare('SELECT status FROM payments WHERE id=?').get(payment.id)).status, 'paid');
    }
    finally {
        await s.db.close();
    }
});
test('first-block payments confirm before settlement depth and expose the configured success URL', async () => {
    const s = await setup();
    try {
        const { m, payment, publicPath } = await invoice(s);
        const success_url = 'https://store.example/payment-confirmed';
        assert.equal((await s.request('/api/v1/checkout-settings', '', 'PUT', { success_url })).status, 401);
        assert.equal((await s.request('/api/v1/checkout-settings', m.api_key, 'PUT', { success_url: 'javascript:alert(1)' })).status, 400);
        assert.equal((await s.request('/api/v1/checkout-settings', m.api_key, 'PUT', { success_url })).body.success_url, success_url);
        assert.equal((await s.request(publicPath, '')).body.success_url, null);
        s.advance(29 * 60000);
        s.fund('1', '0');
        let result = (await s.request(publicPath, '')).body;
        assert.equal(result.status, 'paid');
        assert.equal(result.confirmations_required, 1);
        assert.equal(result.confirmed_received_amount, '1.0');
        assert.equal(result.success_url, success_url);
        assert.equal(result.can_pay, false);
        assert.equal((await s.request('/api/v1/payments/' + payment.id + '/fees', m.api_key)).status, 409);
        s.advance(2 * 60000);
        s.fund('1');
        result = (await s.request(publicPath, '')).body;
        assert.equal(result.status, 'paid');
        assert.equal(result.can_pay, false);
        await s.db.prepare("UPDATE payments SET status='swept'").run();
        s.fund('0.005');
        s.advance(6000);
        result = (await s.request(publicPath, '')).body;
        assert.equal(result.status, 'paid');
        assert.equal(result.received_amount, '1.0');
        assert.equal(result.confirmed_received_amount, '1.0');
    }
    finally {
        await s.db.close();
    }
});
test('paid checkouts with no custom success URL redirect to a dedicated Fatropay receipt', async () => {
    const s = await setup();
    try {
        const { payment, publicPath } = await invoice(s);
        const receiptPath = payment.checkout_url + '/confirmed';
        assert.equal((await s.request(receiptPath, '')).status, 404);
        await s.db.prepare('UPDATE payments SET reference=? WHERE id=?').run('<order> & co', payment.id);
        s.fund('1', '0');
        const result = (await s.request(publicPath, '')).body;
        assert.equal(result.success_url, receiptPath);
        const receipt = await s.request(result.success_url, '');
        assert.equal(receipt.status, 200);
        assert.equal(receipt.headers['cache-control'], 'no-store');
        assert.match(receipt.body, /<h1>Payment confirmed<\/h1>/);
        assert.match(receipt.body, /Test merchant/);
        assert.match(receipt.body, /1\.0 ETH/);
        assert.match(receipt.body, /&lt;order&gt; &amp; co/);
        assert.doesNotMatch(receipt.body, /id="instructions"/);
    } finally {
        await s.db.close();
    }
});
test('partial payments expose the remaining amount and never mark a short payment paid', async () => {
    const s = await setup();
    try {
        const { publicPath } = await invoice(s);
        s.fund('0.4');
        let result = (await s.request(publicPath, '')).body;
        assert.equal(result.status, 'partial');
        assert.equal(result.amount_due, '0.6');
        assert.equal(result.can_pay, true);
        assert.match(result.payment_uri, /value=600000000000000000$/);
        s.advance(31 * 60000);
        result = (await s.request(publicPath, '')).body;
        assert.equal(result.status, 'expired');
        assert.equal(result.can_pay, false);
    }
    finally {
        await s.db.close();
    }
});
test('unavailable RPC leaves a usable invoice but never claims a verified payment', async () => {
    const s = await setup({ online: false });
    try {
        const { publicPath } = await invoice(s);
        const result = (await s.request(publicPath, '')).body;
        assert.equal(result.amount, '1.0');
        assert.equal(result.status, 'pending');
        assert.equal(result.verification_available, false);
        assert.equal(result.balance, null);
        assert.equal(result.confirmed_balance, null);
        assert.equal(JSON.stringify(result).includes('RPC_URL'), false);
    }
    finally {
        await s.db.close();
    }
});
test('invalid checkout links do not reveal payments or permit settlement', async () => {
    const s = await setup();
    try {
        const { payment, publicPath } = await invoice(s);
        assert.equal((await s.request('/api/checkout/' + payment.id, '')).status, 404);
        assert.equal((await s.request('/api/checkout/' + 'a'.repeat(48), '')).status, 404);
        assert.equal((await s.request('/pay/' + payment.id, '')).status, 404);
        const denied = await s.request(publicPath + '/sweep', '', 'POST', {});
        assert.notEqual(denied.status, 200);
        assert.notEqual(denied.status, 202);
        assert.equal((await s.db.prepare('SELECT count(*) n FROM sweeps').get()).n, 0);
    }
    finally {
        await s.db.close();
    }
});
test('payment QR uses the wallet URI, updates the remaining amount and expires with the invoice', async () => {
    const { paymentQrSvg } = await import('../src/qr.js');
    const s = await setup();
    try {
        const { payment, publicPath } = await invoice(s);
        const initial = await s.request(publicPath + '/qr.svg', '');
        assert.equal(initial.status, 200);
        assert.match(initial.headers['content-type'], /image\/svg\+xml/);
        assert.equal(initial.headers['cache-control'], 'no-store');
        assert.equal(initial.body, paymentQrSvg('ethereum:' + payment.address + '@1?value=1000000000000000000'));
        const page = await s.request(payment.checkout_url, '');
        assert.match(page.body, /id="payment-qr"/);
        assert.match(page.body, /id="qr-dialog"/);
        s.fund('0.4');
        s.advance(6000);
        const partial = await s.request(publicPath + '/qr.svg', '');
        assert.equal(partial.status, 200);
        assert.equal(partial.body, paymentQrSvg('ethereum:' + payment.address + '@1?value=600000000000000000'));
        assert.notEqual(partial.body, initial.body);
        s.advance(30 * 60000);
        assert.equal((await s.request(publicPath + '/qr.svg', '')).status, 410);
        assert.equal((await s.request('/api/checkout/' + '0'.repeat(48) + '/qr.svg', '')).status, 404);
    }
    finally {
        await s.db.close();
    }
});
