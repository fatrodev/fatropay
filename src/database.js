import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, types } from 'pg';
// Epoch milliseconds and generated cursors fit safely in JavaScript integers.
types.setTypeParser(20, value => { const n = Number(value); if (!Number.isSafeInteger(n))
    throw Error('Database integer exceeds safe range'); return n; });
export const schemaTables = ['app_meta', 'merchants', 'payments', 'sweeps', 'users', 'sessions', 'transaction_pins', 'session_activity', 'auth_email_verifications', 'auth_email_tokens', 'auth_totp', 'account_usernames', 'account_types', 'qie_id_accounts', 'qie_id_challenges', 'transfer_schedule_reviews', 'email_alerts', 'support_messages', 'checkout_builder_sites', 'checkout_builder_chats', 'invoices', 'transfer_schedules', 'transfer_schedule_runs', 'account_wallets', 'network_wallets', 'bitcoin_wallets', 'bitcoin_sweep_inputs', 'chain_wallets', 'chain_operations', 'chain_sweep_meta', 'chain_utxo_inputs', 'gas_fundings', 'usd_checkout_sessions', 'fiber_invoices', 'fiber_fulfillments', 'stellar_invoices', 'webhook_endpoints', 'webhook_signals', 'webhook_events', 'webhook_deliveries', 'webhook_attempts', 'worker_leases', 'rate_limits', 'withdrawal_quotes', 'withdrawals'];
const tableSet = new Set(schemaTables);
// Translate the existing parameterized statements; values never enter SQL text.
export function postgresStatement(source, args = []) {
    if (/^PRAGMA table_info\((\w+)\)$/.test(source))
        return { text: 'SELECT column_name AS name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', values: ['fatropay', source.match(/\((\w+)\)/)[1]] };
    let text = '', index = 0, values = [], named = args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]);
    const ignore = /INSERT OR IGNORE/i.test(source);
    source = source.replace(/INSERT OR IGNORE/i, 'INSERT');
    const parts = source.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|@[A-Za-z_]\w*|\?|\b[A-Za-z_]\w*\b|[\s\S]/g) || [];
    for (const part of parts) {
        if (part === '?') {
            values.push(args[index++]);
            text += '$' + values.length;
        }
        else if (/^@\w+$/.test(part)) {
            if (!named || !Object.hasOwn(args[0], part.slice(1)))
                throw Error('Missing named SQL parameter');
            values.push(args[0][part.slice(1)]);
            text += '$' + values.length;
        }
        else if (part === 'sqlite_master')
            text += "(SELECT table_name AS name,'table' AS type FROM information_schema.tables WHERE table_schema='fatropay') AS sqlite_master";
        else if (tableSet.has(part))
            text += 'fatropay.' + part;
        else if (part === 'json_object')
            text += 'json_build_object';
        else if (part === 'fatropay_webhook_millis' || part === 'fatropay_webhook_now')
            text += 'fatropay.' + part;
        else
            text += part;
    }
    if (ignore)
        text += ' ON CONFLICT DO NOTHING';
    return { text, values };
}
export function postgresDatabase(pool) {
    const context = new AsyncLocalStorage();
    async function query(sql, args = []) { const statement = postgresStatement(sql, args); return (context.getStore() || pool).query(statement); }
    const db = {
        dialect: 'postgres', pool,
        prepare(sql) {
            return {
                get: async (...args) => (await query(sql, args)).rows[0],
                all: async (...args) => (await query(sql, args)).rows,
                run: async (...args) => ({ changes: (await query(sql, args)).rowCount }),
            };
        },
        // Schema is installed once by npm run db:migrate, never by a web request.
        async initializeSqliteSchema() { },
        async exec(sql) { return query(sql); },
        async pragma() { }, function() { },
        transaction(fn) {
            return async (...args) => {
                if (context.getStore())
                    return fn(...args);
                const client = await pool.connect();
                try {
                    await client.query('BEGIN');
                    const result = await context.run(client, () => fn(...args));
                    await client.query('COMMIT');
                    return result;
                }
                catch (error) {
                    await client.query('ROLLBACK');
                    throw error;
                }
                finally {
                    client.release();
                }
            };
        },
        async close() { await pool.end(); },
    };
    db.serialized = (name, fn) => db.transaction(async () => { await (context.getStore()).query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]); return fn(); })();
    return db;
}
export function postgresPool(connectionString = process.env.DATABASE_URL) {
    if (!connectionString)
        throw Error('Set DATABASE_URL to the Supabase Postgres connection string');
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol))
        throw Error('DATABASE_URL must be a Postgres connection string');
    // Serverless instances share Supabase's transaction pool instead of reserving server connections.
    if (process.env.VERCEL === '1' && url.hostname.endsWith('.pooler.supabase.com') &&
        (!url.port || url.port === '5432')) url.port = '6543';
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    // Parse SSL options explicitly: never let URL sslmode override certificate verification.
    for (const key of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert'])
        url.searchParams.delete(key);
    const pool = new Pool({ connectionString: url.href, max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 20000, statement_timeout: 20000,
        ssl: local ? false : { rejectUnauthorized: true, ...(process.env.DATABASE_CA_CERT ? { ca: process.env.DATABASE_CA_CERT.replace(/\\n/g, '\n') } : {}) } });
    pool.on('error', error => console.error('Idle database connection failed:', error.code || error.name));
    return pool;
}
export async function openPostgres(connectionString, environment = 'mainnet') {
    const db = postgresDatabase(postgresPool(connectionString));
    try {
        const marker = await db.prepare("SELECT value FROM app_meta WHERE key='environment'").get();
        const version = await db.prepare("SELECT value FROM app_meta WHERE key='schema_version'").get();
        if (marker?.value !== environment || version?.value !== '2')
            throw Error('Supabase database needs the Fatropay ' + environment + ' migration');
        return db;
    }
    catch (error) {
        await db.close();
        throw error;
    }
}
// Local SQLite remains available for development and existing regression tests.
// Serialize all statements around async transactions so requests cannot interleave.
export function sqliteDatabase(raw) {
    const context = new AsyncLocalStorage();
    let queue = Promise.resolve();
    const exclusive = fn => { if (context.getStore())
        return Promise.resolve().then(fn); const job = queue.then(() => context.run({ transaction: false }, fn)); queue = job.catch(() => { }); return job; };
    const db = { dialect: 'sqlite',
        prepare(sql) { return Object.fromEntries(['get', 'all', 'run'].map(method => [method, (...args) => exclusive(() => raw.prepare(sql)[method](...args))])); },
        exec: sql => exclusive(() => raw.exec(sql)), initializeSqliteSchema: sql => exclusive(() => raw.exec(sql)),
        pragma: sql => exclusive(() => raw.pragma(sql)), function: (...args) => raw.function(...args),
        transaction(fn) { return (...args) => exclusive(async () => { const ctx = context.getStore(); if (ctx.transaction)
            return fn(...args); raw.exec('BEGIN IMMEDIATE'); ctx.transaction = true; try {
            const result = await fn(...args);
            raw.exec('COMMIT');
            return result;
        }
        catch (error) {
            raw.exec('ROLLBACK');
            throw error;
        }
        finally {
            ctx.transaction = false;
        } }); },
        close: () => exclusive(() => raw.close()),
    };
    db.serialized = (name, fn) => db.transaction(fn)();
    return db;
}
