import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Wallet, Transaction, parseEther, parseUnits } from 'ethers';
import { createApp } from '../src/app.js';
import { defaultTokens, erc20, marketPrices } from '../src/assets.js';
import { vault } from '../src/vault.js';
import { client } from './helpers/client.js';
const config = { dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), tokens: [defaultTokens[0]], confirmations: 3, bitcoinConfirmations: 3 };
const usdc = defaultTokens[0];
function mockChain() {
    const eth = new Map(), token = new Map(), confirmed = new Map(), receipts = new Map(), broadcasts = [];
    const key = address => address.toLowerCase();
    const provider = {
        getNetwork: async () => ({ chainId: 1n }), getBlockNumber: async () => 100,
        getBalance: async (address) => eth.get(key(address)) || 0n,
        getCode: async (address) => key(address) === key(usdc.contract) ? '0x1234' : '0x',
        getFeeData: async () => ({ gasPrice: 1000000000n }), getTransactionCount: async () => 0,
        call: async (tx) => {
            const call = erc20.parseTransaction({ data: tx.data });
            if (call.name === 'decimals')
                return erc20.encodeFunctionResult('decimals', [6]);
            if (call.name === 'transfer')
                return erc20.encodeFunctionResult('transfer', [true]);
            const source = typeof tx.blockTag === 'number' ? confirmed : token;
            return erc20.encodeFunctionResult('balanceOf', [source.get(key(call.args[0])) || 0n]);
        },
        estimateGas: async () => 50000n,
        broadcastTransaction: async (raw) => { broadcasts.push(raw); return {}; },
        getTransactionReceipt: async (hash) => receipts.get(hash) || null,
    };
    return { provider, eth, token, confirmed, receipts, broadcasts, key };
}
async function merchant(request, name = 'Store') {
    const response = await request('/api/admin/merchants', config.adminToken, 'POST', { name });
    assert.equal(response.status, 201);
    return response.body;
}
const payment = (request, m, body, id = 'order') => request('/api/v1/payments', m.api_key, 'POST', { ...body, ...(body.currency === 'USDC' ? { network: 'ethereum' } : {}) }, { 'idempotency-key': id });
function transferLog(p, destination, units) {
    const log = erc20.encodeEventLog('Transfer', [p.address, destination, units]);
    return { address: usdc.contract, ...log };
}
test('USDC precision, currency-aware idempotency, account isolation and true wallet holdings', async () => {
    const chain = mockChain();
    const { app, db } = await createApp({ ...config, provider: chain.provider, priceFeed: async () => ({ ETH: { usd: 2000, updated_at: '2026-11-05T00:00:00Z' }, USDC: { usd: 1, updated_at: '2026-11-05T00:00:00Z' } }) });
    const request = client(app);
    try {
        const m = await merchant(request), other = await merchant(request, 'Other');
        assert.notEqual(m.wallet, other.wallet);
        assert.equal((await request('/api/v1/wallet', 'wrong')).status, 401);
        const p = await payment(request, m, { currency: 'USDC', amount: '25.123456' });
        assert.equal(p.status, 201);
        assert.equal(p.body.currency, 'USDC');
        assert.equal(p.body.amount, '25.123456');
        assert.notEqual(p.body.address, m.wallet);
        assert.equal(p.body.settlement_wallet, m.wallet);
        assert.equal((await db.prepare('SELECT amount FROM payments').get()).amount, '25123456');
        assert.equal((await payment(request, m, { currency: 'USDC', amount: '25.123456' })).body.id, p.body.id);
        assert.equal((await payment(request, m, { currency: 'ETH', amount: '0.000000000025123456' })).status, 409);
        assert.equal((await payment(request, m, { currency: 'USDC', amount: '0.0000001' }, 'precision')).status, 400);
        assert.equal((await payment(request, m, { currency: 'UNKNOWN', amount: '1' }, 'unsupported')).status, 400);
        assert.equal((await request('/api/v1/payments/' + p.body.id, other.api_key)).status, 404);
        chain.eth.set(chain.key(m.wallet), parseEther('0.1'));
        chain.token.set(chain.key(m.wallet), 12000000n);
        chain.confirmed.set(chain.key(m.wallet), 10000000n);
        chain.token.set(chain.key(p.body.address), 25123456n);
        const path = '/api/v1/payments/' + p.body.id;
        assert.equal((await request(path, m.api_key)).body.status, 'paid');
        chain.confirmed.set(chain.key(p.body.address), 25123456n);
        assert.equal((await request(path, m.api_key)).body.status, 'paid');
        const wallet = (await request('/api/v1/wallet', m.api_key)).body;
        assert.equal(wallet.assets.find(a => a.symbol === 'USDC').balance, '12.0');
        assert.equal(wallet.assets.find(a => a.symbol === 'USDC').confirmed_balance, '10.0');
        assert.equal(wallet.assets.find(a => a.symbol === 'ETH').reference_value_usd, 200);
        assert.equal(wallet.assets.find(a => a.symbol === 'USDC').reference_value_usd, 12);
        assert.equal(wallet.reference_total_usd, null);
        assert.equal(wallet.valuation_complete, false);
        assert.ok(wallet.assets.filter(a => a.network === 'ethereum').every(a => a.logo && a.price_usd));
        const stored = await db.prepare('SELECT * FROM account_wallets WHERE merchant_id=?').get(m.id);
        assert.equal(new Wallet(vault(config.masterKey).decrypt(stored.key_cipher, 'account:' + m.id)).address, m.wallet);
        assert.equal(JSON.stringify(wallet).includes('key_cipher'), false);
        assert.equal((await request('/api/v1/wallet', other.api_key)).body.assets[1].balance, '0.0');
    }
    finally {
        await db.close();
    }
});
test('ERC-20 gas funding is durable and settlement uses the account wallet and a confirmed Transfer event', async () => {
    const chain = mockChain(), { app, db } = await createApp({ ...config, provider: chain.provider }), request = client(app);
    try {
        const m = await merchant(request), p = (await payment(request, m, { currency: 'USDC', amount: '25' })).body;
        const path = '/api/v1/payments/' + p.id;
        chain.token.set(chain.key(p.address), 25000000n);
        chain.confirmed.set(chain.key(p.address), 25000000n);
        let result = await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(result.status, 409);
        assert.match(result.body.error, /Add ETH on Ethereum/);
        assert.equal(chain.broadcasts.length, 0);
        chain.eth.set(chain.key(m.wallet), parseEther('0.01'));
        result = await request(path + '/fees', m.api_key);
        assert.equal(result.body.currency, 'USDC');
        assert.equal(result.body.platform_fee, '0.125');
        assert.equal(result.body.recipient_amount, '24.875');
        assert.equal(result.body.network_fee_currency, 'ETH');
        assert.equal(result.body.destination, m.wallet);
        result = await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(result.status, 409);
        const fundingRaw = chain.broadcasts[0], funding = Transaction.from(fundingRaw);
        assert.equal(funding.from, m.wallet);
        assert.equal(funding.to, p.address);
        assert.equal(funding.value, parseEther('0.00012'));
        await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(chain.broadcasts[1], fundingRaw);
        assert.equal((await db.prepare('SELECT count(*) n FROM gas_fundings').get()).n, 1);
        chain.eth.set(chain.key(p.address), funding.value);
        result = await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(result.status, 202);
        const raw = chain.broadcasts[2], tx = Transaction.from(raw), transfer = erc20.decodeFunctionData('transfer', tx.data);
        assert.equal(tx.to.toLowerCase(), usdc.contract.toLowerCase());
        assert.equal(tx.value, 0n);
        assert.equal(transfer[0], m.wallet);
        assert.equal(transfer[1], 24875000n);
        await request(path + '/sweep', m.api_key, 'POST');
        assert.equal(chain.broadcasts[3], raw);
        chain.receipts.set(tx.hash, { status: 1, blockNumber: 100, logs: [transferLog(p, m.wallet, 24875000n)] });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'broadcast');
        chain.receipts.set(tx.hash, { status: 1, blockNumber: 98, logs: [transferLog(p, m.wallet, 24875000n)] });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'confirmed');
        assert.equal((await request(path, m.api_key)).body.status, 'swept');
        assert.equal((await db.prepare('SELECT count(*) n FROM sweeps').get()).n, 1);
    }
    finally {
        await db.close();
    }
});
test('a mined token transaction without the expected transfer is never marked settled', async () => {
    const chain = mockChain(), { app, db } = await createApp({ ...config, provider: chain.provider }), request = client(app);
    try {
        const m = await merchant(request), p = (await payment(request, m, { currency: 'USDC', amount: '1' })).body, path = '/api/v1/payments/' + p.id;
        chain.token.set(chain.key(p.address), 1000000n);
        chain.confirmed.set(chain.key(p.address), 1000000n);
        chain.eth.set(chain.key(p.address), parseEther('0.001'));
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).status, 202);
        const tx = Transaction.from(chain.broadcasts[0]);
        chain.receipts.set(tx.hash, { status: 1, blockNumber: 98, logs: [] });
        assert.equal((await request(path + '/sweep', m.api_key, 'POST')).body.status, 'failed');
        assert.equal((await request(path, m.api_key)).body.status, 'sweep_failed');
    }
    finally {
        await db.close();
    }
});
test('background settlement finds confirmed ETH payments and reuses a signed transaction after an RPC failure', async () => {
    const chain = mockChain(), { app, db, settlements } = await createApp({ ...config, provider: chain.provider }), request = client(app);
    try {
        const m = await merchant(request), p = (await payment(request, m, { amount: '0.1' })).body;
        chain.eth.set(chain.key(p.address), parseEther('0.1'));
        const broadcast = chain.provider.broadcastTransaction;
        chain.provider.broadcastTransaction = async () => { throw Error('offline'); };
        await settlements.tick();
        assert.equal((await db.prepare('SELECT status FROM payments').get()).status, 'sweeping');
        const saved = await db.prepare('SELECT * FROM sweeps').get();
        chain.provider.broadcastTransaction = broadcast;
        await settlements.tick();
        await settlements.tick();
        assert.equal(chain.broadcasts[0], saved.raw_tx);
        const tx = Transaction.from(saved.raw_tx);
        assert.equal(tx.to, m.wallet);
        chain.receipts.set(tx.hash, { status: 1, blockNumber: 98 });
        await settlements.tick();
        await settlements.tick();
        assert.equal((await db.prepare('SELECT status FROM payments').get()).status, 'swept');
    }
    finally {
        await db.close();
    }
});
test('mainnet account wallets and payment metadata persist across restarts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fatropay-')), dbPath = join(directory, 'mainnet.sqlite');
    let db;
    try {
        const first = await createApp({ ...config, dbPath });
        db = first.db;
        const request = client(first.app), m = await merchant(request);
        const p = (await payment(request, m, { amount: '0.1' })).body;
        const address = (await first.wallets.get(m.id)).address;
        await db.close();
        const second = await createApp({ ...config, dbPath });
        db = second.db;
        assert.equal((await second.wallets.get(m.id)).address, address);
        assert.equal((await db.prepare('SELECT chain_id FROM payments').get()).chain_id, 1);
        assert.equal((await db.prepare('SELECT address FROM payments').get()).address, p.address);
    }
    finally {
        if (db?.open)
            await db.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
test('price feed batches and caches fresh data, rejects stale data, and recovers after outages', async () => {
    let now = Date.now(), calls = 0, outage = false;
    const prices = marketPrices([{ symbol: 'ETH', price_id: 'ethereum' }, { symbol: 'USDC', price_id: 'usd-coin' }], { now: () => now, fetcher: async () => {
            calls++;
            if (outage)
                throw Error('offline');
            return { ok: true, json: async () => ({ ethereum: { usd: 2000, last_updated_at: now / 1000 }, 'usd-coin': { usd: 1, last_updated_at: (now - 20 * 60000) / 1000 } }) };
        } });
    assert.equal((await prices()).ETH.usd, 2000);
    assert.equal((await prices()).USDC, null);
    await prices();
    assert.equal(calls, 1);
    now += 61000;
    outage = true;
    assert.equal((await prices()).ETH.usd, 2000);
    now += 600000;
    assert.deepEqual(await prices(), {});
    now += 16000;
    outage = false;
    assert.equal((await prices()).ETH.usd, 2000);
});
test('unavailable RPC or prices are shown as unavailable, and configured decimal mismatch is rejected', async () => {
    const noRpc = await createApp(config);
    try {
        const request = client(noRpc.app), m = await merchant(request), wallet = (await request('/api/v1/wallet', m.api_key)).body;
        assert.equal(wallet.reference_total_usd, null);
        assert.ok(wallet.assets.every(a => a.balance === null && a.price_usd === null));
    }
    finally {
        await noRpc.db.close();
    }
    const chain = mockChain();
    chain.provider.call = async () => erc20.encodeFunctionResult('decimals', [18]);
    const { app, db } = await createApp({ ...config, provider: chain.provider });
    try {
        const request = client(app), m = await merchant(request);
        const wallet = (await request('/api/v1/wallet', m.api_key)).body;
        assert.match(wallet.assets[1].error, /decimals/);
    }
    finally {
        await db.close();
    }
});
test('signup assigns a wallet without an external address and the dashboard serves its asset views', async () => {
    const { app, db } = await createApp(config), request = client(app);
    try {
        const signup = await request('/api/auth/register', '', 'POST', { email: 'wallet@example.com', password: 'a long testing passphrase', name: 'Wallet store' }, { 'content-type': 'application/json', 'x-fatropay-client': 'dashboard' });
        assert.equal(signup.status, 201);
        assert.ok(signup.body.wallet);
        const cookie = signup.headers['set-cookie'][0].split(';')[0];
        const dashboard = await request('/dashboard', '', 'GET', undefined, { cookie });
        assert.equal(dashboard.status, 200);
        for (const id of ['assets', 'portfolio', 'wallet-address', 'receive-assets', 'receive-back', 'copy-address', 'amount', 'reference', 'payment-result', 'rows'])
            assert.ok(dashboard.body.includes('id="' + id + '"'));
        assert.ok(dashboard.body.includes('name="usd_amount"'));
        assert.ok(!dashboard.body.includes('id="currency"'));
        for (const path of ['/icons.svg', '/icons.css', '/icons.js', '/wallet-assets.js', '/amount-format.js', '/app.js', '/style.css', '/tokens/eth.svg', '/tokens/usdc.svg', '/tokens/bnb.svg', '/tokens/btc.svg', '/tokens/token.svg', '/login', '/'])
            assert.equal((await request(path, '')).status, 200);
        const wallet = await request('/api/v1/wallet', '', 'GET', undefined, { authorization: '', cookie });
        assert.equal(wallet.body.address, signup.body.wallet);
        assert.equal(wallet.body.assets.length, 10);
    }
    finally {
        await db.close();
    }
});
test('gas sponsorship reserves nonces after a broadcast failure across different payments', async () => {
    const chain = mockChain(), { app, db } = await createApp({ ...config, provider: chain.provider }), request = client(app);
    try {
        const m = await merchant(request);
        chain.eth.set(chain.key(m.wallet), parseEther('0.1'));
        const first = (await payment(request, m, { currency: 'USDC', amount: '1' }, 'one')).body;
        const second = (await payment(request, m, { currency: 'USDC', amount: '1' }, 'two')).body;
        for (const p of [first, second]) {
            chain.token.set(chain.key(p.address), 1000000n);
            chain.confirmed.set(chain.key(p.address), 1000000n);
        }
        const broadcast = chain.provider.broadcastTransaction;
        chain.provider.broadcastTransaction = async () => { throw Error('timeout'); };
        assert.equal((await request('/api/v1/payments/' + first.id + '/sweep', m.api_key, 'POST')).status, 503);
        const saved = (await db.prepare('SELECT raw_tx FROM gas_fundings WHERE payment_id=?').get(first.id)).raw_tx;
        assert.equal(Transaction.from(saved).nonce, 0);
        chain.provider.broadcastTransaction = broadcast;
        await request('/api/v1/payments/' + second.id + '/sweep', m.api_key, 'POST');
        assert.equal(Transaction.from(chain.broadcasts[0]).nonce, 1);
        await request('/api/v1/payments/' + first.id + '/sweep', m.api_key, 'POST');
        assert.equal(chain.broadcasts[1], saved);
    }
    finally {
        await db.close();
    }
});
