import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postgresStatement, postgresDatabase, postgresPool } from '../src/database.js';
import { installWorkerRoutes, withDatabaseLease } from '../src/workers.js';
import express from 'express';
import { client } from './helpers/client.js';
test('Postgres statements bind values, preserve literals and target the private schema', () => {
    const value = "'; DROP TABLE payments; --";
    assert.deepEqual(postgresStatement("SELECT * FROM payments WHERE reference=? AND status='payments ? @id'", [value]), { text: "SELECT * FROM fatropay.payments WHERE reference=$1 AND status='payments ? @id'", values: [value] });
    assert.deepEqual(postgresStatement('INSERT INTO sweeps(id,payment_id) VALUES(@id,@payment_id)', [{ id: 's', payment_id: 'p', private_key: 'excluded' }]), { text: 'INSERT INTO fatropay.sweeps(id,payment_id) VALUES($1,$2)', values: ['s', 'p'] });
    assert.match(postgresStatement('INSERT OR IGNORE INTO webhook_signals(payment_id) VALUES(?)', ['p']).text, /ON CONFLICT DO NOTHING$/);
    const pool = postgresPool('postgresql://example:password@db.example.com/postgres?sslmode=no-verify');
    assert.equal(pool.options.ssl.rejectUnauthorized, true);
    assert.equal(pool.options.max, 3);
    pool.end();
});
test('Vercel uses Supabase transaction pooling and keeps the same database and TLS settings', async t => {
    const previous = process.env.VERCEL;
    process.env.VERCEL = '1';
    t.after(() => {
        if (previous === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = previous;
    });
    for (const [host, port, expected] of [
        ['aws-0-test.pooler.supabase.com', '5432', '6543'],
        ['aws-0-test.pooler.supabase.com', '6543', '6543'],
        ['db.example.com', '5432', '5432']
    ]) {
        const pool = postgresPool('postgresql://test:password@' + host + ':' + port + '/postgres');
        const url = new URL(pool.options.connectionString);
        assert.equal(url.hostname, host);
        assert.equal(url.port, expected);
        assert.equal(url.username, 'test');
        assert.equal(pool.options.ssl.rejectUnauthorized, true);
        await pool.end();
    }
});
test('Postgres transactions share one connection, commit together and roll back on error', async () => {
    const log = [];
    const connection = { query: async (sql) => { log.push(sql); return { rows: [{ id: 'p' }], rowCount: 1 }; }, release: () => log.push('release') };
    const db = postgresDatabase({ connect: async () => connection, query: async () => { throw Error('Transaction escaped its connection'); }, end: async () => { } });
    await db.serialized('payment:merchant:order', async () => {
        await db.prepare('INSERT INTO payments(id) VALUES(?)').run('p');
        await db.transaction(async () => assert.equal((await db.prepare('SELECT id FROM payments WHERE id=?').get('p')).id, 'p'))();
    });
    assert.equal(log[0], 'BEGIN');
    assert.match(log[1], /pg_advisory_xact_lock/);
    assert.equal(log.at(-2), 'COMMIT');
    assert.equal(log.at(-1), 'release');
    await assert.rejects(() => db.transaction(async () => { await db.prepare('UPDATE payments SET status=?').run('paid'); throw Error('rollback'); })(), /rollback/);
    assert.equal(log.at(-2), 'ROLLBACK');
});
test('scheduled workers reject missing or wrong secrets and only run an authorized request', async () => {
    const app = express(), secret = 'c'.repeat(48);
    let scans = 0, deliveries = 0;
    installWorkerRoutes(app, { db: { dialect: 'sqlite' }, settlements: { tick: async () => scans++ }, webhooks: { tick: async () => deliveries++ }, cronSecret: secret });
    const request = client(app);
    assert.equal((await request('/api/cron/settlements', '')).status, 401);
    assert.equal((await request('/api/cron/webhooks', 'wrong')).status, 401);
    assert.equal(scans + deliveries, 0);
    assert.equal((await request('/api/cron/settlements', secret)).status, 200);
    assert.equal((await request('/api/cron/webhooks', secret)).status, 200);
    assert.equal(scans, 1);
    assert.equal(deliveries, 1);
});
test('database leases reject overlapping workers and release only their own lease', async () => {
    let occupied = false;
    const queries = [];
    const db = { dialect: 'postgres', pool: { query: async (text, args) => { queries.push({ text, args }); if (text.startsWith('INSERT')) {
                if (occupied)
                    return { rowCount: 0 };
                occupied = true;
                return { rowCount: 1 };
            } if (text.startsWith('DELETE'))
                occupied = false; return { rowCount: 1 }; } } };
    let release, started;
    const ready = new Promise(resolve => started = resolve);
    const first = withDatabaseLease(db, 'worker:settlements', async () => { started(); await new Promise(resolve => release = resolve); });
    await ready;
    await assert.rejects(() => withDatabaseLease(db, 'worker:settlements', async () => { }), { status: 409 });
    release();
    await first;
    assert.equal(occupied, false);
    assert.match(queries.at(-1).text, /owner=\$2/);
});
