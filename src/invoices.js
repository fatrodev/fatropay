import { randomBytes } from 'node:crypto';
import { checkoutState } from './checkout.js';
import { failure } from './chain-utils.js';
import { invoicePdf } from './invoice-pdf.js';
import { invoiceDraft, invoiceIssues, invoiceTotals } from '../public/invoice-data.js';

const endpoint = '/api/v1/invoices';
const publicEndpoint = '/api/invoice';
const tokenPattern = /^[0-9a-f]{48}$/;
const deletionKey = token => 'invoice-deleted:' + token;
const emptyPayment = payment => payment.status === 'pending' && !payment.received_at &&
    (payment.received_amount == null || payment.received_amount === '0') &&
    (payment.confirmed_received_amount == null || payment.confirmed_received_amount === '0');
const canDelete = (payment, selectedAsset) => payment ? emptyPayment(payment) : !selectedAsset;
const numberFor = number => 'INV-' + String(number).padStart(6, '0');

export async function installInvoices(app, { db, now, requireSession, createSession, readSession, paymentBalances, alerts, testnet = false, availableAssets }) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS invoices (
            token TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
            number INTEGER NOT NULL, client_id TEXT NOT NULL, issued_at TEXT NOT NULL,
            details TEXT NOT NULL, total_cents INTEGER NOT NULL, session_id TEXT,
            UNIQUE (merchant_id, number), UNIQUE (merchant_id, client_id)
        );
    `);
    const wasDeleted = token => db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(deletionKey(token));
    const readPublic = async token => {
        const row = tokenPattern.test(token) && await db.prepare('SELECT * FROM invoices WHERE token=?').get(token);
        if (!row || await wasDeleted(token)) throw failure(404, 'Invoice not found');
        return row;
    };
    const sessionFor = id => id ? readSession(id) : null;
    const paymentFor = session => session?.payment_id ? db.prepare(
        'SELECT * FROM payments WHERE id=? AND merchant_id=?'
    ).get(session.payment_id, session.merchant_id) : null;
    function view(row, payment, session) {
        return { ...JSON.parse(row.details), number:numberFor(row.number), issued_at:row.issued_at,
            invoice_url:'/invoice/' + row.token, testnet, total_cents:row.total_cents,
            status:payment ? checkoutState(payment, now()) : session?.asset_id ? 'checkout_started' : 'unpaid' };
    }
    const invoicePage = (req, res) => res.set({ 'Cache-Control':'no-store', 'X-Robots-Tag':'noindex, nofollow' })
        .sendFile(new URL('./views/invoice.html', import.meta.url).pathname);
    app.get('/invoice/:token', async (req, res) => {
        await readPublic(req.params.token);
        invoicePage(req, res);
    });
    app.get(publicEndpoint + '/:token/pdf', async (req, res) => {
        const invoice = await readPublic(req.params.token);
        const session = await sessionFor(invoice.session_id);
        const data = view(invoice, await paymentFor(session), session);
        const url = new URL(data.invoice_url, req.protocol + '://' + (req.get('host') || 'localhost'));
        const pdf = invoicePdf(data, url.href);
        res.set({ 'Cache-Control':'no-store', 'X-Robots-Tag':'noindex, nofollow' }).attachment(data.number + '.pdf');
        pdf.pipe(res);
        pdf.end();
    });
    app.get('/api/invoice/:token', async (req, res) => {
        const invoice = await readPublic(req.params.token);
        const session = await sessionFor(invoice.session_id);
        res.json(view(invoice, await paymentFor(session), session));
    });
    app.get(endpoint, requireSession, async (req, res) => {
        const rows = await db.prepare(`SELECT i.*,s.asset_id AS selected_asset,p.status AS payment_status,
            p.received_at AS payment_received_at,p.expires_at AS payment_expires_at,
            p.received_amount,p.confirmed_received_amount
            FROM invoices i LEFT JOIN usd_checkout_sessions s ON s.id=i.session_id
            LEFT JOIN payments p ON p.id=s.payment_id
            WHERE i.merchant_id=? AND NOT EXISTS (SELECT 1 FROM app_meta WHERE key='invoice-deleted:' || i.token)
            ORDER BY i.number DESC`).all(req.merchant.id);
        res.json({ data:rows.map(row => {
            const payment = row.payment_status ? { status:row.payment_status, received_at:row.payment_received_at,
                expires_at:row.payment_expires_at, received_amount:row.received_amount,
                confirmed_received_amount:row.confirmed_received_amount } : null;
            const { company, customer, number, invoice_url, total_cents, issued_at, status } = view(row, payment, {asset_id:row.selected_asset});
            return { company, customer, number, invoice_url, total_cents, issued_at, status, can_delete:canDelete(payment, row.selected_asset) };
        }) });
    });
    app.delete(endpoint + '/:token', requireSession, async (req, res) => {
        const token = req.params.token;
        if (!tokenPattern.test(token)) throw failure(404, 'Invoice not found');
        await db.serialized('invoice-checkout:' + token, async () => {
            const invoice = await db.prepare('SELECT * FROM invoices WHERE token=? AND merchant_id=?').get(token, req.merchant.id);
            if (!invoice) throw failure(404, 'Invoice not found');
            if (await wasDeleted(token)) return;
            const revoke = async () => {
                const session = await sessionFor(invoice.session_id);
                const payment = await paymentFor(session);
                if (!canDelete(payment, session?.asset_id))
                    throw failure(409, 'Only unpaid invoices can be deleted.');
                const deletedAt = new Date(now()).toISOString();
                if (payment) {
                    let balances;
                    try { balances = await paymentBalances(payment); }
                    catch { throw failure(503, 'Could not verify whether this invoice received funds. Try again shortly.'); }
                    if (balances.latest > 0n || balances.confirmed > 0n)
                        throw failure(409, 'This invoice has received funds and cannot be deleted.');
                    // Keep the payment record for any funds that arrive at the old address.
                    const updated = await db.prepare(`UPDATE payments SET expires_at=CASE WHEN expires_at>? THEN ? ELSE expires_at END
                        WHERE id=? AND merchant_id=? AND status='pending' AND received_at IS NULL
                        AND (received_amount IS NULL OR received_amount='0')
                        AND (confirmed_received_amount IS NULL OR confirmed_received_amount='0')`)
                        .run(deletedAt, deletedAt, payment.id, invoice.merchant_id);
                    if (!updated.changes) throw failure(409, 'The invoice payment status changed. Refresh and try again.');
                }
                if (session) await db.prepare('UPDATE usd_checkout_sessions SET expires_at=? WHERE id=? AND expires_at>?')
                    .run(deletedAt, session.id, deletedAt);
                await db.prepare('INSERT INTO app_meta(key,value) VALUES(?,?)').run(deletionKey(token), deletedAt);
            };
            if (invoice.session_id) await db.serialized('usd-checkout:select:' + invoice.session_id, revoke);
            else await revoke();
        });
        res.json({ deleted:true });
    });
    app.post(endpoint, requireSession, async (req, res) => {
        const { client_id } = req.body;
        if (typeof client_id !== 'string' || !/^[a-f0-9-]{36}$/.test(client_id)) throw failure(400, 'Invalid invoice request');
        if (Array.isArray(req.body.items) && req.body.items.length > 25) throw failure(400, 'An invoice supports up to 25 items');
        const draft = invoiceDraft(req.body);
        if (['tax_bps','discount_cents'].some(field => req.body[field] != null && req.body[field] !== draft[field]))
            throw failure(400, 'Enter a valid tax rate and USD discount');
        const issues = invoiceIssues(draft);
        if (issues.length) throw failure(400, 'Complete ' + issues.join('; '));
        const { subtotal_cents, total_cents } = invoiceTotals(draft);
        if (draft.discount_cents > subtotal_cents || total_cents < 100 || total_cents > 100000000)
            throw failure(400, 'Use a valid discount and an invoice total of $1–$1,000,000');
        const merchantId = req.merchant.id, details = JSON.stringify(draft);
        const result = await db.serialized('invoices:' + merchantId, async () => {
            const existing = await db.prepare('SELECT * FROM invoices WHERE merchant_id=? AND client_id=?').get(merchantId, client_id);
            if (existing) {
                if (await wasDeleted(existing.token)) throw failure(409, 'This invoice was deleted. Create a new invoice.');
                if (existing.details !== details) throw failure(409, 'This invoice request was already used with different details');
                return { invoice:existing, created:false };
            }
            const sequence = await db.prepare('SELECT MAX(number) AS latest FROM invoices WHERE merchant_id=?').get(merchantId);
            const invoice = { token:randomBytes(24).toString('hex'), merchant_id:merchantId,
                number:(sequence.latest ?? 0) + 1, client_id, issued_at:new Date(now()).toISOString(),
                details, total_cents, session_id:null };
            await db.prepare(`INSERT INTO invoices
                VALUES (@token,@merchant_id,@number,@client_id,@issued_at,@details,@total_cents,@session_id)`).run(invoice);
            await alerts?.enqueue(req.session.user_id, 'invoice-published:' + invoice.token, 'Invoice published',
                numberFor(invoice.number) + ' for ' + draft.customer + ' was published. Open Fatropay to view or share the invoice.');
            return { invoice, created:true };
        });
        const session = await sessionFor(result.invoice.session_id);
        const payment = await paymentFor(session);
        res.status(result.created ? 201 : 200).json({ ...view(result.invoice, payment, session), can_delete:canDelete(payment, session?.asset_id) });
    });
    app.post(publicEndpoint + '/:token/checkout', async (req, res) => {
        if (req.get('Sec-Fetch-Site') === 'cross-site') throw failure(403, 'Open checkout from the invoice page');
        const token = req.params.token;
        if (!tokenPattern.test(token)) throw failure(404, 'Invoice not found');
        const url = await db.serialized('invoice-checkout:' + token, async () => {
            const invoice = await readPublic(token);
            const checkout = async () => {
                const session = await sessionFor(invoice.session_id);
                const payment = await paymentFor(session);
                if (payment) return '/pay/' + payment.checkout_token;
                if (session && Date.parse(session.expires_at) > now()) return '/checkout/' + session.token;
                if (session?.asset_id) throw failure(409, 'This invoice has an expired payment attempt. Contact the merchant before trying again.');
                const ids = availableAssets().map(asset => asset.id);
                if (!ids.length) throw failure(503, 'Payment options are temporarily unavailable');
                const { checkout } = await createSession({
                    merchantId:invoice.merchant_id, usd:invoice.total_cents, ids,
                    reference:numberFor(invoice.number), key:'invoice:' + token + ':' + (session?.id || 'first')
                });
                await db.prepare('UPDATE invoices SET session_id=? WHERE token=?').run(checkout.id, token);
                return checkout.checkout_url;
            };
            return invoice.session_id ? db.serialized('usd-checkout:select:' + invoice.session_id, checkout) : checkout();
        });
        res.json({ checkout_url:url });
    });
}
