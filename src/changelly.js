import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import { formatUnits, parseUnits } from 'ethers';
import { failure } from './chain-utils.js';

// Changelly uses a distinct ticker for each network. Check the live currency
// metadata as well so a ticker alone can never select another blockchain.
const currencies = {
    'qie:QIEV3': {ticker:'qie',chains:['qie','qie blockchain','qiev3'],protocols:['qie','qiev3']},
    'ethereum:ETH': {ticker:'eth',chains:['ethereum','eth'],protocols:['eth','ethereum']},
    'bsc:BNB': {ticker:'bnbbsc',chains:['bsc','binance smart chain','bnb smart chain'],protocols:['bep20','bsc']},
    'bitcoin:BTC': {ticker:'btc',chains:['bitcoin','btc'],protocols:['btc','bitcoin']},
    'ethereum:USDT': {ticker:'usdt20',chains:['ethereum','eth'],protocols:['erc20'],
        contract:'0xdac17f958d2ee523a2206206994597c13d831ec7'}
};
const lower = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const noRoute = () => failure(409,'Changelly has no live fixed-rate route for this pair and amount.');
const inconsistent = () => failure(503,'Changelly returned inconsistent exchange terms.');

function netAmount(gross, fee, asset) {
    try {
        if (![gross,fee].every(value => typeof value === 'string' && /^\d{1,40}(\.\d{1,40})?$/.test(value))) throw Error();
        const precision = Math.max(asset.decimals,gross.split('.')[1]?.length || 0,fee.split('.')[1]?.length || 0);
        const net = parseUnits(gross,precision) - parseUnits(fee,precision);
        if (net <= 0n) throw Error();
        return formatUnits(net / 10n**BigInt(precision - asset.decimals),asset.decimals);
    } catch { throw inconsistent(); }
}

export function changellyExchange({privateKeyHex,fetcher,now}) {
    let privateKey, apiKey;
    try {
        if (!/^(?:[a-f0-9]{2})+$/i.test(privateKeyHex)) throw Error();
        privateKey = createPrivateKey({key:Buffer.from(privateKeyHex,'hex'),format:'der',type:'pkcs8'});
        if (privateKey.asymmetricKeyType !== 'rsa') throw Error();
        const publicKey = createPublicKey(privateKey).export({format:'der',type:'pkcs1'});
        apiKey = createHash('sha256').update(publicKey).digest('base64');
    } catch {
        throw Error('CHANGELLY_PRIVATE_KEY must contain the Changelly RSA PKCS#8 private key in hex.');
    }
    let catalog, expires = 0;

    async function request(method,params) {
        const id = randomUUID();
        const body = JSON.stringify({jsonrpc:'2.0',id,method,params});
        let result;
        try {
            const response = await fetcher('https://api.changelly.com/v2',{
                method:'POST',body,redirect:'error',signal:AbortSignal.timeout(6000),
                headers:{'Content-Type':'application/json','X-Api-Key':apiKey,
                    'X-Api-Signature':sign('sha256',Buffer.from(body),privateKey).toString('base64')}
            });
            result = await response.json();
            if (result?.id !== id || result.jsonrpc !== '2.0') throw Error();
            if (result.error?.code === -32602 && ['getFixRateForAmount','createFixTransaction'].includes(method))
                throw noRoute();
            if (!response.ok || result.error || result.result == null) throw Error();
        } catch (error) {
            if (error.status === 409) throw error;
            throw failure(503,'Changelly is unavailable. Try again shortly.');
        }
        return result.result;
    }

    async function pairFor(from,to) {
        const sides = [[from,'enabledFrom'],[to,'enabledTo']];
        if (!sides.every(([asset]) => {
            const config = currencies[asset.id];
            return config && lower(asset.contract) === (config.contract || '');
        })) throw noRoute();
        if (!catalog || expires <= now()) {
            const current = catalog = request('getCurrenciesFull',{});
            expires = now() + 300000;
            current.catch(() => { if (catalog === current) catalog = undefined; });
        }
        const rows = await catalog;
        if (!Array.isArray(rows)) throw inconsistent();
        const [source,target] = sides.map(([asset,side]) => {
            const config = currencies[asset.id];
            const currency = rows.find(row => row?.ticker === config.ticker && row.enabled === true &&
                row[side] === true && row.fixRateEnabled === true && !row.extraIdName &&
                config.chains.includes(lower(row.blockchain ?? row.network)) &&
                (!row.protocol || config.protocols.includes(lower(row.protocol))));
            if (!currency) throw noRoute();
            return currency.ticker;
        });
        return {from:source,to:target};
    }

    return {
        async quote(from,to,amount) {
            const pair = await pairFor(from,to);
            const rows = await request('getFixRateForAmount',[{...pair,amountFrom:amount}]);
            const rate = Array.isArray(rows) && rows.find(row => row?.from === pair.from && row.to === pair.to);
            const validUntil = rate?.expiredAt * 1000;
            if (!rate || !/^[a-zA-Z0-9_-]{8,200}$/.test(rate.id || '') ||
                !Number.isSafeInteger(rate.expiredAt) || validUntil <= now()) throw noRoute();
            return {fromAmount:rate.amountFrom,toAmount:netAmount(rate.amountTo,rate.networkFee,to),
                minAmount:rate.minFrom,maxAmount:rate.maxFrom,rateId:rate.id,validUntil};
        },
        async order(from,to,amount,payout,refund,rateId) {
            const pair = await pairFor(from,to);
            if (typeof rateId !== 'string' || !/^[a-zA-Z0-9_-]{8,200}$/.test(rateId)) throw noRoute();
            const order = await request('createFixTransaction',{
                ...pair,amountFrom:amount,address:payout,refundAddress:refund,fromAddress:refund,rateId
            });
            const validUntil = Date.parse(order.payTill);
            if (order.type !== 'fixed' || !['new','waiting'].includes(order.status) ||
                order.currencyFrom !== pair.from || order.currencyTo !== pair.to ||
                order.payoutExtraId || order.refundExtraId ||
                !Number.isSafeInteger(order.createdAt) || !Number.isFinite(validUntil))
                throw inconsistent();
            const createdAt = new Date(Math.trunc(order.createdAt / 1000));
            return {id:order.id,amount:order.amountExpectedFrom,
                amountTo:netAmount(order.amountExpectedTo,order.networkFee,to),depositAddress:order.payinAddress,
                depositExtraId:order.payinExtraId,withdrawalAddress:order.payoutAddress,refundAddress:order.refundAddress,
                createdAt:createdAt.toISOString(),validUntil:new Date(validUntil).toISOString()};
        },
        async status(id) {
            const status = await request('getStatus',{id});
            if (typeof status !== 'string') throw inconsistent();
            return {id,status:status === 'hold' ? 'verifying' : status};
        }
    };
}
