import { networks } from './networks.js';
import { formatScheduleTime, scheduleInstant, scheduleLocalInput, scheduleTimeZone, scheduleWallTime } from '../public/schedule-time.js';
import { randomUUID } from 'node:crypto';
import { failure } from './chain-utils.js';
import { assertDatabaseLease, withDatabaseLease } from './workers.js';

export const transferCadences = ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'month_end'];
const day = 86400000;
const path = '/api/v1/transfer-schedules';

function nextOccurrence(schedule, now, zone = 'UTC') {
    if (schedule.cadence === 'once') return null;
    const anchor = new Date(scheduleWallTime(Date.parse(schedule.starts_at), zone));
    const current = new Date(scheduleWallTime(now, zone));
    const instant = wall => scheduleInstant(wall, zone, true);
    const days = { daily:1, weekly:7, biweekly:14 }[schedule.cadence];
    if (days) {
        const interval = day * days;
        let wall = +anchor + Math.max(0, Math.floor((current - anchor) / interval)) * interval;
        let candidate = instant(wall);
        while (candidate <= now) {
            wall += interval;
            candidate = instant(wall);
        }
        return new Date(candidate).toISOString();
    }
    const inMonth = offset => {
        const year = current.getUTCFullYear(), month = current.getUTCMonth() + offset;
        const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        const date = schedule.cadence === 'month_end' ? lastDay : Math.min(lastDay, anchor.getUTCDate());
        return instant(Date.UTC(year, month, date, anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds()));
    };
    const next = inMonth(0);
    return new Date(next > now ? next : inMonth(1)).toISOString();
}

export async function installTransferSchedules(app, { db, requireSession, requireTransactionPin, authorizeTransaction, alerts, withdrawals, now, availableAssets }) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS transfer_schedules (
            id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL, terms TEXT NOT NULL, label TEXT NOT NULL, starts_at TEXT NOT NULL,
            cadence TEXT NOT NULL, next_at TEXT, created_at TEXT NOT NULL, cancelled_at TEXT
        );
        CREATE INDEX IF NOT EXISTS transfer_schedules_due ON transfer_schedules (next_at);
        CREATE INDEX IF NOT EXISTS transfer_schedules_owner ON transfer_schedules (merchant_id, created_at);
        CREATE TABLE IF NOT EXISTS transfer_schedule_reviews (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, details TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transfer_schedule_runs (
            schedule_id TEXT NOT NULL REFERENCES transfer_schedules(id) ON DELETE CASCADE,
            due_at TEXT NOT NULL, withdrawal_id TEXT, error TEXT,
            PRIMARY KEY (schedule_id, due_at)
        );
    `);
    const get = (merchant, id) => db.prepare('SELECT * FROM transfer_schedules WHERE merchant_id=? AND id=?').get(merchant, id);
    const lease = (id, task) => withDatabaseLease(db, 'transfer-schedule:' + id, task);
    const enabled = id => availableAssets().some(asset => asset.id === id);
    const clock = () => new Date(now()).toISOString();
    const view = ({ id, label, starts_at, cadence, next_at, cancelled_at, terms }) => {
        const { asset_config, ...authorized } = JSON.parse(terms);
        return { id, label, starts_at, cadence, next_at, cancelled_at, ...authorized, network_name:networks[authorized.network]?.name ?? authorized.network_name };
    };
    async function list(merchant) {
        const rows = await db.prepare(
            'SELECT * FROM transfer_schedules WHERE merchant_id=? ORDER BY created_at DESC,id DESC'
        ).all(merchant);
        return rows.map(view);
    }
    async function runs(merchant, id) {
        if (!await get(merchant, id)) throw failure(404, 'Schedule not found');
        return db.prepare(`SELECT r.due_at,r.withdrawal_id,r.error,w.status,w.tx_hash
            FROM transfer_schedule_runs r LEFT JOIN withdrawals w ON w.id=r.withdrawal_id
            WHERE r.schedule_id=? ORDER BY r.due_at DESC LIMIT 50`).all(id);
    }
    const normalize = async (merchant, input) => {
        const { cadence } = input;
        let { starts_at } = input;
        const zone = input.time_zone == null ? 'UTC' : scheduleTimeZone(input.time_zone);
        if (!zone) throw failure(400, 'Choose a valid time zone');
        if (input.local_start !== undefined) {
            const wall = scheduleLocalInput(input.local_start);
            if (!Number.isFinite(wall)) throw failure(400, 'Enter a valid local date and time');
            const instant = scheduleInstant(wall, zone);
            if (!Number.isFinite(instant)) throw failure(400, 'This local time is skipped or repeated by a clock change. Choose another time.');
            starts_at = new Date(instant).toISOString();
        }
        if (!transferCadences.includes(cadence)) throw failure(400, 'Choose a repeat interval');
        if (typeof starts_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(starts_at) ||
            !Number.isFinite(Date.parse(starts_at)) || new Date(starts_at).toISOString() !== starts_at || Date.parse(starts_at) <= now())
            throw failure(400, 'Choose a future date and time');
        if (cadence === 'month_end' && new Date(scheduleWallTime(Date.parse(starts_at), zone) + day).getUTCDate() !== 1)
            throw failure(400, 'Choose the last calendar day in the schedule time zone for the first transfer');
        if (!enabled(input.asset_id)) throw failure(400, 'Choose an asset on an available network');
        const terms = await withdrawals.scheduleTerms(merchant, input);
        return { terms:{ ...terms, time_zone:zone }, starts_at, cadence, label:typeof input.label === 'string' ? input.label.trim().slice(0, 80) : '' };
    };
    app.get(path, requireSession, async (req, res) => res.json({ data:await list(req.merchant.id), assets:availableAssets().map(({ id, symbol, network_name, native_symbol }) => ({ id, symbol, network_name, native_symbol })) }));
    app.get(path + '/:id/runs', requireSession, async (req, res) => res.json({ data:await runs(req.merchant.id, req.params.id) }));
    app.post(path + '/review', requireSession, async (req, res) => {
        const user = req.session.user_id, input = { ...req.body };
        requireTransactionPin(req);
        if (!input.fee_cap) input.fee_cap = await withdrawals.estimateScheduleFee(req.merchant.id, user, input);
        const details = await normalize(req.merchant.id, input);
        const { terms, ...timing } = details, reviewId = randomUUID();
        await db.prepare('DELETE FROM transfer_schedule_reviews WHERE user_id=? AND expires_at<=?').run(user, now());
        await db.prepare('INSERT INTO transfer_schedule_reviews VALUES (?,?,?,?,?)')
            .run(reviewId, user, req.session.token_hash, now() + 600000, JSON.stringify(details));
        res.json({ ...terms, ...timing, review_id:reviewId, asset_contract:JSON.parse(terms.asset_config).contract, authorization:'pin' });
    });
    app.post(path, requireSession, async (req, res) => {
        const { review_id:id } = req.body, user = req.session.user_id;
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw failure(400, 'Review the schedule first');
        const schedule = await db.serialized('auth-user:' + user, async () => {
            const existing = await get(req.merchant.id, id);
            if (existing?.user_id === user) return existing;
            const review = await db.prepare('SELECT * FROM transfer_schedule_reviews WHERE id=? AND user_id=? AND session_hash=? AND expires_at>?')
                .get(id, user, req.session.token_hash, now());
            if (!review) throw failure(409, 'This review expired. Review the transfer again.');
            const { terms, starts_at, cadence, label } = JSON.parse(review.details);
            if (Date.parse(starts_at) <= now()) throw failure(400, 'Choose a future date and time');
            const current = await withdrawals.scheduleTerms(req.merchant.id, terms);
            if (!enabled(terms.asset_id) || current.asset_config !== terms.asset_config || current.payout_contract !== terms.payout_contract || current.source !== terms.source ||
                current.destination !== terms.destination)
                throw failure(409, 'Wallet or asset details changed. Review the transfer again.');
            await authorizeTransaction(req);
            const row = { id, merchant_id:req.merchant.id, user_id:user, terms:JSON.stringify(terms),
                label, starts_at, cadence, next_at:starts_at, created_at:clock(), cancelled_at:null };
            await db.prepare(`INSERT INTO transfer_schedules
                VALUES (@id,@merchant_id,@user_id,@terms,@label,@starts_at,@cadence,@next_at,@created_at,@cancelled_at)`).run(row);
            await db.prepare('DELETE FROM transfer_schedule_reviews WHERE id=?').run(id);
            await alerts.enqueue(user, 'schedule-created:' + id, 'Transfer scheduled',
                `${terms.amount} ${terms.currency} on ${terms.network_name} to ${terms.destination}. First run: ${formatScheduleTime(starts_at, terms.time_zone || 'UTC')} (${cadence}).`);
            return row;
        });
        res.status(201).json(view(schedule));
    });
    app.post(path + '/:id/cancel', requireSession, async (req, res) => {
        await authorizeTransaction(req);
        await lease(req.params.id, async () => {
            const schedule = await get(req.merchant.id, req.params.id);
            if (!schedule) throw failure(404, 'Schedule not found');
            await db.transaction(async () => {
                const result = await db.prepare('UPDATE transfer_schedules SET next_at=NULL,cancelled_at=? WHERE id=? AND merchant_id=? AND next_at IS NOT NULL')
                    .run(clock(), schedule.id, req.merchant.id);
                if (result.changes) await alerts.enqueue(schedule.user_id, 'schedule-canceled:' + schedule.id,
                    'Transfer schedule canceled', 'Future runs of this Fatropay transfer schedule have been canceled.');
            })();
        });
        res.json({ ok:true });
    });

    async function execute(row) {
        const schedule = await get(row.merchant_id, row.id);
        if (!schedule?.next_at || schedule.next_at !== row.next_at || schedule.next_at > clock()) return;
        const terms = JSON.parse(schedule.terms);
        const executionId = 'scheduled:' + schedule.id + ':' + schedule.next_at;
        const summary = terms.amount + ' ' + terms.currency + ' on ' + (networks[terms.network]?.name ?? terms.network_name) + ' to ' + terms.destination;
        await alerts.enqueue(schedule.user_id, executionId + ':due', 'Scheduled transfer is due', summary + ' is due at ' + formatScheduleTime(schedule.next_at, terms.time_zone || 'UTC') + '.');
        let withdrawal = await withdrawals.scheduledResult(schedule.merchant_id, executionId);
        let error = null;
        if (!withdrawal) {
            if (now() >= Date.parse(schedule.next_at) + day) error = 'Missed the 24-hour execution window.';
            else {
                try {
                    if (!enabled(terms.asset_id)) throw failure(409, 'The authorized network is unavailable.');
                    withdrawal = await withdrawals.executeSchedule(schedule.merchant_id, schedule.user_id, terms, executionId);
                } catch (cause) {
                    // A signed withdrawal may have been saved before an interrupted submission.
                    withdrawal = await withdrawals.scheduledResult(schedule.merchant_id, executionId);
                    if (!withdrawal) error = cause.status && cause.status < 500 ? cause.message : 'Unable to prepare the transfer.';
                }
            }
        }
        await assertDatabaseLease();
        await db.transaction(async () => {
            await db.prepare('INSERT INTO transfer_schedule_runs VALUES (?,?,?,?) ON CONFLICT (schedule_id,due_at) DO NOTHING')
                .run(schedule.id, schedule.next_at, withdrawal?.id ?? null, error);
            if (error) await alerts.enqueue(schedule.user_id, executionId + ':error', 'Scheduled transfer could not run', summary + '. ' + error);
            await db.prepare('UPDATE transfer_schedules SET next_at=? WHERE id=? AND next_at=?')
                .run(nextOccurrence(schedule, now(), terms.time_zone), schedule.id, schedule.next_at);
        })();
    }
    return {
        list,
        async tick({ budgetMs = 10000 } = {}) {
            const started = Date.now();
            const due = await db.prepare('SELECT id,merchant_id,next_at FROM transfer_schedules WHERE next_at<=? ORDER BY next_at,id LIMIT 10')
                .all(clock());
            for (const row of due) {
                if (Date.now() - started > budgetMs) break;
                try { await lease(row.id, () => execute(row)); }
                catch { /* An interrupted run is checked again using the same execution ID. */ }
            }
        }
    };
}
