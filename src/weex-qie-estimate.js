import { formatUnits } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';

const origin = 'https://api-spot.weex.com';
const market = 'QIEUSDT';
const precision = { decimals:18, symbol:'WEEX quote' };
const scale = 10n ** 18n;
const units = value => amountUnits(String(value),precision);
const usdtContract = '0x55d398326f99059ff775485246999027b3197955';

export function weexQiePair(from,to) {
    return from.id === 'bsc:USDT' && from.contract?.toLowerCase() === usdtContract &&
        to.id === 'qie:QIEV3' && !to.contract;
}

export function weexQieEstimate({fetcher,now}) {
    let cached, expires = 0;
    async function read(path) {
        try {
            const response = await fetcher(origin+path,{signal:AbortSignal.timeout(6000),redirect:'error'});
            if (response.ok) return await response.json();
        } catch { /* No estimate is better than an invalid market price. */ }
        throw failure(503,'WEEX estimate is temporarily unavailable.');
    }
    function configuration() {
        if (cached && expires > now()) return cached;
        const request = Promise.all([read('/api/v3/coins'),read('/api/v3/exchangeInfo?symbol='+market)]);
        cached = request;
        expires = now()+60000;
        request.catch(() => { if (cached === request) cached = undefined; });
        return request;
    }
    return async (from,to,amount) => {
        if (!weexQiePair(from,to)) throw failure(409,'WEEX does not cover this pair.');
        const [[coins,marketInfo],depth] = await Promise.all([
            configuration(),read('/api/v3/market/depth?symbol='+market+'&limit=15')
        ]);
        const source = coins?.find?.(item => item.coin === 'USDT')?.networkList?.find(network => network.network === 'BSC');
        const target = coins?.find?.(item => item.coin === 'QIE')?.networkList?.find(network => network.network === 'QIE');
        const symbol = marketInfo?.symbols?.find(item => item.symbol === market);
        if (source?.depositEnable !== true || target?.withdrawEnable !== true ||
            symbol?.status !== 'TRADING' || symbol?.enableTrade !== true || !Array.isArray(depth?.asks))
            throw failure(409,'WEEX cannot currently settle this pair on the selected networks.');

        const tooSmall = () => failure(409,'This amount is below the WEEX minimum for this route.');
        let remaining = units(amount), bought = 0n, lastPrice = 0n;
        if (source.depositDust && remaining < units(source.depositDust)) throw tooSmall();
        for (const [rawPrice,rawSize] of depth.asks.slice(0,15)) {
            const price = units(rawPrice), size = units(rawSize);
            if (price < lastPrice) throw failure(503,'WEEX returned inconsistent market depth.');
            lastPrice = price;
            const maximum = remaining*scale/price;
            if (maximum <= size) {
                bought += maximum;
                remaining = 0n;
                break;
            }
            bought += size;
            remaining -= size*price/scale;
        }
        if (remaining > 0n) throw failure(409,'WEEX does not have enough visible liquidity for this amount.');
        if (bought < units(symbol.minTradeAmount)) throw tooSmall();
        if (bought > units(symbol.maxTradeAmount)) throw failure(409,'This amount exceeds the WEEX trade limit.');
        const takerFee = Number(symbol.apiTakerFeeRate ?? symbol.takerFeeRate);
        if (!Number.isFinite(takerFee) || takerFee < 0 || takerFee >= 1)
            throw failure(503,'WEEX fee estimate is unavailable.');
        const withdrawFee = Number(target.withdrawFee);
        if (!Number.isFinite(withdrawFee) || withdrawFee < 0)
            throw failure(503,'WEEX withdrawal fee estimate is unavailable.');
        const net = bought*(scale-(takerFee ? units(takerFee) : 0n))/scale - (withdrawFee ? units(withdrawFee) : 0n);
        if (net < units(target.withdrawMin)) throw tooSmall();
        const precisionLimit = Math.min(to.decimals,8);
        const payout = net / 10n**BigInt(18-precisionLimit);
        return {provider:'WEEX',amount,estimate:formatUnits(payout,precisionLimit),expires_at:now()+30000,
            estimate_only:true,unavailable_reason:'Indicative estimate after WEEX trading and withdrawal fees. WEEX execution is unavailable in Fatropay.'};
    };
}
