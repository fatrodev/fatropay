import { randomBytes } from 'node:crypto';

export function resendAccountEmail({ apiKey, from = 'Fatropay <accounts@fatropay.app>', origin = 'https://fatropay.app', fetcher = fetch } = {}) {
    if (!apiKey)
        return undefined;
    const base = new URL(origin);
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash)
        throw Error('APP_ORIGIN must be an HTTPS origin');
    const escape = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
    const logo = new URL('/favicon-96.png', base).href;
    return async ({ email, purpose, token, expiresInMinutes, subject:alertSubject, message, idempotencyKey }) => {
        const alert = purpose === 'alert', verify = purpose === 'verify';
        const link = new URL(alert ? '/dashboard' : '/login', base);
        if (!alert) {
            link.searchParams.set('mode', verify ? 'verify' : 'reset');
            link.hash = 'token=' + token;
        }
        const subject = alert ? alertSubject : verify ? 'Verify your Fatropay email' : 'Reset your Fatropay password';
        const paragraphs = alert ? [message] : ['This link expires in ' + expiresInMinutes + ' minutes.',
            'If you did not request this, you can ignore this email.'];
        const action = alert ? 'Open Fatropay' : verify ? 'Verify email' : 'Reset password';
        const text = [subject, link.href, ...paragraphs].join('\n\n');
        const html = `<!doctype html><html><body style="margin:0;background:#111610;color:#eff2e9;font:16px Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#111610"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#1c2419;border:1px solid #34402e;border-radius:16px"><tr><td style="padding:30px">
<img src="${escape(logo)}" alt="Fatropay" width="42" height="42" style="vertical-align:middle"> <strong style="color:#d6fa78;font-size:24px">fatropay</strong>
<h1 style="font-size:26px;margin:24px 0 12px;color:#eff2e9">${escape(subject)}</h1>
${paragraphs.map(line => '<p style="color:#d0d9c9;line-height:1.6">' + escape(line).replace(/\n/g,'<br>') + '</p>').join('')}
<p style="margin:24px 0"><a href="${escape(link.href)}" style="display:inline-block;background:#d6fa78;color:#182312;padding:12px 16px;border-radius:8px;font-weight:bold;text-decoration:none">${escape(action)}</a></p>
<p style="color:#a0aa96;font-size:13px;margin-bottom:0">Fatropay · ${escape(base.hostname)}</p>
</td></tr></table></td></tr></table></body></html>`;
        const response = await fetcher('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key':idempotencyKey } : {}) },
            body: JSON.stringify({ from, to: [email], subject, text, html }),
            signal: AbortSignal.timeout(8000)
        });
        if (!response.ok)
            throw Error('Resend rejected the account email');
    };
}

export async function accountEmailFlow(db, { sendAccountEmail, digest, alerts, now }) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS auth_email_verifications (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            verified_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS auth_email_tokens (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
            token_hash TEXT NOT NULL UNIQUE,
            requested_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, purpose)
        );
    `);
    const lookup = db.prepare('SELECT * FROM auth_email_tokens WHERE token_hash=? AND purpose=? AND expires_at>?');
    const pending = db.prepare('SELECT user_id FROM auth_email_verifications WHERE user_id=? AND verified_at IS NULL');
    const isPending = async userId => Boolean(await pending.get(userId));
    const lock = (userId, fn) => db.serialized('auth-user:' + userId, fn);

    async function send(user, purpose) {
        const requestedAt = now(), expiresInMinutes = purpose === 'verify' ? 60 : 30;
        const token = randomBytes(32).toString('hex'), tokenHash = digest(token);
        const queued = await lock(user.id, async () => {
            if (await isPending(user.id) !== (purpose === 'verify'))
                return false;
            const latest = await db.prepare('SELECT requested_at FROM auth_email_tokens WHERE user_id=? AND purpose=?').get(user.id, purpose);
            if (latest && latest.requested_at > requestedAt - 60000)
                return false;
            await db.prepare(`INSERT INTO auth_email_tokens (user_id,purpose,token_hash,requested_at,expires_at)
                VALUES(?,?,?,?,?) ON CONFLICT (user_id,purpose) DO UPDATE SET
                token_hash=excluded.token_hash,requested_at=excluded.requested_at,expires_at=excluded.expires_at`)
                .run(user.id, purpose, tokenHash, requestedAt, requestedAt + expiresInMinutes * 60000);
            return true;
        });
        if (!queued)
            return true;
        try {
            await sendAccountEmail({ email: user.email, purpose, token, expiresInMinutes });
            return true;
        } catch {
            console.error('Fatropay account email delivery failed');
            return false;
        }
    }

    const find = (token, purpose) => typeof token === 'string' && /^[0-9a-f]{64}$/.test(token)
        ? lookup.get(digest(token), purpose, now()) : undefined;
    async function consume(record, apply) {
        if (!record)
            return false;
        return lock(record.user_id, async () => {
            const result = await db.prepare('DELETE FROM auth_email_tokens WHERE token_hash=? AND purpose=? AND expires_at>?')
                .run(record.token_hash, record.purpose, now());
            if (result.changes !== 1)
                return false;
            await apply(record.user_id);
            return true;
        });
    }

    return {
        markPending: userId => db.prepare('INSERT INTO auth_email_verifications (user_id) VALUES(?)').run(userId),
        isPending, lock, send, find,
        verify: record => consume(record, userId =>
            db.prepare('UPDATE auth_email_verifications SET verified_at=? WHERE user_id=?').run(now(), userId)),
        reset: (record, hash, salt) => consume(record, async userId => {
            await db.prepare('UPDATE users SET password_hash=?,salt=? WHERE id=?').run(hash, salt, userId);
            await db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
            await alerts?.enqueue(userId, 'password-reset:' + record.token_hash, 'Fatropay password changed',
                'Your Fatropay password was reset. Previous sessions were signed out.');
        })
    };
}
