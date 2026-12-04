import { Wallet } from 'ethers';
import { evmNetworks } from './networks.js';
export async function walletStore(db, keys, activeNetworks = evmNetworks, defaultNetwork = 'ethereum') {
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS account_wallets (
    merchant_id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, key_cipher TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
    await db.initializeSqliteSchema(`CREATE TABLE IF NOT EXISTS network_wallets (
    merchant_id TEXT NOT NULL, network TEXT NOT NULL, address TEXT NOT NULL UNIQUE,
    key_cipher TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(merchant_id,network)
  )`);
    const shared = defaultNetwork === 'ethereum';
    const legacy = (merchantId, network) => shared && network !== 'ethereum'
        ? db.prepare('SELECT * FROM network_wallets WHERE merchant_id=? AND network=?').get(merchantId, network)
        : null;
    const get = async (merchantId, network = defaultNetwork) => {
        if (!activeNetworks.some(n => n.id === network && n.family === 'evm'))
            throw Error('Unsupported EVM wallet network');
        if (!shared && network !== 'ethereum') {
            let wallet = await db.prepare('SELECT * FROM network_wallets WHERE merchant_id=? AND network=?').get(merchantId, network);
            if (!wallet) {
                const signer = Wallet.createRandom();
                await db.prepare('INSERT INTO network_wallets VALUES(?,?,?,?,?) ON CONFLICT(merchant_id,network) DO NOTHING').run(merchantId, network, signer.address, keys.encrypt(signer.privateKey, `account:${merchantId}:${network}`), new Date().toISOString());
                wallet = await db.prepare('SELECT * FROM network_wallets WHERE merchant_id=? AND network=?').get(merchantId, network);
            }
            return wallet;
        }
        let wallet = await db.prepare('SELECT * FROM account_wallets WHERE merchant_id=?').get(merchantId);
        if (!wallet) {
            const signer = Wallet.createRandom();
            await db.prepare('INSERT INTO account_wallets VALUES(?,?,?,?) ON CONFLICT(merchant_id) DO NOTHING').run(merchantId, signer.address, keys.encrypt(signer.privateKey, `account:${merchantId}`), new Date().toISOString());
            wallet = await db.prepare('SELECT * FROM account_wallets WHERE merchant_id=?').get(merchantId);
        }
        return wallet;
    };
    // Existing merchants receive a wallet too; their historical sweep transactions remain intact.
    if (db.dialect === 'sqlite')
        await db.transaction(async () => {
            for (const { id } of await db.prepare('SELECT id FROM merchants').all()) {
                for (const network of activeNetworks.filter(network => network.family === 'evm'))
                    await get(id, network.id);
            }
        })();
    async function owned(merchantId, network = defaultNetwork, address) {
        const primary = await get(merchantId, network);
        if (!address || primary.address.toLowerCase() === address.toLowerCase()) return primary;
        const previous = await legacy(merchantId, network);
        if (previous?.address.toLowerCase() === address.toLowerCase()) return previous;
        throw Object.assign(Error('Choose a wallet address owned by this account on the selected network.'), { status:400 });
    }
    async function signer(merchantId, network = defaultNetwork, address) {
        const wallet = await owned(merchantId, network, address);
        const context = wallet.network ? `account:${merchantId}:${wallet.network}` : `account:${merchantId}`;
        const signer = new Wallet(keys.decrypt(wallet.key_cipher, context));
        if (signer.address.toLowerCase() !== wallet.address.toLowerCase())
            throw Object.assign(Error('The signing key does not match the selected wallet.'), { status:503 });
        return signer;
    }
    return { get, legacy, owned, signer };
}
