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
export function installCheckout(app, { db, assetFor, settlements, confirmations, bitcoinConfirmations, now }) {
    async function remainingAmount(payment, refreshed) {
        const managed = await db.prepare('SELECT 1 FROM app_meta WHERE key=?').get('admin_reconcile:'+payment.id);
        const received = managed && payment.received_amount != null ? BigInt(payment.received_amount) : refreshed.ok ? refreshed.latest : 0n;
        const requested = BigInt(payment.amount);
        return received < requested ? requested - received : 0n;
    }

    const updates = new Map();
    async function update(payment) {
        const previous = updates.get(payment.id);
        if (previous && previous.until > now())
            return previous.task;
        if (updates.size > 1000)
            for (const [id, value] of updates)
                if (value.until <= now())
                    updates.delete(id);
        const task = (async () => {
            try {
                return { ok: true, ...await settlements.refresh(payment) };
            }
            catch {
                return { ok: false };
            }
        })();
        updates.set(payment.id, { until: now() + 5000, task });
        return task;
    }
    app.get('/pay/:token', async (req, res) => {
        res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
        if (!/^[a-f0-9]{48}$/.test(req.params.token) || !await db.prepare('SELECT 1 FROM payments WHERE checkout_token=?').get(req.params.token))
            return res.status(404).send('Payment page not found');
        res.sendFile(new URL('../public/checkout.html', import.meta.url).pathname);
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
        res.json({ merchant: (await db.prepare('SELECT name FROM merchants WHERE id=?').get(p.merchant_id)).name,
            reference: p.reference, amount: formatUnits(p.amount, asset.decimals), amount_due: formatUnits(due, asset.decimals), currency: asset.symbol,
            asset_name: asset.name, testnet: Boolean(assetNetwork(asset).testnet), logo: asset.logo, network: asset.network, network_name: asset.network_name,
            chain_id: asset.chain_id, token_contract: asset.contract, address: p.address,
            expires_at: p.expires_at, server_time: new Date(now()).toISOString(), status,
            can_pay: now() < Date.parse(p.expires_at) && ['pending', 'partial'].includes(status),
            received_amount: p.received_amount !== null ? formatUnits(p.received_amount, asset.decimals) : null,
            confirmed_received_amount: p.confirmed_received_amount !== null ? formatUnits(p.confirmed_received_amount, asset.decimals) : null,
            balance: refreshed.ok ? formatUnits(refreshed.latest, asset.decimals) : null,
            confirmed_balance: refreshed.ok ? formatUnits(refreshed.confirmed, asset.decimals) : null,
            confirmations_required: ['bitcoin', 'bitcoincash'].includes(asset.network) ? bitcoinConfirmations : assetNetwork(asset).family === 'evm' ? confirmations : 1,
            verification_available: refreshed.ok, payment_uri: uri });
    });
    app.use('/api/checkout', (req, res) => {
        res.set('Allow', 'GET, HEAD');
        res.status(['GET', 'HEAD'].includes(req.method) ? 404 : 405).json({ error: 'Payment page is read-only' });
    });
}
