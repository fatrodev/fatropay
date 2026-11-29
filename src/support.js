import { failure } from './chain-utils.js';

const pageSize = 50;
const messageFields = 'id,sender,body,created_at';

export async function installSupport(app, { db, admin, requireSession, now }) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS support_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            merchant_id TEXT NOT NULL REFERENCES merchants(id),
            sender TEXT NOT NULL CHECK (sender IN ('merchant','support')),
            client_id TEXT NOT NULL,
            body TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (merchant_id,sender,client_id)
        );
        CREATE INDEX IF NOT EXISTS support_messages_thread ON support_messages (merchant_id,id DESC);
    `);

    async function history(req, res, merchantId) {
        const raw = req.query.before;
        const before = raw === undefined ? null : Number(raw);
        if (before !== null && (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(before) || before < 1))
            throw failure(400, 'Invalid message cursor');
        const sql = 'SELECT '+messageFields+' FROM support_messages WHERE merchant_id=?';
        const rows = before === null
            ? await db.prepare(sql+' ORDER BY id DESC LIMIT ?').all(merchantId, pageSize + 1)
            : await db.prepare(sql+' AND id<? ORDER BY id DESC LIMIT ?').all(merchantId, before, pageSize + 1);
        const messages = rows.slice(0, pageSize).reverse();
        res.json({ messages, before: rows.length > pageSize ? messages[0].id : null });
    }

    async function send(req, res, merchantId, sender) {
        const { body, client_id: clientId } = req.body;
        if (typeof body !== 'string' || !body.trim() || body.length > 2000 || body.includes('\0'))
            throw failure(400, 'Enter a message of 1 to 2,000 characters');
        if (typeof clientId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(clientId))
            throw failure(400, 'A valid message ID is required');
        const text = body.trim();
        await db.prepare(`INSERT INTO support_messages (merchant_id,sender,client_id,body,created_at)
            VALUES(?,?,?,?,?) ON CONFLICT (merchant_id,sender,client_id) DO NOTHING`)
            .run(merchantId, sender, clientId, text, new Date(now()).toISOString());
        const message = await db.prepare('SELECT '+messageFields+' FROM support_messages WHERE merchant_id=? AND sender=? AND client_id=?')
            .get(merchantId, sender, clientId);
        if (message.body !== text)
            throw failure(409, 'This message ID was already used for different text');
        res.json({ message });
    }

    const merchant = async req => {
        const record = await db.prepare('SELECT id FROM merchants WHERE id=?').get(req.params.id);
        if (!record)
            throw failure(404, 'Support conversation not found');
        return record.id;
    };

    app.get('/api/v1/support', requireSession, (req, res) => history(req, res, req.merchant.id));
    app.post('/api/v1/support', requireSession, (req, res) => send(req, res, req.merchant.id, 'merchant'));
    app.get('/api/admin/support', admin, async (req, res) => {
        const search = req.query.search ?? '';
        if (typeof search !== 'string' || search.length > 100)
            throw failure(400, 'Invalid account search');
        const matches = await db.prepare(`SELECT m.id,m.name,last.sender,last.body,last.created_at
            FROM (SELECT merchant_id,MAX(id) AS latest_id FROM support_messages GROUP BY merchant_id) AS threads
            JOIN support_messages AS last ON last.id=threads.latest_id
            JOIN merchants AS m ON m.id=threads.merchant_id
            WHERE LOWER(m.name) LIKE ? OR m.id=?
            ORDER BY threads.latest_id DESC LIMIT 100`).all('%'+search.trim().toLowerCase()+'%', search.trim());
        res.json({ data: matches });
    });
    app.get('/api/admin/support/:id', admin, async (req, res) => history(req, res, await merchant(req)));
    app.post('/api/admin/support/:id', admin, async (req, res) => send(req, res, await merchant(req), 'support'));
}
