import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { formatUnits, parseUnits } from 'ethers';
import { fiberRpc } from './fiber-rpc.js';
import { paymentQrSvg } from './qr.js';
import { withDatabaseLease } from './workers.js';

const fail = (status,message) => Object.assign(Error(message),{status});
const active = ['open','received'];
const waitBetweenChecks = 3000;
const featureTable = `CREATE TABLE IF NOT EXISTS fiber_fulfillments(
    invoice_id TEXT PRIMARY KEY REFERENCES fiber_invoices(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, quantity INTEGER, filename TEXT, file_hash TEXT,
    ciphertext TEXT, nonce TEXT, tag TEXT
)`;
const select = 'SELECT i.*,f.kind,f.quantity,f.filename,f.file_hash FROM fiber_invoices i LEFT JOIN fiber_fulfillments f ON f.invoice_id=i.id';

function fulfillment(body) {
    const kind = body.kind ?? 'payment';
    if (kind === 'payment' || kind === 'hold') return {kind};
    if (kind === 'credits' && Number.isSafeInteger(body.quantity) && body.quantity > 0 && body.quantity <= 100000)
        return {kind,quantity:body.quantity};
    if (kind === 'download' && typeof body.filename === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,99}$/.test(body.filename) &&
        typeof body.file === 'string' && body.file.length <= 350000 && /^[A-Za-z0-9+/]+={0,2}$/.test(body.file)) {
        const buffer = Buffer.from(body.file,'base64');
        if (buffer.length && buffer.length <= 256*1024 && buffer.toString('base64') === body.file)
            return {kind,filename:body.filename,fileHash:createHash('sha256').update(buffer).digest('hex'),buffer};
    }
    throw fail(400,'Choose a valid fulfillment type, credit quantity or file up to 256 KB.');
}

export async function installFiberCheckout(app,{db,auth,config,secret,webhooks,now,ttlMinutes}) {
    app.get('/api/v1/fiber-checkout',auth,async (req,res) => {
        const data = config?.url ? await db.prepare(select+' WHERE i.merchant_id=? AND i.invoice IS NOT NULL ORDER BY i.created_at DESC LIMIT 100').all(req.merchant.id) : [];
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
        ${featureTable};
    `);
    const byId = id => db.prepare(select+' WHERE i.id=?').get(id);
    async function byToken(token) {
        if (!/^[a-f0-9]{48}$/.test(token)) throw fail(404,'Fiber checkout not found.');
        const row = await db.prepare(select+' WHERE i.token=? AND i.invoice IS NOT NULL').get(token);
        if (!row) throw fail(404,'Fiber checkout not found.');
        return row;
    }
    async function refresh(row,action) {
        const checked = Number(row.checked_at);
        if (!action && (!active.includes(row.status) || (checked && checked > now()-waitBetweenChecks))) return row;
        try {
            await withDatabaseLease(db,'fiber:check:'+row.id,async () => {
                const current = await byId(row.id);
                if (action) {
                    const before = await node.status(current);
                    if (action === 'settle' && !['received','paid'].includes(before))
                        throw fail(422,'Wait for the customer to fund the hold before settling.');
                    if (action === 'cancel' && !['open','received','cancelled'].includes(before))
                        throw fail(422,'This hold can no longer be canceled.');
                    if (active.includes(before)) await node.resolve(current,action);
                }
                if (!action && (!active.includes(current.status) || (Number(current.checked_at) && Number(current.checked_at)>now()-waitBetweenChecks))) return;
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
            if (action || error.status !== 409) throw error;
        }
        return byId(row.id);
    }
    app.post('/api/v1/fiber-checkout',auth,async (req,res) => {
        const {amount,reference} = req.body, idem = req.get('Idempotency-Key');
        if (typeof amount !== 'string' || !/^\d{1,10}(\.\d{1,8})?$/.test(amount) ||
            typeof reference !== 'string' || !reference.trim() || reference.length > 120 || !idem || idem.length > 128)
            throw fail(400,'Enter an amount in test CKB, a reference and an idempotency key.');
        const details = fulfillment(req.body);
        const units = parseUnits(amount,8).toString();
        if (units==='0') throw fail(400,'Amount must be greater than zero.');
        const merchant = req.merchant.id;
        const row = await db.serialized('fiber:create:'+merchant+':'+idem,async () => {
            const previous = await db.prepare(select+' WHERE i.merchant_id=? AND i.idem=?').get(merchant,idem);
            if (previous) {
                if (previous.amount_units !== units || previous.reference !== reference.trim() || (previous.kind || 'payment') !== details.kind ||
                    previous.quantity !== (details.quantity ?? null) || previous.filename !== (details.filename ?? null) ||
                    previous.file_hash !== (details.fileHash ?? null))
                    throw fail(409,'This idempotency key belongs to a different checkout.');
                return previous;
            }
            const id = 'fib_'+randomUUID(), stamp = now();
            await db.transaction(async () => {
                await db.prepare('INSERT INTO fiber_invoices(id,merchant_id,idem,token,reference,amount_units,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
                    .run(id,merchant,idem,randomBytes(24).toString('hex'),reference.trim(),units,'creating',
                        new Date(stamp).toISOString(),new Date(stamp+ttlMinutes*60000).toISOString());
                if (details.kind !== 'payment') {
                    const nonce = details.buffer && randomBytes(12);
                    const cipher = nonce && createCipheriv('aes-256-gcm',node.preimageFor(id),nonce);
                    const data = cipher && Buffer.concat([cipher.update(details.buffer),cipher.final()]);
                    await db.prepare('INSERT INTO fiber_fulfillments(invoice_id,kind,quantity,filename,file_hash,ciphertext,nonce,tag) VALUES(?,?,?,?,?,?,?,?)')
                        .run(id,details.kind,details.quantity ?? null,details.filename ?? null,details.fileHash ?? null,
                            data?.toString('base64') ?? null,nonce?.toString('hex') ?? null,cipher?.getAuthTag().toString('hex') ?? null);
                }
            })();
            return byId(id);
        });
        if (row.invoice) return res.json(view(row));
        let created = false;
        const published = await withDatabaseLease(db,'fiber:publish:'+row.id,async () => {
            const current = await byId(row.id);
            if (current.invoice) return current;
            const ttl = Math.floor((Date.parse(current.expires_at)-now())/1000);
            if (ttl < 1) throw fail(410,'Checkout expired. Create a new Fiber payment.');
            const {invoice,hash} = await node.create({id:row.id,units,ttl,hold:row.kind === 'hold'});
            await db.prepare("UPDATE fiber_invoices SET invoice=?,payment_hash=?,status='open' WHERE id=? AND invoice IS NULL")
                .run(invoice,hash,row.id);
            created = true;
            return byId(row.id);
        },{ttlMs:20000});
        res.status(created?201:200).json(view(published));
    });
    app.post('/api/v1/fiber-checkout/:id/resolve',auth,async (req,res) => {
        const row = await byId(req.params.id);
        if (!row?.invoice || row.merchant_id !== req.merchant.id || row.kind !== 'hold')
            throw fail(404,'Fiber hold invoice not found.');
        if (!['settle','cancel'].includes(req.body.action)) throw fail(400,'Choose settle or cancel.');
        res.json(view(await refresh(row,req.body.action)));
    });
    app.get('/api/fiber-pay/:token/encrypted-file',async (req,res) => {
        const row = await byToken(req.params.token);
        if (row.kind !== 'download') throw fail(404,'Encrypted file not found.');
        const encrypted = await db.prepare('SELECT ciphertext,nonce,tag FROM fiber_fulfillments WHERE invoice_id=?').get(row.id);
        res.json({...encrypted,filename:row.filename,algorithm:'aes-256-gcm'});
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
        for (let i=0;i<rows.length;i+=4) await Promise.allSettled(rows.slice(i,i+4).map(row => refresh(row)));
    }};
}

function view(row) {
    return {kind:row.kind || 'payment',quantity:row.quantity,filename:row.filename,id:row.id,reference:row.reference,amount:formatUnits(row.amount_units,8),currency:'CKB',
        network_name:'Fiber Testnet',network:'fiber-testnet',status:row.status,
        created_at:row.created_at,expires_at:row.expires_at,paid_at:row.paid_at,
        invoice:row.invoice,payment_hash:row.payment_hash,checkout_url:'/fiber-pay/'+row.token};
}
