import { createHash, createPrivateKey, sign } from 'node:crypto';
import { formatUnits, getAddress, toQuantity } from 'ethers';
import { failure } from './chain-utils.js';

const networks = {ethereum:'eth',bsc:'bsc'};
const router = getAddress('0x3d90f66B534Dd8482b181e24655A9e8265316BE9');
const spender = getAddress('0x8157a9d65807521FBB8db8f37EEEcEfDD247E9B1');
const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const same = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const uint = text => typeof text === 'string' && /^[1-9]\d{0,77}$/.test(text) && BigInt(text) < 2n**256n;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
export const liquidMeshSupports = (from,to) => from.network === to.network && Object.hasOwn(networks,from.network);

function authorization(key,seed,path,body,now) {
    const raw = Buffer.from(seed,'base64');
    if (raw.length !== 32 && raw.length !== 64) throw Error();
    const privateKey = createPrivateKey({
        key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),raw.subarray(0,32)]),
        format:'der',type:'pkcs8'
    });
    const tim = now(), iat = Math.floor(tim/1000);
    const message = createHash('sha256').update(tim+(body ? 'POST':'GET')+path+(body ? JSON.stringify(body):'')).digest('hex');
    const data = encode({typ:'JWT',alg:'EdDSA'})+'.'+encode({tim,message,iss:key,iat,exp:iat+2});
    return 'Bearer '+data+'.'+sign(null,Buffer.from(data),privateKey).toString('base64url');
}

export async function liquidMeshSwap({from,to,wallet,amount,bps,apiKey,seed,request,tokenApproval,now}) {
    const start=now(), expires=start+45000;
    const path='/v1/'+networks[from.network];
    const inputToken=from.contract || native, outputToken=to.contract || native, chainId=String(from.chain_id);
    async function call(suffix,body) {
        let auth;
        try { auth=authorization(apiKey,seed,path+suffix,body,now); }
        catch { throw failure(503,'LiquidMesh signing is not configured correctly.'); }
        const response = await request('https://api.liquidmesh.io'+path+suffix,'LiquidMesh',null,
            {'LM-API-KEY':apiKey,Authorization:auth},body);
        return response.data ?? response;
    }
    const quote = await call('/quote?'+new URLSearchParams({amount:String(amount),chainId,inputToken,outputToken,userAddress:wallet}));
    const info=quote.swapInfo ?? quote;
    if (!same(info.inputToken,inputToken) || !same(info.outputToken,outputToken) ||
        String(info.chainId) !== chainId || info.inputAmount !== String(amount) || !uint(info.outputAmount))
        throw failure(409,'LiquidMesh returned inconsistent quote terms.');
    const expected=BigInt(info.outputAmount);
    let swap;
    try {
        swap = await call('/swap',{userAddress:wallet,receiver:wallet,slippageBps:bps,swapInfo:info});
    } catch (error) {
        if (!error.status || expires <= now()) throw error;
        return {estimated:formatUnits(expected,to.decimals),expires_at:expires,estimate_only:true,
            unavailable_reason:'LiquidMesh could not prepare this transaction. Get a fresh quote when ready to swap.'};
    }
    const value=from.contract ? 0n : amount;
    let minimum;
    try {
        const tx=swap.callMsg;
        if (!same(tx.to,router) || (tx.from && !same(tx.from,wallet)) ||
            (swap.receiver && !same(swap.receiver,wallet)) || BigInt(tx.value) !== value ||
            !/^0x47ee97ff(?:[\da-f]{2}){448,14000}$/i.test(tx.data)) throw Error();
        // Validate the base request in the router's supported swap entry point.
        const word = index => tx.data.slice(10+index*64,74+index*64);
        const address = index => /^0{24}[\da-f]{40}$/i.test(word(index)) ? '0x'+word(index).slice(24) : '';
        minimum = BigInt('0x'+word(9));
        const deadline = BigInt('0x'+word(10));
        if (!same(address(6),inputToken) || !same(address(7),outputToken) || BigInt('0x'+word(8)) !== amount ||
            minimum <= 0n || minimum > expected || minimum < expected*BigInt(10000-bps)/10000n ||
            deadline*1000n <= BigInt(now()) || expires <= now()) throw Error();
        return {destination:wallet,estimated:formatUnits(expected,to.decimals),minimum:formatUnits(minimum,to.decimals),
            expires_at:Math.min(expires,Number(deadline)*1000),approval:tokenApproval(from,wallet,spender,amount),
            tx:{from:wallet,to:router,value:toQuantity(value),data:tx.data}};
    } catch { throw failure(409,'LiquidMesh returned a transaction that could not be verified.'); }
}
