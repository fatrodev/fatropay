import { createHash } from 'node:crypto';
import { networks } from './networks.js';
import { btcSats } from './bitcoin.js';
import { tronHex } from './chain-utils.js';
import { withDatabaseLease } from './workers.js';

const count = 100;
const validHash = /^[a-zA-Z0-9]{30,100}$/;
const sameAddress = (left, right) => typeof left === 'string' && left.toLowerCase() === right.toLowerCase();
const units = value => {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : 0n;
    return typeof value === 'string' && /^(?:\d{1,80}|0x[0-9a-f]{1,64})$/i.test(value) ? BigInt(value) : 0n;
};

const historyTtl = 90_000;
const historyFullRefresh = 24 * 60 * 60_000;

async function evmTransfers(asset, address, provider, required, previous, now) {
    const categories = asset.contract ? ['erc20'] : ['external', 'internal'];
    const tip = await provider.getBlockNumber();
    const incremental = Number.isSafeInteger(tip) && Number.isSafeInteger(previous?.tip) &&
        tip >= previous.tip && now - previous.fullAt < historyFullRefresh;
    // Re-read recent blocks to account for indexer lag and ordinary reorganizations.
    const fromBlock = incremental ? Math.max(0, previous.tip - Math.max(required, 128)) : 0;
    const { transfers } = await provider.send('alchemy_getAssetTransfers', [{
        toAddress: address, category: categories, excludeZeroValue: true, withMetadata: true,
        order: 'desc', maxCount: '0x' + count.toString(16), fromBlock: '0x' + fromBlock.toString(16),
        ...(asset.contract ? { contractAddresses: [asset.contract] } : {})
    }]);
    const seen = new Set();
    const recent = transfers.filter(row => {
        if (row.uniqueId && seen.has(row.uniqueId)) return false;
        if (row.uniqueId) seen.add(row.uniqueId);
        return categories.includes(row.category) && sameAddress(row.to, address) &&
            !sameAddress(row.from, address) && (!asset.contract || sameAddress(row.rawContract?.address, asset.contract));
    }).map(row => ({
        hash:row.hash, value:units(row.rawContract?.value).toString(),
        time:Date.parse(row.metadata?.blockTimestamp),
        block:/^0x[0-9a-f]+$/i.test(row.blockNum) ? Number(row.blockNum) : null,
    }));
    const retained = fromBlock > 0 ? previous.rows.filter(row => Number.isSafeInteger(row.block) && row.block < fromBlock) : [];
    const rows = [...recent, ...retained].slice(0, count);
    return {
        snapshot:{tip, fullAt:fromBlock > 0 ? previous.fullAt : now, rows},
        rows:rows.map(row => ({...row, value:BigInt(row.value),
            confirmations:Number.isSafeInteger(tip) && Number.isSafeInteger(row.block) ? tip - row.block + 1 : 0, required})),
    };
}

async function qieTransfers(asset, address, fetcher, required, rpc) {
    const base = new URL(networks[asset.network].explorer).origin;
    const suffix = asset.contract ? 'token-transfers' : 'transactions';
    const url = new URL('/api/v2/addresses/' + encodeURIComponent(address) + '/' + suffix, base);
    if (!asset.contract) url.searchParams.set('filter', 'to');
    const [response, tip] = await Promise.all([
        fetcher(url, { signal:AbortSignal.timeout(6000), redirect:'error' }),
        asset.contract ? rpc(asset.network).then(provider => provider.getBlockNumber()).catch(() => null) : null
    ]);
    if (!response.ok) throw Error('QIE explorer unavailable');
    const { items } = await response.json();
    return items.filter(row => sameAddress(row.to?.hash, address) && !sameAddress(row.from?.hash, address) &&
        (asset.contract ? sameAddress(row.token?.address_hash ?? row.token?.address, asset.contract) : row.status === 'ok'))
        .map(row => ({ hash:row.transaction_hash ?? row.hash, value:units(asset.contract ? row.total?.value : row.value),
            time:Date.parse(row.timestamp), confirmations:asset.contract
                ? Number.isSafeInteger(tip) && Number.isSafeInteger(row.block_number) ? tip - row.block_number + 1 : 0
                : Number(row.confirmations) || 0, required }));
}

async function utxoTransfers(address, indexer, core, required) {
    if (!indexer) {
        const rows = await core.call('listtransactions', ['*', count, 0, true]);
        return rows.filter(row => row.address === address && ['receive','generate','immature'].includes(row.category) &&
            Number(row.confirmations) >= 0).map(row => ({ hash:row.txid, value:btcSats(row.amount), time:1000 * (row.blocktime || row.time),
            confirmations:row.confirmations, required:row.category === 'immature' ? Math.max(required,100) : required }));
    }
    const { transactions, txs } = await indexer.get('/api/v2/address/' + encodeURIComponent(address) + '?pageSize=' + count + '&details=txs');
    if (txs === 0 && !transactions) return [];
    return transactions.filter(tx => !tx.vin?.some(input => input.addresses?.includes(address))).map(tx => ({
        hash:tx.txid, value:(tx.vout || []).filter(output => output.addresses?.includes(address)).reduce((sum, output) => sum + units(output.value), 0n),
        time:1000 * tx.blockTime, confirmations:Number(tx.confirmations) || 0,
        required:tx.vin?.some(input => input.coinbase) ? Math.max(required,100) : required
    }));
}

async function solanaTransfers(asset, address, rpc) {
    const options = { commitment:'finalized' };
    const tokenAccounts = asset.contract ? (await rpc.call('getTokenAccountsByOwner', [
        address, { mint:asset.contract }, { ...options, encoding:'jsonParsed' }
    ])).value.filter(row => row.account?.data?.parsed?.info?.owner === address).map(row => row.pubkey) : [];
    const accounts = [address, ...tokenAccounts.slice(0, 4)];
    const signatures = (await Promise.all(accounts.map(account => rpc.call('getSignaturesForAddress', [account,{ ...options, limit:25 }]))))
        .flat().filter(row => !row.err).sort((a,b) => b.slot - a.slot);
    const unique = [...new Set(signatures.map(row => row.signature))].slice(0, 25);
    const rows = [];
    for (let offset = 0; offset < unique.length; offset += 5) {
        rows.push(...await Promise.all(unique.slice(offset, offset + 5).map(async hash => {
            const tx = await rpc.call('getTransaction', [hash,{ ...options, encoding:'jsonParsed', maxSupportedTransactionVersion:0 }]);
            if (!tx?.meta || tx.meta.err) return null;
            let value;
            if (asset.contract) {
                const balance = entries => (entries || []).filter(entry => entry.mint === asset.contract &&
                    (entry.owner === address || (!entry.owner && tokenAccounts.includes(tx.transaction?.message?.accountKeys?.[entry.accountIndex]?.pubkey))))
                    .reduce((sum, entry) => sum + units(entry.uiTokenAmount?.amount), 0n);
                value = balance(tx.meta.postTokenBalances) - balance(tx.meta.preTokenBalances);
            } else {
                const instructions = [...(tx.transaction?.message?.instructions || []), ...(tx.meta.innerInstructions || []).flatMap(group => group.instructions)];
                value = instructions.filter(ix => ix.program === 'system' && ix.parsed?.type === 'transfer' &&
                    ix.parsed.info?.destination === address && ix.parsed.info?.source !== address)
                    .reduce((sum, ix) => sum + units(ix.parsed.info.lamports), 0n);
            }
            return { hash, value, time:1000 * tx.blockTime, confirmations:1, required:1 };
        })));
    }
    return rows.filter(Boolean);
}

async function tronTransfers(asset, address, rpc) {
    const query = new URLSearchParams({ only_to:'true', only_confirmed:'true', limit:String(count) });
    if (asset.contract) query.set('contract_address', asset.contract);
    const { data } = await rpc.get('/v1/accounts/' + encodeURIComponent(address) + '/transactions' + (asset.contract ? '/trc20' : '') + '?' + query);
    if (asset.contract) return data.filter(row => row.type === 'Transfer' && row.to === address &&
        row.from !== address && row.token_info?.address === asset.contract).map(row => ({
        hash:row.transaction_id, value:units(row.value), time:row.block_timestamp, confirmations:1, required:1
    }));
    const destination = tronHex(address);
    return data.flatMap(row => {
        if (row.ret?.[0]?.contractRet !== 'SUCCESS') return [];
        const value = (row.raw_data?.contract || []).filter(contract => contract.type === 'TransferContract')
            .map(contract => contract.parameter?.value).filter(transfer => sameAddress(transfer?.to_address, destination) &&
                !sameAddress(transfer?.owner_address, destination)).reduce((sum, transfer) => sum + units(transfer.amount), 0n);
        return [{ hash:row.txID, value, time:row.block_timestamp, confirmations:1, required:1 }];
    });
}

export function walletHistory({ db, assignedWallet, legacyWallet, rpc, bitcoinProvider, bitcoinIndex, bchIndex,
    solanaRpc, tronRpc, confirmations, bitcoinConfirmations, now = Date.now, fetcher = fetch }) {
    const cache = new Map();
    const read = db?.prepare('SELECT value FROM app_meta WHERE key=?');
    const write = db?.prepare('INSERT INTO app_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');

    async function saved(key) {
        const row = await read?.get(key);
        return row ? JSON.parse(row.value) : undefined;
    }

    async function refresh(asset, merchant, previous) {
        const address = await assignedWallet(merchant, asset.network);
        if (!address) return {results:[], evm:{}, updatedAt:now()};
        const family = networks[asset.network].family;
        const legacyAddress = family === 'evm' && legacyWallet ? await legacyWallet(merchant, asset.network) : null;
        const addresses = legacyAddress && !sameAddress(legacyAddress, address) ? [address,legacyAddress] : [address];
        const evm = {};
        const entries = (await Promise.all(addresses.map(async destination => {
            let rows;
            if (['qie','qietestnet'].includes(asset.network)) rows = await qieTransfers(asset,destination,fetcher,confirmations,rpc);
            else if (family === 'evm') {
                const key = destination.toLowerCase();
                const result = await evmTransfers(asset,destination,await rpc(asset.network),confirmations,previous?.evm?.[key],now());
                evm[key] = result.snapshot;
                rows = result.rows;
            } else if (family === 'utxo') rows = await utxoTransfers(destination, asset.network === 'bitcoin' ? bitcoinIndex : bchIndex,
                asset.network === 'bitcoin' ? bitcoinProvider : null, bitcoinConfirmations);
            else if (family === 'solana') rows = await solanaTransfers(asset,destination,solanaRpc);
            else rows = await tronTransfers(asset,destination,tronRpc);
            return rows.map(row => ({ ...row, destination }));
        }))).flat();
        const grouped = new Map();
        for (const row of entries) {
            if (typeof row.hash !== 'string' || !validHash.test(row.hash) || row.value <= 0n || !Number.isFinite(row.time) || row.time <= 0 || row.time > now() + 60000) continue;
            const hash = family === 'solana' ? row.hash : row.hash.toLowerCase();
            const key = hash + (row.destination === address ? '' : ':' + row.destination);
            const prior = grouped.get(key);
            grouped.set(key, { ...row, hash, value:row.value + (prior?.value ?? 0n) });
        }
        const results = [...grouped].map(([key,row]) => ({
            id:'wallet-' + createHash('sha256').update(key).digest('hex'),
            transaction_hash:row.hash, ...(legacyAddress ? { destination:row.destination } : {}), amount:row.value.toString(), created_at:new Date(row.time).toISOString(),
            status:row.confirmations >= row.required ? 'confirmed' : 'confirming',
            ...((family === 'evm' || asset.network === 'bitcoin') && row.confirmations > 0 ? { included:true } : {})
        }));
        return {results, evm, updatedAt:now()};
    }

    return async (asset, merchant) => {
        const key = 'wallet-history:v1:' + createHash('sha256')
            .update(JSON.stringify([merchant,asset.id,asset.contract,confirmations,bitcoinConfirmations])).digest('hex');
        const cached = cache.get(key);
        if (cached && cached.expires > now()) return cached.result;
        if (cache.size >= 250) cache.delete(cache.keys().next().value);
        const fresh = snapshot => snapshot && snapshot.updatedAt + historyTtl > now();
        const entry = {expires:Infinity};
        entry.result = (async () => {
            let snapshot = db ? await saved(key) : cached?.snapshot;
            if (!fresh(snapshot)) {
                const update = async () => {
                    if (db) snapshot = await saved(key);
                    if (fresh(snapshot)) return snapshot;
                    const result = await refresh(asset, merchant, snapshot);
                    await write?.run(key, JSON.stringify(result));
                    return result;
                };
                try {
                    snapshot = await (db ? withDatabaseLease(db, key, update) : update());
                } catch (error) {
                    if (!snapshot || now() - snapshot.updatedAt > 15 * 60_000) throw error;
                }
            }
            entry.snapshot = snapshot;
            entry.expires = Math.max(now() + 15_000, snapshot.updatedAt + historyTtl);
            return snapshot.results;
        })().catch(error => {
            entry.expires = now() + 30_000;
            if (cached?.snapshot) entry.snapshot = cached.snapshot;
            throw error;
        });
        cache.set(key, entry);
        return entry.result;
    };
}

export async function filterWalletDeposits(db, asset, merchant, deposits, { keepIncludedSweeps = false } = {}) {
    if (!deposits.length) return [];
    const hashes = deposits.map(item => item.transaction_hash);
    const marks = hashes.map(() => '?').join(',');
    const txHash = asset.network === 'solana' ? 'tx_hash' : 'lower(tx_hash)';
    const sweepHash = asset.network === 'solana' ? 's.tx_hash' : 'lower(s.tx_hash)';
    const known = await db.prepare(`
        SELECT ${sweepHash} AS tx_hash, ${keepIncludedSweeps ? "s.status" : "NULL"} AS sweep_status FROM sweeps s JOIN payments p ON p.id=s.payment_id
            WHERE p.merchant_id=? AND p.network=? AND ${sweepHash} IN (${marks})
        UNION ALL SELECT ${txHash}, NULL AS sweep_status FROM withdrawals
            WHERE merchant_id=? AND network=? AND ${txHash} IN (${marks})
    `).all(merchant, asset.network, ...hashes, merchant, asset.network, ...hashes);
    const included = new Set(deposits.filter(row => row.included || row.status === 'confirmed').map(row => row.transaction_hash));
    const knownHashes = new Set(known.filter(row => !keepIncludedSweeps || row.sweep_status !== 'broadcast' ||
        !included.has(row.tx_hash)).map(row => row.tx_hash));
    return deposits.filter(row => !knownHashes.has(row.transaction_hash));
}
