import { failure } from './chain-utils.js';

const networks = {
    ethereum:['eth'], bsc:['bsc'], polygon:['matic','polygon'], avalanche:['avaxc'],
    bitcoin:['btc'], bitcoincash:['bch'], solana:['sol'], tron:['trx','tron']
};

export function simpleSwapExchange({key,fetcher,now,sameAddress,nativeContract}) {
    let catalog, expires = 0;
    async function request(path, options, rejection) {
        let response;
        try {
            response = await fetcher('https://api.simpleswap.io/v3' + path,{
                ...options, headers:{'x-api-key':key,Accept:'application/json','Content-Type':'application/json'},
                redirect:'error',signal:AbortSignal.timeout(6000)
            });
        } catch { throw failure(503,'SimpleSwap is unavailable.'); }
        if ([400,404,409,422].includes(response.status)) {
            const operation = options?.method === 'POST' ? 'create exchange' : path.split('?')[0];
            console.warn('SimpleSwap rejected ' + operation + ': HTTP ' + response.status);
            throw failure(409,rejection?.[response.status] || 'SimpleSwap could not complete this request.');
        }
        if (!response.ok) throw failure(503,'SimpleSwap is unavailable.');
        const body = await response.json().catch(() => null);
        if (body?.result == null) throw failure(503,'SimpleSwap returned an invalid response.');
        return body.result;
    }
    async function pairFor(from,to) {
        if (!networks[from.network] || !networks[to.network])
            throw failure(409,'SimpleSwap does not support one of these networks.');
        if (!catalog || expires <= now()) {
            const pending = request('/currencies');
            catalog = pending;
            expires = now()+300000;
            pending.catch(() => { if (catalog === pending) catalog = undefined; });
        }
        const assets = await catalog;
        function find(asset) {
            const ticker = asset.network === 'bsc' && asset.symbol === 'BNB' && !asset.contract
                ? 'bnb-bsc' : asset.symbol.toLowerCase();
            const match = Array.isArray(assets) && assets.find(row =>
                row.ticker === ticker && networks[asset.network].includes(row.network) &&
                row.hasExtraId === false && row.enabled === true && row.isAvailableFixed === true &&
                (asset.contract ? sameAddress(row.contractAddress,asset.contract,asset.network) : nativeContract(row.contractAddress)));
            if (!match) throw failure(409,'SimpleSwap does not support ' + asset.symbol + ' on ' + asset.network_name + '.');
            return match;
        }
        const source = find(from), target = find(to);
        return {tickerFrom:source.ticker,networkFrom:source.network,tickerTo:target.ticker,networkTo:target.network,
            fixed:true,reverse:false};
    }
    return {
        async quote(from,to,amount) {
            const pair = await pairFor(from,to);
            const [estimate, range] = await Promise.allSettled([
                request('/estimates?' + new URLSearchParams({...pair,amount}), undefined, {
                    404:'SimpleSwap has no fixed-rate route for this token and network pair.',
                    422:'This amount is outside SimpleSwap’s fixed-rate range for the selected pair.'
                }),
                request('/ranges?' + new URLSearchParams(pair))
            ]);
            const limits = {minAmount:range.value?.min,maxAmount:range.value?.max};
            if (estimate.status === 'rejected') {
                if (estimate.reason.status === 409) estimate.reason.limits = limits;
                throw estimate.reason;
            }
            const rate = estimate.value;
            const validUntil = Date.parse(rate.validUntil);
            if (typeof rate.rateId !== 'string' || !rate.rateId || rate.rateId.length > 300 ||
                !Number.isFinite(validUntil) || validUntil <= now()) throw failure(409,'SimpleSwap did not return a valid fixed-rate quote.');
            return {fromAmount:amount,toAmount:rate.estimatedAmount,...limits,
                rateId:rate.rateId,validUntil};
        },
        async order(from,to,amount,payout,refund,rateId) {
            const pair = await pairFor(from,to);
            if (!rateId) throw failure(409,'Get a fresh SimpleSwap quote.');
            const order = await request('/exchanges',{method:'POST',body:JSON.stringify({
                ...pair,amount,addressTo:payout,userRefundAddress:refund,rateId
            })}, {
                400:'SimpleSwap rejected the exchange details. No funds were sent.',
                404:'SimpleSwap could not create an exchange for this pair. Get a fresh quote.',
                409:'SimpleSwap could not use this quote to create an order. Get a fresh quote.',
                422:'SimpleSwap rejected this amount when creating the exchange. No funds were sent.'
            });
            if (['tickerFrom','networkFrom','tickerTo','networkTo'].some(key => order[key] !== pair[key]) ||
                order.type !== 'fixed' || order.status !== 'waiting' || order.extraIdTo || order.userRefundExtraId)
                throw failure(503,'The exchange returned inconsistent terms. No funds were sent.');
            return {id:order.id,amount:order.amountFrom,amountTo:order.expectedAmount,depositAddress:order.addressFrom,
                depositExtraId:order.extraIdFrom,withdrawalAddress:order.addressTo,refundAddress:order.userRefundAddress,
                createdAt:order.createdAt,validUntil:order.validUntil};
        },
        status:id => request('/exchanges/' + encodeURIComponent(id))
    };
}
