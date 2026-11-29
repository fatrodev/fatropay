import { formatScheduleTime } from '../public/schedule-time.js';
import { formatUnits } from 'ethers';
import { checkoutState } from './checkout.js';
import { networks } from './networks.js';

export function assistantAccountReply({ db, now, walletView, schedules }) {
    return async ({ merchantId, operation, query, timeZone }) => {
        if (operation === 'schedules') {
            const upcoming = (await schedules.list(merchantId)).filter(schedule => schedule.next_at)
                .sort((a, b) => a.next_at.localeCompare(b.next_at));
            if (!upcoming.length) return 'You have no active scheduled transfers. Open More → Scheduled transfers to create one.';
            const lines = upcoming.slice(0, 10).map(row =>
                [row.label || row.destination, row.amount + ' ' + row.currency, row.network_name, formatScheduleTime(row.next_at, timeZone || row.time_zone || 'UTC')].join(' · '));
            return upcoming.length + ' active scheduled transfer(s). Next runs:\n' + lines.join('\n');
        }
        if (operation === 'balance') {
            const symbol = typeof query?.symbol === 'string' ? query.symbol.toUpperCase() : '';
            const network = typeof query?.network === 'string' ? query.network : '';
            const wallet = await walletView(merchantId, asset => (!symbol || asset.symbol === symbol) && (!network || asset.network === network));
            if (!wallet.assets.length) return 'I couldn’t find that asset and network in your wallet.';
            return 'Confirmed wallet balances by network:\n' + wallet.assets.map(asset =>
                asset.symbol + ' · ' + asset.network_name + ' · ' + (asset.confirmed_balance ?? 'Unavailable')).join('\n') +
                '\nTransfers also require network fees, and scheduled amounts aren’t reserved.';
        }

        const time = now(), start = new Date(time);
        const range = ['today', 'this_week', 'last_7_days'].includes(query?.range) ? query.range : null;
        start.setUTCHours(0, 0, 0, 0);
        if (range === 'this_week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
        if (range === 'last_7_days') start.setUTCDate(start.getUTCDate() - 6);
        const filter = ['received', 'pending'].includes(query?.status) ? query.status : 'all';
        const received = operation === 'received_total' || filter === 'received';
        const fields = 'id,reference,amount,currency,token_decimals,network,created_at,expires_at,received_at,status,confirmed_received_amount';
        const conditions = [ 'merchant_id=?' ], values = [merchantId];
        if (received) conditions.push("status IN ('paid','sweeping','swept','sweep_failed')");
        if (!received && filter === 'pending') {
            conditions.push("status NOT IN ('paid','sweeping','swept','sweep_failed') AND (expires_at>? OR received_at IS NOT NULL)");
            values.push(new Date(time).toISOString());
        }
        if (range) {
            conditions.push((received ? 'received_at' : 'created_at') + '>=?');
            values.push(start.toISOString());
        }
        const period = range ? ' since ' + start.toISOString().slice(0, 10) + ' UTC' : '';
        const dateColumn = received ? 'received_at' : 'created_at';
        const request = `SELECT ${fields} FROM payments WHERE ${conditions.join(' AND ')} ORDER BY ${dateColumn} DESC,id DESC`;
        const rows = await db.prepare(request + (operation === 'received_total' ? '' : ' LIMIT 11')).all(...values);
        if (operation === 'received_total') {
            const totals = new Map();
            let missingAmounts = 0;
            for (const row of rows) {
                if (row.confirmed_received_amount == null) { missingAmounts++; continue; }
                const key = row.network + ':' + row.currency + ':' + row.token_decimals;
                const total = totals.get(key) ?? { ...row, units:0n };
                total.units += BigInt(row.confirmed_received_amount);
                totals.set(key, total);
            }
            if (!rows.length) return 'No confirmed payments match that period.';
            return 'Confirmed receipts before fees' + period + ', grouped by asset and network. Dates reflect when Fatropay first observed full funding.\n' +
                [...totals.values()].map(row => `${formatUnits(row.units, row.token_decimals)} ${row.currency} · ${networks[row.network].name}`).join('\n') +
                (missingAmounts ? '\nPayments without a recorded confirmed amount: ' + missingAmounts + '.' : '');
        }
        if (!rows.length) return 'No payments match that request.';
        return 'Payments from your Fatropay account' + (period || ' (UTC)') + ':\n' + rows.slice(0, 10).map(row => {
            const status = checkoutState(row, time).replaceAll('_', ' ');
            return [row.reference || row.id, formatUnits(row.amount, row.token_decimals) + ' ' + row.currency,
                networks[row.network].name, status, (row[dateColumn] || row.created_at).slice(0, 10)].join(' · ');
        }).join('\n') + (rows.length > 10 ? '\nShowing the first 10. Open Payments for more.' : '');
    };
}
