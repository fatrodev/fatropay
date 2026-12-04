import { checkoutFeeRate } from './payment-fees.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { formatUnits, parseUnits } from 'ethers';
import { paymentCheckoutApi } from './checkout.js';
const stablecoins = new Set(['USDT','USDC','DAI','USDP','TUSD','FDUSD']);
const fail = (status, message) => Object.assign(new Error(message), { status });

function parseOrigin(value) {
    if (value === undefined) return null;
    try {
        if (typeof value !== 'string' || value.length > 255) throw Error();
        const url = new URL(value);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) &&
            !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash)
            return url.origin;
    } catch {}
    throw fail(400, 'checkout_origin must be an HTTPS origin or a loopback HTTP origin');
}

function usdCheckoutApi(token) {
    const session = '/api/usd-checkout/' + token;
    return { session_url: session, select_url: session + '/select' };
}

export async function installUsdCheckout(app, { db, auth, now, getQuotes, createPayment, safe, paymentTtlMinutes, feeBps, minimumFeeCents, testnet = false, testAssetId, networkLabel }) {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS usd_checkout_sessions(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,reference TEXT NOT NULL,usd_cents INTEGER NOT NULL,allowed_assets TEXT NOT NULL,idempotency TEXT NOT NULL,token TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,asset_id TEXT,amount TEXT,price_units TEXT,price_updated_at TEXT,selected_at TEXT,payment_id TEXT UNIQUE,UNIQUE(merchant_id,idempotency));`);
    const saved = async (id) => {
        const s = await db.prepare('SELECT * FROM usd_checkout_sessions WHERE id=?').get(id);
        if (s?.asset_id && !s.payment_id) {
            const p = await db.prepare('SELECT * FROM payments WHERE merchant_id=? AND idempotency=?').get(s.merchant_id, 'usd-checkout:' + s.id);
            if (p && p.reference === s.reference && p.network + ':' + p.currency === s.asset_id && formatUnits(p.amount, p.token_decimals) === s.amount) {
                await db.prepare('UPDATE usd_checkout_sessions SET payment_id=? WHERE id=? AND payment_id IS NULL').run(p.id, s.id);
                s.payment_id = p.id;
            }
        }
        return s;
    };
    const sessionFeeKey = id => 'usd-checkout-fee-bps:' + id;
    const rateFor = async s => {
        const fee = await db.prepare('SELECT value FROM app_meta WHERE key=?').get(sessionFeeKey(s.id));
        return fee ? Number(fee.value) : feeBps;
    };
    const precisionKey = id => 'usd_checkout_precision:' + id;
    const originKey = id => 'usd_checkout_origin:' + id;
    const checkoutOrigin = async id => (await db.prepare('SELECT value FROM app_meta WHERE key=?').get(originKey(id)))?.value ?? null;
    const view = async (s) => ({ id: s.id, merchant_id: s.merchant_id, reference: s.reference, usd_cents: s.usd_cents, fee_bps: await rateFor(s), allowed_asset_ids: JSON.parse(s.allowed_assets), checkout_url: '/checkout/' + s.token, checkout_api: usdCheckoutApi(s.token), checkout_origin: await checkoutOrigin(s.id), expires_at: s.expires_at, selected_at: s.selected_at, quote: s.asset_id ? { asset_id: s.asset_id, amount: s.amount, price_units: s.price_units, price_updated_at: s.price_updated_at } : null, payment: s.payment_id ? await safe(await db.prepare('SELECT * FROM payments WHERE id=?').get(s.payment_id)) : null });
    async function createSession({ merchantId, usd, reference, ids, key, origin = null }) {
        const list = JSON.stringify([...ids].sort());
        const session = await db.serialized('usd-checkout:create:' + merchantId + ':' + key, async () => {
            const prior = await db.prepare('SELECT * FROM usd_checkout_sessions WHERE merchant_id=? AND idempotency=?').get(merchantId, key);
            if (prior) {
                if (prior.usd_cents !== usd || prior.reference !== reference || prior.allowed_assets !== list || await checkoutOrigin(prior.id) !== origin)
                    throw fail(409, 'Idempotency key reused with different checkout');
                return { id: prior.id, created: false };
            }
            const id = randomUUID(), createdAt = now();
            await db.prepare('INSERT INTO usd_checkout_sessions(id,merchant_id,reference,usd_cents,allowed_assets,idempotency,token,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
                .run(id, merchantId, reference, usd, list, key, randomBytes(24).toString('hex'), new Date(createdAt).toISOString(), new Date(createdAt + paymentTtlMinutes * 60000).toISOString());
            await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(precisionKey(id), 'price-aware');
            await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)')
                .run(sessionFeeKey(id), String(checkoutFeeRate(feeBps,minimumFeeCents,BigInt(usd))));
            if (origin)
                await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(originKey(id), origin);
            return { id, created: true };
        });
        return { created: session.created, checkout: await view(await saved(session.id)) };
    }
    app.post('/api/v1/checkout-sessions', auth, async (req, res) => {
        const { usd_cents: usd, reference = '', allowed_asset_ids: ids } = req.body, key = req.get('Idempotency-Key');
        if (!Number.isSafeInteger(usd) || usd < 100 || usd > 100000000 || typeof reference !== 'string' || reference.length > 200 || !key || key.length > 128 || !Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string' || !/^[a-z0-9]+:[\w-]{1,12}$/.test(id)) || new Set(ids).size !== ids.length)
            throw fail(400, 'Valid USD amount, token list and idempotency key required');
        if (testnet && ids.some(id => id !== testAssetId)) throw fail(400, 'Testnet checkout accepts only ' + testAssetId);
        const origin = parseOrigin(req.body.checkout_origin);
        const result = await createSession({ merchantId: req.merchant.id, usd, reference, ids, key, origin });
        res.status(result.created ? 201 : 200).json(result.checkout);
    });
    app.get('/api/v1/checkout-sessions/:id', auth, async (req, res) => {
        if (!await db.prepare('SELECT 1 FROM usd_checkout_sessions WHERE id=? AND merchant_id=?').get(req.params.id, req.merchant.id))
            throw fail(404, 'Checkout not found');
        res.json(await view(await saved(req.params.id)));
    });
    const publicSession = async (token) => {
        if (!/^[a-f0-9]{48}$/.test(token))
            throw fail(404, 'Checkout not found');
        const s = await db.prepare('SELECT * FROM usd_checkout_sessions WHERE token=?').get(token);
        if (!s)
            throw fail(404, 'Checkout not found');
        return await saved(s.id);
    };
    async function allowCheckoutOrigin(req, res, session) {
        res.vary('Origin');
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
        const origin = req.get('Origin');
        if (!origin)
            return;
        if (origin === await checkoutOrigin(session.id)) {
            res.set('Access-Control-Allow-Origin', origin);
            return;
        }
        let host;
        try { host = new URL(origin).host; } catch {}
        if (!host || host !== req.get('host'))
            throw fail(403, 'Request origin not allowed');
    }
    const choices = async (s) => {
        const catalog = await getQuotes(s.merchant_id), allowed = JSON.parse(s.allowed_assets);
        const rate = await rateFor(s);
        const priceAware = await db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(precisionKey(s.id));
        return catalog.data.flatMap(a => {
            if (!allowed.includes(a.id) || !a.enabled || !Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 18 || !Number.isFinite(a.price_usd) || a.price_usd <= 0 || a.price_usd > 1e12)
                return [];
            const price = parseUnits(a.price_usd.toFixed(18), 18);
            if (price <= 0n)
                return [];
            const numerator = BigInt(s.usd_cents) * 10n ** BigInt(a.decimals) * 10n ** 18n, denominator = price * 100n;
            const digits = priceAware
                ? Math.min(a.decimals, stablecoins.has(a.symbol) ? 2 : Math.max(0, Math.ceil(Math.log10(a.price_usd) + 2)))
                : a.decimals;
            const step = 10n ** BigInt(a.decimals - digits);
            const quoteDenominator = denominator * step;
            const units = ((numerator + quoteDenominator - 1n) / quoteDenominator) * step;
            if (units <= 0n || units >= 2n ** 256n || units * denominator / (10n ** BigInt(a.decimals) * 10n ** 18n) > BigInt(s.usd_cents) + 1n)
                return [];
            if (a.network === 'bitcoin' && rate > 0 && units * BigInt(rate) / 10000n < 294n)
                return [];
            return [{ id: a.id, symbol: a.symbol, name: a.name, network: a.network, network_name: a.network_name, price_usd:a.price_usd, amount: formatUnits(units, a.decimals), price_units: price.toString(), price_updated_at: a.price_updated_at }];
        });
    };
    app.get('/checkout/:token', async (req, res) => { await publicSession(req.params.token); res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }).sendFile(new URL('../public/usd-checkout.html', import.meta.url).pathname); });
    app.get('/api/usd-checkout/:token', async (req, res) => {
        const s = await publicSession(req.params.token);
        await allowCheckoutOrigin(req, res, s);
        const p = s.payment_id ? await db.prepare('SELECT * FROM payments WHERE id=?').get(s.payment_id) : null;
        res.json({ server_time: new Date(now()).toISOString(), testnet, network_name:networkLabel, reference: s.reference, merchant: (await db.prepare('SELECT name FROM merchants WHERE id=?').get(s.merchant_id)).name, usd_cents: s.usd_cents, expires_at: s.expires_at, expired: now() >= Date.parse(s.expires_at), checkout_url: p ? '/pay/' + p.checkout_token : null, checkout_api: p ? paymentCheckoutApi(p.checkout_token) : null, selected_asset: s.asset_id, assets: s.asset_id && !p ? [{ id: s.asset_id, symbol: s.asset_id.split(':')[1], network_name: s.asset_id.split(':')[0], amount: s.amount, price_units: s.price_units }] : now() < Date.parse(s.expires_at) && !s.asset_id ? await choices(s) : [] });
    });
    app.options('/api/usd-checkout/:token/select', async (req, res) => {
        const s = await publicSession(req.params.token);
        await allowCheckoutOrigin(req, res, s);
        if (!res.get('Access-Control-Allow-Origin') || req.get('Access-Control-Request-Method') !== 'POST')
            throw fail(403, 'Request origin or method not allowed');
        res.set({
            'Access-Control-Allow-Methods': 'POST',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '300'
        }).status(204).end();
    });
    app.post('/api/usd-checkout/:token/select', async (req, res) => {
        let s = await publicSession(req.params.token);
        await allowCheckoutOrigin(req, res, s);
        if (res.get('Access-Control-Allow-Origin') && req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
            throw fail(415, 'Use application/json for token selection');
        await db.serialized('usd-checkout:select:' + s.id, async () => {
            s = await saved(s.id);
            if (s.asset_id && req.body.asset_id !== s.asset_id)
                throw fail(409, 'A token has already been selected for this checkout');
            if (s.asset_id && ((req.body.price_units !== undefined && req.body.price_units !== s.price_units) ||
                (req.body.expected_amount !== undefined && req.body.expected_amount !== s.amount)))
                throw fail(409, 'The checkout is locked to a different quote. Refresh and review the amount.');
            if (!s.payment_id && now() >= Date.parse(s.expires_at))
                throw fail(410, 'Checkout has expired. Start a new deposit.');
            if (!s.asset_id) {
                const option = (await choices(s)).find(a => a.id === req.body.asset_id);
                if (!option)
                    throw fail(400, 'This token is unavailable. Refresh the options.');
                if (req.body.price_units !== option.price_units ||
                    (req.body.expected_amount !== undefined && req.body.expected_amount !== option.amount))
                    throw fail(409, 'The quote changed. Refresh and review the updated amount.');
                await db.prepare('UPDATE usd_checkout_sessions SET asset_id=?,amount=?,price_units=?,price_updated_at=?,selected_at=? WHERE id=? AND asset_id IS NULL AND expires_at>?').run(option.id, option.amount, option.price_units, option.price_updated_at, new Date(now()).toISOString(), s.id, new Date(now()).toISOString());
                s = await saved(s.id);
                if (s.asset_id !== req.body.asset_id || s.price_units !== req.body.price_units)
                    throw fail(409, 'Another quote was selected. Refresh and review this checkout.');
            }
        });
        if (!s.payment_id) {
            const merchant = await db.prepare('SELECT * FROM merchants WHERE id=?').get(s.merchant_id), result = await createPayment(merchant, { asset_id: s.asset_id, amount: s.amount, reference: s.reference }, 'usd-checkout:' + s.id, s.expires_at, await rateFor(s));
            await db.prepare('UPDATE usd_checkout_sessions SET payment_id=? WHERE id=? AND payment_id IS NULL').run(result.payment.id, s.id);
            s = await saved(s.id);
        }
        const p = await db.prepare('SELECT * FROM payments WHERE id=?').get(s.payment_id);
        res.json({ checkout_url: '/pay/' + p.checkout_token, checkout_api: paymentCheckoutApi(p.checkout_token) });
    });
    return { createSession, readSession:saved };
}
