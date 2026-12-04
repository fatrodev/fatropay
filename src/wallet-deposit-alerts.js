import { formatUnits } from 'ethers';
import { networks } from './networks.js';
import { filterWalletDeposits } from './wallet-history.js';

const lookbackMs = 7 * 86400000;
const cursorKey = 'wallet_deposit_alert_cursor';
const lastScanKey = 'wallet_deposit_alert_last_scan';
const scanIntervalMs = 3 * 60_000;

export function walletDepositAlerts({ db, assets, enabled, walletActivity, alerts, now = Date.now }) {
    const byNetwork = new Map();
    for (const asset of assets) {
        if (!enabled(asset.network)) continue;
        const list = byNetwork.get(asset.network) ?? [];
        list.push(asset);
        byNetwork.set(asset.network, list);
    }

    async function scan(row, cutoff) {
        for (const asset of byNetwork.get(row.network)) {
            const income = await walletActivity(asset,row.merchant_id).catch(() => []);
            const recent = income.filter(item => item.status === 'confirmed' && Date.parse(item.created_at) >= cutoff);
            const deposits = await filterWalletDeposits(db,asset,row.merchant_id,recent);
            for (const item of deposits) {
                await alerts.merchant(row.merchant_id, 'wallet-deposit:' + asset.id + ':' + item.transaction_hash,
                    'You received ' + asset.symbol + ' in your Fatropay wallet',
                    'Your wallet received ' + formatUnits(item.amount,asset.decimals) + ' ' + asset.symbol +
                    ' on ' + networks[asset.network].name + '.\n\nTransaction: ' + item.transaction_hash +
                    '\n\nOpen Token Details in your wallet to see this deposit.');
            }
        }
    }

    async function tick({ budgetMs = 10000 } = {}) {
        if (!byNetwork.size) return;
        const started = Date.now(), scanTime = now(), cutoff = scanTime - lookbackMs;
        const read = db.prepare('SELECT value FROM app_meta WHERE key=?');
        const lastScan = await read.get(lastScanKey);
        if (lastScan && scanTime - Number(lastScan.value) < scanIntervalMs) return;
        const saved = await read.get(cursorKey);
        const [merchant, network] = saved ? JSON.parse(saved.value) : ['', ''];
        const ids = [...byNetwork.keys()];
        const evm = ids.filter(id => networks[id].family === 'evm' && !networks[id].testnet);
        const sharedWallets = evm.map(() => 'SELECT merchant_id, CAST(? AS TEXT) AS network FROM account_wallets').join(' UNION ');
        const rows = await db.prepare(`
            SELECT wallets.merchant_id, wallets.network FROM (
                ${sharedWallets ? sharedWallets + ' UNION ' : ''}SELECT merchant_id, network FROM network_wallets
                UNION SELECT merchant_id, 'bitcoin' AS network FROM bitcoin_wallets
                UNION SELECT merchant_id, network FROM chain_wallets
            ) AS wallets
            WHERE wallets.network IN (${ids.map(() => '?').join(',')})
              AND (wallets.merchant_id>? OR (wallets.merchant_id=? AND wallets.network>?))
              AND EXISTS(SELECT 1 FROM users WHERE users.merchant_id=wallets.merchant_id)
            ORDER BY wallets.merchant_id,wallets.network LIMIT 8
        `).all(...evm,...ids,merchant,merchant,network);
        let cursor = ['', ''];
        for (let offset = 0; offset < rows.length; offset += 4) {
            if (offset && Date.now() - started >= budgetMs) break;
            const batch = rows.slice(offset,offset + 4);
            await Promise.allSettled(batch.map(row => scan(row,cutoff)));
            const last = batch.at(-1);
            cursor = [last.merchant_id,last.network];
        }
        const save = db.prepare('INSERT INTO app_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
        await db.transaction(async () => {
            await save.run(cursorKey,JSON.stringify(cursor));
            await save.run(lastScanKey,String(scanTime));
        })();
    }

    return { tick };
}
