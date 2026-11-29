import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { vault } from '../src/vault.js';
import { Wallet, Transaction } from 'ethers';
const masterKey = 'ab'.repeat(32), adminToken = 'test-admin-token-'.repeat(3);
test('vault authenticates ciphertext and payment identity', () => { const v = vault(masterKey), encrypted = v.encrypt('secret', 'merchant:payment'); assert.equal(v.decrypt(encrypted, 'merchant:payment'), 'secret'); assert.throws(() => v.decrypt(encrypted, 'other')); const changed = JSON.parse(encrypted); changed.tag = '00'.repeat(16); assert.throws(() => v.decrypt(JSON.stringify(changed), 'merchant:payment')); });
test('merchant isolation, encryption, idempotency, fee calculation and durable sweep retry', async () => {
    const broadcasts = [];
    const provider = { getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 100, getBalance: async () => 10n ** 18n, getCode: async () => '0x', getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0, broadcastTransaction: async (raw) => { broadcasts.push(raw); return {}; }, getTransactionReceipt: async () => null };
    const { app, db } = await createApp({ dbPath: ':memory:', masterKey, adminToken, provider, confirmations: 3 });
    const request = async (path, key, method = 'GET', body, headers = {}) => new Promise((resolve, reject) => { const req = new IncomingMessage(new Socket()); req.url = path; req.method = method; req.headers = { authorization: 'Bearer ' + key, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) }; req.body = body; Object.defineProperty(req.socket, 'remoteAddress', { value: '127.0.0.1' }); const res = new ServerResponse(req); res.end = function (data) { resolve({ status: res.statusCode, body: JSON.parse(data.toString()) }); return this; }; app.handle(req, res, reject); });
    try {
        assert.equal((await request('/api/v1/payments', 'bad')).status, 401);
        const wallet = Wallet.createRandom().address;
        const m = (await request('/api/admin/merchants', adminToken, 'POST', { name: 'Store', wallet })).body;
        const create = () => request('/api/v1/payments', m.api_key, 'POST', { amount: '0.01', reference: 'a' }, { 'Idempotency-Key': 'a' });
        const p = await create();
        assert.equal(p.status, 201);
        assert.equal((await create()).body.id, p.body.id);
        assert.equal(p.body.key_cipher, undefined);
        const stored = await db.prepare('SELECT * FROM payments').get();
        assert.ok(!stored.key_cipher.includes('privateKey'));
        assert.equal(new Wallet(vault(masterKey).decrypt(stored.key_cipher, `${m.id}:${p.body.id}`)).address, p.body.address);
        const other = (await request('/api/admin/merchants', adminToken, 'POST', { name: 'Other', wallet })).body;
        assert.equal((await request('/api/v1/payments/' + p.body.id, other.api_key)).status, 404);
        const conflict = await request('/api/v1/payments', m.api_key, 'POST', { amount: '0.02', reference: 'a' }, { 'Idempotency-Key': 'a' });
        assert.equal(conflict.status, 409);
        const path = '/api/v1/payments/' + p.body.id;
        assert.equal((await request(path, m.api_key)).body.status, 'paid');
        const fees = (await request(path + '/fees', m.api_key)).body;
        assert.equal(fees.network_fee_eth, '0.000021');
        assert.equal(fees.platform_fee_eth, '0.005');
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 202);
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 200);
        assert.equal(broadcasts[0], broadcasts[1]);
        assert.equal(Transaction.from(broadcasts[0]).to, m.wallet);
        assert.equal((await db.prepare('SELECT count(*) n FROM sweeps').get()).n, 1);
        assert.equal((await request(path, m.api_key)).body.status, 'sweeping');
        provider.getTransactionReceipt = async () => ({ status: 0, blockNumber: 98 });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'failed');
        assert.equal((await request(path, m.api_key)).body.status, 'sweep_failed');
        assert.equal((await db.prepare('SELECT status FROM payments WHERE id=?').get(p.body.id)).status, 'sweep_failed');
        provider.getTransactionReceipt = async () => ({ status: 1, blockNumber: 98 });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
        assert.equal((await request(path, m.api_key)).body.status, 'swept');
        assert.equal(broadcasts.length, 2);
    }
    finally {
        await db.close();
    }
});
