import { randomBytes, randomUUID } from 'node:crypto';
import { formatUnits } from 'ethers';
import { networks } from './networks.js';
import { webhookSender, resolveWebhookTarget, webhookUrl } from './webhook-transport.js';
import { signWebhook } from './webhook-signatures.js';
export const webhookEvents = ['payment.created', 'payment.confirmed', 'payment.late_confirmed', 'payment.expired', 'settlement.submitted', 'settlement.confirmed', 'settlement.failed', 'webhook.test'];
const fail = (status, message) => Object.assign(Error(message), { status });
const delays = [60000, 300000, 900000, 3600000, 10800000, 21600000, 43200000];
const snapshot = (p, status = `${p}.status`) => `json_object('id',${p}.id,'merchant_id',${p}.merchant_id,'reference',${p}.reference,'amount_units',${p}.amount,'currency',${p}.currency,'network',${p}.network,'chain_id',${p}.chain_id,'token_contract',${p}.token_contract,'decimals',${p}.token_decimals,'address',${p}.address,'status',${status},'created_at',${p}.created_at,'expires_at',${p}.expires_at,'received_at',${p}.received_at,'received_amount_units',${p}.received_amount,'confirmed_amount_units',${p}.confirmed_received_amount)`;
const endpointVersion = (p, time = 'fatropay_webhook_now()') => `(SELECT version FROM webhook_endpoints WHERE merchant_id=${p}.merchant_id AND enabled=1 AND updated_at<=${time})`;
export async function webhookService({ db, keys, now = Date.now, validateTarget = resolveWebhookTarget, sender = webhookSender() }) {
    db.function('fatropay_webhook_now', () => now());
    db.function('fatropay_webhook_millis', value => Date.parse(value));
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS webhook_endpoints(merchant_id TEXT PRIMARY KEY,url TEXT NOT NULL,enabled INTEGER NOT NULL,version INTEGER NOT NULL,secret_cipher TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS webhook_signals(id INTEGER PRIMARY KEY AUTOINCREMENT,payment_id TEXT NOT NULL,merchant_id TEXT NOT NULL,type TEXT NOT NULL,occurred_at INTEGER NOT NULL,endpoint_version INTEGER,snapshot TEXT NOT NULL,processed INTEGER NOT NULL DEFAULT 0,UNIQUE(payment_id,type));
  CREATE TABLE IF NOT EXISTS webhook_events(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,payment_id TEXT,type TEXT NOT NULL,created_at INTEGER NOT NULL,payload TEXT NOT NULL,signal_id INTEGER UNIQUE);
  CREATE TABLE IF NOT EXISTS webhook_deliveries(id TEXT PRIMARY KEY,event_id TEXT NOT NULL,merchant_id TEXT NOT NULL,url TEXT NOT NULL,endpoint_version INTEGER NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL,lease_until INTEGER,last_status INTEGER,last_error TEXT,created_at INTEGER NOT NULL,delivered_at INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS webhook_active_delivery ON webhook_deliveries(event_id,endpoint_version) WHERE status IN ('pending','retrying','sending');
  CREATE INDEX IF NOT EXISTS webhook_due ON webhook_deliveries(status,next_attempt_at);
  CREATE INDEX IF NOT EXISTS webhook_event_owner ON webhook_events(merchant_id,created_at);
  CREATE INDEX IF NOT EXISTS webhook_signal_pending ON webhook_signals(processed,id);
  CREATE TABLE IF NOT EXISTS webhook_attempts(delivery_id TEXT NOT NULL,attempt INTEGER NOT NULL,started_at INTEGER NOT NULL,finished_at INTEGER,http_status INTEGER,error TEXT,outcome TEXT NOT NULL,PRIMARY KEY(delivery_id,attempt));
  CREATE TRIGGER IF NOT EXISTS webhook_payment_created AFTER INSERT ON payments BEGIN
   INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot) VALUES(NEW.id,NEW.merchant_id,'payment.created',fatropay_webhook_now(),${endpointVersion('NEW')},${snapshot('NEW')});
  END;
  CREATE TRIGGER IF NOT EXISTS webhook_payment_confirmed AFTER UPDATE OF status ON payments
  WHEN NEW.status IN ('paid','sweeping','swept','sweep_failed') AND OLD.status NOT IN ('paid','sweeping','swept','sweep_failed') BEGIN
   INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot)
   VALUES(NEW.id,NEW.merchant_id,CASE WHEN NEW.received_at>NEW.expires_at THEN 'payment.late_confirmed' ELSE 'payment.confirmed' END,fatropay_webhook_now(),${endpointVersion('NEW')},${snapshot('NEW', "'paid'")});
  END;`);
    const sweepSnapshot = state => `json_set(${snapshot('p', `'${state}'`)},'$.settlement',json_object('id',NEW.id,'transaction_hash',NEW.tx_hash,'status',NEW.status,'amount',NEW.amount,'network_fee',NEW.fee,'created_at',NEW.created_at))`;
    for (const operation of ['INSERT', 'UPDATE'])
        await db.initializeSqliteSchema(`CREATE TRIGGER IF NOT EXISTS webhook_sweep_${operation.toLowerCase()} AFTER ${operation}${operation === 'UPDATE' ? ' OF status' : ''} ON sweeps
  WHEN NEW.status IN ('broadcast','confirmed','failed') ${operation === 'UPDATE' ? 'AND OLD.status IS NOT NEW.status' : ''} BEGIN
   INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot)
    SELECT p.id,p.merchant_id,'settlement.submitted',fatropay_webhook_now(),${endpointVersion('p')},${sweepSnapshot('sweeping')} FROM payments p WHERE p.id=NEW.payment_id;
   INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot)
    SELECT p.id,p.merchant_id,CASE WHEN NEW.status='confirmed' THEN 'settlement.confirmed' ELSE 'settlement.failed' END,fatropay_webhook_now(),${endpointVersion('p')},${sweepSnapshot('swept')} FROM payments p WHERE p.id=NEW.payment_id AND NEW.status IN ('confirmed','failed');
  END;`);
    const active = new Map();
    const endpoint = async (merchant) => await db.prepare('SELECT * FROM webhook_endpoints WHERE merchant_id=?').get(merchant);
    const settings = async (merchant) => { const e = await endpoint(merchant); return { url: e?.url || null, enabled: !!e?.enabled, version: e?.version || 0, updated_at: e ? new Date(e.updated_at).toISOString() : null, supported_events: webhookEvents }; };
    async function cancel(merchant) {
        await db.prepare("UPDATE webhook_deliveries SET status='cancelled',lease_until=NULL,last_error='Endpoint configuration changed' WHERE merchant_id=? AND status IN ('pending','retrying','sending')").run(merchant);
        for (const record of active.values())
            if (record.merchant === merchant)
                record.controller.abort();
    }
    const configure = (merchant, options, rotate = false) => db.serialized(`webhook-config:${merchant}`, () => configureLocked(merchant, options, rotate));
    async function configureLocked(merchant, { url, enabled = true }, rotate = false) {
        if (typeof enabled !== 'boolean')
            throw fail(400, 'enabled must be a boolean');
        const previous = await endpoint(merchant);
        if (rotate && !previous)
            throw fail(409, 'Configure a webhook endpoint first');
        const target = rotate ? previous.url : url;
        if (typeof target !== 'string')
            throw fail(400, 'Webhook URL is required');
        const resolved = (!rotate && enabled) ? await validateTarget(target) : { url: webhookUrl(target) }, normalized = (resolved.url instanceof URL ? resolved.url : new URL(target)).href;
        // Re-read after DNS: another configuration request may have completed in the meantime.
        const current = await endpoint(merchant);
        if (rotate && current.url !== normalized)
            throw fail(409, 'Endpoint changed while rotating the secret; retry');
        const useEnabled = rotate ? !!current.enabled : enabled;
        if (!rotate && current?.url === normalized && !!current.enabled === useEnabled)
            return await settings(merchant);
        const version = (current?.version || 0) + 1, created = current?.created_at || now();
        const fresh = rotate || !current;
        const secret = fresh ? 'whsec_' + randomBytes(32).toString('hex') : keys.decrypt(current.secret_cipher, `webhook:${merchant}:${current.version}`);
        await db.transaction(async () => {
            await cancel(merchant);
            await db.prepare('INSERT INTO webhook_endpoints VALUES(?,?,?,?,?,?,?) ON CONFLICT(merchant_id) DO UPDATE SET url=excluded.url,enabled=excluded.enabled,version=excluded.version,secret_cipher=excluded.secret_cipher,updated_at=excluded.updated_at')
                .run(merchant, normalized, useEnabled ? 1 : 0, version, keys.encrypt(secret, `webhook:${merchant}:${version}`), created, now());
        })();
        return { ...await settings(merchant), ...(fresh ? { signing_secret: secret } : {}) };
    }
    async function enqueue(event, e) {
        if (!e?.enabled)
            throw fail(409, 'Enable a webhook endpoint first');
        const id = 'whd_' + randomUUID();
        await db.prepare("INSERT INTO webhook_deliveries(id,event_id,merchant_id,url,endpoint_version,status,next_attempt_at,created_at) VALUES(?,?,?,?,?,'pending',?,?)").run(id, event.id, event.merchant_id, e.url, e.version, now(), now());
        return id;
    }
    function payload(type, raw) {
        const decimals = raw.decimals, net = networks[raw.network];
        const payment = { id: raw.id, reference: raw.reference, amount: formatUnits(raw.amount_units, decimals), currency: raw.currency, asset_id: raw.network + ':' + raw.currency, network: raw.network, chain_id: raw.chain_id, token_contract: raw.token_contract, address: raw.address, status: type === 'settlement.failed' ? 'sweep_failed' : raw.status, created_at: raw.created_at, expires_at: raw.expires_at, received_at: raw.received_at,
            received_amount: raw.received_amount_units === null ? null : formatUnits(raw.received_amount_units, decimals), confirmed_received_amount: raw.confirmed_amount_units === null ? null : formatUnits(raw.confirmed_amount_units, decimals), late: !!(raw.received_at && raw.received_at > raw.expires_at) };
        if (raw.payment_hash) {
            payment.payment_hash = raw.payment_hash;
            payment.late = false;
        }
        if (raw.fulfillment) payment.fulfillment = raw.fulfillment;
        if (raw.settlement)
            payment.settlement = { ...raw.settlement, network_fee_currency: net.native_symbol, status: type === 'settlement.submitted' ? 'broadcast' : raw.settlement.status };
        return { payment };
    }
    async function recordTestnetConfirmation(row,{currency,network,decimals,address=null}) {
        const occurredAt = Date.parse(row.paid_at);
        const e = await endpoint(row.merchant_id);
        const snapshot = {id:row.id,reference:row.reference,amount_units:row.amount_units,currency,
            network,chain_id:null,token_contract:null,decimals,address,status:'paid',
            created_at:row.created_at,expires_at:row.expires_at,received_at:row.paid_at,
            received_amount_units:row.amount_units,confirmed_amount_units:row.amount_units,payment_hash:row.payment_hash,livemode:false};
        if (row.kind === 'credits') snapshot.fulfillment = {type:'credits',quantity:row.quantity};
        await db.prepare("INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot) VALUES(?,?,'payment.confirmed',?,?,?)")
            .run(row.id,row.merchant_id,occurredAt,e?.enabled && e.updated_at<=occurredAt ? e.version : null,JSON.stringify(snapshot));
    }
    async function capture(paymentId) {
        await db.transaction(async () => {
            if (!paymentId) await db.prepare(`INSERT OR IGNORE INTO webhook_signals(payment_id,merchant_id,type,occurred_at,endpoint_version,snapshot)
    SELECT p.id,p.merchant_id,'payment.expired',fatropay_webhook_millis(p.expires_at),${endpointVersion('p', 'fatropay_webhook_millis(p.expires_at)')},${snapshot('p')}
    FROM payments p WHERE p.expires_at<=? AND p.status NOT IN ('paid','sweeping','swept','sweep_failed') AND (p.received_at IS NULL OR p.received_at>p.expires_at)
    AND NOT EXISTS(SELECT 1 FROM webhook_signals s WHERE s.payment_id=p.id AND s.type='payment.expired') LIMIT 100`).run(new Date(now()).toISOString());
            const filter = paymentId ? ' AND payment_id=?' : '';
            const signals = await db.prepare('SELECT * FROM webhook_signals WHERE processed=0' + filter +
                ' ORDER BY id LIMIT 200' + (db.dialect === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '')).all(...(paymentId ? [paymentId] : []));
            for (const signal of signals) {
                const id = 'evt_' + randomUUID(), raw = JSON.parse(signal.snapshot), body = JSON.stringify({ id, type: signal.type, created_at: new Date(signal.occurred_at).toISOString(), livemode: raw.livemode !== false, api_version: '1', data: payload(signal.type, raw) });
                await db.prepare('INSERT INTO webhook_events VALUES(?,?,?,?,?,?,?)').run(id, signal.merchant_id, signal.payment_id, signal.type, signal.occurred_at, body, signal.id);
                const e = await endpoint(signal.merchant_id);
                if (e?.enabled && e.version === signal.endpoint_version)
                    await enqueue({ id, merchant_id: signal.merchant_id }, e);
                await db.prepare('UPDATE webhook_signals SET processed=1 WHERE id=?').run(signal.id);
            }
        })();
    }
    async function testEvent(merchant) {
        const e = await endpoint(merchant);
        if (!e?.enabled)
            throw fail(409, 'Enable a webhook endpoint first');
        const id = 'evt_' + randomUUID(), body = JSON.stringify({ id, type: 'webhook.test', created_at: new Date(now()).toISOString(), livemode: true, api_version: '1', data: { message: 'Fatropay webhook connection test' } });
        let delivery;
        await db.transaction(async () => { await db.prepare('INSERT INTO webhook_events VALUES(?,?,NULL,?,?,?,NULL)').run(id, merchant, 'webhook.test', now(), body); delivery = await enqueue({ id, merchant_id: merchant }, e); })();
        return { event_id: id, delivery_id: delivery, status: 'pending' };
    }
    async function replay(merchant, eventId) {
        await capture();
        const event = await db.prepare('SELECT * FROM webhook_events WHERE id=? AND merchant_id=?').get(eventId, merchant);
        if (!event)
            throw fail(404, 'Webhook event not found');
        if (await db.prepare("SELECT 1 FROM webhook_deliveries WHERE event_id=? AND status IN ('pending','retrying','sending')").get(eventId))
            throw fail(409, 'This event already has an active delivery');
        const delivery = await enqueue(event, await endpoint(merchant));
        return { event_id: event.id, delivery_id: delivery, status: 'pending' };
    }
    async function recover() {
        await db.transaction(async () => {
            for (const d of await db.prepare("SELECT * FROM webhook_deliveries WHERE status='sending' AND lease_until<=?" + (db.dialect === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '')).all(now())) {
                await db.prepare("UPDATE webhook_attempts SET finished_at=?,outcome='interrupted',error='Delivery worker interrupted' WHERE delivery_id=? AND attempt=? AND outcome='sending'").run(now(), d.id, d.attempts);
                await db.prepare('UPDATE webhook_deliveries SET status=?,next_attempt_at=?,lease_until=NULL,last_error=? WHERE id=?').run(d.attempts >= 8 ? 'failed' : 'retrying', now(), 'Delivery worker interrupted', d.id);
            }
        })();
    }
    async function deliver(id) {
        let delivery, event, e;
        await db.transaction(async () => {
            delivery = await db.prepare("SELECT * FROM webhook_deliveries WHERE id=? AND status IN ('pending','retrying') AND next_attempt_at<=?" + (db.dialect === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '')).get(id, now());
            if (!delivery)
                return;
            e = await endpoint(delivery.merchant_id);
            if (!e?.enabled || e.version !== delivery.endpoint_version) {
                await db.prepare("UPDATE webhook_deliveries SET status='cancelled' WHERE id=?").run(id);
                delivery = null;
                return;
            }
            event = await db.prepare('SELECT * FROM webhook_events WHERE id=?').get(delivery.event_id);
            delivery.attempts++;
            await db.prepare("UPDATE webhook_deliveries SET status='sending',attempts=?,lease_until=? WHERE id=?").run(delivery.attempts, now() + 60000, id);
            await db.prepare("INSERT INTO webhook_attempts(delivery_id,attempt,started_at,outcome) VALUES(?,?,?,'sending')").run(id, delivery.attempts, now());
        })();
        if (!delivery)
            return;
        const controller = new AbortController();
        active.set(id, { merchant: delivery.merchant_id, controller });
        let status = null, error = null;
        try {
            const timestamp = Math.floor(now() / 1000), secret = keys.decrypt(e.secret_cipher, `webhook:${e.merchant_id}:${e.version}`);
            const response = await sender({ url: delivery.url, body: event.payload, signal: controller.signal, headers: { 'Content-Type': 'application/json', 'User-Agent': 'Fatropay-Webhooks/1', 'X-Fatropay-Event-Id': event.id, 'X-Fatropay-Delivery-Id': id, 'X-Fatropay-Attempt': String(delivery.attempts), 'X-Fatropay-Signature': signWebhook(event.payload, secret, timestamp) } });
            status = Number.isInteger(response?.status) ? response.status : null;
            if (status === null || status < 200 || status >= 300)
                error = status === null ? 'Invalid webhook response' : `Endpoint returned HTTP ${status}`;
        }
        catch {
            error = controller.signal.aborted ? 'Endpoint configuration changed' : 'Connection failed, timed out, or endpoint is not public';
        }
        finally {
            active.delete(id);
        }
        const cancelled = (await db.prepare('SELECT status FROM webhook_deliveries WHERE id=?').get(id)).status === 'cancelled';
        await db.transaction(async () => {
            await db.prepare('UPDATE webhook_attempts SET finished_at=?,http_status=?,error=?,outcome=? WHERE delivery_id=? AND attempt=?').run(now(), status, error, cancelled ? 'cancelled' : error ? 'failed' : 'delivered', id, delivery.attempts);
            if (cancelled)
                return;
            await db.prepare('UPDATE webhook_deliveries SET status=?,next_attempt_at=?,lease_until=NULL,last_status=?,last_error=?,delivered_at=? WHERE id=?').run(error ? (delivery.attempts >= 8 ? 'failed' : 'retrying') : 'delivered', error ? now() + (delays[delivery.attempts - 1] || 0) : now(), status, error, error ? null : now(), id);
        })();
    }
    async function deliverPaymentConfirmation(paymentId) {
        await capture(paymentId);
        const due = await db.prepare(`SELECT d.id FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id
            WHERE e.payment_id=? AND e.type IN ('payment.confirmed','payment.late_confirmed')
            AND d.status='pending' AND d.attempts=0 AND d.next_attempt_at<=?`).all(paymentId, now());
        await Promise.all(due.map(({ id }) => deliver(id)));
    }
    let running = false;
    async function tick() {
        if (running)
            return;
        running = true;
        try {
            await capture();
            await recover();
            const due = await db.prepare("SELECT id FROM webhook_deliveries WHERE status IN ('pending','retrying') AND next_attempt_at<=? ORDER BY next_attempt_at,created_at LIMIT 10").all(now());
            for (let i = 0; i < due.length; i += 2)
                await Promise.all(due.slice(i, i + 2).map(async (d) => await deliver(d.id)));
        }
        finally {
            running = false;
        }
    }
    async function events(merchant) { await capture(); return await db.prepare('SELECT id,type,payment_id,created_at FROM webhook_events WHERE merchant_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50').all(merchant); }
    async function deliveries(merchant) { await capture(); return await db.prepare('SELECT d.*,e.type FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.merchant_id=? ORDER BY d.created_at DESC,d.rowid DESC LIMIT 50').all(merchant); }
    async function detail(merchant, eventId) {
        await capture();
        const event = await db.prepare('SELECT * FROM webhook_events WHERE id=? AND merchant_id=?').get(eventId, merchant);
        if (!event)
            throw fail(404, 'Webhook event not found');
        return { event: JSON.parse(event.payload), deliveries: await db.prepare('SELECT * FROM webhook_deliveries WHERE event_id=? AND merchant_id=? ORDER BY created_at').all(eventId, merchant), attempts: await db.prepare('SELECT a.* FROM webhook_attempts a JOIN webhook_deliveries d ON d.id=a.delivery_id WHERE d.event_id=? AND d.merchant_id=? ORDER BY a.started_at').all(eventId, merchant) };
    }
    return { settings, configure, testEvent, replay, events, deliveries, detail, capture, tick, deliverPaymentConfirmation, recordTestnetConfirmation };
}
export function installWebhookRoutes(app, { auth, webhooks }) {
    app.get('/api/v1/webhooks', auth, async (req, res) => res.json(await webhooks.settings(req.merchant.id)));
    app.put('/api/v1/webhooks', auth, async (req, res) => res.json(await webhooks.configure(req.merchant.id, req.body)));
    app.post('/api/v1/webhooks/rotate-secret', auth, async (req, res) => res.json(await webhooks.configure(req.merchant.id, {}, true)));
    app.post('/api/v1/webhooks/test', auth, async (req, res) => res.status(202).json(await webhooks.testEvent(req.merchant.id)));
    app.get('/api/v1/webhooks/events', auth, async (req, res) => res.json({ data: await webhooks.events(req.merchant.id) }));
    app.get('/api/v1/webhooks/deliveries', auth, async (req, res) => res.json({ data: await webhooks.deliveries(req.merchant.id) }));
    app.get('/api/v1/webhooks/events/:id', auth, async (req, res) => res.json(await webhooks.detail(req.merchant.id, req.params.id)));
    app.post('/api/v1/webhooks/events/:id/replay', auth, async (req, res) => res.status(202).json(await webhooks.replay(req.merchant.id, req.params.id)));
}
