import { randomBytes } from 'node:crypto';
import { getAddress, verifyMessage, ZeroAddress } from 'ethers';
import { failure } from './chain-utils.js';

const resolver = 'https://mcp.qie.digital/mcp';
const expiresIn = 5 * 60000;
const invalidProof = () => failure(401, 'The QIE ID wallet signature is invalid or expired');

function nameOf(value) {
    const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.qie$/.test(name)) throw failure(400, 'Enter a valid .qie name');
    return name;
}

async function lookupQie(tool, args, fetcher) {
    try {
        const response = await fetcher(resolver, {
            method:'POST', headers:{ Accept:'application/json, text/event-stream', 'Content-Type':'application/json' },
            body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{ name:tool, arguments:{ ...args, network:'mainnet' } } }),
            redirect:'error', signal:AbortSignal.timeout(6500)
        });
        if (!response.ok) throw Error();
        const body = await response.text(), event = body.split('\n').find(line => line.startsWith('data:'));
        const result = JSON.parse(event ? event.slice(5) : body).result?.structuredContent;
        if (result?.status !== 'ok' || result.chainId !== 1990) throw Error();
        return result;
    } catch {
        throw failure(503, 'QIE ID lookup is temporarily unavailable');
    }
}

export async function resolveQieSigner(name, fetcher = fetch) {
    const result = await lookupQie('qie_resolve_name', {name}, fetcher);
    try {
        if (result.name !== name) throw Error();
        if (result.address === null) return null;
        const address = getAddress(result.address);
        if (address === ZeroAddress) throw Error();
        return address;
    } catch {
        throw failure(503, 'QIE ID lookup is temporarily unavailable');
    }
}

async function reverseQieName(rawAddress) {
    let address;
    try { address = getAddress(rawAddress); }
    catch { throw failure(400, 'Connect a QIE wallet or enter your .qie name'); }
    if (address === ZeroAddress) throw failure(400, 'Connect a QIE wallet or enter your .qie name');
    const result = await lookupQie('qie_reverse_lookup', {address}, fetch).catch(() => {
        throw failure(503, 'Could not look up your QIE ID. Try again shortly.');
    });
    if (result.name === null) throw failure(400, 'This wallet has no primary QIE ID. Set one in QIE Wallet or switch to the wallet that owns your QIE ID.');
    if (typeof result.address !== 'string' || result.address.toLowerCase() !== address.toLowerCase())
        throw failure(503, 'Could not look up your QIE ID. Try again shortly.');
    return nameOf(result.name);
}

export async function qieIdAuth(db, { now, resolve = resolveQieSigner }) {
    await db.initializeSqliteSchema(`
        CREATE TABLE IF NOT EXISTS qie_id_accounts(name TEXT PRIMARY KEY,address TEXT NOT NULL,user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS qie_id_challenges(nonce TEXT PRIMARY KEY,name TEXT NOT NULL,purpose TEXT NOT NULL,message TEXT NOT NULL,expires_at INTEGER NOT NULL);
    `);
    const account = name => db.prepare('SELECT * FROM qie_id_accounts WHERE name=?').get(name);

    async function challenge(rawName, purpose, address) {
        if (!['register', 'login', 'link'].includes(purpose)) throw failure(400, 'Choose a valid QIE ID action');
        let name;
        if ((rawName === undefined || rawName === '') && address !== undefined) {
            let linked = [];
            if (purpose === 'login' && typeof address === 'string' && /^0x[a-f0-9]{40}$/i.test(address)) {
                linked = await db.prepare('SELECT name FROM qie_id_accounts WHERE lower(address)=? ORDER BY name LIMIT 2')
                    .all(address.toLowerCase());
            }
            name = linked.length === 1 ? linked[0].name : await reverseQieName(address);
        } else name = nameOf(rawName);
        const nonce = randomBytes(32).toString('hex'), expires = now() + expiresIn;
        const message = [
            'Fatropay QIE ID authentication', 'App: https://fatropay.app', 'Chain ID: 1990',
            'QIE ID: ' + name, 'Action: ' + ({login:'Sign in',register:'Create account',link:'Link to existing account'}[purpose]),
            'Nonce: ' + nonce, 'Expiration: ' + new Date(expires).toISOString()
        ].join('\n');
        await db.prepare('DELETE FROM qie_id_challenges WHERE expires_at<=?').run(now());
        await db.prepare('INSERT INTO qie_id_challenges VALUES(?,?,?,?,?)').run(nonce,name,purpose,message,expires);
        return { nonce, message, name };
    }

    async function verify(proof, purpose) {
        if (!proof || typeof proof.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(proof.nonce) ||
            typeof proof.signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(proof.signature)) throw invalidProof();
        const row = await db.prepare('SELECT * FROM qie_id_challenges WHERE nonce=? AND purpose=? AND expires_at>?')
            .get(proof.nonce,purpose,now());
        if (!row) throw invalidProof();
        let signer;
        try { signer = verifyMessage(row.message, proof.signature); } catch { throw invalidProof(); }
        const linked = purpose === 'login' ? await account(row.name) : null;
        if (linked && linked.address.toLowerCase() !== signer.toLowerCase()) throw invalidProof();
        const expected = await resolve(row.name);
        if (!expected || expected.toLowerCase() !== signer.toLowerCase()) throw invalidProof();
        if (purpose === 'login' && !linked)
            throw failure(401, 'This QIE ID is not linked. Sign in with email, then link it in Settings.');
        return {
            name:row.name, address:signer, userId:linked?.user_id,
            async consume() {
                const deleted = await db.prepare('DELETE FROM qie_id_challenges WHERE nonce=? AND expires_at>?').run(row.nonce,now());
                if (!deleted.changes) throw invalidProof();
            }
        };
    }

    return {
        challenge, verify,
        async grant(session) {
            const nonce = randomBytes(32).toString('hex');
            await db.prepare('INSERT INTO qie_id_challenges VALUES(?,?,?,?,?)')
                .run(nonce,session.user_id,'authorize-link',session.token_hash,now()+expiresIn);
            return nonce;
        },
        async consumeGrant(nonce, session) {
            if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce))
                throw failure(403,'Authorize the QIE ID connection again.');
            const result = await db.prepare('DELETE FROM qie_id_challenges WHERE nonce=? AND name=? AND purpose=? AND message=? AND expires_at>?')
                .run(nonce,session.user_id,'authorize-link',session.token_hash,now());
            if (!result.changes) throw failure(403,'Authorization expired. Start the QIE ID connection again.');
        },
        async isLinked(proof) {
            const linked = await account(proof.name);
            return linked?.user_id === proof.userId && linked.address.toLowerCase() === proof.address.toLowerCase();
        },
        unlink: userId => db.prepare('DELETE FROM qie_id_accounts WHERE user_id=?').run(userId),
        nameFor: async userId => (await db.prepare('SELECT name FROM qie_id_accounts WHERE user_id=?').get(userId))?.name ?? null,
        link: (proof, userId) => db.prepare(`INSERT INTO qie_id_accounts(name,address,user_id) VALUES(?,?,?)
            ON CONFLICT(user_id) DO UPDATE SET name=excluded.name,address=excluded.address`).run(proof.name,proof.address,userId)
    };
}
