import { formatUnits } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';

const chains = {ethereum:'ETH',bsc:'BSC',polygon:'POLYGON',avalanche:'AVAX'};
const id = asset => chains[asset.network] + '.' + asset.symbol + (asset.contract ? '-' + asset.contract : '');

export async function swapKitSwap({from,to,wallet,amount,bps,apiKey,request,verifyClassic,now,allowEstimate = false}) {
    const started = now();
    const base = 'https://api.swapkit.dev/v3/';
    const headers = {'x-api-key':apiKey};
    const sellAsset = id(from), buyAsset = id(to), sellAmount = formatUnits(amount,from.decimals);
    const params = {sellAsset,buyAsset,sellAmount,sourceAddress:wallet,destinationAddress:wallet,
        slippage:bps/100,providers:['ONEINCH']};
    const result = await request(base + 'quote','SwapKit',null,headers,params);
    const sameAsset = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
    const matches = route => sameAsset(route.sellAsset,sellAsset) && sameAsset(route.buyAsset,buyAsset) &&
        amountUnits(route.sellAmount,from) === amount && route.providers?.includes('ONEINCH');
    const quote = Array.isArray(result.routes) && result.routes.find(route => {
        try { return matches(route) && typeof route.routeId === 'string' && /^[\w.-]{1,200}$/.test(route.routeId); }
        catch { return false; }
    });
    if (!quote) throw failure(409,'SwapKit has no verifiable route for this pair and amount.');
    let swap;
    try {
        swap = await request(base + 'swap','SwapKit',null,headers,{
            routeId:quote.routeId,sourceAddress:wallet,destinationAddress:wallet
        });
    } catch (error) {
        if (!allowEstimate || !error.status) throw error;
        const estimated = formatUnits(amountUnits(quote.expectedBuyAmount || quote.buyAmount,to),to.decimals);
        const expires_at = Math.min(started+45000,Date.parse(quote.expiration) || Infinity);
        if (expires_at <= now()) throw error;
        return {estimated,expires_at,estimate_only:true,
            unavailable_reason:error.code === 'SWAPKIT_BALANCE' ?
                'Not enough ' + from.symbol + ' in the source wallet for this swap amount and network fees.' :
                'A price is available, but the transaction could not be prepared. Try another amount or pair.'};
    }
    try {
        if (!matches(swap) || swap.txType !== 'EVM') throw Error();
        const expected = amountUnits(swap.expectedBuyAmount || swap.buyAmount,to);
        const earlierFloor = amountUnits(quote.expectedBuyAmountMaxSlippage || quote.buyAmountMaxSlippage,to);
        const currentFloor = amountUnits(swap.expectedBuyAmountMaxSlippage || swap.buyAmountMaxSlippage,to);
        const policy = expected * BigInt(10000-bps) / 10000n;
        const floor = [earlierFloor,currentFloor,policy].reduce((a,b)=>a>b?a:b);
        const verified = verifyClassic(from,to,wallet,amount,{tx:swap.tx,dstAmount:String(expected)},floor);
        const expires = Math.min(started+45000,verified.expires_at,Date.parse(swap.expiration || quote.expiration) || Infinity);
        if (expires <= now()) throw Error();
        return {...verified,expires_at:expires};
    } catch {
        throw failure(409,'SwapKit returned a transaction that could not be verified.');
    }
}
