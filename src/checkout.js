import { paymentQrSvg } from './qr.js';
import { formatUnits } from 'ethers';
import { assetNetwork } from './networks.js';
export function paymentCheckoutApi(token) {
    const status = '/api/checkout/' + token;
    return { status_url: status, qr_url: status + '/qr.svg' };
}

export function checkoutState(payment, now) {
    const funded = ['paid', 'sweeping', 'swept', 'sweep_failed'].includes(payment.status);
    const late = payment.received_at && Date.parse(payment.received_at) > Date.parse(payment.expires_at);
    if (funded)
        return late ? 'late_payment' : 'paid';
    if (payment.received_at)
        return late ? 'late_confirming' : 'confirming';
    return now >= Date.parse(payment.expires_at) ? 'expired' : payment.status === 'confirming' ? 'partial' : 'pending';
}
function receiptText(value) {
    return String(value).replace(/[&<>]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
}

function confirmationPage(payment, merchant, asset) {
    const amount = formatUnits(payment.amount, asset.decimals);
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Payment confirmed · Fatropay</title>
    <link rel="icon" href="/favicon-96.png" type="image/png">
    <link rel="stylesheet" href="/checkout.css?v=receipt-check">
    <link rel="stylesheet" href="/icons.css">
    <link rel="stylesheet" href="/cookie-notice.css">
    <script defer src="/cookie-notice.js"></script>
</head>
<body>
    <header class="brand"><a href="/">◈ fatropay</a><span>Secure crypto payment</span></header>
    <main class="checkout">
        <section class="payment-summary">
            <svg class="ui-icon receipt-check" aria-hidden="true"><use href="/icons.svg#check"></use></svg>
            <h1>Payment confirmed</h1>
            <p class="muted">Your payment to ${receiptText(merchant)} has been confirmed.</p>
        </section>
        <dl class="receipt confirmation-receipt">
            <div><dt>Amount</dt><dd>${receiptText(amount + ' ' + asset.symbol)}</dd></div>
            <div><dt>Network</dt><dd>${receiptText(asset.network_name)}</dd></div>
            ${payment.reference ? `<div><dt>Reference</dt><dd>${receiptText(payment.reference)}</dd></div>` : ''}
        </dl>
        <footer>Powered by Fatropay</footer>
    </main>
</body>
</html>`;
}

function paymentUri(p, asset, due) {
    let uri;
    if (asset.network === 'bitcoin')
        uri = 'bitcoin:' + p.address + '?amount=' + formatUnits(due, 8);
    else if (asset.network === 'bitcoincash')
        uri = p.address + '?amount=' + formatUnits(due, 8);
    else if (asset.network === 'solana')
        uri = 'solana:' + p.address + '?amount=' + formatUnits(due, asset.decimals) + (asset.contract ? '&spl-token=' + asset.contract : '');
    else if (asset.network === 'tron')
        uri = null;
    else if (asset.contract)
        uri = `ethereum:${asset.contract}@${asset.chain_id}/transfer?address=${p.address}&uint256=${due}`;
    else
        uri = `ethereum:${p.address}@${asset.chain_id}?value=${due}`;
    return uri;
}
const monitorsPayment = (payment, now) => Boolean(payment.received_at) || Date.parse(payment.expires_at) > now;
const successKey = merchantId => 'checkout_success_url:' + merchantId;

export function installCheckout(app, { db, auth, assetFor, settlements, webhooks, autoSweep = false, now }) {
    async function successUrl(merchantId) {
        return (await db.prepare('SELECT value FROM app_meta WHERE key=?').get(successKey(merchantId)))?.value ?? null;
    }

    app.get('/api/v1/checkout-settings', auth, async (req, res) => {
        res.json({ success_url: await successUrl(req.merchant.id) });
    });
    app.put('/api/v1/checkout-settings', auth, async (req, res) => {
        const input = req.body.success_url;
        const key = successKey(req.merchant.id);
        if (input === '' || input === null) {
            await db.prepare('DELETE FROM app_meta WHERE key=?').run(key);
            return res.json({ success_url: null });
        }
        let url;
        try {
            if (typeof input !== 'string' || input.length > 2048) throw Error();
            url = new URL(input);
            if (url.protocol !== 'https:' || url.username || url.password) throw Error();
        } catch {
            return res.status(400).json({ error: 'Enter an HTTPS payment confirmation URL without credentials.' });
        }
        await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, url.href);
        res.json({ success_url: url.href });
    });

    async function remainingAmount(payment, refreshed) {
        const managed = await db.prepare('SELECT 1 FROM app_meta WHERE key=?').get('admin_reconcile:'+payment.id);
        const received = managed && payment.received_amount != null ? BigInt(payment.received_amount) : refreshed.ok ? refreshed.latest : 0n;
        const requested = BigInt(payment.amount);
        return received < requested ? requested - received : 0n;
    }

    const updates = new Map();
    async function update(payment) {
        const status = checkoutState(payment, now());
        const settled = ['sweeping','swept','sweep_failed'].includes(payment.status);
        const monitoringEnded = ['expired','late_confirming'].includes(status) &&
            !monitorsPayment(payment, now());
        if (settled || monitoringEnded) {
            const requested = settled ? payment.amount : '0';
            const latest = BigInt(payment.received_amount ?? requested);
            const checkoutConfirmed = BigInt(payment.confirmed_received_amount ?? requested);
            return {ok:true, latest, checkoutConfirmed};
        }
        const previous = updates.get(payment.id);
        if (previous && previous.until > now())
            return previous.task;
        if (updates.size > 1000)
            for (const [id, value] of updates)
                if (value.until <= now())
                    updates.delete(id);
        const task = (async () => {
            try {
                return { ok: true, ...await settlements.refresh(payment, {firstBlockOnly:true}) };
            }
            catch {
                return { ok: false };
            }
        })();
        updates.set(payment.id, { until: now() + 2500, task });
        return task;
    }
    app.get('/pay/:token', async (req, res) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
        if (!/^[a-f0-9]{48}$/.test(req.params.token) || !await db.prepare('SELECT 1 FROM payments WHERE checkout_token=?').get(req.params.token))
            return res.status(404).send('Payment page not found');
        res.sendFile(new URL('../public/checkout.html', import.meta.url).pathname);
    });
    app.get('/pay/:token/confirmed', async (req, res) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
        if (!/^[a-f0-9]{48}$/.test(req.params.token))
            return res.status(404).send('Payment confirmation not found');
        const payment = await db.prepare('SELECT * FROM payments WHERE checkout_token=?').get(req.params.token);
        if (!payment || checkoutState(payment, now()) !== 'paid')
            return res.status(404).send('Payment confirmation not found');
        const merchant = await db.prepare('SELECT name FROM merchants WHERE id=?').get(payment.merchant_id);
        res.type('html').send(confirmationPage(payment, merchant.name, assetFor(payment)));
    });
    app.get('/api/checkout/:token/qr.svg', async (req, res) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Access-Control-Allow-Origin': '*' });
        if (!/^[a-f0-9]{48}$/.test(req.params.token))
            return res.sendStatus(404);
        let p = await db.prepare('SELECT * FROM payments WHERE checkout_token=?').get(req.params.token);
        if (!p)
            return res.sendStatus(404);
        const refreshed = await update(p);
        p = await db.prepare('SELECT * FROM payments WHERE id=?').get(p.id);
        if (!['pending', 'partial'].includes(checkoutState(p, now())))
            return res.sendStatus(410);
        const asset = assetFor(p);
        const due = await remainingAmount(p,refreshed);
        res.type('image/svg+xml').send(paymentQrSvg(paymentUri(p, asset, due) || p.address));
    });
    app.get('/api/checkout/:token', async (req, res) => {
        res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Access-Control-Allow-Origin': '*' });
        if (!/^[a-f0-9]{48}$/.test(req.params.token))
            return res.status(404).json({ error: 'Payment page not found' });
        let p = await db.prepare('SELECT * FROM payments WHERE checkout_token=?').get(req.params.token);
        if (!p)
            return res.status(404).json({ error: 'Payment page not found' });
        const asset = assetFor(p), refreshed = await update(p);
        // Always read persisted state; a worker may have completed settlement during the RPC read.
        p = await db.prepare('SELECT * FROM payments WHERE id=?').get(p.id);
        const status = checkoutState(p, now());
        const due = await remainingAmount(p,refreshed);
        const uri = paymentUri(p, asset, due);
        const body = { merchant: (await db.prepare('SELECT name FROM merchants WHERE id=?').get(p.merchant_id)).name,
            reference: p.reference, amount: formatUnits(p.amount, asset.decimals), amount_due: formatUnits(due, asset.decimals), currency: asset.symbol,
            asset_name: asset.name, testnet: Boolean(assetNetwork(asset).testnet), logo: asset.logo, network: asset.network, network_name: asset.network_name,
            chain_id: asset.chain_id, token_contract: asset.contract, address: p.address,
            expires_at: p.expires_at, server_time: new Date(now()).toISOString(), status,
            can_pay: now() < Date.parse(p.expires_at) && ['pending', 'partial'].includes(status),
            received_amount: p.received_amount !== null ? formatUnits(p.received_amount, asset.decimals) : null,
            confirmed_received_amount: p.confirmed_received_amount !== null ? formatUnits(p.confirmed_received_amount, asset.decimals) : null,
            balance: refreshed.ok ? formatUnits(refreshed.latest, asset.decimals) : null,
            confirmed_balance: refreshed.ok ? formatUnits(refreshed.checkoutConfirmed, asset.decimals) : null,
            confirmations_required: 1, success_url: status === 'paid' ? (await successUrl(p.merchant_id) || '/pay/' + p.checkout_token + '/confirmed') : null,
            verification_available: refreshed.ok, payment_uri: uri,
            monitoring_active: !['paid','late_payment'].includes(status) && monitorsPayment(p, now()) };
        const delivery = ['paid', 'late_payment'].includes(status) ? webhooks.deliverPaymentConfirmation(p.id).catch(error => {
            console.error('Checkout webhook delivery will retry:', error.code || error.name);
        }) : null;
        const sweep = autoSweep && p.status === 'paid' && refreshed.ok && refreshed.checkoutConfirmed >= BigInt(p.amount)
            ? settlements.sweep(p, { firstBlock: true }).catch(() => { /* The settlement worker retries. */ })
            : null;
        const jobs = Promise.all([delivery, sweep]);
        if (req.fatropayWaitUntil) req.fatropayWaitUntil(jobs);
        res.json(body);
        if (!req.fatropayWaitUntil) await jobs;
    });
    app.use('/api/checkout', (req, res) => {
        res.set('Allow', 'GET, HEAD');
        res.status(['GET', 'HEAD'].includes(req.method) ? 404 : 405).json({ error: 'Payment page is read-only' });
    });
}
