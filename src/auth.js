import { readFile } from 'node:fs/promises';
import { databaseRateLimit, resetDatabaseRateLimit } from './rate-limits.js';
import { randomBytes, randomUUID, createHash, createHmac, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { getAddress } from 'ethers';
import { evmNetworks } from './networks.js';
import { qieIdAuth } from './qie-id-auth.js';
import { accountEmailFlow } from './account-email.js';
const scrypt = promisify(derive);
const digest = value => createHash('sha256').update(value).digest('hex');
const error = (status, message) => Object.assign(new Error(message), { status });
const passwordHash = async (password, salt) => Buffer.from(await scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }));
const emailOf = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = email => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const idleLimit = 15 * 60000;
const validPin = pin => typeof pin === 'string' && /^[0-9]{6}$/.test(pin);
const validPassword = password => typeof password === 'string' && password.length >= 12 && Buffer.byteLength(password) <= 256;
export async function installAuth(app, db, { secureCookies = false, wallets, sendAccountEmail, requireEmailVerification, twoFactor, alerts, now = Date.now, activeNetworks = evmNetworks, primaryNetwork = 'ethereum', openRegistration = true, qieIdResolver, pinKey, cookieName = 'fatropay_session', keyPrefix = 'fp_live_' }) {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL UNIQUE,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,salt TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS account_types(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, account_type TEXT NOT NULL CHECK (account_type IN ('personal', 'business')));
 CREATE TABLE IF NOT EXISTS account_usernames(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, username TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,csrf TEXT NOT NULL,expires_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS transaction_pins(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,pin_hash TEXT NOT NULL,salt TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS session_activity(token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,active_at INTEGER NOT NULL);`);
    const emailFlow = await accountEmailFlow(db, { sendAccountEmail, digest, alerts, now });
    const qie = await qieIdAuth(db, {now, resolve:qieIdResolver});
    const dummySalt = randomBytes(16).toString('hex');
    const cookieToken = req => { const cookie = (req.headers.cookie || '').split(';').find(v => v.trim().startsWith(cookieName + '=')); return cookie ? cookie.trim().slice(cookieName.length + 1) : ''; };
    const session = req => db.prepare(`SELECT s.*,u.email,u.merchant_id,
        p.user_id AS pin_user,a.active_at FROM sessions s JOIN users u ON u.id=s.user_id
        LEFT JOIN transaction_pins p ON p.user_id=u.id LEFT JOIN session_activity a ON a.token_hash=s.token_hash
        WHERE s.token_hash=? AND s.expires_at>?`).get(digest(cookieToken(req)), Date.now());
    const locked = s => s.pin_user && (s.active_at === null || Number(s.active_at) <= now() - idleLimit);
    const lockError = () => error(423, 'Enter your transaction PIN to unlock Fatropay');
    const activity = token => db.prepare(`INSERT INTO session_activity VALUES(?,?)
        ON CONFLICT(token_hash) DO UPDATE SET active_at=excluded.active_at
        WHERE session_activity.active_at<excluded.active_at`).run(token, now());
    const setCookie = (res, token, maxAge) => res.cookie(cookieName, token, { httpOnly: true, secure: secureCookies, sameSite: 'strict', path: '/', maxAge });
    const issue = async (req, res, userId) => {
        const token = randomBytes(32).toString('hex'), csrf = randomBytes(32).toString('hex');
        const tokenHash = digest(token), lifetime = 8 * 60 * 60000;
        await db.transaction(async () => {
            await db.prepare('DELETE FROM sessions WHERE token_hash=? OR expires_at<=?').run(digest(cookieToken(req)), Date.now());
            await db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(tokenHash, userId, csrf, Date.now() + lifetime);
            await activity(tokenHash);
        })();
        setCookie(res, token, lifetime);
        return csrf;
    };
    // JSON and a custom header keep browser mutations out of cross-origin forms.
    app.use('/api/auth', (req, res, next) => {
        if (req.method !== 'GET' && ((req.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json' || req.get('X-Fatropay-Client') !== 'dashboard' || req.get('Sec-Fetch-Site') === 'cross-site'))
            return next(error(403, 'Invalid authentication request'));
        next();
    });
    const attempts = new Map();
    const timer = setInterval(() => {
        for (const [k, v] of attempts)
            if (v.until < Date.now())
                attempts.delete(k);
    }, 60000);
    timer.unref();
    app.use('/api/auth', async (req, res, next) => {
        if (!['/login', '/register', '/resend-verification', '/verify-email', '/forgot-password', '/reset-password', '/qie/challenge', '/qie/login'].includes(req.path))
            return next();
        if (db.dialect === 'postgres') {
            if (!await databaseRateLimit(db, 'auth', req.ip, 15, 15 * 60000))
                return next(error(429, 'Too many attempts. Try again in 15 minutes.'));
            return next();
        }
        const k = req.ip;
        let a = attempts.get(k);
        if (!a || a.until < Date.now()) {
            a = { count: 0, until: Date.now() + 15 * 60000 };
            attempts.set(k, a);
        }
        if (++a.count > 15)
            return next(error(429, 'Too many attempts. Try again in 15 minutes.'));
        next();
    });
    const usernameOf = value => {
        if (value === undefined || value === '') return null;
        if (typeof value !== 'string' || !/^[a-z0-9_.-]{3,30}$/i.test(value))
            throw error(400, 'Use 3 to 30 letters, numbers, periods, underscores or hyphens for the username');
        return value.toLowerCase();
    };
    const accountTypeFor = async userId => (await db.prepare('SELECT account_type FROM account_types WHERE user_id=?').get(userId))?.account_type ?? 'business';
    const usernameFor = async userId => (await db.prepare('SELECT username FROM account_usernames WHERE user_id=?').get(userId))?.username ?? null;
    const saveUsername = (userId, username) => username
        ? db.prepare('INSERT INTO account_usernames(user_id,username) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username').run(userId, username)
        : db.prepare('DELETE FROM account_usernames WHERE user_id=?').run(userId);
    app.post('/api/auth/qie/challenge', async (req, res) => {
        if (req.body.purpose === 'register' && !openRegistration) throw error(403, 'Registration is closed for this deployment.');
        res.set('Cache-Control', 'no-store').json(await qie.challenge(req.body.name, req.body.purpose, req.body.address));
    });
    app.post('/api/auth/qie/login', async (req, res) => {
        const proof = await qie.verify(req.body.qie_proof, 'login');
        const user = await db.prepare('SELECT email FROM users WHERE id=?').get(proof.userId);
        if (!user) throw error(401, 'QIE ID is not linked to an account');
        const csrf = await emailFlow.lock(proof.userId, async () => {
            if (!await qie.isLinked(proof)) throw error(401, 'This QIE ID is no longer linked. Sign in with email.');
            if (await emailFlow.isPending(proof.userId)) return null;
            if (await twoFactor?.enabled(proof.userId)) {
                if (!req.body.totp_code) return false;
                await twoFactor.verify(proof.userId, req.body.totp_code);
            }
            await proof.consume();
            return issue(req, res, proof.userId);
        });
        if (csrf === false) return res.status(403).json({ two_factor_required:true });
        if (!csrf) return res.status(403).json({ error:'Verify your email before signing in.', verification_required:true, email:user.email });
        res.json({ email:user.email, csrf_token:csrf });
    });
    app.post('/api/auth/register', async (req, res) => {
        if (!openRegistration) throw error(403, 'Registration is closed for this Fatropay deployment.');
        const email = emailOf(req.body.email), { password, name, account_type = 'business' } = req.body;
        if (!['personal', 'business'].includes(account_type))
            throw error(400, 'Choose a personal or business account');
        const username = usernameOf(req.body.username);
        if (!validEmail(email))
            throw error(400, 'Enter a valid email address');
        if (!validPassword(password))
            throw error(400, 'Use a password of at least 12 characters (maximum 256 bytes)');
        if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name))
            throw error(400, account_type === 'personal' ? 'Enter your full name (maximum 100 characters)' : 'Enter a business name (maximum 100 characters)');
        if (requireEmailVerification && !sendAccountEmail)
            throw error(503, 'Email verification is temporarily unavailable');
        let wallet = null;
        if (req.body.wallet) {
            try {
                wallet = getAddress(req.body.wallet);
                if (wallet === '0x0000000000000000000000000000000000000000')
                    throw 0;
            }
            catch {
                throw error(400, 'Enter a valid nonzero Ethereum wallet');
            }
        }
        const proof = req.body.qie_proof === undefined ? null : await qie.verify(req.body.qie_proof, 'register');
        const salt = randomBytes(16).toString('hex'), encoded = (await passwordHash(password, salt)).toString('hex'), merchantId = randomUUID(), userId = randomUUID(), apiKey = `${keyPrefix}${randomBytes(32).toString('hex')}`;
        try {
            await db.transaction(async () => {
                await db.prepare('INSERT INTO merchants VALUES(?,?,?,?)').run(merchantId, name.trim(), wallet, digest(apiKey));
                await db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?)').run(userId, merchantId, email, encoded, salt, new Date().toISOString());
                if (req.body.account_type !== undefined)
                    await db.prepare('INSERT INTO account_types(user_id,account_type) VALUES(?,?)').run(userId, account_type);
                if (username) await saveUsername(userId, username);
                if (proof) {
                    await proof.consume();
                    await qie.link(proof, userId);
                }
                if (requireEmailVerification)
                    await emailFlow.markPending(userId);
                for (const network of activeNetworks.filter(network => network.family === 'evm'))
                    await wallets.get(merchantId, network.id);
            })();
        }
        catch (e) {
            if (['SQLITE_CONSTRAINT_UNIQUE', '23505'].includes(e.code))
                throw error(409, proof ? 'This email, username, or QIE ID is already in use.' : 'This email or username is already in use.');
            throw e;
        }
        if (requireEmailVerification) {
            const sent = await emailFlow.send({ id:userId, email }, 'verify');
            return res.status(201).json({ email, verification_required:true, email_delivery_failed:!sent });
        }
        const csrf = await issue(req, res, userId);
        res.status(201).json({ email, merchant_id: merchantId, wallet: (await wallets.get(merchantId, primaryNetwork)).address, csrf_token: csrf });
    });
    app.post('/api/auth/login', async (req, res) => {
        const identifier = emailOf(req.body.email), password = req.body.password;
        if (typeof password !== 'string' || Buffer.byteLength(password) > 256 || identifier.length > 254)
            throw error(401, 'Login or password is incorrect');
        const user = identifier.includes('@')
            ? await db.prepare('SELECT * FROM users WHERE email=?').get(identifier)
            : await db.prepare('SELECT u.* FROM users u JOIN account_usernames n ON n.user_id=u.id WHERE n.username=?').get(identifier);
        const candidate = await passwordHash(password, user?.salt || dummySalt);
        if (!user || !timingSafeEqual(candidate, Buffer.from(user.password_hash, 'hex')))
            throw error(401, 'Login or password is incorrect');
        const csrf = await emailFlow.lock(user.id, async () => {
            const current = await db.prepare('SELECT password_hash FROM users WHERE id=?').get(user.id);
            if (current?.password_hash !== user.password_hash)
                throw error(401, 'Login or password is incorrect');
            if (await emailFlow.isPending(user.id))
                return null;
            if (await twoFactor?.enabled(user.id)) {
                if (!req.body.totp_code) return false;
                await twoFactor.verify(user.id, req.body.totp_code);
            }
            return issue(req, res, user.id);
        });
        if (csrf === false) return res.status(403).json({ two_factor_required:true });
        if (!csrf)
            return res.status(403).json({ error:'Verify your email before signing in.', verification_required:true, email:user.email });
        res.json({ email: user.email, csrf_token:csrf });
    });
    async function requestAccountEmail(req, res, purpose) {
        const email = emailOf(req.body.email);
        if (!validEmail(email))
            throw error(400, 'Enter a valid email address');
        if (!sendAccountEmail)
            throw error(503, 'Account email is temporarily unavailable');
        const user = await db.prepare('SELECT id,email FROM users WHERE email=?').get(email);
        if (user)
            await emailFlow.send(user, purpose);
        res.status(202).json({ ok:true });
    }
    app.post('/api/auth/resend-verification', (req, res) => requestAccountEmail(req, res, 'verify'));
    app.post('/api/auth/forgot-password', (req, res) => requestAccountEmail(req, res, 'reset'));
    app.post('/api/auth/verify-email', async (req, res) => {
        const record = await emailFlow.find(req.body.token, 'verify');
        if (!await emailFlow.verify(record))
            throw error(400, 'This verification link is invalid, expired, or already used.');
        res.json({ ok:true });
    });
    app.post('/api/auth/reset-password', async (req, res) => {
        if (!validPassword(req.body.password))
            throw error(400, 'Use a password of at least 12 characters (maximum 256 bytes)');
        const record = await emailFlow.find(req.body.token, 'reset');
        if (!record)
            throw error(400, 'This password reset link is invalid, expired, or already used.');
        const salt = randomBytes(16).toString('hex');
        const hash = (await passwordHash(req.body.password, salt)).toString('hex');
        if (!await emailFlow.reset(record, hash, salt))
            throw error(400, 'This password reset link is invalid, expired, or already used.');
        res.json({ ok:true });
    });
    const sessionStatus = s => ({ csrf_token:s.csrf, transaction_pin_enabled:!!s.pin_user,
        idle_remaining_ms:s.pin_user ? Math.max(0, Number(s.active_at) + idleLimit - now()) : null });
    const checkCsrf = (req, s) => {
        if (req.get('X-CSRF-Token') !== s.csrf || req.get('Sec-Fetch-Site') === 'cross-site')
            throw error(403, 'Invalid session request');
    };
    app.get('/api/auth/me', async (req, res) => {
        const s = await session(req);
        if (!s)
            throw error(401, 'Sign in to continue');
        res.set('Cache-Control','no-store');
        if (locked(s)) throw lockError();
        res.json({ email:s.email, merchant_id:s.merchant_id, ...sessionStatus(s) });
    });
    app.post('/api/auth/unlock', async (req, res) => {
        const s = await session(req);
        if (!s) throw error(401, 'Sign in to continue');
        if (!s.pin_user) throw error(403, 'Transaction PIN is unavailable');
        await verifyPin(s.user_id, req.body.pin);
        await activity(s.token_hash);
        res.set('Cache-Control','no-store').json(sessionStatus({...s, active_at:now()}));
    });
    app.post('/api/auth/activity', requireSession, async (req, res) => {
        const s = req.session;
        if (s.pin_user) await activity(s.token_hash);
        res.set('Cache-Control','no-store').json(sessionStatus({...s, active_at:now()}));
    });
    async function requireSession(req, res, next) {
        const s = await session(req);
        if (!s)
            return next(error(401, 'Sign in to continue'));
        if (locked(s)) return next(lockError());
        if (!['GET', 'HEAD'].includes(req.method)) checkCsrf(req, s);
        req.session = s;
        req.merchant = await db.prepare('SELECT * FROM merchants WHERE id=?').get(s.merchant_id);
        next();
    }
    app.post('/api/auth/logout', requireSession, async (req, res) => { await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(req.session.token_hash); setCookie(res, '', 0); res.json({ ok: true }); });
    app.get('/api/v1/account/transaction-pin', requireSession, async (req, res) => {
        res.set('Cache-Control','no-store').json({ enabled:!!req.session.pin_user });
    });
    app.post('/api/v1/account/transaction-pin', requireSession, async (req, res) => {
        if (!validPin(req.body.pin) || /^(\d)\1{5}$/.test(req.body.pin) || ['123456','654321','012345'].includes(req.body.pin))
            throw error(400, 'Choose a six-digit PIN without common sequences or repeated digits');
        await reauthenticate(req, req.body.password, 'security');
        const user = req.session.user_id;
        const salt = randomBytes(16).toString('hex');
        const hash = (await hashPin(req.body.pin, salt)).toString('hex');
        await db.serialized('auth-user:' + user, async () => {
            if (await db.prepare('SELECT user_id FROM transaction_pins WHERE user_id=?').get(user))
                await verifyPin(user, req.body.current_pin);
            await db.prepare(`INSERT INTO transaction_pins VALUES(?,?,?)
                ON CONFLICT(user_id) DO UPDATE SET pin_hash=excluded.pin_hash,salt=excluded.salt`).run(user, hash, salt);
            await db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?')
                .run(user,req.session.token_hash);
            await activity(req.session.token_hash);
        });
        res.set('Cache-Control','no-store').json(sessionStatus({...req.session,pin_user:user,active_at:now()}));
    });
    app.get('/api/v1/account/qie-id', requireSession, async (req, res) => {
        const qie_id = await qie.nameFor(req.session.user_id);
        res.set('Cache-Control','no-store').json({qie_id,authorization:'pin'});
    });
    app.post('/api/v1/account/qie-id/authorize', requireSession, async (req,res) => {
        const grant = await emailFlow.lock(req.session.user_id, async () => {
            if (await qie.nameFor(req.session.user_id)) throw error(409,'Disconnect the existing QIE ID first.');
            await authorizeTransaction(req);
            return qie.grant(req.session);
        });
        res.set('Cache-Control','no-store').json({grant});
    });
    app.post('/api/v1/account/qie-id', requireSession, async (req, res) => {
        const userId = req.session.user_id;
        const proof = await qie.verify(req.body.qie_proof, 'link');
        try {
            await emailFlow.lock(userId, async () => {
                if (req.body.grant !== undefined) {
                    if (await qie.nameFor(userId)) throw error(409,'Disconnect the existing QIE ID first.');
                    await qie.consumeGrant(req.body.grant, req.session);
                } else await authorizeTransaction(req);
                await proof.consume();
                await qie.link(proof, userId);
            });
        } catch (failure) {
            if (['SQLITE_CONSTRAINT_UNIQUE', '23505'].includes(failure.code)) throw error(409, 'This QIE ID is already linked to an account.');
            throw failure;
        }
        res.set('Cache-Control', 'no-store').json({qie_id:proof.name});
    });
    app.delete('/api/v1/account/qie-id', requireSession, async (req, res) => {
        const user = req.session.user_id;
        await emailFlow.lock(user, async () => {
            if (!await qie.nameFor(user)) return;
            await authorizeTransaction(req);
            await qie.unlink(user);
        });
        res.set('Cache-Control','no-store').json({qie_id:null});
    });
    const sandbox = activeNetworks.find(network => network.id === primaryNetwork && network.testnet);
    app.get('/api/v1/account/profile', requireSession, async (req, res) => {
        const username = await usernameFor(req.session.user_id);
        const [qie_id, two_factor_enabled, account_type] = await Promise.all([qie.nameFor(req.session.user_id), twoFactor?.enabled(req.session.user_id), accountTypeFor(req.session.user_id)]);
        res.set('Cache-Control', 'no-store').json({ name:req.merchant.name, username, account_type, email:req.session.email, qie_id, qie_id_available:!sandbox, two_factor_enabled:!!two_factor_enabled });
    });
    app.patch('/api/v1/account/profile', requireSession, async (req, res) => {
        const userId = req.session.user_id;
        const account_type = await accountTypeFor(userId);
        const name = req.body?.name === undefined ? req.merchant.name : typeof req.body.name === 'string' ? req.body.name.trim() : '';
        if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name))
            throw error(400, account_type === 'personal' ? 'Enter your full name up to 100 characters' : 'Enter a business name up to 100 characters');
        try {
            await db.transaction(async () => {
                if (req.body.username !== undefined) await saveUsername(userId, usernameOf(req.body.username));
                if (req.body.name !== undefined) await db.prepare('UPDATE merchants SET name=? WHERE id=?').run(name, req.merchant.id);
            })();
        } catch (failure) {
            if (['SQLITE_CONSTRAINT_UNIQUE', '23505'].includes(failure.code)) throw error(409, 'This username is already in use.');
            throw failure;
        }
        res.set('Cache-Control', 'no-store').json({ name, username:await usernameFor(userId), account_type, email:req.session.email });
    });
    app.post('/api/account/api-key', requireSession, async (req, res) => { await authorizeTransaction(req); const key = `${keyPrefix}${randomBytes(32).toString('hex')}`; await db.prepare('UPDATE merchants SET key_hash=? WHERE id=?').run(digest(key), req.merchant.id); res.json({ api_key: key }); });
    const accountPage = filename => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const s = await session(req);
        if (!s) return res.redirect('/login');
        if (filename !== 'dashboard.html' && locked(s)) return res.redirect('/dashboard');
        res.sendFile(new URL('./views/' + filename, import.meta.url).pathname);
    };
    app.get(['/dashboard', '/dashboard.html'], accountPage('dashboard.html'));
    app.get('/chat', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.redirect('/dashboard?chat=' + (req.query.mode === 'support' ? 'support' : 'ai'));
    });
    const accountPreview = filename => (req, res) => {
        res.set('X-Frame-Options', 'SAMEORIGIN');
        res.set('Content-Security-Policy', "default-src 'self'; style-src 'self'; frame-ancestors 'self'");
        return accountPage(filename)(req, res);
    };
    app.get('/chat/preview', accountPreview('embedded-checkout.html'));
    app.get('/invoice-preview', accountPreview('invoice.html'));
    const loginPage = new URL('../public/login.html', import.meta.url);
    if (sandbox) {
        const sandboxLogin = (await readFile(loginPage, 'utf8'))
            .replace('<body class="auth-page">', '<body class="auth-page" data-sandbox="' + sandbox.name + '">')
            .replace('<title>Sign in · Fatropay</title>', '<title>' + sandbox.name + ' sandbox · Fatropay</title>');
        app.get('/', async (req, res) => {
            res.set('Cache-Control', 'no-store');
            res.redirect(await session(req) ? '/dashboard' : openRegistration ? '/login?mode=register' : '/login');
        });
        app.get('/login', (req, res) => res.set('Cache-Control', 'no-store').type('html').send(sandboxLogin));
    } else {
        app.get('/login', (req, res) => res.sendFile(loginPage.pathname));
    }
    const withdrawalAttempts=new Map();
    async function reauthenticate(req,password,purpose='withdrawal'){
        const label=purpose==='payment-recovery'?'payment recovery':purpose==='security'?'security changes':'withdrawal';
        const key=purpose+':'+req.session.user_id;
        if(db.dialect==='postgres'){
            if(!await databaseRateLimit(db,purpose+'-password',key,5,15*60000))throw error(429,`Too many ${label} confirmation attempts. Try again in 15 minutes.`);
        }else{
            const now=Date.now();let record=withdrawalAttempts.get(key);
            if(!record||record.until<=now){record={count:0,until:now+15*60000};withdrawalAttempts.set(key,record);}
            if(++record.count>5)throw error(429,`Too many ${label} confirmation attempts. Try again in 15 minutes.`);
        }
        if(typeof password!=='string'||Buffer.byteLength(password)>256)throw error(403,`Enter your account password to authorize ${label}`);
        const user=await db.prepare('SELECT password_hash,salt FROM users WHERE id=?').get(req.session.user_id);
        const candidate=await passwordHash(password,user?.salt||dummySalt);
        if(!user||!timingSafeEqual(candidate,Buffer.from(user.password_hash,'hex')))throw error(403,'The account password is incorrect');
    }
    const hashPin = (pin, salt) => passwordHash(createHmac('sha256', pinKey).update(pin).digest('hex'), salt);
    async function verifyPin(user, pin) {
        if (!validPin(pin)) throw error(403, 'Enter your six-digit transaction PIN');
        const key = 'transaction-pin:' + user;
        if (db.dialect === 'postgres') {
            if (!await databaseRateLimit(db,'transaction-pin',user,8,15*60000))
                throw error(429, 'Too many PIN attempts. Try again in 15 minutes.');
        } else {
            let record = withdrawalAttempts.get(key);
            if (!record || record.until <= now()) {
                record = {count:0,until:now()+15*60000};
                withdrawalAttempts.set(key,record);
            }
            if (++record.count > 8) throw error(429, 'Too many PIN attempts. Try again in 15 minutes.');
        }
        const saved = await db.prepare('SELECT pin_hash,salt FROM transaction_pins WHERE user_id=?').get(user);
        if (!saved || !timingSafeEqual(await hashPin(pin,saved.salt),Buffer.from(saved.pin_hash,'hex')))
            throw error(403, 'Incorrect transaction PIN');
        if (db.dialect === 'postgres') await resetDatabaseRateLimit(db,'transaction-pin',user);
        else withdrawalAttempts.delete(key);
    }
    function requireTransactionPin(req) {
        if (!req.session.pin_user) throw error(403,'Set up a transaction PIN under Security → Transaction PIN to continue.');
    }
    async function authorizeTransaction(req) {
        requireTransactionPin(req);
        return verifyPin(req.session.user_id,req.body?.pin);
    }
    return { requireSession,reauthenticate,requireTransactionPin,authorizeTransaction };

}
