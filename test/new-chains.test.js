import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeBase58 } from 'ethers';
import { createApp } from '../src/app.js';
import { assetRegistry, erc20 } from '../src/assets.js';
import { solanaIdentity, tronIdentity, tronHex, base58Bytes, failure } from '../src/chain-utils.js';
import { solanaDriver } from '../src/solana-driver.js';
import { tronDriver } from '../src/tron-driver.js';
import { utxoDriver } from '../src/utxo-driver.js';
import { httpRpc } from '../src/rpc.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), confirmations: 3, bitcoinConfirmations: 3 };
function fakeDriver(network) {
    let next = 0;
    const balances = new Map(), states = new Map(), broadcasts = [];
    let prepared = 0;
    return { balancesMap: balances, states, broadcasts, prepared: () => prepared,
        identity: async () => network === 'solana' ? solanaIdentity() : network === 'tron' ? tronIdentity() : { address: (network === 'bitcoin' ? 'bc1q' : 'bitcoincash:q') + String(++next).padStart(40, '0'), secret: 'test-secret-' + next },
        ready: async () => { }, balances: async (address, asset) => { const value = balances.get(address + ':' + asset.symbol) || 0n; return { latest: value, confirmed: value }; },
        prepare: async ({ asset, b, destination, platformFee }) => { prepared++; const value = b.confirmed - platformFee - (asset.contract ? 0n : 1000n), raw = 'signed-' + network + '-' + prepared; return { raw, hash: createHash('sha256').update(raw).digest('hex'), networkFee: 1000n, value, meta: { destination, expires_at: 1234 } }; },
        status: async (hash) => states.get(hash) || 'unknown', broadcast: async (raw) => { broadcasts.push(raw); return createHash('sha256').update(raw).digest('hex'); }
    };
}
async function merchant(request) { const m = await request('/api/admin/merchants', config.adminToken, 'POST', { name: 'New chains store' }); assert.equal(m.status, 201); return m.body; }
test('offline Solana and Tron identities are canonical, independent and recoverable from encrypted secrets', () => {
    const seed = Buffer.alloc(32, 1), sol = solanaIdentity(seed);
    assert.equal(base58Bytes(sol.address).length, 32);
    assert.equal(solanaIdentity(Buffer.from(sol.secret, 'hex')).address, sol.address);
    const tron = tronIdentity('1'.padStart(64, '0'));
    assert.equal(tron.address, 'TMVQGm1qAQYVdetCeGRRkTWYYrLXuHK2HC');
    assert.equal(tronHex(tron.address), '417e5f4552091a69125d5dfcb7b8c2659029395bdf');
    assert.notEqual(tronIdentity().address, tron.address);
});
test('the new registry separates SPL, TRC-20 and native Bitcoin Cash assets', () => {
    const assets = assetRegistry();
    assert.equal(assets.length, 22);
    for (const id of ['bitcoincash:BCH', 'solana:SOL', 'solana:USDT', 'solana:USDC', 'tron:TRX', 'tron:USDT'])
        assert.ok(assets.find(a => a.id === id));
    assert.equal(assets.find(a => a.id === 'solana:SOL').decimals, 9);
    assert.equal(assets.find(a => a.id === 'tron:TRX').decimals, 6);
    assert.throws(() => assetRegistry([{ symbol: 'USDT', network: 'solana', name: 'Bad', contract: '0x1234', decimals: 6 }]));
    assert.throws(() => assetRegistry([{ symbol: 'USDT', network: 'tron', name: 'Bad', contract: 'not-an-address', decimals: 6 }]));
});
for (const [network, currency, decimals] of [['bitcoincash', 'BCH', 8], ['solana', 'SOL', 9], ['tron', 'TRX', 6], ['solana', 'USDT', 6], ['tron', 'USDT', 6], ['bitcoin', 'BTC', 8]])
    test(network + ' ' + currency + ' payment pages, balances and durable settlement use their own driver', async () => {
        const driver = fakeDriver(network), { app, db } = await createApp({ ...config, chainDrivers: { [network]: driver } }), request = client(app);
        try {
            const m = await merchant(request), created = await request('/api/v1/payments', m.api_key, 'POST', { currency, network, amount: '1' }, { 'idempotency-key': 'order' });
            assert.equal(created.status, 201);
            const p = created.body;
            assert.equal(p.network, network);
            assert.notEqual(p.address, p.settlement_wallet);
            assert.equal(p.token_decimals, decimals);
            driver.balancesMap.set(p.address + ':' + currency, 10n ** BigInt(decimals));
            const checked = await request('/api/v1/payments/' + p.id, m.api_key);
            assert.equal(checked.body.status, 'paid');
            const fees = await request('/api/v1/payments/' + p.id + '/fees', m.api_key);
            assert.equal(fees.status, 200);
            assert.equal(fees.body.network_fee_currency, network === 'solana' ? 'SOL' : network === 'tron' ? 'TRX' : currency);
            const swept = await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST');
            assert.equal(swept.status, 202);
            const signed = await db.prepare('SELECT * FROM sweeps').get();
            await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST');
            assert.equal(driver.broadcasts[0], driver.broadcasts[1]);
            driver.states.set(signed.tx_hash, 'success');
            assert.equal((await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
            assert.equal((await db.prepare('SELECT status FROM payments').get()).status, 'swept');
            const invoice = (await request('/api/checkout/' + p.checkout_url.split('/').pop(), '')).body;
            assert.equal(invoice.status, 'paid');
            assert.equal(invoice.currency, currency);
            assert.equal(JSON.stringify(invoice).includes('test-secret'), false);
        }
        finally {
            await db.close();
        }
    });
test('failed and expired saved chain transactions never result in a newly signed duplicate sweep', async () => {
    for (const outcome of ['failed', 'expired']) {
        const driver = fakeDriver('solana'), { app, db } = await createApp({ ...config, chainDrivers: { solana: driver } }), request = client(app);
        try {
            const m = await merchant(request), p = (await request('/api/v1/payments', m.api_key, 'POST', { currency: 'SOL', amount: '1' }, { 'idempotency-key': 'one' })).body;
            driver.balancesMap.set(p.address + ':SOL', 1000000000n);
            await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST');
            const saved = await db.prepare('SELECT * FROM sweeps').get(), count = driver.prepared();
            driver.states.set(saved.tx_hash, outcome);
            const result = await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST');
            assert.equal(result.status, outcome === 'failed' ? 200 : 409);
            assert.equal(driver.prepared(), count);
            if (outcome === 'failed')
                assert.equal((await db.prepare('SELECT status FROM payments').get()).status, 'sweep_failed');
        }
        finally {
            await db.close();
        }
    }
});
test('Solana balances distinguish confirmed/finalized and refuse devnet before signing', async () => {
    const rpc = { call: async (method, args) => method === 'getGenesisHash' ? '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' : { value: args[1].commitment === 'finalized' ? 400 : 500 } };
    const driver = solanaDriver({ rpc });
    await driver.ready();
    assert.deepEqual(await driver.balances(solanaIdentity().address, { contract: null }), { latest: 500n, confirmed: 400n });
    rpc.call = async () => 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
    await assert.rejects(() => driver.ready(), /mainnet/);
});
test('Solana signature finality, execution errors and blockhash expiry are handled independently', async () => {
    let record = null, height = 10;
    const driver = solanaDriver({ rpc: { call: async (method) => method === 'getSignatureStatuses' ? { value: [record] } : height } });
    assert.equal(await driver.status('signature', { lastValidBlockHeight: 20 }), 'unknown');
    record = { confirmationStatus: 'confirmed', err: null };
    assert.equal(await driver.status('signature', {}), 'pending');
    record = { confirmationStatus: 'finalized', err: null };
    assert.equal(await driver.status('signature', {}), 'success');
    record = { err: { InstructionError: [0, 'failure'] } };
    assert.equal(await driver.status('signature', {}), 'failed');
    record = null;
    height = 21;
    assert.equal(await driver.status('signature', { lastValidBlockHeight: 20 }), 'expired');
});
test('hosted Bitcoin/BCH endpoints are pinned to the correct Alchemy mainnet family', async () => {
    const rpc = { url: 'https://bitcoin-mainnet.g.alchemy.com/v2/private-key', call: async () => ({ chain: 'main' }), get: async () => [] };
    await utxoDriver({ network: 'bitcoin', rpc }).ready();
    await assert.rejects(() => utxoDriver({ network: 'bitcoincash', rpc }).ready(), /matching Alchemy/);
    rpc.url = 'https://bitcoin-signet.g.alchemy.com/v2/private-key';
    await assert.rejects(() => utxoDriver({ network: 'bitcoin', rpc }).ready(), /matching Alchemy/);
});
test('RPC connection failures never expose endpoint credentials', async () => {
    const rpc = httpRpc('https://example.com/secret-key', { fetcher: async () => { throw Error('secret-key'); } });
    await assert.rejects(() => rpc.call('getBalance'), error => error.status === 503 && !error.message.includes('secret-key'));
});
test('each activation/energy funding stage is saved before broadcast and cannot be duplicated', async () => {
    const driver = fakeDriver('tron');
    let stage = 'activation';
    const originalPrepare = driver.prepare;
    driver.prepare = async (input) => stage ? { value: input.b.confirmed - input.platformFee, networkFee: 1000n, gasTopup: 1000000n, funding: { stage, raw: 'fund-' + stage, hash: createHash('sha256').update('fund-' + stage).digest('hex'), meta: {} } } : originalPrepare(input);
    const { app, db } = await createApp({ ...config, chainDrivers: { tron: driver } }), request = client(app);
    try {
        const m = await merchant(request), p = (await request('/api/v1/payments', m.api_key, 'POST', { currency: 'USDT', network: 'tron', amount: '10' }, { 'idempotency-key': 'gas' })).body;
        driver.balancesMap.set(p.address + ':USDT', 10000000n);
        const path = '/api/v1/payments/' + p.id + '/sweep';
        assert.equal((await request(path, m.api_key, 'POST')).status, 409);
        let op = await db.prepare('SELECT * FROM chain_operations').get();
        assert.equal(op.stage, 'activation');
        assert.equal(driver.broadcasts[0], op.raw);
        driver.states.set(op.hash, 'pending');
        assert.equal((await request(path, m.api_key, 'POST')).status, 409);
        assert.equal((await db.prepare('SELECT count(*) n FROM chain_operations').get()).n, 1);
        driver.states.set(op.hash, 'success');
        assert.equal((await request(path, m.api_key, 'POST')).status, 409);
        assert.equal((await db.prepare('SELECT count(*) n FROM chain_operations').get()).n, 1);
        stage = 'energy';
        await request(path, m.api_key, 'POST');
        op = await db.prepare("SELECT * FROM chain_operations WHERE stage='energy'").get();
        assert.ok(op);
        driver.states.set(op.hash, 'success');
        stage = null;
        assert.equal((await request(path, m.api_key, 'POST')).status, 202);
        assert.equal((await db.prepare('SELECT count(*) n FROM chain_operations').get()).n, 2);
        assert.equal((await db.prepare('SELECT count(*) n FROM sweeps').get()).n, 1);
    }
    finally {
        await db.close();
    }
});
test('Tron driver checks mainnet identity, transfer destinations and confirmed token receipts before accepting success', async () => {
    const from = tronIdentity('1'.padStart(64, '0')), to = tronIdentity('2'.padStart(64, '0'));
    let wrong = false, signs = 0, receipt = {};
    const trx = { getBlockByNumber: async () => ({ blockID: '0'.repeat(56) + '2b6653dc' }),
        sign: async (tx) => { signs++; return { ...tx, signature: ['ab'.repeat(65)] }; }, sendRawTransaction: async (tx) => ({ result: true, txid: tx.txID }) };
    const node = { request: async (path, body, method) => {
        if (path === 'wallet/getchainparameters') {
            assert.equal(method, 'get');
            return { chainParameter:[
                { key:'getTransactionFee', value:1000 }, { key:'getEnergyFee', value:100 },
                { key:'getCreateAccountFee', value:100000 }, { key:'getCreateNewAccountFeeInSystemContract', value:1000000 }
            ] };
        }
        if (path.endsWith('getaccount')) return { address:tronHex(body.address), balance:20000000 };
        if (path.endsWith('gettransactioninfobyid')) return receipt;
        if (path.endsWith('getnowblock')) return { block_header:{raw_data:{timestamp:Date.now()}} };
        return {};
    } };
    const build = (type, value, feeLimit = 0) => ({ txID: 'aa'.repeat(32), raw_data_hex: 'ab'.repeat(50), raw_data: { contract: [{ type, parameter: { value } }], expiration: Date.now() + 60000, ...(feeLimit ? { fee_limit: feeLimit } : {}) } });
    class FakeTronWeb {
        static utils = { transaction: { txCheck: () => true } };
        constructor() {
            this.trx = trx;
            this.fullNode = node;
            this.solidityNode = node;
            this.transactionBuilder = {
                sendTrx: async (destination, amount, sender) => build('TransferContract', { owner_address: tronHex(sender), to_address: tronHex(wrong ? sender : destination), amount }),
                estimateEnergy: async () => ({ result: { result: true }, energy_required: 50000 }),
                triggerSmartContract: async (contract, selector, options, args, sender) => ({ result: { result: true }, transaction: build('TriggerSmartContract', { owner_address: tronHex(sender), contract_address: tronHex(contract), data: erc20.encodeFunctionData('transfer', ['0x' + tronHex(args[0].value).slice(2), BigInt(args[1].value)]).slice(2), call_value: 0 }, options.feeLimit) })
            };
        }
    }
    const driver = tronDriver({ url: 'https://example.com', loadSdk: async () => ({ TronWeb: FakeTronWeb }) });
    await driver.ready();
    const native = assetRegistry().find(a => a.id === 'tron:TRX'), token = assetRegistry().find(a => a.id === 'tron:USDT');
    const q = await driver.prepare({ p: { address: from.address }, asset: native, b: { confirmed: 10000000n }, destination: to.address, platformFee: 50000n, secret: from.secret, payerSecret: to.secret });
    assert.equal(q.networkFee, 500000n);
    assert.equal(q.value, 9450000n);
    assert.equal(signs, 1);
    assert.equal(JSON.stringify(q, (key, value) => typeof value === 'bigint' ? value.toString() : value).includes(from.secret), false);
    wrong = true;
    await assert.rejects(() => driver.prepare({ p: { address: from.address }, asset: native, b: { confirmed: 10000000n }, destination: to.address, platformFee: 50000n, secret: from.secret, payerSecret: to.secret }), /does not match/);
    assert.equal(signs, 1);
    wrong = false;
    const tq = await driver.prepare({ p: { address: from.address }, asset: token, b: { confirmed: 10000000n }, destination: to.address, platformFee: 50000n, secret: from.secret, payerSecret: to.secret });
    assert.equal(tq.value, 9950000n);
    assert.equal(tq.networkFee, 6600000n);
    const log = erc20.encodeEventLog('Transfer', ['0x' + tronHex(from.address).slice(2), '0x' + tronHex(to.address).slice(2), tq.value]);
    receipt = { id: tq.hash, receipt: { result: 'SUCCESS' }, log: [{ address: tronHex(token.contract).slice(2), topics: log.topics.map(t => t.slice(2)), data: log.data.slice(2) }] };
    assert.equal(await driver.status(tq.hash, tq.meta), 'success');
    receipt.log = [];
    assert.equal(await driver.status(tq.hash, tq.meta), 'failed');
    trx.getBlockByNumber = async () => ({ blockID: '0'.repeat(56) + 'cd8690dc' });
    await assert.rejects(() => driver.ready(), /mainnet/);
});
