import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Transaction, Wallet, parseEther } from 'ethers';
import { createApp } from '../src/app.js';
import { assetRegistry, erc20, defaultTokens } from '../src/assets.js';
import { ensureMainnetStore } from '../src/mainnet-store.js';
import { networks, evmNetworks } from '../src/networks.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), confirmations: 3, bitcoinConfirmations: 3 };
async function account(request) { const r = await request('/api/admin/merchants', config.adminToken, 'POST', { name: 'Mainnet store' }); assert.equal(r.status, 201); return r.body; }
function provider(network) {
    const info = networks[network], stable = assetRegistry().find(a => a.network === network && a.symbol === 'USDT');
    const balances = new Map(), tokens = new Map(), broadcasts = [], receipts = new Map();
    return { balances, tokens, broadcasts, receipts, getNetwork: async () => ({ chainId: BigInt(info.chain_id) }), getBlockNumber: async () => 100,
        getBalance: async (address) => balances.get(address) || 0n, getCode: async () => '0x1234', getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0,
        estimateGas: async () => 50000n,
        call: async (tx) => {
            const fn = erc20.parseTransaction({ data: tx.data });
            if (fn.name === 'decimals')
                return erc20.encodeFunctionResult('decimals', [stable.decimals]);
            if (fn.name === 'transfer')
                return network === 'ethereum' ? '0x' : erc20.encodeFunctionResult('transfer', [true]);
            return erc20.encodeFunctionResult('balanceOf', [tokens.get(fn.args[0]) || 0n]);
        },
        broadcastTransaction: async (raw) => { broadcasts.push(raw); return {}; }, getTransactionReceipt: async (hash) => receipts.get(hash) || null };
}
test('mainnet registry has unambiguous asset IDs and verified token precision on every enabled EVM network', () => {
    const assets = assetRegistry();
    assert.equal(new Set(assets.map(a => a.id)).size, assets.length);
    assert.equal(assets.length, 22);
    const qie = assets.find(a => a.id === "qie:QIEV3");
    assert.deepEqual([qie.chain_id, qie.decimals, qie.contract, qie.price_id], [1990, 18, null, "qie"]);
    assert.deepEqual(evmNetworks.map(n => n.chain_id), [1, 56, 137, 43114, 1990]);
    for (const network of ['ethereum', 'bsc', 'polygon', 'avalanche']) {
        const usdt = assets.find(a => a.id === network + ':USDT'), usdc = assets.find(a => a.id === network + ':USDC');
        assert.ok(usdt && usdc);
        assert.equal(usdt.decimals, network === 'bsc' ? 18 : 6);
        assert.equal(usdc.decimals, network === 'bsc' ? 18 : 6);
    }
    assert.equal(assets.some(a => a.id === 'bitcoin:USDT'), false);
    assert.ok(assets.find(a => a.id === 'ethereum:WBTC'));
    assert.ok(assets.find(a => a.id === 'ethereum:LINK'));
    assert.throws(() => assetRegistry([defaultTokens[0], defaultTokens[0]]), /Invalid token/);
});
test('mainnet preserves legacy data, imports accounts only, revokes test API keys and allocates fresh wallets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fatropay-cutover-')), legacyPath = join(dir, 'testnet.sqlite'), targetPath = join(dir, 'mainnet.sqlite');
    let legacy, live;
    try {
        legacy = new Database(legacyPath);
        legacy.exec(`CREATE TABLE merchants(id TEXT PRIMARY KEY,name TEXT,wallet TEXT,key_hash TEXT UNIQUE);
   CREATE TABLE users(id TEXT PRIMARY KEY,merchant_id TEXT UNIQUE,email TEXT UNIQUE,password_hash TEXT,salt TEXT,created_at TEXT);
   CREATE TABLE payments(id TEXT PRIMARY KEY,currency TEXT,amount TEXT,address TEXT);
   CREATE TABLE account_wallets(merchant_id TEXT PRIMARY KEY,address TEXT,key_cipher TEXT,created_at TEXT);`);
        legacy.prepare('INSERT INTO merchants VALUES(?,?,?,?)').run('merchant', 'Existing store', null, 'test-key-hash');
        legacy.prepare('INSERT INTO users VALUES(?,?,?,?,?,?)').run('user', 'merchant', 'store@example.com', 'password-hash', 'salt', '2026-01-01');
    }
    catch (error) {
        legacy?.close();
        rmSync(dir, { recursive: true, force: true });
        throw error;
    }
    try {
        legacy.prepare('INSERT INTO payments VALUES(?,?,?,?)').run('old-payment', 'USDC', '1000000', 'testnet-address');
        legacy.prepare('INSERT INTO account_wallets VALUES(?,?,?,?)').run('merchant', 'testnet-account', 'cipher', '2026-01-01');
        await assert.rejects(async () => await createApp({ ...config, dbPath: legacyPath }), /Legacy testnet database/);
        ensureMainnetStore({ targetPath, legacyPath });
        ensureMainnetStore({ targetPath, legacyPath });
        const service = await createApp({ ...config, dbPath: targetPath });
        live = service.db;
        assert.equal((await live.prepare('SELECT email FROM users').get()).email, 'store@example.com');
        assert.equal((await live.prepare('SELECT password_hash FROM users').get()).password_hash, 'password-hash');
        assert.equal((await live.prepare('SELECT key_hash FROM merchants').get()).key_hash, null);
        assert.equal((await live.prepare('SELECT count(*) n FROM payments').get()).n, 0);
        assert.equal((await live.prepare('SELECT count(*) n FROM sessions').get()).n, 0);
        assert.notEqual((await service.wallets.get('merchant')).address, 'testnet-account');
        assert.equal(legacy.prepare('SELECT address FROM payments').get().address, 'testnet-address');
        assert.equal(legacy.prepare('SELECT key_hash FROM merchants').get().key_hash, 'test-key-hash');
        assert.throws(() => ensureMainnetStore({ targetPath: legacyPath, legacyPath }), /separate paths/);
    }
    finally {
        await live?.close();
        legacy?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
test('payments require a network for multi-chain tokens and idempotency includes that network', async () => {
    const { app, db } = await createApp(config), request = client(app);
    try {
        const m = await account(request);
        const create = body => request('/api/v1/payments', m.api_key, 'POST', body, { 'idempotency-key': 'order' });
        assert.equal((await create({ currency: 'USDT', amount: '1' })).status, 400);
        const eth = await create({ currency: 'USDT', network: 'ethereum', amount: '1' });
        assert.equal(eth.status, 201);
        assert.equal(eth.body.asset_id, 'ethereum:USDT');
        assert.equal((await create({ currency: 'USDT', network: 'bsc', amount: '1' })).status, 409);
        assert.equal((await create({ asset_id: 'ethereum:USDT', amount: '1' })).body.id, eth.body.id);
        assert.equal((await create({ asset_id: 'ethereum:USDT', network: 'bsc', amount: '1' })).status, 400);
    }
    finally {
        await db.close();
    }
});
for (const network of ['ethereum', 'bsc', 'polygon', 'avalanche'])
    test('USDT sweeps on ' + network + ' use its own chain, gas coin and assigned wallet', async () => {
        const rpc = provider(network), { app, db } = await createApp({ ...config, providers: { [network]: rpc } }), request = client(app);
        try {
            const m = await account(request), asset = assetRegistry().find(a => a.id === network + ':USDT');
            const r = await request('/api/v1/payments', m.api_key, 'POST', { currency: 'USDT', network, amount: '10' }, { 'idempotency-key': 'order' });
            assert.equal(r.status, 201);
            const p = r.body, path = '/api/v1/payments/' + p.id, amount = 10n * 10n ** BigInt(asset.decimals);
            rpc.tokens.set(p.address, amount);
            rpc.balances.set(p.address, parseEther('0.001'));
            const fees = await request(path + '/fees', m.api_key);
            assert.equal(fees.status, 200);
            assert.equal(fees.body.network_fee_currency, networks[network].native_symbol);
            const result = await request(path + '/sweep', m.api_key, 'POST');
            assert.equal(result.status, 202);
            const tx = Transaction.from(rpc.broadcasts[0]), transfer = erc20.decodeFunctionData('transfer', tx.data);
            assert.equal(tx.chainId, BigInt(networks[network].chain_id));
            assert.equal(tx.to, asset.contract);
            assert.equal(transfer[0], p.settlement_wallet);
            assert.equal(transfer[1], amount - amount * 50n / 10000n);
            const log = erc20.encodeEventLog('Transfer', [p.address, p.settlement_wallet, transfer[1]]);
            rpc.receipts.set(tx.hash, { status: 1, blockNumber: 98, logs: [{ address: asset.contract, ...log }] });
            assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
        }
        finally {
            await db.close();
        }
    });
test('testnet RPCs and saved testnet transactions cannot be used for mainnet settlement', async () => {
    for (const [network, chain] of [['ethereum', 11155111], ['bsc', 97], ['polygon', 80002], ['avalanche', 43113]]) {
        const rpc = provider(network);
        rpc.getNetwork = async () => ({ chainId: BigInt(chain) });
        const { app, db } = await createApp({ ...config, providers: { [network]: rpc } }), request = client(app);
        try {
            const m = await account(request), p = (await request('/api/v1/payments', m.api_key, 'POST', { currency: 'USDT', network, amount: '1' }, { 'idempotency-key': 'wrong-chain' })).body;
            assert.equal((await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST')).status, 503);
            assert.equal(rpc.broadcasts.length, 0);
        }
        finally {
            await db.close();
        }
    }
});
test('saved testnet sweep bytes are refused before any mainnet broadcast', async () => {
    const rpc = provider('ethereum'), { app, db } = await createApp({ ...config, providers: { ethereum: rpc } }), request = client(app);
    try {
        const m = await account(request), p = (await request('/api/v1/payments', m.api_key, 'POST', { amount: '0.1' }, { 'idempotency-key': 'saved-testnet' })).body;
        const raw = await Wallet.createRandom().signTransaction({ to: p.settlement_wallet, value: 1n, gasLimit: 21000n, gasPrice: 1000000000n, nonce: 0, chainId: 11155111, type: 0 });
        await db.prepare('INSERT INTO sweeps(id,payment_id,raw_tx,tx_hash,status,amount,fee,created_at,amount_units) VALUES(?,?,?,?,?,?,?,?,?)').run('sweep', p.id, raw, Transaction.from(raw).hash, 'prepared', '0.0', '0.0', '2026-01-01', '1');
        await db.prepare("UPDATE payments SET status='sweeping' WHERE id=?").run(p.id);
        assert.equal((await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST')).status, 409);
        assert.equal(rpc.broadcasts.length, 0);
    }
    finally {
        await db.close();
    }
});
