import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transaction, parseEther, formatUnits } from 'ethers';
import { createApp } from '../src/app.js';
import { bitcoinRpc, btcSats } from '../src/bitcoin.js';
import { erc20, defaultTokens } from '../src/assets.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), tokens: [defaultTokens[0]], confirmations: 3, bitcoinConfirmations: 3 };
async function merchant(request, name = 'Store') {
    const result = await request('/api/admin/merchants', config.adminToken, 'POST', { name });
    assert.equal(result.status, 201);
    return result.body;
}
const create = (request, m, currency, amount, id = 'order') => request('/api/v1/payments', m.api_key, 'POST', { currency, amount, ...(currency === 'USDC' ? { network: 'ethereum' } : {}) }, { 'idempotency-key': id });
function evm(chainId) {
    const balances = new Map(), broadcasts = [], receipts = new Map();
    return { balances, broadcasts, receipts,
        getNetwork: async () => ({ chainId: BigInt(chainId) }), getBlockNumber: async () => 100,
        getBalance: async (address) => balances.get(address) || 0n,
        getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0,
        broadcastTransaction: async (raw) => { broadcasts.push(raw); return {}; }, getTransactionReceipt: async (hash) => receipts.get(hash) || null };
}
function core() {
    const addresses = new Map(), utxos = [], transactions = new Map(), broadcasts = [], calls = [], raws = new Map();
    let next = 1;
    const state = { chain: 'main', offline: false, tamper: false, fee: 0.00001 };
    const hash = raw => createHash('sha256').update(raw).digest('hex');
    const provider = { call: async (method, args = []) => {
            calls.push({ method, args });
            switch (method) {
                case 'getblockchaininfo': return { chain: state.chain, initialblockdownload: false };
                case 'getwalletinfo': return { descriptors: true, private_keys_enabled: true, scanning: false };
                case 'getnewaddress': {
                    const address = 'bc1q' + (next++).toString(16).padStart(40, '0');
                    addresses.set(address, args[0]);
                    return address;
                }
                case 'getaddressinfo': return { ismine: addresses.has(args[0]), scriptPubKey: '0014' + 'ab'.repeat(20) };
                case 'listunspent': return utxos.filter(row => args[2].includes(row.address));
                case 'estimatesmartfee': return { feerate: state.fee };
                case 'createrawtransaction': {
                    const raw = Buffer.from(JSON.stringify(args)).toString('hex');
                    raws.set(raw, { txid: hash(raw), vsize: 140, vin: args[0], vout: args[1].map(output => { const [address, value] = Object.entries(output)[0]; return { value, scriptPubKey: { address } }; }) });
                    return raw;
                }
                case 'signrawtransactionwithwallet': return { hex: args[0], complete: true };
                case 'decoderawtransaction': {
                    const decoded = structuredClone(raws.get(args[0]));
                    if (state.tamper)
                        decoded.vout[0].scriptPubKey.address = 'bc1qattacker';
                    return decoded;
                }
                case 'gettransaction': {
                    const tx = transactions.get(args[0]);
                    if (!tx)
                        throw Object.assign(Error('unknown'), { rpcCode: -5 });
                    return tx;
                }
                case 'sendrawtransaction': {
                    broadcasts.push(args[0]);
                    if (state.offline)
                        throw Error('offline');
                    const id = hash(args[0]);
                    transactions.set(id, transactions.get(id) || { confirmations: 0 });
                    return id;
                }
                default: throw Error('Unexpected RPC method ' + method);
            }
        } };
    const fund = (address, amount, confirmations = 3) => utxos.push({ txid: (utxos.length + 1).toString(16).padStart(64, '0'), vout: 0, address, amount, confirmations, spendable: true, safe: true });
    return { provider, addresses, utxos, transactions, broadcasts, calls, raws, state, fund };
}
for (const { network, chainId, symbol, logo } of [
    { network:'bsc', chainId:56, symbol:'BNB', logo:'/tokens/bnb.svg' },
    { network:'qie', chainId:1990, symbol:'QIEV3', logo:'/tokens/qie.png' }
]) {
    test(symbol + ' uses its own chain, account key and fee currency', async () => {
        const ethereum = evm(1), chain = evm(chainId);
        const { app, db, wallets } = await createApp({
            ...config, provider:ethereum, providers:{ [network]:chain },
            priceFeed:async () => ({ [symbol]:{ usd:600, updated_at:new Date().toISOString() } })
        }), request = client(app);
        try {
            const m = await merchant(request), account = (await request('/api/v1/merchant', m.api_key)).body;
            assert.notEqual(account.wallets.ethereum, account.wallets[network]);
            assert.notEqual((await wallets.signer(m.id)).privateKey, (await wallets.signer(m.id, network)).privateKey);
            const p = (await create(request, m, symbol, '0.1')).body, path = '/api/v1/payments/' + p.id;
            assert.equal(p.network, network);
            assert.equal(p.chain_id, chainId);
            assert.equal(p.settlement_wallet, account.wallets[network]);
            chain.balances.set(p.address, parseEther('0.1'));
            chain.balances.set(account.wallets[network], parseEther('2'));
            assert.equal((await request(path, m.api_key)).body.status, 'paid');
            const fees = (await request(path + '/fees', m.api_key)).body;
            assert.equal(fees.network_fee_currency, symbol);
            assert.equal(fees.network_fee, '0.000021');
            assert.equal(fees.network_fee_eth, undefined);
            assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 202);
            const tx = Transaction.from(chain.broadcasts[0]);
            assert.equal(tx.chainId, BigInt(chainId));
            assert.equal(tx.to, account.wallets[network]);
            assert.equal(ethereum.broadcasts.length, 0);
            chain.receipts.set(tx.hash, { status: 1, blockNumber: 98 });
            assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
            const row = (await request('/api/v1/wallet', m.api_key)).body.assets.find(a => a.symbol === symbol);
            assert.equal(row.balance, '2.0');
            assert.equal(row.reference_value_usd, 1200);
            assert.equal(row.address, account.wallets[network]);
            assert.equal(row.logo, logo);
        }
        finally {
            await db.close();
        }
    });
}
test('BSC testnet and a missing BSC connection cannot settle BNB', async () => {
    for (const bscProvider of [undefined, evm(97)]) {
        const { app, db } = await createApp({ ...config, bscProvider }), request = client(app);
        try {
            const m = await merchant(request), p = (await create(request, m, 'BNB', '1')).body;
            assert.equal((await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST')).status, 503);
            if (bscProvider)
                assert.equal(bscProvider.broadcasts.length, 0);
        }
        finally {
            await db.close();
        }
    }
});
test('BEP-20 settlement uses BNB gas sponsorship and the BSC token contract', async () => {
    const bsc = evm(56), contract = '0x1111111111111111111111111111111111111111';
    const tokenBalances = new Map();
    bsc.getCode = async (address) => address.toLowerCase() === contract ? '0x1234' : '0x';
    bsc.call = async (tx) => { const call = erc20.parseTransaction({ data: tx.data }); return erc20.encodeFunctionResult(call.name, call.name === 'decimals' ? [6] : call.name === 'transfer' ? [true] : [tokenBalances.get(call.args[0]) || 0n]); };
    bsc.estimateGas = async () => 50000n;
    const { app, db } = await createApp({ ...config, bscProvider: bsc, tokens: [{ symbol: 'TEST', name: 'Test token', network: 'bsc', decimals: 6, contract }] }), request = client(app);
    try {
        const m = await merchant(request), account = (await request('/api/v1/merchant', m.api_key)).body;
        const p = (await create(request, m, 'TEST', '10')).body, path = '/api/v1/payments/' + p.id;
        tokenBalances.set(p.address, 10000000n);
        bsc.balances.set(account.wallets.bsc, parseEther('0.01'));
        const quote = (await request(path + '/fees', m.api_key)).body;
        assert.equal(quote.network_fee_currency, 'BNB');
        assert.equal(quote.gas_topup_currency, 'BNB');
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 409);
        const gas = Transaction.from(bsc.broadcasts[0]);
        assert.equal(gas.from, account.wallets.bsc);
        assert.equal(gas.chainId, 56n);
        bsc.balances.set(p.address, gas.value);
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 202);
        const tx = Transaction.from(bsc.broadcasts[1]);
        assert.equal(tx.to, contract);
        assert.equal(tx.chainId, 56n);
        assert.equal(erc20.decodeFunctionData('transfer', tx.data)[0], account.wallets.bsc);
    }
    finally {
        await db.close();
    }
});
test('BTC gets separate mainnet addresses, uses eight decimals and selects only the payment UTXOs', async () => {
    const node = core(), { app, db } = await createApp({ ...config, bitcoinProvider: node.provider }), request = client(app);
    try {
        const m = await merchant(request), other = await merchant(request, 'Other');
        const p = await create(request, m, 'BTC', '0.01');
        assert.equal(p.status, 201);
        assert.equal(p.body.currency, 'BTC');
        assert.equal(p.body.network, 'bitcoin');
        assert.equal(p.body.chain_id, null);
        assert.match(p.body.address, /^bc1q/);
        assert.match(p.body.settlement_wallet, /^bc1q/);
        assert.notEqual(p.body.address, p.body.settlement_wallet);
        assert.equal((await create(request, m, 'BTC', '0.01000000')).body.id, p.body.id);
        assert.equal((await create(request, m, 'BTC', '0.000000001', 'precision')).status, 400);
        const path = '/api/v1/payments/' + p.body.id;
        assert.equal((await request(path, other.api_key)).status, 404);
        const op = (await create(request, other, 'BTC', '0.1')).body;
        node.fund(op.address, 0.1, 10);
        node.fund(p.body.address, 0.01, 2);
        assert.equal((await request(path, m.api_key)).body.status, 'confirming');
        assert.equal((await request(path + '/fees', m.api_key)).status, 409);
        node.utxos.find(u => u.address === p.body.address).confirmations = 3;
        const fees = (await request(path + '/fees', m.api_key)).body;
        assert.equal(fees.network_fee_currency, 'BTC');
        assert.equal(fees.network_fee, '0.00000142');
        assert.equal(fees.recipient_amount, '0.00994858');
        assert.equal(fees.platform_fee, '0.00005');
        assert.equal(fees.network_fee_eth, undefined);
        const settled = await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(settled.status, 202);
        const createCall = node.calls.find(c => c.method === 'createrawtransaction');
        assert.equal(createCall.args[0].length, 1);
        assert.equal(createCall.args[0][0].txid, node.utxos.find(u => u.address === p.body.address).txid);
        assert.deepEqual(createCall.args[1], [{ [p.body.settlement_wallet]: '0.00994858' }, { [p.body.address]: '0.00005' }]);
        const saved = await db.prepare('SELECT * FROM sweeps').get();
        assert.equal(saved.raw_tx, node.broadcasts[0]);
        assert.equal((await db.prepare('SELECT count(*) n FROM bitcoin_sweep_inputs').get()).n, 1);
        node.transactions.set(saved.tx_hash, { confirmations: 2 });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'broadcast');
        node.transactions.set(saved.tx_hash, { confirmations: 3 });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
        assert.equal((await request(path, m.api_key)).body.status, 'swept');
        node.fund(p.body.settlement_wallet, 0.00994858, 3);
        const wallet = (await request('/api/v1/wallet', m.api_key)).body, row = wallet.assets.find(a => a.symbol === 'BTC');
        assert.equal(row.balance, '0.00994858');
        assert.equal(row.address, p.body.settlement_wallet);
        assert.match(row.logo, /btc.svg/);
        assert.equal(wallet.wallets.find(w => w.id === 'bitcoin').address, p.body.settlement_wallet);
    }
    finally {
        await db.close();
    }
});
test('Bitcoin retry after a broadcast failure reuses the persisted signed transaction', async () => {
    const node = core(), { app, db, settlements } = await createApp({ ...config, bitcoinProvider: node.provider }), request = client(app);
    try {
        const m = await merchant(request), p = (await create(request, m, 'BTC', '0.01')).body;
        node.fund(p.address, 0.01, 3);
        node.state.offline = true;
        await settlements.tick();
        const saved = await db.prepare('SELECT * FROM sweeps').get();
        assert.ok(saved);
        assert.equal((await db.prepare('SELECT status FROM payments').get()).status, 'sweeping');
        node.state.offline = false;
        await settlements.tick();
        await settlements.tick();
        assert.equal(node.broadcasts[0], node.broadcasts[1]);
        assert.equal((await db.prepare('SELECT count(*) n FROM sweeps').get()).n, 1);
        node.transactions.set(saved.tx_hash, { confirmations: -1 });
        assert.equal((await request('/api/v1/payments/' + p.id + '/sweep', m.api_key, 'POST')).body.status, 'failed');
        assert.equal((await request('/api/v1/payments/' + p.id, m.api_key)).body.status, 'sweep_failed');
    }
    finally {
        await db.close();
    }
});
test('Bitcoin refuses testnets, unconfigured RPC, unavailable fee estimates, dust and modified destinations', async () => {
    for (const mode of ['missing', 'testnet', 'fees', 'dust', 'tamper']) {
        const node = core();
        if (mode === 'testnet')
            node.state.chain = 'signet';
        const { app, db } = await createApp({ ...config, bitcoinProvider: mode === 'missing' ? null : node.provider }), request = client(app);
        try {
            const m = await merchant(request), created = await create(request, m, 'BTC', mode === 'dust' ? '0.00001' : '0.01');
            if (['missing', 'testnet'].includes(mode)) {
                assert.equal(created.status, 503);
                assert.equal(node.addresses.size, 0);
                continue;
            }
            assert.equal(created.status, 201);
            const path = '/api/v1/payments/' + created.body.id;
            node.fund(created.body.address, mode === 'dust' ? 0.00001 : 0.01, 3);
            if (mode === 'fees')
                node.state.fee = null;
            if (mode === 'tamper')
                node.state.tamper = true;
            assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, mode === 'dust' ? 409 : 503);
            assert.equal(node.broadcasts.length, 0);
            assert.equal((await db.prepare('SELECT count(*) n FROM sweeps').get()).n, 0);
        }
        finally {
            await db.close();
        }
    }
});
test('network account addresses survive restarts and a changed token network is refused', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fatropay-networks-')), dbPath = join(directory, 'db.sqlite'), node = core();
    let db;
    try {
        let service = await createApp({ ...config, dbPath, bitcoinProvider: node.provider });
        db = service.db;
        let request = client(service.app);
        const m = await merchant(request), btc = (await create(request, m, 'BTC', '0.01')).body, bnb = (await create(request, m, 'BNB', '1', 'bnb')).body;
        await create(request, m, 'USDC', '1', 'usdc');
        await db.close();
        service = await createApp({ ...config, dbPath, bitcoinProvider: node.provider });
        db = service.db;
        request = client(service.app);
        const wallets = (await request('/api/v1/merchant', m.api_key)).body.wallets;
        assert.equal(wallets.bitcoin, btc.settlement_wallet);
        assert.equal(wallets.bsc, bnb.settlement_wallet);
        await db.close();
        await assert.rejects(async () => await createApp({ ...config, dbPath, tokens: [{ symbol: 'USDC', name: 'USD Coin', decimals: 6, network: 'bsc', contract: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' }] }), /original USDC token configuration/);
    }
    finally {
        if (db?.open)
            await db.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
test('Bitcoin RPC transport authenticates, uses a wallet endpoint and hides server credentials', async () => {
    let sent;
    const rpc = bitcoinRpc({ url: 'http://localhost:38332/wallet/fatropay', user: 'test-user', password: 'test-secret', fetcher: async (url, options) => { sent = { url, options }; return { ok: true, json: async () => ({ result: { chain: 'signet' } }) }; } });
    assert.deepEqual(await rpc.call('getblockchaininfo'), { chain: 'signet' });
    assert.equal(sent.options.headers.Authorization, 'Basic ' + Buffer.from('test-user:test-secret').toString('base64'));
    assert.equal(JSON.parse(sent.options.body).method, 'getblockchaininfo');
    assert.throws(() => bitcoinRpc({ url: 'http://localhost:38332', user: 'a', password: 'b' }), /wallet/);
    assert.equal(btcSats(0.00000001), 1n);
    assert.equal(btcSats('21000000'), 2100000000000000n);
    assert.throws(() => btcSats('21000001'));
    const bad = bitcoinRpc({ url: 'http://localhost:38332/wallet/fatropay', user: 'a', password: 'secret', fetcher: async () => { throw Error('secret'); } });
    await assert.rejects(() => bad.call('getwalletinfo'), error => !error.message.includes('secret') && error.status === 503);
});
test('wallet prices and valuations include native BTC and BNB alongside ETH', async () => {
    const node = core(), ethereum = evm(1), bsc = evm(56);
    const { app, db } = await createApp({ ...config, tokens: [], provider: ethereum, bscProvider: bsc, providers: { polygon: evm(137), avalanche: evm(43114) }, bitcoinProvider: node.provider,
        priceFeed: async () => Object.fromEntries(Object.entries({ ETH: 2000, BNB: 600, BTC: 30000, POL: 0.2, AVAX: 10 }).map(([symbol, usd]) => [symbol, { usd, updated_at: new Date().toISOString() }])) }), request = client(app);
    try {
        const m = await merchant(request), wallet = (await request('/api/v1/wallet', m.api_key)).body;
        const addresses = Object.fromEntries(wallet.wallets.map(w => [w.id, w.address]));
        ethereum.balances.set(addresses.ethereum, parseEther('1'));
        bsc.balances.set(addresses.bsc, parseEther('2'));
        node.fund(addresses.bitcoin, 0.01, 3);
        const funded = (await request('/api/v1/wallet', m.api_key)).body;
        assert.equal(funded.valuation_complete, false);
        assert.equal(funded.reference_total_usd, null);
        assert.equal(funded.assets.find(a => a.symbol === 'ETH').reference_value_usd, 2000);
        assert.equal(funded.assets.find(a => a.symbol === 'BNB').reference_value_usd, 1200);
        assert.equal(funded.assets.find(a => a.symbol === 'BTC').price_usd, 30000);
        assert.equal(funded.assets.find(a => a.symbol === 'BTC').reference_value_usd, 300);
        assert.equal(new Set(funded.wallets.filter(w => w.address).map(w => w.address)).size, 8);
    }
    finally {
        await db.close();
    }
});
