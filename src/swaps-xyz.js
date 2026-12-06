import { getAddress, ZeroAddress } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';

const root = 'https://api-v2.swaps.xyz/api/';
const chains = new Set([1,56,137,43114]);
const tokenId = asset => asset.contract || ZeroAddress;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,120}$/.test(value);
const slippage = 0.01;
const states = {
    pending:'waiting',submitted:'confirming',success:'success',completed:'success',failed:'failed',
    expired:'expired',refunded:'refunded','requires refund':'refund',refund_requested:'refund',payout_created:'sending'
};

export function swapsXyzExchange({key,fetcher,now}) {
    async function request(path,body) {
        let response;
        try {
            response = await fetcher(root+path,{
                ...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
                headers:{'x-api-key':key,'Content-Type':'application/json',Accept:'application/json'},
                signal:AbortSignal.timeout(7000),redirect:'error'
            });
        } catch { throw failure(503,'Swaps.xyz is unavailable.'); }
        if ([400,404,409,422].includes(response.status))
            throw failure(409,'Swaps.xyz has no usable quote or order for this request.');
        if (!response.ok) throw failure(503,'Swaps.xyz is unavailable.');
        return response.json().catch(()=>{throw failure(503,'Swaps.xyz returned an invalid response.');});
    }
    function wallets(payout,refund) {
        try {
            const senderAddress=getAddress(refund), receiverAddress=getAddress(payout);
            if (senderAddress === ZeroAddress || receiverAddress === ZeroAddress) throw Error();
            return {senderAddress,receiverAddress,refundAddress:senderAddress};
        } catch { throw failure(409,'Swaps.xyz requires a valid wallet on both networks.'); }
    }
    return {
        needsWallets:true,
        floating:true,
        supportsAsset:asset=>chains.has(asset.chain_id),
        supports:(from,to)=>chains.has(from.chain_id) && chains.has(to.chain_id),
        async quote(from,to,amount,payout,refund) {
            const rate = await request('postQuote',{
                ...wallets(payout,refund), fromChainId:from.chain_id, toChainId:to.chain_id,
                fromToken:tokenId(from),toToken:tokenId(to),amount,tradeMethod:'float',slippage
            });
            const validUntil = rate.expiryUnix*1000;
            if (!identifier(rate.quoteId) || !Number.isSafeInteger(rate.expiryUnix) || validUntil<=now() ||
                amountUnits(rate.amount,from) !== amountUnits(amount,from))
                throw failure(409,'Swaps.xyz returned inconsistent quote terms.');
            return {fromAmount:rate.amount,toAmount:rate.amountTo,rateId:rate.quoteId,validUntil};
        },
        async order(from,to,amount,payout,refund,rateId,saved) {
            if (!identifier(rateId)) throw failure(409,'Get a fresh Swaps.xyz quote.');
            const party = wallets(payout,refund);
            if (party.senderAddress !== getAddress(saved.refund) || party.receiverAddress !== getAddress(saved.payout))
                throw failure(409,'Your swap wallets changed. Get a fresh quote.');
            const order = await request('postSwap',{...party,quoteId:rateId,slippage});
            let deposit;
            try { deposit=getAddress(order.depositAddress); } catch {}
            if (!identifier(order.swapId) || !deposit || deposit === ZeroAddress || order.depositAddressMemo ||
                !Number.isSafeInteger(order.expiryUnix) || order.expiryUnix*1000<=now())
                throw failure(409,'Swaps.xyz returned invalid funding details.');
            return {id:order.swapId,amount,amountTo:saved.estimate,depositAddress:deposit,
                withdrawalAddress:payout,refundAddress:refund,createdAt:new Date(now()).toISOString(),
                validUntil:new Date(Math.min(order.expiryUnix*1000,saved.expires)).toISOString()};
        },
        async status(id) {
            const result = await request('getStatus?'+new URLSearchParams({txId:id}));
            return {id:result.txId ?? id,status:Object.hasOwn(states,result.status)?states[result.status]:'unknown'};
        }
    };
}
