import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Wallet } from 'ethers';
import { createApp } from '../src/app.js';
function client(app) {
    return (path, { method = 'GET', body, cookie, csrf, headers = {} } = {}) => new Promise((resolve, reject) => {
        const req = new IncomingMessage(new Socket());
        req.url = path;
        req.method = method;
        req.headers = { host: 'localhost', ...(body ? { 'content-type': 'application/json', 'x-fatropay-client': 'dashboard' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers };
        req.body = body;
        Object.defineProperty(req.socket, 'remoteAddress', { value: '127.0.0.1' });
        const res = new ServerResponse(req);
        res.end = function (data) {
            const text = data?.toString() || '';
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                parsed = text;
            }
            const headers = res.getHeaders();
            if (headers['set-cookie'] && !Array.isArray(headers['set-cookie']))
                headers['set-cookie'] = [headers['set-cookie']];
            resolve({ status: res.statusCode, body: parsed, headers, cookie: headers['set-cookie']?.[0]?.split(';')[0] });
            return this;
        };
        app.handle(req, res, reject);
    });
}
const config = { masterKey: 'ab'.repeat(32), adminToken: 'admin'.repeat(12), dbPath: ':memory:' };
test('registration, login, session protection, API key rotation and logout', async () => {
    const { app, db } = await createApp({ ...config, secureCookies: true });
    const request = client(app);
    const account = { email: '  Store@Example.com ', name: 'My store', password: 'a long unique passphrase', wallet: Wallet.createRandom().address };
    try {
        assert.equal((await request('/dashboard')).headers.location, '/login');
        assert.equal((await request('/api/auth/register', { method: 'POST', body: { ...account, password: 'short' } })).status, 400);
        const registration = await request('/api/auth/register', { method: 'POST', body: account });
        assert.equal(registration.status, 201);
        assert.equal(registration.body.email, 'store@example.com');
        assert.ok(registration.cookie);
        assert.match(registration.headers['set-cookie'][0], /HttpOnly/);
        assert.match(registration.headers['set-cookie'][0], /SameSite=Strict/);
        assert.match(registration.headers['set-cookie'][0], /Secure/);
        const user = await db.prepare('SELECT * FROM users').get();
        assert.notEqual(user.password_hash, account.password);
        assert.equal(user.password_hash.length, 128);
        assert.ok(!JSON.stringify(registration.body).includes(account.password));
        assert.notEqual((await db.prepare('SELECT token_hash FROM sessions').get()).token_hash, registration.cookie.split('=')[1]);
        const cookie = registration.cookie, csrf = registration.body.csrf_token;
        assert.equal((await request('/api/auth/me', { cookie })).body.email, 'store@example.com');
        assert.equal((await request('/api/v1/merchant', { cookie })).body.name, account.name);
        const profilePath = '/api/v1/account/profile';
        assert.equal((await request(profilePath)).status, 401);
        assert.deepEqual((await request(profilePath, {cookie})).body, {name:account.name, username:null, account_type:'business', email:'store@example.com', qie_id:null, qie_id_available:true, two_factor_enabled:false});
        assert.equal((await request(profilePath, {method:'PATCH', cookie, body:{name:'Invalid request'}})).status, 403);
        assert.equal((await request(profilePath, {method:'PATCH', cookie, csrf, body:{name:'   '}})).status, 400);
        const renamed = await request(profilePath, {method:'PATCH', cookie, csrf, body:{name:'  New store  ',username:'New.Store'}});
        assert.deepEqual(renamed.body, {name:'New store', username:'new.store', account_type:'business', email:'store@example.com'});
        assert.equal((await request('/api/v1/merchant', {cookie})).body.name, 'New store');
        assert.equal((await request('/api/v1/payments', { method: 'POST', cookie, body: { amount: '0.01' }, headers: { 'idempotency-key': 'no-csrf' } })).status, 403);
        const payment = await request('/api/v1/payments', { method: 'POST', cookie, csrf, body: { amount: '0.01', reference: 'order' }, headers: { 'idempotency-key': 'order' } });
        assert.equal(payment.status, 201);
        assert.equal((await request('/api/account/api-key', { method: 'POST', cookie, body: {} })).status, 403);
        assert.equal((await request('/api/account/api-key', { method: 'POST', cookie, csrf, body: {}, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
        const pin = '482706';
        assert.equal((await request('/api/v1/account/transaction-pin', { method:'POST',cookie,csrf,body:{password:account.password,pin} })).status,200);
        const first = await request('/api/account/api-key', { method: 'POST', cookie, csrf, body: {pin} });
        assert.match(first.body.api_key, /^fp_live_/);
        assert.equal((await request('/api/v1/payments', { headers: { authorization: 'Bearer ' + first.body.api_key } })).body.data.length, 1);
        const second = await request('/api/account/api-key', { method: 'POST', cookie, csrf, body: {pin} });
        assert.notEqual(second.body.api_key, first.body.api_key);
        assert.equal((await request('/api/v1/merchant', { headers: { authorization: 'Bearer ' + first.body.api_key } })).status, 401);
        assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: account.email, password: 'incorrect' } })).status, 401);
        const login = await request('/api/auth/login', { method: 'POST', cookie, body: { email: 'New.Store', password: account.password } });
        assert.equal(login.status, 200);
        assert.notEqual(login.cookie, cookie);
        assert.equal((await request('/api/auth/me', { cookie })).status, 401);
        const loggedOut = await request('/api/auth/logout', { method: 'POST', cookie: login.cookie, csrf: login.body.csrf_token, body: {} });
        assert.equal(loggedOut.status, 200);
        assert.match(loggedOut.headers['set-cookie'][0], /Max-Age=0/);
        assert.equal((await request('/api/auth/me', { cookie: login.cookie })).status, 401);
        const relogin = await request('/api/auth/login', { method: 'POST', body: { email: 'store@example.com', password: account.password } });
        await db.prepare('UPDATE sessions SET expires_at=0').run();
        assert.equal((await request('/api/v1/merchant', { cookie: relogin.cookie })).status, 401);
    }
    finally {
        await db.close();
    }
});
test('signup cannot take over an existing email, tenants remain separate, authentication is rate limited', async () => {
    const { app, db } = await createApp(config), request = client(app);
    const account = { email: 'one@example.com', name: 'One', password: 'long enough passphrase', wallet: Wallet.createRandom().address };
    try {
        const one = await request('/api/auth/register', { method: 'POST', body: account });
        const duplicate = await request('/api/auth/register', { method: 'POST', body: { ...account, email: 'ONE@example.com' } });
        assert.equal(duplicate.status, 409);
        assert.equal((await db.prepare('SELECT count(*) n FROM merchants').get()).n, 1);
        const two = await request('/api/auth/register', { method: 'POST', body: { ...account, email: 'two@example.com', name: 'Two' } });
        assert.notEqual(one.body.merchant_id, two.body.merchant_id);
        assert.equal((await request('/api/v1/payments', { method: 'POST', cookie: one.cookie, csrf: one.body.csrf_token, body: { amount: '1' }, headers: { 'idempotency-key': 'one' } })).status, 201);
        assert.deepEqual((await request('/api/v1/payments', { cookie: two.cookie })).body.data, []);
        assert.equal((await request('/api/auth/login', { method: 'POST', body: account, headers: { 'x-fatropay-client': 'foreign' } })).status, 403);
        let last;
        for (let i = 0; i < 16; i++)
            last = await request('/api/auth/login', { method: 'POST', body: { email: 'missing@example.com', password: 'wrong' } });
        assert.equal(last.status, 429);
    }
    finally {
        await db.close();
    }
});

test('QIE ID registration, sign-in and linking require a fresh signature from the resolved wallet', async () => {
    const signer = Wallet.createRandom(), unrelated = Wallet.createRandom(), replacement = Wallet.createRandom();
    let resolved = signer.address;
    const { app, db } = await createApp({ ...config, qieIdResolver:async name => {
        assert.equal(name, 'merchant.qie');
        return resolved;
    } });
    const request = client(app);
    const post = (path, body, session={}) => request('/api/auth/' + path, {method:'POST',body,...session});
    const proof = async (purpose, wallet=signer) => {
        const challenge = await post('qie/challenge', {name:'merchant.qie',purpose});
        assert.equal(challenge.status, 200);
        return {nonce:challenge.body.nonce,signature:await wallet.signMessage(challenge.body.message)};
    };
    const account = {email:'qie-merchant@example.test', username:'merchant-shop', name:'Merchant Shop', password:'merchant test password'};
    try {
        assert.equal((await post('register', {...account,qie_proof:await proof('register', unrelated)})).status,401);
        assert.equal((await post('register', {...account,qie_proof:await proof('register')})).status,201);
        const login = await proof('login');
        const authenticated = await post('qie/login', {qie_proof:login});
        assert.equal(authenticated.status,200);
        assert.equal((await post('qie/login', {qie_proof:login})).status,401);
        resolved = replacement.address;
        assert.equal((await post('qie/login', {qie_proof:await proof('login', replacement)})).status,401);
        const pin = '482706';
        assert.equal((await request('/api/v1/account/transaction-pin', {method:'POST',cookie:authenticated.cookie,
            csrf:authenticated.body.csrf_token,body:{password:account.password,pin}})).status,200);
        const relink = await request('/api/v1/account/qie-id', {method:'POST',cookie:authenticated.cookie,
            csrf:authenticated.body.csrf_token,body:{pin,qie_proof:await proof('link',replacement)}});
        assert.equal(relink.status,200);
        assert.equal(relink.body.qie_id,'merchant.qie');
        assert.equal((await post('qie/login', {qie_proof:await proof('login',replacement)})).status,200);
        const disconnect = body => request('/api/v1/account/qie-id', {method:'DELETE',cookie:authenticated.cookie,
            csrf:authenticated.body.csrf_token,body});
        assert.equal((await disconnect({password:'incorrect'})).status,403);
        assert.deepEqual((await disconnect({pin})).body,{qie_id:null});
        assert.equal((await post('qie/login', {qie_proof:await proof('login',replacement)})).status,401);
        assert.equal((await post('login', {email:account.email,password:account.password})).status,200);
    } finally { await db.close(); }
});

test('QIE wallet sign-in finds the linked ID and a PIN-authorized link grant is single-use', async () => {
    const replacement = Wallet.createRandom();
    const {app,db} = await createApp({...config,qieIdResolver:async name => {
        assert.equal(name,'merchant.qie');
        return replacement.address;
    }});
    const request = client(app);
    const post = (path,body) => request('/api/auth/' + path,{method:'POST',body});
    const account = {name:'Merchant',email:'wallet-first@example.test',password:'merchant test password'};
    async function proof(purpose,wallet) {
        const challenge = await post('qie/challenge',{name:'merchant.qie',purpose});
        assert.equal(challenge.status,200);
        return {nonce:challenge.body.nonce,signature:await wallet.signMessage(challenge.body.message)};
    }
    try {
        const authenticated = await post('register',account);
        assert.equal(authenticated.status,201);
        const settings = (path, body, method='POST') => request('/api/v1/account/' + path,{
            method,cookie:authenticated.cookie,csrf:authenticated.body.csrf_token,body
        });
        assert.equal((await settings('transaction-pin',{pin:'482706',password:account.password})).status,200);
        assert.equal((await settings('qie-id',undefined,'GET')).body.authorization,'pin');
        assert.equal((await settings('qie-id/authorize',{password:account.password})).status,403);
        const authorization = await settings('qie-id/authorize',{pin:'482706'});
        assert.equal(authorization.status,200);
        assert.equal((await settings('qie-id',{grant:authorization.body.grant,qie_proof:await proof('link',replacement)})).status,200);
        const automatic = await post('qie/challenge',{address:replacement.address,purpose:'login'});
        assert.equal(automatic.body.name,'merchant.qie');
        const signed = await replacement.signMessage(automatic.body.message);
        assert.equal((await post('qie/login',{qie_proof:{nonce:automatic.body.nonce,signature:signed}})).status,200);
        assert.equal((await settings('qie-id',{pin:'482706'},'DELETE')).status,200);
        assert.equal((await settings('qie-id',{grant:authorization.body.grant,qie_proof:await proof('link',replacement)})).status,403);
    } finally { await db.close(); }
});

test('signup validates and saves personal and business account types', async () => {
    const { app, db } = await createApp(config);
    const request = client(app);
    try {
        const base = { email:'personal@example.com', password:'a strong unique password', name:'Alex Taylor' };
        const register = body => request('/api/auth/register', { method:'POST', body });
        assert.equal((await register({ ...base, account_type:'unknown' })).status, 400);
        assert.match((await register({ ...base, account_type:'personal', name:'' })).body.error, /full name/);
        for (const account_type of ['personal', 'business']) {
            const name = account_type === 'personal' ? base.name : 'Taylor Store';
            const result = await register({ ...base, email:account_type + '@example.com', account_type, name });
            assert.equal(result.status, 201);
            const profile = await request('/api/v1/account/profile', { cookie:result.cookie });
            assert.equal(profile.body.account_type, account_type);
            assert.equal(profile.body.name, name);
        }
    } finally { await db.close(); }
});
