import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { client } from './helpers/client.js';

test('support chat isolates merchant sessions, lets admins reply, and deduplicates retries', async () => {
    const admin = 'support-admin-'.repeat(4);
    const service = await createApp({ dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: admin, tokens: [] });
    const request = client(service.app);
    async function register(name) {
        const response = await request('/api/auth/register', '', 'POST', {
            name, email: name + '@example.test', password: 'a strong support test password'
        }, { 'content-type': 'application/json', 'x-fatropay-client': 'dashboard' });
        assert.equal(response.status, 201);
        return {
            id: response.body.merchant_id,
            headers: { cookie: response.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': response.body.csrf_token }
        };
    }
    try {
        const first = await register('merchant-one');
        const second = await register('merchant-two');
        const path = '/api/v1/support', inbox = '/api/admin/support', thread = inbox + '/' + first.id;
        const payload = { client_id: 'one', body: 'A question about payment order 12', sender: 'support' };
        assert.equal((await request(path, '')).status, 401);
        assert.equal((await request(inbox, '', 'GET', undefined, first.headers)).status, 401);
        assert.equal((await request(path, '', 'POST', payload, { cookie: first.headers.cookie })).status, 403);
        assert.equal((await request(path, '', 'POST', { ...payload, body: ' ' }, first.headers)).status, 400);
        const send = () => request(path, '', 'POST', payload, first.headers);
        const sent = await send();
        assert.equal(sent.status, 200);
        assert.equal(sent.body.message.sender, 'merchant');
        assert.equal((await send()).body.message.id, sent.body.message.id);
        assert.equal((await request(path, '', 'POST', { ...payload, body: 'edited text' }, first.headers)).status, 409);
        assert.deepEqual((await request(path, '', 'GET', undefined, second.headers)).body.messages, []);
        assert.equal((await request(inbox + '?search=MERCHANT-ONE', admin)).body.data[0].id, first.id);
        assert.equal((await request(inbox + '?search=merchant-two', admin)).body.data.length, 0);
        assert.equal((await request(inbox + '/missing', admin)).status, 404);
        assert.deepEqual((await request(thread, admin)).body.messages, [sent.body.message]);
        const reply = await request(thread, admin, 'POST', { client_id: 'reply-one', body: 'Please send your order reference.' });
        assert.equal(reply.body.message.sender, 'support');
        assert.deepEqual((await request(path, '', 'GET', undefined, first.headers)).body.messages, [sent.body.message, reply.body.message]);
        for (let i = 1; i <= 50; i++) {
            await service.db.prepare('INSERT INTO support_messages(merchant_id,sender,client_id,body,created_at) VALUES(?,?,?,?,?)')
                .run(first.id, 'support', 'extra-'+i, 'Message '+i, new Date().toISOString());
        }
        const latest = (await request(thread, admin)).body;
        assert.equal(latest.messages.length, 50);
        assert.equal(latest.before, latest.messages[0].id);
        const older = (await request(thread + '?before=' + latest.before, admin)).body;
        assert.deepEqual(older.messages, [sent.body.message, reply.body.message]);
        assert.equal(older.before, null);
    } finally {
        await service.db.close();
    }
});
