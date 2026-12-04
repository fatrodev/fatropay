import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEther } from 'ethers';
import { createApp } from '../src/app.js';
import { signWebhook, verifyWebhook } from '../src/webhook-signatures.js';
import { webhookUrl, publicWebhookAddress, resolveWebhookTarget, webhookSender } from '../src/webhook-transport.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), tokens: [], confirmations: 3 };
const publicTarget = async (input) => ({ url: webhookUrl(input), hostname: 'hooks.example.com', address: '8.8.8.8', family: 4 });
async function setup(options = {}, { firstBlockOnly = false } = {}) {
    let at = Date.now(), status = 204;
    const sent = [], balances = new Map(), receipts = new Map();
    const provider = { getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 100, getBalance: async (address, tag) => firstBlockOnly && typeof tag === 'number' ? 0n : balances.get(address) || 0n, getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0, broadcastTransaction: async () => ({}), getTransactionReceipt: async (hash) => receipts.get(hash) || null };
    const service = await createApp({ ...config, provider, now: () => at, webhookOptions: { validateTarget: publicTarget, sender: async (message) => { sent.push(message); return { status }; } }, ...options });
    return { ...service, request: client(service.app), sent, balances, receipts, now: () => at, advance: ms => { at += ms; }, setStatus: value => { status = value; } };
}
async function merchant(s, name = 'Webhook store') { const result = await s.request('/api/admin/merchants', config.adminToken, 'POST', { name }); assert.equal(result.status, 201); return result.body; }
async function configure(s, m) { const result = await s.request('/api/v1/webhooks', m.api_key, 'PUT', { url: 'https://hooks.example.com/fatropay', enabled: true }); assert.equal(result.status, 200); return result.body; }
async function payment(s, m) { const result = await s.request('/api/v1/payments', m.api_key, 'POST', { amount: '1', reference: 'order-1001' }, { 'idempotency-key': 'order' }); assert.equal(result.status, 201); return result.body; }
test('endpoint secrets are encrypted, shown once, scoped to the merchant and never included in public checkout', async () => {
    const s = await setup();
    try {
        assert.equal((await s.request('/api/v1/webhooks', 'bad')).status, 401);
        const m = await merchant(s), other = await merchant(s, 'Other');
        const settings = await configure(s, m);
        assert.match(settings.signing_secret, /^whsec_[a-f0-9]{64}$/);
        assert.equal((await s.request('/api/v1/webhooks', m.api_key)).body.signing_secret, undefined);
        assert.equal((await s.request('/api/v1/webhooks', other.api_key)).body.url, null);
        const stored = await s.db.prepare('SELECT secret_cipher FROM webhook_endpoints').get();
        assert.equal(stored.secret_cipher.includes(settings.signing_secret), false);
        const p = await payment(s, m);
        const invoice = (await s.request('/api/checkout/' + p.checkout_url.split('/').pop(), '')).body;
        assert.equal(JSON.stringify(invoice).includes('whsec_'), false);
        await s.webhooks.tick();
        const event = s.sent[0];
        assert.equal(JSON.stringify(event.headers).includes(settings.signing_secret), false);
        assert.equal(event.body.includes('key_cipher'), false);
    }
    finally {
        await s.db.close();
    }
});
test('checkout sends the signed payment confirmation once at first inclusion and retries failures through the worker', async () => {
    const s = await setup({}, { firstBlockOnly: true });
    try {
        const m = await merchant(s), settings = await configure(s, m), p = await payment(s, m);
        s.balances.set(p.address, parseEther('1'));
        s.setStatus(503);
        const response = await s.request(p.checkout_api.status_url, '');
        assert.equal(response.body.status, 'paid');
        const delivery = s.db.prepare("SELECT d.status FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE e.type='payment.confirmed'");
        for (let attempt = 0; attempt < 100 && (await delivery.get())?.status !== 'retrying'; attempt++)
            await delay(10);
        assert.equal((await delivery.get())?.status, 'retrying');
        assert.equal(s.sent.length, 1);
        const message = s.sent[0], event = JSON.parse(message.body);
        assert.equal(event.type, 'payment.confirmed');
        assert.equal(event.data.payment.confirmed_received_amount, '1.0');
        assert.ok(verifyWebhook(message.body, message.headers['X-Fatropay-Signature'], settings.signing_secret, { now: s.now() }));
        await s.request(p.checkout_api.status_url, '');
        assert.equal(s.sent.length, 1);
        s.setStatus(204);
        s.advance(60001);
        await s.webhooks.tick();
        const attempts = s.sent.filter(entry => JSON.parse(entry.body).id === event.id);
        assert.equal(attempts.length, 2);
        assert.equal(attempts[1].headers['X-Fatropay-Attempt'], '2');
    } finally {
        await s.db.close();
    }
});
test('payment and settlement events are atomically captured with immutable transition snapshots and valid HMACs', async () => {
    const s = await setup();
    try {
        const m = await merchant(s), settings = await configure(s, m), p = await payment(s, m), path = '/api/v1/payments/' + p.id;
        s.balances.set(p.address, parseEther('1'));
        assert.equal((await s.request(path, m.api_key)).body.status, 'paid');
        assert.equal((await s.request(path + '/sweep', m.api_key, 'POST')).status, 202);
        const sweep = await s.db.prepare('SELECT * FROM sweeps').get();
        s.receipts.set(sweep.tx_hash, { status: 1, blockNumber: 98 });
        assert.equal((await s.request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
        const signals = (await s.db.prepare('SELECT type FROM webhook_signals ORDER BY id').all()).map(e => e.type);
        assert.deepEqual(signals, ['payment.created', 'payment.confirmed', 'settlement.submitted', 'settlement.confirmed']);
        await s.webhooks.tick();
        assert.equal(s.sent.length, 4);
        const bodies = s.sent.map(v => JSON.parse(v.body));
        assert.equal(bodies[0].data.payment.status, 'pending');
        assert.equal(bodies[1].data.payment.status, 'paid');
        assert.equal(bodies[2].data.payment.settlement.status, 'broadcast');
        assert.equal(bodies[3].data.payment.status, 'swept');
        for (const message of s.sent) {
            const signature = message.headers['X-Fatropay-Signature'], timestamp = signature.split(',')[0].slice(2);
            const expected = createHmac('sha256', settings.signing_secret).update(timestamp + '.' + message.body).digest('hex');
            assert.equal(signature, 't=' + timestamp + ',v1=' + expected);
            assert.ok(verifyWebhook(message.body, signature, settings.signing_secret, { now: s.now() }));
            assert.equal(JSON.parse(message.body).id, message.headers['X-Fatropay-Event-Id']);
        }
        await s.request(path, m.api_key);
        await s.request(path + '/sweep', m.api_key, 'POST');
        await s.webhooks.tick();
        assert.equal(s.sent.length, 4);
        const eventId = bodies[1].id;
        assert.equal((await s.request('/api/v1/webhooks/events/' + eventId, m.api_key)).body.attempts.length, 1);
    }
    finally {
        await s.db.close();
    }
});
test('a rolled-back payment transaction cannot leave a webhook outbox entry', async () => {
    const s = await setup();
    try {
        const m = await merchant(s);
        await configure(s, m);
        const p = await payment(s, m);
        const before = (await s.db.prepare('SELECT count(*) n FROM webhook_signals').get()).n;
        await assert.rejects(async () => await s.db.transaction(async () => { await s.db.prepare("UPDATE payments SET status='paid' WHERE id=?").run(p.id); throw Error('rollback'); })());
        assert.equal((await s.db.prepare('SELECT count(*) n FROM webhook_signals').get()).n, before);
        assert.equal((await s.db.prepare('SELECT status FROM payments').get()).status, 'pending');
    }
    finally {
        await s.db.close();
    }
});
test('expiry is emitted without RPC access and late confirmation cannot trigger normal fulfillment', async () => {
    const s = await setup({ provider: null });
    try {
        const m = await merchant(s);
        await configure(s, m);
        const p = await payment(s, m);
        await s.webhooks.tick();
        s.advance(30 * 60000);
        await s.webhooks.tick();
        assert.equal(JSON.parse(s.sent[1].body).type, 'payment.expired');
        await s.db.prepare("UPDATE payments SET received_at=?,confirmed_received_amount=amount,status='paid' WHERE id=?").run(new Date(s.now() + 1000).toISOString(), p.id);
        await s.webhooks.tick();
        assert.equal(JSON.parse(s.sent[2].body).type, 'payment.late_confirmed');
        assert.equal(JSON.parse(s.sent[2].body).data.payment.late, true);
        s.advance(60000);
        await s.webhooks.tick();
        assert.equal(s.sent.length, 3);
    }
    finally {
        await s.db.close();
    }
});
test('full funding observed before expiry is not expired while confirmations are pending', async () => {
    const s = await setup();
    try {
        const m = await merchant(s);
        await configure(s, m);
        const p = await payment(s, m);
        await s.db.prepare("UPDATE payments SET received_at=?,status='confirming' WHERE id=?").run(new Date(s.now()).toISOString(), p.id);
        s.advance(31 * 60000);
        await s.webhooks.tick();
        assert.deepEqual(s.sent.map(v => JSON.parse(v.body).type), ['payment.created']);
    }
    finally {
        await s.db.close();
    }
});
test('failed delivery retries preserve event/body, use fresh signatures, log attempts and stop after eight tries', async () => {
    const s = await setup();
    try {
        const m = await merchant(s), settings = await configure(s, m);
        s.setStatus(503);
        const test = (await s.request('/api/v1/webhooks/test', m.api_key, 'POST', {})).body;
        for (let attempt = 1; attempt <= 8; attempt++) {
            await s.webhooks.tick();
            const d = await s.db.prepare('SELECT * FROM webhook_deliveries WHERE id=?').get(test.delivery_id);
            assert.equal(d.attempts, attempt);
            if (attempt < 8) {
                assert.equal(d.status, 'retrying');
                s.advance(d.next_attempt_at - s.now());
            }
            else
                assert.equal(d.status, 'failed');
        }
        assert.equal(new Set(s.sent.map(m => m.body)).size, 1);
        assert.notEqual(s.sent[0].headers['X-Fatropay-Signature'], s.sent[1].headers['X-Fatropay-Signature']);
        s.advance(7 * 24 * 60 * 60000);
        await s.webhooks.tick();
        assert.equal(s.sent.length, 8);
        const detail = (await s.request('/api/v1/webhooks/events/' + test.event_id, m.api_key)).body;
        assert.equal(detail.attempts.length, 8);
        assert.ok(detail.attempts.every(a => a.http_status === 503));
        s.setStatus(200);
        const replay = await s.request('/api/v1/webhooks/events/' + test.event_id + '/replay', m.api_key, 'POST', {});
        assert.equal(replay.status, 202);
        assert.equal((await s.request('/api/v1/webhooks/events/' + test.event_id + '/replay', m.api_key, 'POST', {})).status, 409);
        await s.webhooks.tick();
        assert.equal(s.sent[8].body, s.sent[0].body);
        assert.ok(verifyWebhook(s.sent[8].body, s.sent[8].headers['X-Fatropay-Signature'], settings.signing_secret, { now: s.now() }));
    }
    finally {
        await s.db.close();
    }
});
test('endpoint changes cancel stale jobs; secret rotation and disabling do not require a working DNS response', async () => {
    let dnsUp = true;
    const s = await setup({ webhookOptions: { validateTarget: async (url) => {
                if (!dnsUp)
                    throw Error('DNS offline');
                return publicTarget(url);
            }, sender: async () => ({ status: 204 }) } });
    try {
        const m = await merchant(s), first = await configure(s, m);
        const event = await s.webhooks.testEvent(m.id);
        dnsUp = false;
        const rotated = await s.request('/api/v1/webhooks/rotate-secret', m.api_key, 'POST', {});
        assert.equal(rotated.status, 200);
        assert.notEqual(rotated.body.signing_secret, first.signing_secret);
        assert.equal((await s.db.prepare('SELECT status FROM webhook_deliveries WHERE id=?').get(event.delivery_id)).status, 'cancelled');
        const disable = await s.request('/api/v1/webhooks', m.api_key, 'PUT', { url: first.url, enabled: false });
        assert.equal(disable.status, 200);
        assert.equal((await s.request('/api/v1/webhooks/test', m.api_key, 'POST', {})).status, 409);
    }
    finally {
        await s.db.close();
    }
});
test('events and delivery details remain isolated between merchants', async () => {
    const s = await setup();
    try {
        const one = await merchant(s), two = await merchant(s, 'Two');
        await configure(s, one);
        const event = await s.webhooks.testEvent(one.id);
        assert.equal((await s.request('/api/v1/webhooks/events/' + event.event_id, two.api_key)).status, 404);
        assert.equal((await s.request('/api/v1/webhooks/events/' + event.event_id + '/replay', two.api_key, 'POST', {})).status, 404);
        assert.deepEqual((await s.request('/api/v1/webhooks/deliveries', two.api_key)).body.data, []);
    }
    finally {
        await s.db.close();
    }
});
test('unconfigured historical events are not automatically delivered after enabling an endpoint', async () => {
    const s = await setup();
    try {
        const m = await merchant(s);
        await payment(s, m);
        s.advance(60000);
        await configure(s, m);
        await s.webhooks.tick();
        assert.equal(s.sent.length, 0);
        const events = await s.webhooks.events(m.id);
        assert.equal(events.length, 1);
        await s.webhooks.replay(m.id, events[0].id);
        await s.webhooks.tick();
        assert.equal(s.sent.length, 1);
    }
    finally {
        await s.db.close();
    }
});
test('restart recovers an interrupted attempt without losing or changing the event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fatropay-webhooks-')), dbPath = join(dir, 'mainnet.sqlite');
    let db;
    let at = Date.now();
    const sent = [];
    const options = { ...config, dbPath, now: () => at, webhookOptions: { validateTarget: publicTarget, sender: async (message) => { sent.push(message); return { status: 204 }; } } };
    try {
        let s = await createApp(options);
        db = s.db;
        let request = client(s.app);
        const m = (await request('/api/admin/merchants', config.adminToken, 'POST', { name: 'Restart store' })).body;
        await request('/api/v1/webhooks', m.api_key, 'PUT', { url: 'https://hooks.example.com/path' });
        const event = await s.webhooks.testEvent(m.id);
        await db.prepare("UPDATE webhook_deliveries SET status='sending',attempts=1,lease_until=? WHERE id=?").run(at + 60000, event.delivery_id);
        await db.prepare("INSERT INTO webhook_attempts(delivery_id,attempt,started_at,outcome) VALUES(?,1,?,'sending')").run(event.delivery_id, at);
        const original = (await db.prepare('SELECT payload FROM webhook_events').get()).payload;
        await db.close();
        at += 61000;
        s = await createApp(options);
        db = s.db;
        await s.webhooks.tick();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].body, original);
        assert.equal(sent[0].headers['X-Fatropay-Attempt'], '2');
        assert.equal((await db.prepare('SELECT outcome FROM webhook_attempts WHERE attempt=1').get()).outcome, 'interrupted');
    }
    finally {
        if (db?.open)
            await db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test('signature verification rejects stale requests, body changes, malformed headers and the wrong secret', () => {
    const now = Date.now(), body = '{"id":"evt_1"}', secret = 'whsec_example', header = signWebhook(body, secret, Math.floor(now / 1000));
    assert.equal(verifyWebhook(body, header, secret, { now }), true);
    assert.equal(verifyWebhook(body + ' ', header, secret, { now }), false);
    assert.equal(verifyWebhook(body, header, 'wrong', { now }), false);
    assert.equal(verifyWebhook(body, header, secret, { now: now + 301000 }), false);
    for (const malformed of ['', header + ',v1=aa', header.replace(/v1=.*/, 'v1=ff'), 't=bad,v1=' + '0'.repeat(64)])
        assert.equal(verifyWebhook(body, malformed, secret, { now }), false);
});
test('webhook endpoints reject private/reserved addresses, alternate encodings and mixed public/private DNS', async () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '100.100.100.200', '169.254.169.254', '192.168.1.1', '168.63.129.16', '::1', '::ffff:127.0.0.1', 'fd00::1', '2001:db8::1', '2002:7f00:1::'])
        assert.equal(publicWebhookAddress(address), false, address);
    assert.equal(publicWebhookAddress('8.8.8.8'), true);
    assert.equal(publicWebhookAddress('2606:4700:4700::1111'), true);
    for (const url of ['http://hooks.example.com', 'https://localhost/path', 'https://127.1', 'https://0x7f000001', 'https://2130706433', 'https://[::ffff:127.0.0.1]/', 'https://user:pass@hooks.example.com', 'https://hooks.example.com:8443/path', 'https://hooks.example.com/#fragment'])
        assert.throws(() => webhookUrl(url));
    await assert.rejects(() => resolveWebhookTarget('https://hooks.example.com', { lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] }), /public/);
    const target = await resolveWebhookTarget('https://hooks.example.com', { lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
    assert.equal(target.address, '8.8.8.8');
});
test('transport pins validated DNS, preserves HTTPS hostname and does not follow redirects', async () => {
    let calls = 0;
    const sender = webhookSender({ resolve: publicTarget, request: (url, options, callback) => {
            calls++;
            assert.equal(options.servername, 'hooks.example.com');
            options.lookup(url.hostname, { all: true }, (err, rows) => { assert.equal(err, null); assert.deepEqual(rows, [{ address: '8.8.8.8', family: 4 }]); });
            const req = new EventEmitter();
            req.end = () => process.nextTick(() => { const res = new EventEmitter(); res.statusCode = 302; res.headers = { location: 'http://127.0.0.1/private' }; callback(res); res.emit('end'); });
            req.destroy = error => req.emit('error', error);
            return req;
        } });
    assert.deepEqual(await sender({ url: 'https://hooks.example.com/path', body: '{}', headers: {}, signal: new AbortController().signal }), { status: 302 });
    assert.equal(calls, 1);
});
test('delivery resolves the endpoint again and blocks DNS rebinding before opening a socket', async () => {
    let socket = false;
    const sender = webhookSender({ resolve: url => resolveWebhookTarget(url, { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }), request: () => { socket = true; throw Error('must not connect'); } });
    await assert.rejects(() => sender({ url: 'https://hooks.example.com', body: '{}', headers: {} }), /public/);
    assert.equal(socket, false);
});
test('settlement failure emits its own event without exposing raw signed transactions or internal errors', async () => {
    const s = await setup();
    try {
        const m = await merchant(s);
        await configure(s, m);
        const p = await payment(s, m);
        await s.db.prepare("UPDATE payments SET status='paid' WHERE id=?").run(p.id);
        await s.db.transaction(async () => {
            await s.db.prepare('INSERT INTO sweeps(id,payment_id,raw_tx,tx_hash,status,amount,fee,created_at,amount_units) VALUES(?,?,?,?,?,?,?,?,?)').run('failure', p.id, 'private-signed-transaction', 'transaction-hash', 'prepared', '0.9', '0.001', new Date(s.now()).toISOString(), '900000000000000000');
            await s.db.prepare("UPDATE sweeps SET status='failed' WHERE id='failure'").run();
            await s.db.prepare("UPDATE payments SET status='sweep_failed',settlement_error='internal-RPC-secret' WHERE id=?").run(p.id);
        })();
        await s.webhooks.tick();
        const event = s.sent.map(m => JSON.parse(m.body)).find(e => e.type === 'settlement.failed');
        assert.ok(event);
        assert.equal(event.data.payment.status, 'sweep_failed');
        assert.equal(event.data.payment.settlement.status, 'failed');
        assert.equal(JSON.stringify(s.sent).includes('private-signed-transaction'), false);
        assert.equal(JSON.stringify(s.sent).includes('internal-RPC-secret'), false);
    }
    finally {
        await s.db.close();
    }
});
test('webhook configuration through browser sessions requires CSRF protection', async () => {
    const s = await setup();
    try {
        const registration = await s.request('/api/auth/register', '', 'POST', { email: 'hooks@example.com', name: 'Session store', password: 'a long webhook password' }, { 'content-type': 'application/json', 'x-fatropay-client': 'dashboard' });
        assert.equal(registration.status, 201);
        const cookie = registration.headers['set-cookie'][0].split(';')[0];
        const body = { url: 'https://hooks.example.com/path' }, headers = { authorization: '', cookie, 'content-type': 'application/json' };
        assert.equal((await s.request('/api/v1/webhooks', '', 'PUT', body, headers)).status, 403);
        assert.equal((await s.request('/api/v1/webhooks', '', 'PUT', body, { ...headers, 'x-csrf-token': registration.body.csrf_token })).status, 200);
    }
    finally {
        await s.db.close();
    }
});
test('disabling an endpoint aborts in-flight work and leaves its audit trail cancelled', async () => {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const s = await setup({ webhookOptions: { validateTarget: publicTarget, sender: ({ signal }) => new Promise((resolve, reject) => { started(); signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }); }) } });
    try {
        const m = await merchant(s), settings = await configure(s, m), event = await s.webhooks.testEvent(m.id);
        const pending = s.webhooks.tick();
        await ready;
        await s.webhooks.configure(m.id, { url: settings.url, enabled: false });
        await pending;
        assert.equal((await s.db.prepare('SELECT status FROM webhook_deliveries WHERE id=?').get(event.delivery_id)).status, 'cancelled');
        assert.equal((await s.db.prepare('SELECT outcome FROM webhook_attempts').get()).outcome, 'cancelled');
    }
    finally {
        await s.db.close();
    }
});
