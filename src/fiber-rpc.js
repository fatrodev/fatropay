import { createHash, createHmac, randomUUID } from 'node:crypto';

const unavailable = () => Object.assign(Error('Fiber node is unavailable. Retry shortly.'),{status:503});
const statuses = new Set(['Open','Received','Paid','Expired','Cancelled']);

export function fiberRpc({url,token,secret,fetcher=fetch}) {
    const endpoint = new URL(url);
    const loopback = ['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname);
    if ((endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) ||
        endpoint.username || endpoint.password || endpoint.hash || endpoint.search)
        throw Error('FIBER_RPC_URL must use HTTPS or loopback HTTP.');
    if (!loopback && !token) throw Error('Configure FIBER_RPC_TOKEN for a remote Fiber node.');

    async function request(method,params) {
        try {
            const id = randomUUID();
            const response = await fetcher(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
                headers:{'Content-Type':'application/json',...(token ? {Authorization:'Bearer '+token} : {})},
                body:JSON.stringify({jsonrpc:'2.0',id,method,params:[params]})});
            const result = await response.json();
            if (!response.ok || result.id !== id || result.error || !Object.hasOwn(result,'result')) throw Error();
            return result.result;
        } catch { throw unavailable(); }
    }

    function check(result,hash,units) {
        const {invoice_address:invoice,invoice:data} = result;
        if (!/^fibt1[0-9a-z]{1,950}$/.test(invoice || '') || data?.currency !== 'Fibt' ||
            data.data?.payment_hash !== hash || !/^0x[0-9a-f]+$/i.test(data.amount || '') ||
            BigInt(data.amount) !== BigInt(units) || !/^0x[0-9a-f]+$/i.test(data.data.timestamp || '') ||
            !Number.isSafeInteger(Number(data.data.timestamp)))
            throw unavailable();
        return {invoice,timestamp:Number(data.data.timestamp)};
    }

    const preimageFor = id => createHmac('sha256',secret).update('fatropay:fiber:testnet:'+id).digest();

    return {
        preimageFor,
        async create({id,units,ttl,hold}) {
            const preimage = preimageFor(id);
            const hash = '0x'+createHash('sha256').update(preimage).digest('hex');
            let result;
            try {
                result = await request('new_invoice',{currency:'Fibt',amount:'0x'+BigInt(units).toString(16),
                    description:'Fatropay checkout '+id,expiry:'0x'+ttl.toString(16),
                    hash_algorithm:'sha256',...(hold ? {payment_hash:hash} : {payment_preimage:'0x'+preimage.toString('hex')})});
            } catch {
                // Recover the same invoice when the node created it but our response was interrupted.
                result = await request('get_invoice',{payment_hash:hash});
            } finally {preimage.fill(0);}
            return {...check(result,hash,units),hash};
        },
        async resolve(row,action) {
            const params = {payment_hash:row.payment_hash};
            if (action === 'settle') params.payment_preimage = '0x'+preimageFor(row.id).toString('hex');
            await request(action === 'settle' ? 'settle_invoice' : 'cancel_invoice',params);
        },
        async status({payment_hash:hash,amount_units:units}) {
            const result = await request('get_invoice',{payment_hash:hash});
            check(result,hash,units);
            if (!statuses.has(result.status)) throw unavailable();
            return result.status.toLowerCase();
        }
    };
}
