import { createHash } from 'node:crypto';

export async function emailAlerts(db, { sendAccountEmail, now }) {
    if (!sendAccountEmail) return { enqueue:async () => {}, merchant:async () => {}, tick:async () => {} };
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS email_alerts (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            subject TEXT NOT NULL, message TEXT NOT NULL, next_at INTEGER NOT NULL,
            sent_at INTEGER, attempts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS email_alerts_pending ON email_alerts(next_at) WHERE sent_at IS NULL;
    `);
    async function enqueue(user, event, subject, message) {
        const id = createHash('sha256').update(user + ':' + event).digest('hex');
        await db.prepare('INSERT INTO email_alerts SELECT ?,id,?,?,?,NULL,0 FROM users WHERE id=? ON CONFLICT (id) DO NOTHING')
            .run(id, subject, message, now(), user);
    }
    async function tick() {
        const rows = await db.prepare(`SELECT a.*,u.email FROM email_alerts a JOIN users u ON u.id=a.user_id
            WHERE a.sent_at IS NULL AND a.next_at<=? ORDER BY a.next_at LIMIT 10`).all(now());
        await Promise.all(rows.map(async row => {
            try {
                await sendAccountEmail({ email:row.email, purpose:'alert', subject:row.subject, message:row.message, idempotencyKey:row.id });
                await db.prepare('UPDATE email_alerts SET sent_at=? WHERE id=?').run(now(), row.id);
            } catch {
                const delay = Math.min(3600000, 60000 * 2 ** Math.min(row.attempts, 6));
                await db.prepare('UPDATE email_alerts SET next_at=?,attempts=attempts+1 WHERE id=? AND sent_at IS NULL')
                    .run(now() + delay, row.id);
            }
        }));
    }
    async function merchant(merchantId, ...event) {
        const owner = await db.prepare('SELECT id FROM users WHERE merchant_id=?').get(merchantId);
        if (owner) await enqueue(owner.id, ...event);
    }
    return { enqueue, merchant, tick };
}
