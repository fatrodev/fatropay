import { formatUnits } from 'ethers';
import { failure } from './chain-utils.js';
import { networks } from './networks.js';
import { filterWalletDeposits } from './wallet-history.js';

export function marketHistory({ apiKey, fetcher = fetch, now = Date.now } = {}) {
    const cache = new Map();
    return async (priceId, days) => {
        const key = priceId + ':' + days;
        const prior = cache.get(key);
        if (prior && prior.expires > now()) return prior.data;
        const entry = { expires:now() + 10 * 60000, data:null };
        entry.data = (async () => {
            const url = new URL('https://api.coingecko.com/api/v3/coins/' + encodeURIComponent(priceId) + '/market_chart');
            url.search = new URLSearchParams({ vs_currency:'usd', days:String(days) });
            try {
                const response = await fetcher(url, {
                    signal:AbortSignal.timeout(5500), headers:apiKey ? { 'x-cg-demo-api-key':apiKey } : {}
                });
                if (!response.ok) throw Error('Market history unavailable');
                const { prices } = await response.json();
                if (!Array.isArray(prices)) return [];
                const points = prices.filter(point => Array.isArray(point) && Number.isSafeInteger(point[0]) &&
                    point[0] <= now() + 60000 && Number.isFinite(point[1]) && point[1] > 0).sort((a, b) => a[0] - b[0]);
                const stride = Math.max(1, Math.ceil(points.length / 140));
                return points.filter((_, i) => i % stride === 0 || i === points.length - 1).map(([time, price]) => [time, price]);
            } catch {
                entry.expires = now() + 60000;
                return [];
            }
        })();
        cache.set(key, entry);
        return entry.data;
    };
}

export function installTokenDetails(app, { db, requireSession, assets, priceHistory, priceHistorySource = 'CoinGecko', walletActivity, assignedWallet, sweepDestination }) {
    const path = '/api/v1/wallet/assets/:asset';
    const assetFor = id => {
        const asset = assets.find(candidate => candidate.id === id);
        if (!asset) throw failure(404, 'Asset not found');
        return asset;
    };
    app.get(path + '/chart', requireSession, async (req, res) => {
        const { price_id:priceId } = assetFor(req.params.asset);
        const days = Number(req.query.days ?? 7);
        if (![1,7,30].includes(days)) throw failure(400, 'Choose 1, 7, or 30 days');
        const prices = priceId && priceHistory ? await priceHistory(priceId, days) : [];
        res.json({ prices, source:prices.length ? priceHistorySource : null });
    });
    app.get(path + '/history', requireSession, async (req, res) => {
        const asset = assetFor(req.params.asset), merchant = req.merchant.id;
        let cursor = null;
        if (req.query.before !== undefined) {
            try {
                if (typeof req.query.before !== 'string' || req.query.before.length > 200) throw Error();
                cursor = JSON.parse(Buffer.from(req.query.before, 'base64url').toString());
                if (!Array.isArray(cursor) || cursor.length !== 2 ||
                    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(cursor[0]) ||
                    !/^[\w-]{1,80}$/.test(cursor[1])) throw Error();
            } catch { throw failure(400, 'Invalid activity cursor'); }
        }
        const transactionHistory = db.prepare(`
            SELECT * FROM (
                SELECT s.id, 'incoming' AS direction, s.amount_units AS amount, s.amount AS display_amount,
                    s.created_at, s.status, s.tx_hash AS transaction_hash, p.address AS from_address, NULL AS destination, ${sweepDestination && networks[asset.network].family === 'evm' ? 's.raw_tx' : 'NULL'} AS sweep_raw
                FROM sweeps s JOIN payments p ON p.id=s.payment_id
                WHERE p.merchant_id=? AND p.network=? AND p.currency=? AND s.status='confirmed'
                UNION ALL
                SELECT id, 'outgoing', amount_units, NULL, created_at, status, tx_hash, source, destination, NULL
                FROM withdrawals WHERE merchant_id=? AND asset_id=?
            ) AS activity
            ${cursor ? 'WHERE created_at<? OR (created_at=? AND id<?)' : ''}
            ORDER BY created_at DESC,id DESC LIMIT 26
        `).all(merchant, asset.network, asset.symbol, merchant, asset.id, ...(cursor ? [cursor[0],cursor[0],cursor[1]] : []));
        const [saved, wallet] = await Promise.all([
            transactionHistory,
            walletActivity ? walletActivity(asset,merchant).catch(() => null) : []
        ]);
        const deposits = await filterWalletDeposits(db, asset, merchant, wallet || [], { keepIncludedSweeps:true });
        const destination = (deposits.length || saved.some(row => row.direction === 'incoming')) ? await assignedWallet(merchant, asset.network) : null;
        const shown = cursor ? deposits.filter(row => row.created_at < cursor[0] ||
            row.created_at === cursor[0] && row.id < cursor[1]) : deposits;
        const records = [...saved, ...shown.map(row => ({...row,direction:'incoming'}))].sort((a,b) => {
            if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
            return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
        });
        const page = records.slice(0, 25), last = page.at(-1);
        const explorer = networks[asset.network].explorer
            .replace('/address/', ['tron','bitcoincash'].includes(asset.network) ? '/transaction/' : '/tx/')
            .replace('/account/', '/tx/');
        res.json({
            data:page.map(item => ({
                id:item.id, direction:item.direction,
                amount:item.amount == null ? item.display_amount : formatUnits(item.amount, asset.decimals),
                created_at:item.created_at, status:item.status, ...(item.included ? { included:true } : {}),
                ...(item.transaction_hash ? { transaction_hash:item.transaction_hash, transaction_url:explorer + item.transaction_hash } : {}),
                ...(item.from_address ? { from_address:item.from_address } : {}),
                destination:item.sweep_raw ? sweepDestination(item.sweep_raw, asset) : item.destination ?? (item.direction === 'incoming' ? destination : null)
            })),
            ...(wallet === null ? { wallet_history_unavailable:true } : {}),
            next:records.length > page.length ? Buffer.from(JSON.stringify([last.created_at,last.id])).toString('base64url') : null
        });
    });
}
