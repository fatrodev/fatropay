import { formatUnits } from 'ethers';
import { filterWalletDeposits } from './wallet-history.js';
import { networks } from './networks.js';

const limit = 100;

export function installWalletTransactions(app, { db, requireSession, assets, chainEnabled, walletActivity, assignedWallet, withdrawals }) {
    app.get('/api/v1/wallet/transactions', requireSession, async (req, res) => {
        const merchant = req.merchant.id;
        const indexedDeposits = async asset => {
            const address = await assignedWallet(merchant, asset.network);
            if (!address) return [];
            const explorer = networks[asset.network].explorer
                .replace('/address/', ['tron', 'bitcoincash'].includes(asset.network) ? '/transaction/' : '/tx/')
                .replace('/account/', '/tx/');
            const rows = await filterWalletDeposits(db, asset, merchant, await walletActivity(asset, merchant));
            return rows.map(row => ({
                ...row, id:asset.id + ':' + row.id, direction:'incoming', asset_id:asset.id,
                amount:formatUnits(row.amount, asset.decimals), currency:asset.symbol, network_name:networks[asset.network].name,
                destination:row.destination || address, transaction_url:explorer + row.transaction_hash
            }));
        };
        const [sent, payments, deposits] = await Promise.all([
            withdrawals.list(merchant),
            db.prepare(`SELECT id, currency, network, reference, created_at, received_at, address, status,
                token_decimals, received_amount, confirmed_received_amount, amount FROM payments
                WHERE merchant_id=? AND ((received_amount IS NOT NULL AND received_amount<>'0') OR status IN ('paid','sweeping','swept','sweep_failed'))
                ORDER BY COALESCE(received_at,created_at) DESC,id DESC LIMIT ${limit}`).all(merchant),
            Promise.allSettled(assets.filter(asset => chainEnabled(asset.network)).map(indexedDeposits))
        ]);
        const checkout = payments.filter(row => networks[row.network]).map(row => ({
            id:row.id, direction:'incoming', asset_id:row.network + ':' + row.currency, currency:row.currency,
            network_name:networks[row.network].name, destination:row.address, reference:row.reference,
            amount:formatUnits(row.received_amount ?? row.confirmed_received_amount ?? row.amount, Number(row.token_decimals)),
            status:['paid','sweeping','swept','sweep_failed'].includes(row.status) ? 'confirmed' : 'confirming',
            created_at:row.received_at || row.created_at
        }));
        const data = [...sent.map(row => ({...row, direction:'outgoing'})), ...checkout,
            ...deposits.flatMap(result => result.status === 'fulfilled' ? result.value : [])]
            .sort((a,b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).slice(0, limit);
        res.set('Cache-Control', 'no-store').json({ data, wallet_history_unavailable:deposits.some(result => result.status === 'rejected') });
    });
}
