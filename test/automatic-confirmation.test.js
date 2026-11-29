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
