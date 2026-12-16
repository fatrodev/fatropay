import { marketHistory } from './token-details.js';
import { mkdirSync, chmodSync } from 'node:fs';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import { createApp } from './app.js';
import { assetRegistry, marketPrices } from './assets.js';
import { bitcoinRpc } from './bitcoin.js';
import { evmNetworks, networks } from './networks.js';
import { httpRpc } from './rpc.js';
import { ensureMainnetStore } from './mainnet-store.js';
import { resendAccountEmail } from './account-email.js';
import { checkoutAi } from './checkout-ai.js';
import { openPostgres } from './database.js';
let initialized;
export function getRuntime() {
    if (!initialized)
        initialized = initialize().catch(error => { initialized = null; throw error; });
    return initialized;
}
async function initialize() {
    const environment = process.env.FATROPAY_NETWORK || 'mainnet';
    if (networks[environment]?.testnet) return initializeTestnet(networks[environment]);
    if (environment !== 'mainnet') throw Error('FATROPAY_NETWORK must be mainnet, sepolia or qietestnet');
    const tokens = process.env.TOKENS_JSON ? JSON.parse(process.env.TOKENS_JSON) : undefined;
    const priceFeed = marketPrices(assetRegistry(tokens), { apiKey: process.env.COINGECKO_API_KEY });
    const alchemyBitcoin = process.env.BTC_RPC_URL ? new URL(process.env.BTC_RPC_URL).hostname === 'bitcoin-mainnet.g.alchemy.com' : false;
    const bitcoinBackend = process.env.BTC_BACKEND || (alchemyBitcoin ? 'alchemy' : 'core');
    if (!['core', 'alchemy'].includes(bitcoinBackend))
        throw Error('BTC_BACKEND must be core or alchemy');
    const bitcoinProvider = bitcoinBackend === 'core' ? bitcoinRpc({ url: process.env.BTC_RPC_URL, user: process.env.BTC_RPC_USER, password: process.env.BTC_RPC_PASSWORD }) : null;
    const bitcoinAlchemyRpc = bitcoinBackend === 'alchemy' ? httpRpc(process.env.BTC_RPC_URL) : null;
    const bchRpc = httpRpc(process.env.BCH_RPC_URL), solanaRpc = httpRpc(process.env.SOLANA_RPC_URL);
    const providers = Object.fromEntries(evmNetworks.map(network => {
        const url = process.env[network.rpc_env];
        if (!url)
            return [network.id, null];
        const request = new FetchRequest(url);
        request.timeout = 15000;
        return [network.id, new JsonRpcProvider(request)];
    }));
    const sendAccountEmail = resendAccountEmail({
        apiKey: process.env.RESEND_API_KEY, from: process.env.RESEND_FROM_EMAIL || undefined,
        origin: process.env.APP_ORIGIN || undefined
    });
    const draftCheckout = checkoutAi({ apiKey: process.env.OPENAI_API_KEY, model: process.env.CHECKOUT_AI_MODEL || undefined });
    let database, dbPath;
    if (process.env.DATABASE_URL)
        database = await openPostgres(process.env.DATABASE_URL);
    else {
        if (process.env.VERCEL)
            throw Error('Set DATABASE_URL before deploying Fatropay to Vercel');
        mkdirSync('data', { recursive: true, mode: 0o700 });
        chmodSync('data', 0o700);
        dbPath = ensureMainnetStore({ targetPath: process.env.DB_PATH || 'data/fatropay-mainnet.db' });
    }
    let runtime;
    try {
        runtime = await createApp({ database, dbPath, fiber:{url:process.env.FIBER_RPC_URL,token:process.env.FIBER_RPC_TOKEN}, stellar:{address:process.env.STELLAR_TESTNET_ADDRESS,currency:process.env.STELLAR_TESTNET_CURRENCY}, draftCheckout, sendAccountEmail, requireEmailVerification: true, trustProxy: !!process.env.VERCEL, cronSecret: process.env.CRON_SECRET, autoSweep: process.env.AUTO_SWEEP !== 'false', tokens, priceFeed, priceHistory:marketHistory({ apiKey:process.env.COINGECKO_API_KEY }), qiePayoutContract:process.env.QIE_PAYOUT_CONTRACT, swapApiKey:process.env.EXOLIX_API_KEY, changeNowApiKey:process.env.CHANGENOW_API_KEY, simpleSwapApiKey:process.env.SIMPLESWAP_API_KEY, changellyPrivateKey:process.env.CHANGELLY_PRIVATE_KEY, swapsXyzApiKey:process.env.SWAPS_XYZ_API_KEY, oneInchApiKey:process.env.ONEINCH_API_KEY, uniswapApiKey:process.env.UNISWAP_API_KEY, zeroXApiKey:process.env.ZERO_X_API_KEY, rangoApiKey:process.env.RANGO_API_KEY, swapKitApiKey:process.env.SWAPKIT_API_KEY, bridgersSourceFlag:process.env.BRIDGERS_SOURCE_FLAG, cowSwapEnabled:process.env.COW_SWAP_ENABLED === 'true', liquidMeshApiKey:process.env.LIQUIDMESH_API_KEY, liquidMeshSigningKey:process.env.LIQUIDMESH_SIGNING_KEY, thorchainEnabled:process.env.THORCHAIN_SWAPS_ENABLED !== 'false', walletConnect:{projectId:process.env.WALLETCONNECT_PROJECT_ID, walletUrl:process.env.QIE_WALLET_CONNECT_URL, walletOpenUrl:process.env.QIE_WALLET_OPEN_URL}, providers, bitcoinProvider, bitcoinBackend, bitcoinAlchemyRpc, bchRpc, solanaRpc, tronUrl: process.env.TRON_RPC_URL, tronApiKey: process.env.TRON_API_KEY, bitcoinConfirmations: Number(process.env.BTC_CONFIRMATIONS || 6), secureCookies: process.env.NODE_ENV === 'production', masterKey: process.env.MASTER_KEY, adminToken: process.env.ADMIN_TOKEN, chainId: Number(process.env.CHAIN_ID || 1), confirmations: Number(process.env.CONFIRMATIONS || 12), feeBps: Number(process.env.PLATFORM_FEE_BPS || 50), minimumFeeCents:Number(process.env.PLATFORM_MIN_FEE_USD_CENTS ?? 2) });
    }
    catch (error) {
        await database?.close();
        throw error;
    }
    return runtime;
}


async function initializeTestnet(network) {
    const environment = network.id;
    const prefix = network.rpc_env.slice(0, -'RPC_URL'.length);
    const setting = name => process.env[prefix + name];
    const rpc = setting('RPC_URL');
    const databaseUrl = setting('DATABASE_URL'), masterKey = setting('MASTER_KEY');
    const adminToken = setting('ADMIN_TOKEN'), cronSecret = setting('CRON_SECRET');
    const assetId = assetRegistry(undefined, environment)[0].id;
    if (!rpc || !masterKey || !adminToken) throw Error('Set ' + ['RPC_URL', 'MASTER_KEY', 'ADMIN_TOKEN'].map(name => prefix + name).join(', '));
    if (masterKey === process.env.MASTER_KEY || adminToken === process.env.ADMIN_TOKEN ||
        (cronSecret && cronSecret === process.env.CRON_SECRET))
        throw Error('Use separate keys and credentials for the testnet');
    if (databaseUrl && databaseUrl === process.env.DATABASE_URL)
        throw Error('The testnet requires a separate PostgreSQL database');
    if (!databaseUrl && process.env.VERCEL) throw Error('Set ' + prefix + 'DATABASE_URL for the testnet deployment');
    const sampleRate = Number(setting('SAMPLE_USD_RATE') || (environment === 'sepolia' ? 2500 : 1));
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 1e12)
        throw Error(prefix + 'SAMPLE_USD_RATE must be positive and at most 1e12');
    const request = new FetchRequest(rpc);
    request.timeout = 15000;
    const provider = new JsonRpcProvider(request);
    let database;
    try {
        if (Number((await provider.getNetwork()).chainId) !== network.chain_id) throw Error(network.rpc_env + ' must serve ' + network.name + ' (' + network.chain_id + ')');
        if (databaseUrl) database = await openPostgres(databaseUrl, environment);
        else mkdirSync('data', { recursive:true, mode:0o700 });
        return await createApp({
            environment, chainId:network.chain_id, provider, database,
            qiePayoutContract:environment === 'qietestnet' ? setting('PAYOUT_CONTRACT') : undefined, dbPath:setting('DB_PATH'),
            masterKey, adminToken, cronSecret, confirmations:Number(setting('CONFIRMATIONS') || 2),
            feeBps:0, autoSweep:process.env.AUTO_SWEEP !== 'false', trustProxy:!!process.env.VERCEL,
            secureCookies:process.env.NODE_ENV === 'production',
            openRegistration:setting('OPEN_REGISTRATION') === 'true',
            priceFeed:async () => ({ [assetId]:{ usd:sampleRate, updated_at:new Date().toISOString() } }),
            draftCheckout:checkoutAi({ apiKey:setting('OPENAI_API_KEY'), model:process.env.CHECKOUT_AI_MODEL || undefined })
        });
    } catch (error) {
        provider.destroy();
        await database?.close();
        throw error;
    }
}
