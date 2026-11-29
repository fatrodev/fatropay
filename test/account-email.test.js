import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApp } from '../src/app.js';
import { resendAccountEmail } from '../src/account-email.js';
import { client } from './helpers/client.js';

test('new users verify once, password reset links expire, and reset revokes all sessions', async () => {
    const sent = [];
    let now = Date.now();
    const service = await createApp({
        dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: 'a'.repeat(40), tokens: [],
        now: () => now, sendAccountEmail: async message => { sent.push(message); }
    });
    const request = client(service.app);
    const headers = { 'content-type': 'application/json', 'x-fatropay-client': 'dashboard' };
    const post = (path, body) => request('/api/auth/' + path, '', 'POST', body, headers);
    const account = { email: 'buyer@example.test', password: 'first strong password', name: 'Example Store' };
    try {
        const registration = await post('register', account);
        assert.equal(registration.status, 201);
        assert.equal(registration.body.verification_required, true);
        assert.equal(registration.headers['set-cookie'], undefined);
        assert.equal((await post('login', account)).status, 403);
        await post('resend-verification', { email: account.email });
        await post('forgot-password', { email: account.email });
        assert.equal(sent.length, 1);
        const verification = sent[0];
        assert.equal(verification.purpose, 'verify');
        const stored = await service.db.prepare('SELECT token_hash FROM auth_email_tokens').get();
        assert.equal(stored.token_hash, createHash('sha256').update(verification.token).digest('hex'));
        assert.equal((await post('verify-email', { token: verification.token })).status, 200);
        assert.equal((await post('verify-email', { token: verification.token })).status, 400);

        const login = await post('login', account);
        assert.equal(login.status, 200);
        const cookie = login.headers['set-cookie'][0].split(';')[0];
        const whoami = () => request('/api/auth/me', '', 'GET', undefined, { cookie });
        assert.equal((await whoami()).status, 200);

        const unknown = await post('forgot-password', { email: 'other@example.test' });
        const known = await post('forgot-password', { email: account.email });
        assert.equal(known.status, 202);
        assert.deepEqual(known.body, unknown.body);
        assert.equal(sent.length, 2);
        const replacement = 'another strong password';
        const reset = token => post('reset-password', { token, password: replacement });
        now += 31 * 60000;
        assert.equal((await reset(sent[1].token)).status, 400);
        await post('forgot-password', { email: account.email });
        const valid = sent[2].token;
        assert.equal((await reset(valid)).status, 200);
        assert.equal((await reset(valid)).status, 400);
        assert.equal((await whoami()).status, 401);
        assert.equal((await post('login', account)).status, 401);
        assert.equal((await post('login', { ...account, password: replacement })).status, 200);
    } finally {
        await service.db.close();
    }
});

test('Resend sends account links from Fatropay using the production domain', async () => {
    let request;
    const send = resendAccountEmail({ apiKey: 'test-key', fetcher: async (url, options) => {
        request = { url, options };
        return { ok: true };
    } });
    await send({ email: 'buyer@example.test', purpose: 'reset', token: 'a'.repeat(64), expiresInMinutes: 30 });
    const body = JSON.parse(request.options.body);
    assert.equal(request.url, 'https://api.resend.com/emails');
    assert.equal(body.from, 'Fatropay <accounts@fatropay.app>');
    assert.deepEqual(body.to, ['buyer@example.test']);
    assert.match(body.text, /https:\/\/fatropay\.app\/login\?mode=reset#token=a{64}/);
});

test('account and transfer emails share branded HTML and escape dynamic content', async () => {
    const sent = [];
    const send = resendAccountEmail({ apiKey:'fixture', fetcher:async (url, options) => {
        sent.push({ ...JSON.parse(options.body), headers:options.headers });
        return { ok:true };
    } });
    await send({ email:'owner@example.test', purpose:'verify', token:'verification-fixture', expiresInMinutes:60 });
    await send({ email:'owner@example.test', purpose:'alert', subject:'Transfer scheduled',
        message:'Reference <img src=unsafe>', idempotencyKey:'fixture-unique' });
    for (const email of sent) {
        assert.match(email.html, /https:\/\/fatropay.app\/favicon-96.png/);
        assert.match(email.html, /#d6fa78/);
        assert.ok(email.text);
    }
    assert.match(sent[0].html, /mode=verify#token=verification-fixture/);
    assert.match(sent[1].html, /&lt;img src=unsafe&gt;/);
    assert.equal(sent[1].headers['Idempotency-Key'], 'fixture-unique');
});
