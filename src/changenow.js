import { failure } from './chain-utils.js';

const networks = {
    ethereum:'eth', bsc:'bsc', polygon:'matic', avalanche:'avaxc',
    bitcoin:'btc', bitcoincash:'bch', solana:'sol', tron:'trx'
};

export function changeNowExchange({key, fetcher, now, sameAddress, nativeContract}) {
    let catalog, expires = 0;
    async function request(path, options) {
        let response;
        try {
            response = await fetcher('https://api.changenow.io/v2/exchange' + path, {
                ...options, headers:{'x-changenow-api-key':key,'Content-Type':'application/json',Accept:'application/json'},
                redirect:'error',signal:AbortSignal.timeout(6000)
            });
        } catch { throw failure(503,'ChangeNOW is unavailable.'); }
        if ([400,404,409,422].includes(response.status))
            throw failure(409,'ChangeNOW has no fixed quote for this pair and amount.');
        if (!response.ok) throw failure(503,'ChangeNOW is unavailable.');
        return response.json().catch(() => { throw failure(503,'ChangeNOW returned an invalid response.'); });
    }
    async function pairFor(from,to) {
        if (!networks[from.network] || !networks[to.network])
            throw failure(409,'ChangeNOW does not support one of these networks.');
        if (!catalog || expires <= now()) {
            catalog = request('/currencies?active=true&flow=fixed-rate');
            expires = now() + 300000;
            const pending = catalog;
            pending.catch(() => { if (catalog === pending) catalog = undefined; });
        }
        const rows = await catalog;
        function find(asset, side) {
            const ticker = asset.symbol.toLowerCase();
            const entry = Array.isArray(rows) && rows.find(item =>
                item.network === networks[asset.network] && item.ticker === ticker &&
                item.hasExternalId === false && item[side] !== false &&
                (asset.contract ? sameAddress(item.tokenContract,asset.contract,asset.network) : nativeContract(item.tokenContract)));
            if (!entry) throw failure(409,'ChangeNOW does not support ' + asset.symbol + ' on ' + asset.network_name + '.');
            return entry;
        }
        const source = find(from,'isAvailableSell'), target = find(to,'isAvailableBuy');
        return {fromCurrency:source.ticker,fromNetwork:source.network,toCurrency:target.ticker,toNetwork:target.network,
            flow:'fixed-rate',type:'direct'};
    }
    return {
        async quote(from,to,amount) {
            const pair = await pairFor(from,to);
            const rate = await request('/estimated-amount?' + new URLSearchParams({...pair,fromAmount:amount,useRateId:'true'}));
            const validUntil = Date.parse(rate.validUntil);
            if (typeof rate.rateId !== 'string' || !rate.rateId || rate.rateId.length > 300 ||
                !Number.isFinite(validUntil) || validUntil <= now())
                throw failure(409,'ChangeNOW did not return a valid fixed-rate quote.');
            if (['fromCurrency','fromNetwork','toCurrency','toNetwork'].some(key => rate[key] !== pair[key]))
                throw failure(503,'ChangeNOW returned different quote terms.');
            return {fromAmount:rate.fromAmount,toAmount:rate.toAmount,minAmount:rate.minAmount,maxAmount:rate.maxAmount,
                rateId:rate.rateId,validUntil};
        },
        async order(from,to,amount,payout,refund,rateId) {
            const pair = await pairFor(from,to);
            if (typeof rateId !== 'string' || !rateId) throw failure(409,'Get a fresh ChangeNOW quote.');
            const order = await request('',{method:'POST',body:JSON.stringify({
                ...pair,fromAmount:amount,address:payout,refundAddress:refund,rateId
            })});
            if (['fromCurrency','fromNetwork','toCurrency','toNetwork'].some(key => order[key] !== pair[key]) ||
                (order.status && !['new','waiting'].includes(order.status)) ||
                (order.flow && order.flow !== pair.flow) || (order.rateId && order.rateId !== rateId) ||
                order.payoutExtraId || order.refundExtraId)
                throw failure(503,'The exchange returned inconsistent terms. No funds were sent.');
            return {id:order.id,amount:order.fromAmount ?? order.expectedAmountFrom,
                amountTo:order.toAmount ?? order.expectedAmountTo,depositAddress:order.payinAddress,
                depositExtraId:order.payinExtraId,withdrawalAddress:order.payoutAddress,refundAddress:order.refundAddress,
                createdAt:order.createdAt || new Date(now()).toISOString(),validUntil:order.validUntil};
        },
        status:id => request('/by-id?' + new URLSearchParams({id}))
    };
}
