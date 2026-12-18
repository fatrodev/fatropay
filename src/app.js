import { checkoutFeeRate, savedPaymentFeeRate, savePaymentFeeRate } from './payment-fees.js';
import { installWalletSwaps } from './wallet-swaps.js';
import { canCheckReportedPayment } from './chain-utils.js';
import { installAssetSwaps } from './asset-swaps.js';
import { installQieSwaps } from './qie-swaps.js';
import { paymentQrSvg } from './qr.js';
import { installWalletTransactions } from './wallet-transactions.js';
import { installTokenDetails } from './token-details.js';
import { walletHistory } from './wallet-history.js';
import { walletDepositAlerts } from './wallet-deposit-alerts.js';
import { httpRpc } from './rpc.js';
import { emailAlerts } from './email-alerts.js';
import { twoFactorService } from './two-factor.js';
import { installInvoices } from './invoices.js';
import {adminTreasury, installAdminTreasuryRoutes} from './admin-treasury.js';
import {installBitcoinDiagnostics} from './bitcoin-diagnostics.js';
import {installAdminPayments} from './admin-payments.js';
import {installSupport} from './support.js';
import {installCheckoutBuilder} from './checkout-builder.js';
import {installPaymentRecovery} from './payment-recovery.js';
import {withdrawalService,installWithdrawalRoutes} from './withdrawals.js';
import { installTransferSchedules } from './transfer-schedules.js';
import { assistantAccountReply } from './assistant-account.js';
import {evmWithdrawalDriver} from './withdrawal-evm.js';
import {chainWithdrawalAdapter,coreWithdrawalAdapter} from './withdrawal-adapters.js';
import express from 'express';
import { databaseRateLimit } from './rate-limits.js';
import { installWorkerRoutes } from './workers.js';
import { sqliteDatabase } from './database.js';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Wallet, formatEther, formatUnits, getAddress, parseUnits } from 'ethers';
import { vault } from './vault.js';
import { installAuth } from './auth.js';
import { assetRegistry, amountUnits } from './assets.js';
import { walletStore } from './wallets.js';
import { settlement } from './settlement.js';
import { networks, mainnetNetworks, assetNetwork } from './networks.js';
import { bitcoinService } from './bitcoin.js';
import { installCheckout, checkoutState, paymentCheckoutApi } from './checkout.js';
import { installStellarCheckout } from './stellar-checkout.js';
import { installFiberCheckout } from './fiber-checkout.js';
import { installUsdCheckout } from './usd-checkout.js';
import { chainService } from './chain-service.js';
import { utxoDriver } from './utxo-driver.js';
import { solanaDriver } from './solana-driver.js';
import { tronDriver } from './tron-driver.js';
import { webhookService, installWebhookRoutes } from './webhooks.js';
const hash = x => createHash('sha256').update(x).digest('hex');
const fail = (status, message) => Object.assign(Error(message), { status });
function qieAppUrl(value) {
    if (!value) return null;
    const link = new URL(value);
    const qieHost = /(^|\.)(qiewallet\.me|qie\.digital)$/.test(link.hostname);
    if (!['qiewallet:', 'qie:', 'qiemobilewalletconnect:'].includes(link.protocol) && !(link.protocol === 'https:' && qieHost))
        throw Error('Use an official QIE Wallet mobile link');
    if (link.username || link.password || link.hash) throw Error('Invalid QIE Wallet mobile link');
    return link.href;
}
async function addColumn(db, table, name, definition) {
    if (!(await db.prepare(`PRAGMA table_info(${table})`).all()).some(column => column.name === name))
        await db.initializeSqliteSchema(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}
export async function createApp({ dbPath, environment = 'mainnet', masterKey, adminToken, provider, chainId = 1, confirmations = 12, feeBps = 50, minimumFeeCents = 0, secureCookies = false, tokens, bscProvider, bitcoinProvider, bitcoinConfirmations = 6, providers = {}, priceFeed = async () => ({}), priceHistory, priceHistorySource, qiePayoutContract, qieIdResolver, walletConnect, swapApiKey, changeNowApiKey, simpleSwapApiKey, changellyPrivateKey, swapsXyzApiKey, oneInchApiKey, uniswapApiKey, zeroXApiKey, rangoApiKey, swapKitApiKey, bridgersSourceFlag, cowSwapEnabled, liquidMeshApiKey, liquidMeshSigningKey, thorchainEnabled, now = Date.now, paymentTtlMinutes = 30, chainDrivers = {}, bitcoinBackend = 'core', bitcoinAlchemyRpc, bchRpc, solanaRpc, tronUrl, tronApiKey, webhookOptions = {}, database, cronSecret, autoSweep = true, trustProxy = false, sendAccountEmail, requireEmailVerification = Boolean(sendAccountEmail), draftCheckout, lookupSiteTxt, fiber, stellar, openRegistration = true }) {
    if (!Number.isInteger(paymentTtlMinutes) || paymentTtlMinutes < 5 || paymentTtlMinutes > 1440)
        throw Error('Payment TTL must be between 5 and 1440 minutes');
    if (!adminToken || adminToken.length < 32)
        throw Error('ADMIN_TOKEN must contain at least 32 characters');
    const payoutContract = qiePayoutContract ? getAddress(qiePayoutContract) : null;
    if (payoutContract === '0x0000000000000000000000000000000000000000') throw Error('QIE payout contract must be nonzero');
    const testnet = Boolean(networks[environment]?.testnet);
    if (environment !== 'mainnet' && !testnet) throw Error('Unknown Fatropay network environment');
    const primaryNetwork = testnet ? environment : 'ethereum';
    const primary = networks[primaryNetwork];
    if (chainId !== primary.chain_id)
        throw Error(primary.name + ' must use chain ID ' + primary.chain_id);
    const activeNetworks = testnet ? [primary] : mainnetNetworks;
    const networkLabel = environment === 'sepolia' ? 'Sepolia Testnet' : testnet ? primary.name : 'Mainnet';
    if (!Number.isInteger(bitcoinConfirmations) || bitcoinConfirmations < 1)
        throw Error('Invalid Bitcoin confirmation configuration');
    if (!Number.isInteger(confirmations) || confirmations < 1 || !Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000)
        throw Error('Invalid confirmation or fee configuration');
    if (!Number.isInteger(minimumFeeCents) || minimumFeeCents < 0 || minimumFeeCents > 10)
        throw Error('Minimum platform fee must be between 0 and 10 US cents');
    const assets = assetRegistry(tokens, environment), keys = vault(masterKey);
    let db = database;
    if (!db) {
        const { default: Database } = await import('better-sqlite3');
        const {pinMainnetDatabase,pinTestnetDatabase} = await import('./mainnet-store.js');
        const raw = new Database(dbPath ?? 'data/fatropay-' + environment + '.db');
        try {
            if (testnet) pinTestnetDatabase(raw, environment);
            else pinMainnetDatabase(raw);
        }
        catch (error) {
            raw.close();
            throw error;
        }
        db = sqliteDatabase(raw);
    }
    const storedEnvironment = (await db.prepare("SELECT value FROM app_meta WHERE key='environment'").get())?.value;
    if (storedEnvironment !== environment) throw Error('Database environment does not match ' + environment);
    await db.pragma('journal_mode = WAL');
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS merchants(id TEXT PRIMARY KEY,name TEXT,wallet TEXT,key_hash TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,merchant_id TEXT,reference TEXT,amount TEXT,address TEXT,key_cipher TEXT,status TEXT DEFAULT 'pending',created_at TEXT,idempotency TEXT,UNIQUE(merchant_id,idempotency));
    CREATE TABLE IF NOT EXISTS sweeps(id TEXT PRIMARY KEY,payment_id TEXT UNIQUE,raw_tx TEXT,tx_hash TEXT,status TEXT,amount TEXT,fee TEXT,created_at TEXT);`);
    await db.transaction(async () => {
        await addColumn(db, 'payments', 'expires_at', 'TEXT');
        await addColumn(db, 'payments', 'received_at', 'TEXT');
        await addColumn(db, 'payments', 'received_amount', 'TEXT');
        await addColumn(db, 'payments', 'confirmed_received_amount', 'TEXT');
        await addColumn(db, 'payments', 'checkout_token', 'TEXT');
        await db.initializeSqliteSchema('CREATE UNIQUE INDEX IF NOT EXISTS checkout_token_idx ON payments(checkout_token)');
        for (const p of await db.prepare('SELECT id,created_at FROM payments WHERE checkout_token IS NULL').all()) {
            await db.prepare('UPDATE payments SET checkout_token=?,expires_at=? WHERE id=?').run(randomBytes(24).toString('hex'), new Date(Date.parse(p.created_at) + paymentTtlMinutes * 60000).toISOString(), p.id);
        }
        await addColumn(db, 'payments', 'chain_id', 'INTEGER');
        await addColumn(db, 'payments', 'network', "TEXT NOT NULL DEFAULT 'ethereum'");
        await addColumn(db, 'payments', 'currency', "TEXT NOT NULL DEFAULT 'ETH'");
        await addColumn(db, 'payments', 'token_contract', 'TEXT');
        await addColumn(db, 'payments', 'token_decimals', 'INTEGER NOT NULL DEFAULT 18');
        await addColumn(db, 'payments', 'settlement_error', 'TEXT');
        await addColumn(db, 'sweeps', 'amount_units', 'TEXT');
    })();
    const assetFor = p => {
        const asset = assets.find(a => a.symbol === p.currency && a.network === p.network);
        if (!asset || asset.network !== p.network || asset.contract !== p.token_contract || asset.decimals !== p.token_decimals || asset.chain_id !== p.chain_id)
            throw fail(503, `Restore the original ${p.currency} token configuration to access existing payments`);
        return asset;
    };
    try {
        for (const p of await db.prepare('SELECT DISTINCT currency,token_contract,token_decimals,network,chain_id FROM payments').all())
            assetFor(p);
    }
    catch (error) {
        await db.close();
        throw error;
    }
    const wallets = await walletStore(db, keys, activeNetworks, primaryNetwork);
    const chainProviders = testnet ? { [primaryNetwork]:provider || providers[primaryNetwork] } :
        { ...providers, ethereum:provider || providers.ethereum, bsc:bscProvider || providers.bsc };
    const rpc = async (network = primaryNetwork) => {
        const config = networks[network], selected = chainProviders[network];
        if (!activeNetworks.includes(config) || config.family !== 'evm')
            throw fail(503, 'Unsupported EVM network');
        if (!selected)
            throw fail(503, `Set ${config.rpc_env} to enable ${config.name}`);
        if (Number((await selected.getNetwork()).chainId) !== config.chain_id)
            throw fail(503, `RPC chain does not match ${config.name}`);
        return selected;
    };
    const coreBitcoin = testnet ? null : await bitcoinService({ db, provider: bitcoinProvider, confirmations: bitcoinConfirmations, feeBps, asset: assets.find(a => a.symbol === 'BTC') });
    const services = {};
    const drivers = testnet ? {} : { bitcoincash: utxoDriver({ network: 'bitcoincash', rpc: bchRpc, confirmations: bitcoinConfirmations, db }), solana: solanaDriver({ rpc: solanaRpc }), tron: tronDriver({ url: tronUrl, apiKey: tronApiKey, now }), ...chainDrivers };
    if (!testnet && (bitcoinBackend === 'alchemy' || chainDrivers.bitcoin))
        drivers.bitcoin = chainDrivers.bitcoin || utxoDriver({ network: 'bitcoin', rpc: bitcoinAlchemyRpc, confirmations: bitcoinConfirmations, db });
    for (const [id, driver] of Object.entries(drivers))
        services[id] = await chainService({ network: networks[id], db, keys, driver, assetFor, feeBps });
    services.bitcoin ||= coreBitcoin;
    const bitcoin = services.bitcoin;
    const chainEnabled = id => activeNetworks.includes(networks[id]) && (networks[id].family === 'evm' ? !!chainProviders[id] : !!chainDrivers[id] || (id === 'bitcoin' ? (bitcoinBackend === 'alchemy' ? !!bitcoinAlchemyRpc : !!bitcoinProvider) : id === 'bitcoincash' ? !!bchRpc : id === 'solana' ? !!solanaRpc : !!tronUrl));
    const assignedWallet = async (merchantId, network) => {
        if (network === 'qie' && !chainEnabled(network)) return null;
        if (networks[network].family === 'evm') return (await wallets.get(merchantId, network)).address;
        return (await services[network].storedWallet(merchantId))?.address ?? null;
    };
    const alerts = await emailAlerts(db, { sendAccountEmail, now });
    const settlements = await settlement({ db, keys, wallets, rpc, assetFor, confirmations, feeBps, bitcoin, services, now, alerts, payoutContract });
    const evmWithdrawals=evmWithdrawalDriver({db,rpc,confirmations});
    const withdrawalAdapters=new Map();
    const accountFor=async(merchantId,network,source)=>{
            if(networks[network].family==='evm'){
                const wallet=await wallets.owned(merchantId,network,source);
                return {...wallet,merchant_id:merchantId,secret:async()=>(await wallets.signer(merchantId,network,wallet.address)).privateKey};
            }
            const wallet=await services[network].accountWallet(merchantId);
            if(source && source!==wallet.address) throw fail(400,'Choose a wallet address owned by this account on the selected network.');
            return {...wallet,merchant_id:merchantId,secret:async()=>drivers[network]?keys.decrypt(wallet.key_cipher,`chain-account:${merchantId}:${network}`):'bitcoin-core'};
        };
    const withdrawalAdapter=asset=>{
            if(networks[asset.network].family==='evm')return evmWithdrawals;
            if(!withdrawalAdapters.has(asset.network))withdrawalAdapters.set(asset.network,drivers[asset.network]?chainWithdrawalAdapter(drivers[asset.network]):coreWithdrawalAdapter(coreBitcoin));
            return withdrawalAdapters.get(asset.network);
        };
    const twoFactor = await twoFactorService(db, keys, now);
    const withdrawals=await withdrawalService({db,assets,now,alerts,payoutContract,
        checkFunding:async(merchant,network)=>{
            if(networks[network].family==='evm'){
                const records=await db.prepare('SELECT f.tx_hash FROM gas_fundings f JOIN payments p ON p.id=f.payment_id WHERE p.merchant_id=? AND p.network=?').all(merchant,network);
                if(records.length){const provider=await rpc(network);for(const record of records){const receipt=await provider.getTransactionReceipt(record.tx_hash);if(!receipt||!Number.isInteger(receipt.blockNumber)||(await provider.getBlockNumber())-receipt.blockNumber+1<confirmations)throw fail(409,'Settlement gas funding is still pending. Wait for it to confirm before withdrawing.');}}
            }else if(['solana','tron'].includes(network)){
                const driver=drivers[network];
                const records=await db.prepare('SELECT o.hash,o.meta FROM chain_operations o JOIN payments p ON p.id=o.payment_id WHERE p.merchant_id=? AND p.network=?').all(merchant,network);
                if(network==='solana')for(const row of await db.prepare("SELECT s.tx_hash AS hash,m.meta FROM sweeps s JOIN payments p ON p.id=s.payment_id JOIN chain_sweep_meta m ON m.payment_id=p.id WHERE p.merchant_id=? AND p.network=? AND p.token_contract IS NOT NULL AND s.status IN ('prepared','broadcast')").all(merchant,network))records.push(row);
                for(const record of records){const state=await driver.status(record.hash,{...JSON.parse(record.meta),withdrawal:true});if(!['success','failed'].includes(state))throw fail(409,'A settlement fee transaction is still pending or needs review. Resolve it before withdrawing.');}
            }
        },
        account:accountFor,
        adapter:withdrawalAdapter,
    });
    const safe = async (p) => {
        const asset = assetFor(p);
        const paymentFeeBps = await savedPaymentFeeRate(db,p.id,feeBps);
        const saved = await db.prepare('SELECT id,payment_id,status,tx_hash,amount,amount_units,fee,raw_tx FROM sweeps WHERE payment_id=?').get(p.id);
        const settled = saved ? { id: saved.id, payment_id: saved.payment_id, status: saved.status, transaction_hash: saved.tx_hash, amount: saved.amount, amount_units: saved.amount_units, network_fee: saved.fee, destination: assetNetwork(asset).family === 'evm' ? settlements.sweepDestination(saved.raw_tx, asset) : await assignedWallet(p.merchant_id, asset.network) } : null;
        return { settlement: settled, id: p.id, expires_at: p.expires_at, checkout_status: checkoutState(p, now()), checkout_url: '/pay/' + p.checkout_token, merchant_id: p.merchant_id, reference: p.reference, amount: formatUnits(p.amount, asset.decimals),
            checkout_api: paymentCheckoutApi(p.checkout_token), address: p.address, status: p.status, created_at: p.created_at, currency: asset.symbol, asset_id: asset.id, token_contract: asset.contract,
            token_decimals: asset.decimals, logo: asset.logo, chain_id: asset.chain_id, network: asset.network, network_name: asset.network_name, settlement_error: p.settlement_error,
            settlement_wallet: await assignedWallet(p.merchant_id, asset.network),
            fee_bps: paymentFeeBps, platform_fee: formatUnits(BigInt(p.amount) * BigInt(paymentFeeBps) / 10000n, asset.decimals),
            ...(asset.symbol === 'ETH' ? { platform_fee_eth: formatEther(BigInt(p.amount) * BigInt(paymentFeeBps) / 10000n) } : {}) };
    };
    const webhooks = await webhookService({ db, keys, now, ...webhookOptions });
    const app = express();
    app.disable('x-powered-by');
    if (trustProxy)
        app.set('trust proxy', 1);
    const publicWalletConnect = !testnet && /^[a-f0-9]{32}$/i.test(walletConnect?.projectId || '') ? {
        project_id:walletConnect.projectId,
        wallet_url:qieAppUrl(walletConnect.walletUrl || 'qiemobilewalletconnect://wc'),
        wallet_resume_url:'qiemobilewalletconnect://',
        wallet_open_url:qieAppUrl(walletConnect.walletOpenUrl)
    } : null;
    const walletPolicy = publicWalletConnect
        ? "; connect-src 'self' wss://relay.walletconnect.com https://relay.walletconnect.com wss://relay.walletconnect.org https://relay.walletconnect.org https://rpc.walletconnect.org https://echo.walletconnect.com https://pulse.walletconnect.org; frame-src 'self' https://verify.walletconnect.com https://verify.walletconnect.org"
        : '';
    app.use((req, res, next) => {
        const walletPage = ['/login', '/login.html', '/dashboard', '/dashboard.html'].includes(req.path);
        res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'" + (walletPage ? walletPolicy : '') });
        if (req.path.startsWith('/api'))
            res.set('Cache-Control', 'no-store');
        next();
    });
    app.get('/api/auth/qie/mobile', (req, res) => res.json(publicWalletConnect || {}));
    const parseJson = express.json({ limit: '16kb' });
    const parseCheckoutDraft = express.json({ limit: '512kb' });
    const parseSwapAuthorization = express.json({ limit: '96kb' });
    app.use((req, res, next) => {
        if (req.method === 'POST' && ['/api/v1/qie-swaps/authorize', '/api/v1/wallet-swaps/authorize'].includes(req.path))
            return parseSwapAuthorization(req, res, next);
        const parser = req.method === 'POST' && ['/api/v1/checkout-builder/draft', '/api/v1/checkout-builder/chats', '/api/v1/invoices', '/api/v1/fiber-checkout'].includes(req.path) ? parseCheckoutDraft : parseJson;
        parser(req, res, next);
    });
    app.use((req, res, next) => {
        if (!['GET', 'HEAD'].includes(req.method) && (req.body != null && (typeof req.body !== 'object' || Array.isArray(req.body))))
            return next(fail(400, 'JSON object required'));
        req.body ??= {};
        next();
    });
    const buckets = new Map();
    const cleanup = setInterval(() => {
        for (const [key, bucket] of buckets)
            if (bucket.until < Date.now())
                buckets.delete(key);
    }, 60000);
    cleanup.unref();
    app.use('/api', async (req, res, next) => {
        if (req.path.startsWith('/cron/'))
            return next();
        if (db.dialect === 'postgres') {
            if (!await databaseRateLimit(db, 'api', req.ip, 120, 60000))
                return res.status(429).json({ error: 'Rate limit exceeded; retry in one minute' });
            return next();
        }
        let bucket = buckets.get(req.ip);
        if (!bucket || bucket.until < Date.now()) {
            bucket = { count: 0, until: Date.now() + 60000 };
            buckets.set(req.ip, bucket);
        }
        if (++bucket.count > 120)
            return res.status(429).json({ error: 'Rate limit exceeded; retry in one minute' });
        next();
    });
    const sameSecret = (left, right) => timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)));
    const hasAdminToken = req => sameSecret(req.headers.authorization || '', `Bearer ${adminToken}`);
    const signAdminSession = expires => createHmac('sha256', adminToken)
        .update(`fatropay-admin-session-v1:${expires}`).digest('hex');
    const admin = (req, res, next) => {
        const session = /^Bearer fp_admin_(\d{1,16})\.([a-f0-9]{64})$/.exec(req.headers.authorization || '');
        if (hasAdminToken(req) || (session && Number(session[1]) > now() && sameSecret(session[2], signAdminSession(session[1]))))
            return next();
        next(fail(401, 'Invalid or expired admin credentials'));
    };
    app.post('/api/admin/session', (req, res) => {
        if (!hasAdminToken(req))
            throw fail(401, 'Invalid admin token');
        const expires = now() + 60 * 60 * 1000;
        res.json({token:`fp_admin_${expires}.${signAdminSession(expires)}`});
    });
    const { requireSession,reauthenticate,requireTransactionPin,authorizeTransaction } = await installAuth(app, db, { secureCookies, pinKey:masterKey, wallets, sendAccountEmail, requireEmailVerification, twoFactor, alerts, now, activeNetworks, primaryNetwork, openRegistration, qieIdResolver, cookieName:testnet ? 'fatropay_' + environment + '_session' : undefined, keyPrefix:testnet ? 'fp_test_' : undefined });
    twoFactor.routes(app, { requireSession, reauthenticate, authorizeTransaction, alerts });
    installQieSwaps(app, { requireSession, authorizeTransaction, keys, enabled:!testnet, now, withdrawals, accountFor, assets, managedEnabled:chainEnabled('qie') });
    installWalletSwaps(app, { requireSession, authorizeTransaction, withdrawals, keys, enabled:!testnet, assets, chainEnabled, accountFor, oneInchApiKey, uniswapApiKey, zeroXApiKey, rangoApiKey, swapKitApiKey, bridgersSourceFlag, cowSwapEnabled, liquidMeshApiKey, liquidMeshSigningKey, rpc, thorchainEnabled, now });
    const changellyFunding = installAssetSwaps(app, { db, withdrawals, requireSession, requireTransactionPin, enabled:!testnet, assets, chainEnabled, accountFor, masterKey, apiKey:swapApiKey, changeNowApiKey, simpleSwapApiKey, changellyPrivateKey, swapsXyzApiKey, now });
    const auth = async (req, res, next) => {
        if (!req.headers.authorization)
            return await requireSession(req, res, next);
        req.merchant = await db.prepare('SELECT * FROM merchants WHERE key_hash=?').get(hash((req.headers.authorization || '').replace(/^Bearer /, '')));
        return req.merchant ? next() : next(fail(401, 'Invalid merchant API key'));
    };
    const payment = async (req) => {
        const p = await db.prepare('SELECT * FROM payments WHERE id=? AND merchant_id=?').get(req.params.id, req.merchant.id);
        if (!p)
            throw fail(404, 'Payment not found');
        return p;
    };
    app.get('/api/health', (req, res) => res.json({ name: 'Fatropay', database: db.dialect, network: networkLabel, testnet, chain_id: chainId, rpc_configured: !!chainProviders[primaryNetwork], networks: activeNetworks.map(n => ({ ...n, configured: chainEnabled(n.id) })), currencies: assets.map(a => a.symbol) }));
    app.post('/api/admin/merchants', admin, async (req, res) => {
        let wallet = null;
        if (req.body.wallet) {
            try {
                wallet = getAddress(req.body.wallet);
                if (wallet === '0x0000000000000000000000000000000000000000')
                    throw Error();
            }
            catch {
                throw fail(400, 'Valid nonzero EVM wallet required');
            }
        }
        if (typeof req.body.name !== 'string' || !req.body.name.trim() || req.body.name.length > 100)
            throw fail(400, 'Merchant name required (max 100 characters)');
        const id = randomUUID(), apiKey = `${testnet ? 'fp_test_' : 'fp_live_'}${randomBytes(32).toString('hex')}`;
        await db.transaction(async () => {
            await db.prepare('INSERT INTO merchants VALUES(?,?,?,?)').run(id, req.body.name.trim(), wallet, hash(apiKey));
            for (const network of activeNetworks.filter(network => network.family === 'evm'))
                await wallets.get(id, network.id);
        })();
        res.status(201).json({ id, name: req.body.name.trim(), wallet: (await wallets.get(id, primaryNetwork)).address, api_key: apiKey });
    });
    app.get('/api/v1/merchant', auth, async (req, res) => res.json({ id: req.merchant.id, name: req.merchant.name, wallet: (await wallets.get(req.merchant.id, primaryNetwork)).address, wallets: Object.fromEntries(await Promise.all(activeNetworks.map(async (n) => [n.id, await assignedWallet(req.merchant.id, n.id)]))), fee_bps: feeBps, minimum_fee_usd_cents: minimumFeeCents }));
    app.get('/api/v1/assets', auth, (req, res) => res.json({ chain_id: chainId, network: networkLabel, networks: activeNetworks, checkout_duration_minutes: paymentTtlMinutes, fee_bps: feeBps, minimum_fee_usd_cents: minimumFeeCents, data: assets.map(asset => ({ ...asset, enabled:chainEnabled(asset.network) })) }));
    const getQuotes = async (merchantId) => {
        let prices = {};
        try {
            prices = await priceFeed();
        }
        catch { /* Unavailable prices cannot create USD quotes. */ }
        const at = now();
        return { merchant_id: merchantId, fee_bps: feeBps, testnet, data: assets.map(asset => {
                const price = prices[asset.id] || prices[asset.symbol], updated = Date.parse(price?.updated_at);
                const fresh = Number.isFinite(updated) && updated > at - 600000 && updated <= at + 60000;
                return { ...asset, enabled: chainEnabled(asset.network), price_usd: fresh && Number.isFinite(price?.usd) && price.usd > 0 ? price.usd : null, price_updated_at: fresh ? price.updated_at : null };
            }) };
    };
    app.get('/api/v1/quotes', auth, async (req, res) => res.json(await getQuotes(req.merchant.id)));
    app.get('/api/v1/wallet/bitcoin-status',requireSession,async(req,res)=>{
        if (testnet) throw fail(404, 'Bitcoin is unavailable in testnet mode');
        const wallet=await services.bitcoin.accountWallet(req.merchant.id);
        const service=drivers.bitcoin||coreBitcoin;
        if(!service.confirmationDetails)throw fail(503,'Bitcoin confirmation diagnostics are unavailable for this provider');
        res.json(await service.confirmationDetails(wallet.address));
    });
    async function walletView(merchantId, matchesAsset = () => true) {
        let prices = {};
        try {
            prices = await priceFeed();
        }
        catch { /* Balances still load during a price outage. */ }
        const wallet = await wallets.get(merchantId, primaryNetwork), data = await Promise.all(assets.filter(matchesAsset).map(async (asset) => {
            const row = { ...asset, configured:chainEnabled(asset.network), address: await assignedWallet(merchantId, asset.network), explorer: assetNetwork(asset).explorer, balance: null, confirmed_balance: null, available_balance: null, confirmations_required:['bitcoin','bitcoincash'].includes(asset.network)?bitcoinConfirmations:assetNetwork(asset).family==='evm'?confirmations:1, price_usd: (prices[asset.id] || prices[asset.symbol])?.usd ?? null,
                price_updated_at: (prices[asset.id] || prices[asset.symbol])?.updated_at ?? null, reference_value_usd: null, error: null };
            try {
                if (assetNetwork(asset).family !== 'evm')
                    row.address = (await services[asset.network].accountWallet(merchantId)).address;
                const b = await settlements.balances(row.address, asset);
                row.balance = formatUnits(b.latest, asset.decimals);
                row.confirmed_balance = formatUnits(b.confirmed, asset.decimals);
                row.available_balance = assetNetwork(asset).family === 'evm' ? row.balance : formatUnits(b.available ?? b.confirmed,asset.decimals);
                if (Number.isFinite(row.price_usd) && row.price_usd > 0) {
                    const value = Number(row.balance) * row.price_usd;
                    row.reference_value_usd = Number.isFinite(value) ? value : null;
                }
                else {
                    row.price_usd = null;
                    if (b.latest === 0n) row.reference_value_usd = 0;
                }
            }
            catch (error) {
                row.error = error.status ? error.message : 'Balance unavailable; retry shortly';
            }
            if (assetNetwork(asset).family === 'evm') {
                const previous = await wallets.legacy(merchantId, asset.network);
                if (previous) {
                    row.legacy_wallet = { address:previous.address, balance:null, available_balance:null };
                    try {
                        const amounts = await settlements.balances(previous.address, asset);
                        row.legacy_wallet.balance = row.legacy_wallet.available_balance = formatUnits(amounts.latest, asset.decimals);
                    } catch { /* A legacy RPC lookup must not hide the primary wallet. */ }
                }
            }
            return row;
        }));
        const valued = data.filter(asset => Number.isFinite(asset.reference_value_usd));
        const complete = valued.length === data.length;
        return { address: wallet.address, chain_id: chainId, network: networkLabel, testnet, wallets: await Promise.all(activeNetworks.map(async (n) => ({ ...n, address: await assignedWallet(merchantId, n.id) }))), custody: 'server-managed',
            valuation: testnet ? 'Sample USD valuation for test assets.' : 'Estimated USD market value. Actual settlement amounts and network fees are denominated in the asset’s native units.',
            reference_total_usd: complete || valued.length ? valued.reduce((sum, asset) => sum + asset.reference_value_usd, 0) : null,
            valuation_complete: complete, assets: data };
    }
    app.get('/api/v1/wallet/receive-balance/:asset', requireSession, async (req,res) => {
        const asset = assets.find(item => item.id === req.params.asset && chainEnabled(item.network));
        if (!asset) throw fail(404,'Receiving asset unavailable');
        const address = await assignedWallet(req.merchant.id,asset.network);
        const amounts = await settlements.balances(address,asset);
        const balance = formatUnits(amounts.latest,asset.decimals), confirmed_balance = formatUnits(amounts.confirmed,asset.decimals);
        res.set('Cache-Control','no-store').json({balance,confirmed_balance,
            available_balance:assetNetwork(asset).family === 'evm' ? balance : formatUnits(amounts.available ?? amounts.confirmed,asset.decimals)});
    });
    app.get('/api/v1/wallet/receive/:network/qr.svg', requireSession, async (req, res) => {
        const network = activeNetworks.find(candidate => candidate.id === req.params.network);
        if (!network) throw fail(404, 'Receiving network not found');
        const address = await assignedWallet(req.merchant.id, network.id);
        if (!address) throw fail(404, 'Receiving address unavailable');
        res.type('image/svg+xml').send(paymentQrSvg(address));
    });
    const walletActivity = walletHistory({ db, assignedWallet, legacyWallet:async (merchant, network) => (await wallets.legacy(merchant, network))?.address, rpc, bitcoinProvider:bitcoinBackend === 'core' ? bitcoinProvider : null,
        bitcoinIndex:bitcoinAlchemyRpc, bchIndex:bchRpc, solanaRpc, tronRpc:httpRpc(tronUrl,{headers:tronApiKey ? {'TRON-PRO-API-KEY':tronApiKey} : {}}),
        confirmations, bitcoinConfirmations, now });
    installWalletTransactions(app, { db, requireSession, assets, chainEnabled, walletActivity, assignedWallet, withdrawals });
    installTokenDetails(app, { db, requireSession, assets, priceHistory, priceHistorySource, walletActivity, assignedWallet, sweepDestination:settlements.sweepDestination });
    app.get('/api/v1/wallet',auth,async(req,res)=>res.json(await walletView(req.merchant.id)));
    app.get('/api/v1/payments', auth, async (req, res) => res.json({ data: await Promise.all((await db.prepare('SELECT * FROM payments WHERE merchant_id=? ORDER BY created_at DESC LIMIT 100').all(req.merchant.id)).map(safe)) }));
    const createPayment = (merchant, body, idem, expiresAt, quotedRate) => db.serialized(`payment:${merchant.id}:${idem}`, () => createPaymentLocked(merchant, body, idem, expiresAt, quotedRate));
    const createPaymentLocked = async (merchant, body, idem, expiresAt, quotedRate) => {
        const currency = body.currency ?? 'ETH';
        const matches = assets.filter(a => a.symbol === currency && (!body.network || a.network === body.network));
        const asset = body.asset_id ? assets.find(a => a.id === body.asset_id) : matches.length === 1 ? matches[0] : null;
        if (!asset)
            throw fail(400, matches.length > 1 ? 'network is required for a currency supported on multiple networks' : 'Unsupported asset or network');
        if (body.asset_id && ((body.currency && body.currency !== asset.symbol) || (body.network && body.network !== asset.network)))
            throw fail(400, 'Asset ID does not match currency and network');
        const amount = amountUnits(body.amount, asset).toString(), reference = body.reference ?? '';
        if (typeof reference !== 'string' || reference.length > 200)
            throw fail(400, 'Invalid reference');
        if (!idem || idem.length > 128)
            throw fail(400, 'Idempotency-Key required (max 128 characters)');
        const prior = await db.prepare('SELECT * FROM payments WHERE merchant_id=? AND idempotency=?').get(merchant.id, idem);
        if (prior) {
            if (prior.amount !== amount || prior.reference !== reference || prior.currency !== asset.symbol || prior.network !== asset.network)
                throw fail(409, 'Idempotency key reused with different request');
            return { payment: await safe(prior), created: false };
        }
        const id = randomUUID();
        let address, cipher;
        if (assetNetwork(asset).family !== 'evm') {
            const service = services[asset.network];
            if (service.paymentIdentity) {
                const identity = await service.paymentIdentity(merchant.id, id);
                address = identity.address;
                cipher = identity.cipher;
            }
            else {
                await service.accountWallet(merchant.id);
                address = await service.paymentAddress(id);
                cipher = 'bitcoin-core';
            }
            // Recheck after RPC awaits so simultaneous idempotent requests cannot create two payments.
            const raced = await db.prepare('SELECT * FROM payments WHERE merchant_id=? AND idempotency=?').get(merchant.id, idem);
            if (raced) {
                if (raced.amount !== amount || raced.reference !== reference || raced.currency !== asset.symbol || raced.network !== asset.network)
                    throw fail(409, 'Idempotency key reused with different request');
                return { payment: await safe(raced), created: false };
            }
        }
        else {
            if (testnet || asset.network === 'qie') await rpc(asset.network);
            const w = Wallet.createRandom();
            address = w.address;
            cipher = keys.encrypt(w.privateKey, `${merchant.id}:${id}`);
        }
        let paymentRate = quotedRate ?? feeBps;
        if (quotedRate === undefined && minimumFeeCents) {
            const quote = (await getQuotes(merchant.id)).data.find(entry => entry.id === asset.id);
            if (quote?.price_usd > 0 && quote.price_usd <= 1e12) {
                const priceUnits = parseUnits(quote.price_usd.toFixed(18), 18);
                const valueCents = BigInt(amount) * priceUnits * 100n / 10n ** BigInt(18 + asset.decimals);
                if (priceUnits > 0n) paymentRate = checkoutFeeRate(feeBps, minimumFeeCents, valueCents);
            }
        }
        await db.prepare('INSERT INTO payments(id,merchant_id,reference,amount,address,key_cipher,created_at,idempotency,currency,token_contract,token_decimals,network,chain_id,checkout_token,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, merchant.id, reference, amount, address, cipher, new Date(now()).toISOString(), idem, asset.symbol, asset.contract, asset.decimals, asset.network, asset.chain_id, randomBytes(24).toString('hex'), expiresAt || new Date(now() + paymentTtlMinutes * 60000).toISOString());
        await savePaymentFeeRate(db,id,paymentRate);
        return { payment: await safe(await db.prepare('SELECT * FROM payments WHERE id=?').get(id)), created: true };
    };
    app.post('/api/v1/payments', auth, async (req, res) => { const result = await createPayment(req.merchant, req.body, req.get('Idempotency-Key')); res.status(result.created ? 201 : 200).json(result.payment); });
    const { createSession, readSession } = await installUsdCheckout(app, { db, auth, now, getQuotes, createPayment, safe, paymentTtlMinutes, feeBps, minimumFeeCents, testnet, testAssetId:testnet ? assets[0].id : null, networkLabel });
    await installInvoices(app, { db, now, requireSession, createSession, readSession, paymentBalances: p => settlements.balances(p.address, assetFor(p)), alerts, testnet, availableAssets: () => assets.filter(asset => chainEnabled(asset.network)) });
    const schedules = await installTransferSchedules(app, {
        db, requireSession, requireTransactionPin, authorizeTransaction, alerts, withdrawals, now,
        availableAssets: () => assets.filter(asset => chainEnabled(asset.network))
    });
    await installCheckoutBuilder(app, {
        db, requireSession, now, draftCheckout, lookupSiteTxt, createSession,
        accountReply: assistantAccountReply({ db, now, walletView, schedules }), testnet,
        availableAssets: () => assets.filter(asset => chainEnabled(asset.network))
    });
    app.get('/api/v1/payments/:id', auth, async (req, res) => {
        const existing = await payment(req);
        if (!canCheckReportedPayment(existing, now()))
            throw fail(409, 'The 24-hour manual check window has ended. Contact support if a deposit was reported.');
        const { payment: p, latest, confirmed } = await settlements.refresh(existing), asset = assetFor(p);
        res.json({ ...await safe(p), balance: formatUnits(latest, asset.decimals), confirmed_balance: formatUnits(confirmed, asset.decimals),
            ...(asset.symbol === 'ETH' ? { balance_eth: formatEther(latest), confirmed_balance_eth: formatEther(confirmed) } : {}), confirmations_required: ['bitcoin', 'bitcoincash'].includes(asset.network) ? bitcoinConfirmations : assetNetwork(asset).family === 'evm' ? confirmations : 1 });
    });
    app.get('/api/v1/payments/:id/fees', auth, async (req, res) => {
        const q = await settlements.quote(await payment(req));
        const native = assetNetwork(q.asset).native_symbol;
        res.json({ currency: q.asset.symbol, network: q.asset.network, network_fee_currency: native, network_fee: formatUnits(q.networkFee, assetNetwork(q.asset).native_decimals),
            ...(native === 'ETH' ? { network_fee_eth: formatEther(q.networkFee) } : {}),
            platform_fee: formatUnits(q.platformFee, q.asset.decimals), recipient_amount: formatUnits(q.value, q.asset.decimals),
            ...(q.asset.symbol === 'ETH' ? { platform_fee_eth: formatEther(q.platformFee), recipient_amount_eth: formatEther(q.value) } : {}),
            gas_topup_currency: native, gas_topup: formatUnits(q.gasTopup, assetNetwork(q.asset).native_decimals),
            ...(native === 'ETH' ? { gas_topup_eth: formatEther(q.gasTopup), gas_topup_network_fee_eth: q.gasTopup > 0n && q.gasPrice ? formatEther(21000n * q.gasPrice) : '0.0' } : {}),
            gas_topup_network_fee: q.gasTopup > 0n && q.gasPrice ? formatEther(21000n * q.gasPrice) : formatUnits(q.funding?.networkFee || 0n, assetNetwork(q.asset).native_decimals),
            rent_reserve: formatUnits(q.rentReserve || 0n, assetNetwork(q.asset).native_decimals),
            destination: q.destination, estimate: true });
    });
    app.post('/api/v1/payments/:id/sweep', auth, async (req, res) => {
        const result = await settlements.sweep(await payment(req));
        res.status(result.code).json(result.body);
    });
    installPaymentRecovery(app,{db,keys,admin});
    const treasury = await adminTreasury({db,keys,assets,settlements,withdrawals,accountFor,withdrawalAdapter,walletView,feeBps,now});
    installAdminTreasuryRoutes(app,{admin,treasury});
    installAdminPayments(app,{db,admin,settlements,safe,assetFor,now});
    await installSupport(app,{db,admin,requireSession,now});
    if (!testnet) installBitcoinDiagnostics(app,{db,requireSession,settlements,rpc:bitcoinBackend==='alchemy'?bitcoinAlchemyRpc:bitcoinProvider,confirmations:bitcoinConfirmations});
    installWebhookRoutes(app, { auth, webhooks });
    installWithdrawalRoutes(app,{requireSession,requireTransactionPin,authorizeTransaction,withdrawals,getQuotes,changellyFunding});
    const walletDeposits = sendAccountEmail && !testnet
        ? walletDepositAlerts({ db, assets, enabled:chainEnabled, walletActivity, alerts, now }) : null;
    const fiberCheckout = await installFiberCheckout(app,{db,auth,config:fiber,secret:masterKey,webhooks,now,ttlMinutes:paymentTtlMinutes});
    const stellarCheckout = await installStellarCheckout(app,{db,auth,config:stellar,webhooks,now,ttlMinutes:paymentTtlMinutes});
    installWorkerRoutes(app, { db, settlements, webhooks, cronSecret, autoSweep,withdrawals,treasury,schedules,alerts,walletDeposits,fiberCheckout,stellarCheckout });
    installCheckout(app, { db, auth, assetFor, settlements, webhooks, autoSweep, now });
    app.get('/developers/checkout', (req, res) => {
        res.sendFile(new URL('../public/developers/checkout/index.html', import.meta.url).pathname);
    });
    for (const page of ['about', 'white-paper', 'terms'])
        app.get('/' + page, (req, res) => res.sendFile(new URL('../public/' + page + '/index.html', import.meta.url).pathname));
    app.use(express.static(new URL('../public', import.meta.url).pathname));
    app.use((err, req, res, next) => {
        if (!err.status)
            console.error('Request failed:', err.code || err.name);
        res.status(err.status || (err.type === 'entity.parse.failed' ? 400 : 503)).json({ error: err.status ? err.message : err.type === 'entity.parse.failed' ? 'Invalid JSON' : 'Service unavailable; retry safely with the same request' });
    });
    return { app, db, settlements, wallets, assets, bitcoin, services, webhooks,withdrawals,treasury,schedules,alerts,walletDeposits,fiberCheckout,stellarCheckout,networkLabel };
}
