import { randomBytes, randomUUID } from 'node:crypto';
import { formatUnits, parseUnits } from 'ethers';
import { fiberRpc } from './fiber-rpc.js';
import { paymentQrSvg } from './qr.js';
import { withDatabaseLease } from './workers.js';

const fail = (status,message) => Object.assign(Error(message),{status});
const active = ['open','received'];
const waitBetweenChecks = 3000;

export async function installFiberCheckout(app,{db,auth,config,secret,webhooks,now,ttlMinutes}) {
    app.get('/api/v1/fiber-checkout',auth,async (req,res) => {
        const data = config?.url ? await db.prepare('SELECT * FROM fiber_invoices WHERE merchant_id=? AND invoice IS NOT NULL ORDER BY created_at DESC LIMIT 100').all(req.merchant.id) : [];
        res.json({enabled:Boolean(config?.url),data:data.map(view)});
    });
    if (!config?.url) return;
    const node = fiberRpc({...config,secret});
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS fiber_invoices(
            id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, idem TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
            reference TEXT NOT NULL, amount_units TEXT NOT NULL, status TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0,
            invoice TEXT, payment_hash TEXT UNIQUE, paid_at TEXT, UNIQUE(merchant_id,idem)
        );
        CREATE INDEX IF NOT EXISTS fiber_check_due ON fiber_invoices(status,checked_at);
    `);
    const byId = id => db.prepare('SELECT * FROM fiber_invoices WHERE id=?').get(id);
    async function byToken(token) {
        if (!/^[a-f0-9]{48}$/.test(token)) throw fail(404,'Fiber checkout not found.');
        const row = await db.prepare('SELECT * FROM fiber_invoices WHERE token=? AND invoice IS NOT NULL').get(token);
        if (!row) throw fail(404,'Fiber checkout not found.');
        return row;
    }
    async function refresh(row) {
        const checked = Number(row.checked_at);
        if (!active.includes(row.status) || (checked && checked > now()-waitBetweenChecks)) return row;
        try {
            await withDatabaseLease(db,'fiber:check:'+row.id,async () => {
                const current = await byId(row.id);
                if (!active.includes(current.status) || (Number(current.checked_at) && Number(current.checked_at)>now()-waitBetweenChecks)) return;
                await db.prepare('UPDATE fiber_invoices SET checked_at=? WHERE id=?').run(now(),current.id);
                const status = await node.status(current);
                await db.transaction(async () => {
                    const paidAt = status === 'paid' ? new Date(now()).toISOString() : null;
                    const change = await db.prepare("UPDATE fiber_invoices SET status=?,paid_at=? WHERE id=? AND status IN ('open','received')")
                        .run(status,paidAt,current.id);
                    if (change.changes && paidAt) await webhooks.recordTestnetConfirmation({...current,paid_at:paidAt},{currency:'CKB',network:'fiber-testnet',decimals:8});
                })();
            },{ttlMs:20000});
        } catch (error) {
            if (error.status !== 409) throw error;
        }
        return byId(row.id);
    }
    app.post('/api/v1/fiber-checkout',auth,async (req,res) => {
        const {amount,reference} = req.body, idem = req.get('Idempotency-Key');
        if (typeof amount !== 'string' || !/^\d{1,10}(\.\d{1,8})?$/.test(amount) ||
            typeof reference !== 'string' || !reference.trim() || reference.length > 120 || !idem || idem.length > 128)
            throw fail(400,'Enter an amount in test CKB, a reference and an idempotency key.');
        const units = parseUnits(amount,8).toString();
        if (units==='0') throw fail(400,'Amount must be greater than zero.');
        const merchant = req.merchant.id;
        const row = await db.serialized('fiber:create:'+merchant+':'+idem,async () => {
            const previous = await db.prepare('SELECT * FROM fiber_invoices WHERE merchant_id=? AND idem=?').get(merchant,idem);
            if (previous) {
                if (previous.amount_units !== units || previous.reference !== reference.trim())
                    throw fail(409,'This idempotency key belongs to a different checkout.');
                return previous;
            }
            const id = 'fib_'+randomUUID(), stamp = now();
            await db.prepare('INSERT INTO fiber_invoices(id,merchant_id,idem,token,reference,amount_units,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
                .run(id,merchant,idem,randomBytes(24).toString('hex'),reference.trim(),units,'creating',
                    new Date(stamp).toISOString(),new Date(stamp+ttlMinutes*60000).toISOString());
            return byId(id);
        });
        if (row.invoice) return res.json(view(row));
        let created = false;
        const published = await withDatabaseLease(db,'fiber:publish:'+row.id,async () => {
            const current = await byId(row.id);
            if (current.invoice) return current;
            const ttl = Math.floor((Date.parse(current.expires_at)-now())/1000);
            if (ttl < 1) throw fail(410,'Checkout expired. Create a new Fiber payment.');
            const {invoice,hash} = await node.create({id:row.id,units,ttl});
            await db.prepare("UPDATE fiber_invoices SET invoice=?,payment_hash=?,status='open' WHERE id=? AND invoice IS NULL")
                .run(invoice,hash,row.id);
            created = true;
            return byId(row.id);
        },{ttlMs:20000});
        res.status(created?201:200).json(view(published));
    });
    app.get('/fiber-pay/:token',async (req,res) => {
        await byToken(req.params.token);
        res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'})
            .sendFile(new URL('../public/fiber-checkout.html',import.meta.url).pathname);
    });
    app.get('/api/fiber-pay/:token',async (req,res) => {
        const row = await refresh(await byToken(req.params.token));
        const merchant = await db.prepare('SELECT name FROM merchants WHERE id=?').get(row.merchant_id);
        res.json({...view(row),merchant:merchant?.name});
    });
    app.get('/api/fiber-pay/:token/qr.svg',async (req,res) => {
        const row = await byToken(req.params.token);
        res.type('image/svg+xml').send(paymentQrSvg(row.invoice));
    });
    return {async tick() {
        const rows = await db.prepare("SELECT * FROM fiber_invoices WHERE status IN ('open','received') AND checked_at<=? ORDER BY checked_at LIMIT 12")
            .all(now()-waitBetweenChecks);
        for (let i=0;i<rows.length;i+=4) await Promise.allSettled(rows.slice(i,i+4).map(refresh));
    }};
}

function view(row) {
    return {id:row.id,reference:row.reference,amount:formatUnits(row.amount_units,8),currency:'CKB',
        network_name:'Fiber Testnet',network:'fiber-testnet',status:row.status,
        created_at:row.created_at,expires_at:row.expires_at,paid_at:row.paid_at,
        invoice:row.invoice,payment_hash:row.payment_hash,checkout_url:'/fiber-pay/'+row.token};
}
