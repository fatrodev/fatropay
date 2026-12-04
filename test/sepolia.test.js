import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet, Transaction, keccak256, parseEther } from 'ethers';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';

const chainId = 11155111;
const config = { masterKey:'bb'.repeat(32), adminToken:'sepolia-test-'.repeat(4), environment:'sepolia', chainId };

const sandboxes = [
    { environment:'sepolia', chainId:11155111, assetId:'sepolia:ETH', explorer:'https://sepolia.etherscan.io/tx/' },
    { environment:'qietestnet', chainId:1983, assetId:'qietestnet:QIE', explorer:'https://testnet.qie.digital/tx/' }
];
for (const { environment, chainId, assetId, explorer } of sandboxes)
test(environment + ' checkout and withdrawals use the sandbox asset and sign on the correct chain', async () => {
    let rpcChain = chainId;
    const sent = [];
    const app = await createApp({ ...config, environment, chainId, dbPath:':memory:', feeBps:0, autoSweep:false,
        priceFeed:async () => ({ [assetId]:{ usd:2500, updated_at:new Date().toISOString() } }),
        provider:{
            getNetwork:async () => ({ chainId:rpcChain }), getBlockNumber:async () => 100,
            getBalance:async () => parseEther('3'), getFeeData:async () => ({ gasPrice:1000000000n }),
            estimateGas:async () => 21000n, getTransactionCount:async () => 0,
            getTransactionReceipt:async () => null, getTransaction:async () => null,
            broadcastTransaction:async raw => { sent.push(raw); return { hash:keccak256(raw) }; }
        }
    });
    const call = client(app.app), password = 'sepolia integration test password';
    try {
        const health = await call('/api/health', '');
        assert.equal(health.body.chain_id, chainId);
        assert.equal(health.body.testnet, true);
        assert.deepEqual(health.body.networks.map(network => network.id), [environment]);
        const registration = await call('/api/auth/register', '', 'POST', { name:'Sandbox shop', email:'sepolia@example.test', password },
            { 'content-type':'application/json', 'x-fatropay-client':'dashboard' });
        assert.equal(registration.status, 201);
        assert.match(registration.headers['set-cookie'][0], new RegExp('^fatropay_' + environment + '_session='));
        const headers = { authorization:'', cookie:registration.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':registration.body.csrf_token };
        const get = path => call(path, '', 'GET', undefined, headers);
        const post = (path, body, extra = {}) => call(path, '', 'POST', body, { ...headers, ...extra });
        const wallet = (await get('/api/v1/wallet')).body;
        assert.equal(wallet.wallets[0].address, registration.body.wallet);
        assert.deepEqual(wallet.assets.map(asset => asset.id), [assetId]);
        assert.equal((await post('/api/v1/payments', { asset_id:'ethereum:ETH', amount:'1' }, { 'idempotency-key':'mainnet' })).status, 400);
        const checkout = await post('/api/v1/checkout-sessions', { usd_cents:2500, allowed_asset_ids:[assetId] }, { 'idempotency-key':'sandbox' });
        assert.equal(checkout.status, 201);
        const session = await call(checkout.body.checkout_api.session_url, '');
        assert.equal(session.body.testnet, true);
        const [choice] = session.body.assets;
        assert.equal(choice.id, assetId);
        rpcChain = 1;
        assert.equal((await post('/api/v1/payments', { asset_id:assetId, amount:'1' }, { 'idempotency-key':'wrong-rpc' })).status, 503);
        rpcChain = chainId;
        const choiceResult = await call(checkout.body.checkout_api.select_url, '', 'POST', { asset_id:choice.id, price_units:choice.price_units });
        assert.equal(choiceResult.status, 200);
        const payment = await call(choiceResult.body.checkout_api.status_url, '');
        assert.equal(payment.body.testnet, true);
        assert.equal(payment.body.network, environment);
        const published = await post('/api/v1/checkout-builder/publish', {
            title:'Test checkout', usd_cents:1200, mode:'link', framework:'hosted', allowed_asset_ids:[assetId]
        });
        assert.equal(published.status, 200);
        const widget = await call('/api/checkout-widget/' + published.body.site.id, '');
        assert.equal(widget.body.testnet, true);
        const destination = Wallet.createRandom().address;
        const pin = '482706';
        assert.equal((await post('/api/v1/account/transaction-pin',{password,pin})).status,200);
        const quote = await post('/api/v1/withdrawals/quote', { asset_id:assetId, amount:'0.1', destination });
        assert.equal(quote.status, 201);
        const withdrawal = await post('/api/v1/withdrawals', { quote_id:quote.body.id, pin });
        assert.equal(withdrawal.status, 202);
        assert.equal(sent.length, 1);
        const transaction = Transaction.from(sent[0]);
        assert.equal(transaction.chainId, BigInt(chainId));
        assert.equal(transaction.to, destination);
        assert.ok(withdrawal.body.transaction_url.startsWith(explorer));
    } finally { await app.db.close(); }
});

test('database environment markers prevent reuse of mainnet or Sepolia data across modes', async () => {
    const dir = mkdtempSync(join(tmpdir(),'fatropay-sepolia-')), main = join(dir,'main.db'), testnet = join(dir,'sepolia.db');
    try {
        const mainApp = await createApp({ ...config, dbPath:main, environment:'mainnet', chainId:1, tokens:[] });
        await mainApp.db.close();
        await assert.rejects(createApp({ ...config, dbPath:main }), /marked sepolia/);
        const sandbox = await createApp({ ...config, dbPath:testnet });
        await sandbox.db.close();
        await assert.rejects(createApp({ ...config, dbPath:testnet, environment:'qietestnet', chainId:1983 }), /marked qietestnet/);
        await assert.rejects(createApp({ ...config, dbPath:testnet, environment:'mainnet', chainId:1 }), /not mainnet/);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});
