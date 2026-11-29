import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { failure } from './chain-utils.js';
import { databaseRateLimit } from './rate-limits.js';
import { paymentQrSvg } from './qr.js';

function base32(bytes) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, value = 0, encoded = '';
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) { bits -= 5; encoded += alphabet[(value >>> bits) & 31]; }
    }
    if (bits) encoded += alphabet[(value << (5 - bits)) & 31];
    return encoded;
}

export function totpCode(secret, step) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(step));
    const digest = createHmac('sha1', secret).update(buffer).digest();
    return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}

export async function twoFactorService(db, keys, now) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS auth_totp (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            secret_cipher TEXT NOT NULL, pending_until INTEGER, pending_session TEXT, last_step INTEGER
        );
    `);
    const get = id => db.prepare('SELECT * FROM auth_totp WHERE user_id=?').get(id);
    const enabled = async id => (await get(id))?.pending_until === null;
    const tag = id => 'user-totp:' + id;
    const attempts = new Map();
    async function limit(id) {
        if (db.dialect === 'postgres') {
            if (await databaseRateLimit(db, 'totp', id, 8, 300000)) return;
            throw failure(429, 'Too many code attempts. Try again in five minutes.');
        }
        const time = now();
        if (attempts.size > 1000) for (const [key, bucket] of attempts) if (bucket.until <= time) attempts.delete(key);
        let bucket = attempts.get(id);
        if (!bucket || bucket.until <= time) { bucket = { until:time + 300000, attempts:0 }; attempts.set(id, bucket); }
        if (++bucket.attempts > 8) throw failure(429, 'Too many code attempts. Try again in five minutes.');
    }
    async function verify(id, code, setupSession = null) {
        await limit(id);
        const row = await get(id), setup = Boolean(setupSession);
        if (!row || (setup ? row.pending_session !== setupSession || !row.pending_until || row.pending_until <= now() : row.pending_until !== null)) {
            throw failure(403, setup ? 'Start authenticator setup again.' : 'Enable 2FA under More → Security first.');
        }
        if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw failure(403, 'Enter your six-digit authenticator code.');
        const secret = Buffer.from(keys.decrypt(row.secret_cipher, tag(id)), 'hex');
        const step = Math.floor(now() / 30000);
        const match = [step, step - 1, step + 1].find(candidate => candidate >= 0 &&
            (row.last_step === null || candidate > row.last_step) &&
            timingSafeEqual(Buffer.from(code), Buffer.from(totpCode(secret, candidate))));
        if (match === undefined) throw failure(403, 'Code invalid or already used. Try a fresh authenticator code.');
        const updated = await db.prepare(`UPDATE auth_totp SET last_step=?,pending_until=NULL,pending_session=NULL
            WHERE user_id=? AND secret_cipher=? AND (last_step IS NULL OR last_step<?)
            AND ${setup ? 'pending_until>?' : 'pending_until IS NULL'}`)
            .run(...[match,id,row.secret_cipher,match,...(setup ? [now()] : [])]);
        if (!updated.changes) throw failure(403, 'Code invalid or already used. Try a fresh authenticator code.');
    }
    function routes(app, { requireSession, reauthenticate, authorizeTransaction, alerts }) {
        const path = '/api/v1/security/two-factor';
        app.get(path, requireSession, async (req, res) => res.json({ enabled:await enabled(req.session.user_id) }));
        app.post(path + '/setup', requireSession, async (req, res) => {
            await reauthenticate(req, req.body.password, 'security');
            const id = req.session.user_id, bytes = randomBytes(20), secret = base32(bytes);
            await db.serialized('auth-user:' + id, async () => {
                if (await enabled(id)) throw failure(409, '2FA is already enabled.');
                await db.prepare(`INSERT INTO auth_totp VALUES (?,?,?,?,NULL)
                    ON CONFLICT (user_id) DO UPDATE SET secret_cipher=excluded.secret_cipher,
                    pending_until=excluded.pending_until,pending_session=excluded.pending_session,last_step=NULL`).run(id, keys.encrypt(bytes.toString('hex'), tag(id)), now() + 600000, req.session.token_hash);
            });
            res.json({ secret });
        });
        app.get(path + '/qr', requireSession, async (req, res) => {
            const id = req.session.user_id, row = await get(id);
            if (!row?.pending_until || row.pending_until <= now() || row.pending_session !== req.session.token_hash) throw failure(404, 'No authenticator setup is pending.');
            const secret = base32(Buffer.from(keys.decrypt(row.secret_cipher, tag(id)), 'hex'));
            const uri = 'otpauth://totp/Fatropay:' + encodeURIComponent(req.session.email) + '?secret=' + secret + '&issuer=Fatropay';
            res.type('image/svg+xml').send(paymentQrSvg(uri));
        });
        app.post(path + '/enable', requireSession, async (req, res) => {
            const id = req.session.user_id;
            await db.serialized('auth-user:' + id, async () => {
                await verify(id, req.body.code, req.session.token_hash);
                await db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(id, req.session.token_hash);
                await alerts?.enqueue(id, '2fa-enabled:' + randomBytes(16).toString('hex'), 'Two-factor authentication enabled',
                    'An authenticator was enabled on your Fatropay account.');
            });
            res.json({ enabled:true });
        });
        app.post(path + '/disable', requireSession, async (req, res) => {
            await reauthenticate(req, req.body.password, 'security');
            const id = req.session.user_id;
            await db.serialized('auth-user:' + id, async () => {
                await authorizeTransaction(req);
                await db.prepare('DELETE FROM auth_totp WHERE user_id=?').run(id);
                await db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(id, req.session.token_hash);
                await alerts?.enqueue(id, '2fa-disabled:' + randomBytes(16).toString('hex'), 'Two-factor authentication disabled',
                    'An authenticator was disabled on your Fatropay account.');
            });
            res.json({ enabled:false });
        });
    }
    return { enabled, verify, routes };
}
