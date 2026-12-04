import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, keccak256 } from 'ethers';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';

test('cron observes deposits and confirms previously broadcast settlements with new sweeps disabled', async () => {
    const admin = 'automatic-confirmation-admin-'.repeat(2), cron = 'automatic-confirmation-cron-'.repeat(2);
    const receipts = new Map(), broadcasts = [];
    const service = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:admin, cronSecret:cron,
        autoSweep:false, confirmations:2, tokens:[],
        provider:{
            getNetwork:async () => ({ chainId:1n }), getBlockNumber:async () => 100,
            getBalance:async () => parseEther('1'), getFeeData:async () => ({ gasPrice:1000000000n }),
            getTransactionCount:async () => 0, getTransactionReceipt:async hash => receipts.get(hash) ?? null,
            broadcastTransaction:async raw => { const hash = keccak256(raw); broadcasts.push(hash); return { hash }; }
        }
    });
    const request = client(service.app);
    try {
        const { body:{ api_key:key } } = await request('/api/admin/merchants', admin, 'POST', { name:'Worker shop' });
        const create = id => request('/api/v1/payments', key, 'POST', { amount:'0.25' }, { 'idempotency-key':id });
        const first = (await create('broadcast-this')).body;
        const second = (await create('observe-this')).body;
        const sweep = await request('/api/v1/payments/' + first.id + '/sweep', key, 'POST', {});
        assert.equal(sweep.status, 202);
        assert.equal(sweep.body.status, 'broadcast');
        receipts.set(sweep.body.tx_hash, { status:1, blockNumber:99 });
        assert.equal((await request('/api/cron/settlements', cron)).status, 200);
        const rows = (await request('/api/v1/payments', key)).body.data;
        assert.equal(rows.find(payment => payment.id === first.id).status, 'swept');
        assert.equal(rows.find(payment => payment.id === first.id).settlement.status, 'confirmed');
        assert.equal(rows.find(payment => payment.id === second.id).status, 'paid');
        assert.deepEqual(broadcasts, [sweep.body.tx_hash]);
    } finally { await service.db.close(); }
});

test('checkout broadcasts one sweep at first inclusion and the wallet shows its proceeds before finality', async () => {
    const admin = 'automatic-confirmation-admin-'.repeat(2);
    const latest = new Map(), broadcasts = [];
    const service = await createApp({
        dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: admin,
        autoSweep: true, confirmations: 12, tokens: [],
        provider: {
            getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 100,
            getBalance: async (address, blockTag) => typeof blockTag === 'number' ? 0n : latest.get(address) || 0n,
            getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0,
            broadcastTransaction: async raw => { broadcasts.push(raw); return { hash: keccak256(raw) }; }
        }
    });
    const request = client(service.app);
    try {
        const { body: { api_key: key } } = await request('/api/admin/merchants', admin, 'POST', { name: 'First block shop' });
        const { body: payment } = await request('/api/v1/payments', key, 'POST', { amount: '1' }, { 'idempotency-key': 'first-block' });
        latest.set(payment.address, parseEther('1'));
        const statuses = await Promise.all([1, 2].map(() => request(payment.checkout_api.status_url, '')));
        assert.ok(statuses.every(response => response.body.status === 'paid'));
        const findSweep = service.db.prepare('SELECT status,amount_units FROM sweeps WHERE payment_id=?');
        for (let attempt = 0; attempt < 100 && (await findSweep.get(payment.id))?.status !== 'broadcast'; attempt++)
            await new Promise(resolve => setTimeout(resolve, 10));
        const sweep = await findSweep.get(payment.id);
        assert.equal(sweep.status, 'broadcast');
        assert.equal(broadcasts.length, 1);
        let wallet = (await request('/api/v1/wallet', key)).body;
        assert.equal(wallet.assets.find(asset => asset.id === 'ethereum:ETH').available_balance, '0.0');
        latest.set(payment.settlement_wallet, BigInt(sweep.amount_units));
        wallet = (await request('/api/v1/wallet', key)).body;
        const asset = wallet.assets.find(asset => asset.id === 'ethereum:ETH');
        assert.equal(asset.available_balance, '0.994979');
        assert.equal(asset.confirmed_balance, '0.0');
        assert.equal(broadcasts.length, 1);
    } finally { await service.db.close(); }
});
