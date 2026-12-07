import { swapsXyzExchange } from './swaps-xyz.js';
import { changellyExchange } from './changelly.js';
import { simpleSwapExchange } from './simpleswap.js';
import { changeNowExchange } from './changenow.js';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { formatUnits } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';
import { networks } from './networks.js';
import { withDatabaseLease } from './workers.js';
import { weexQieEstimate, weexQiePair } from './weex-qie-estimate.js';

const base = 'https://exolix.com/api/v2/';
const nativeNetworks = {
    ethereum:'ETH', bsc:'BSC', polygon:'MATIC', avalanche:'AVAXC',
    qie:'QIE', bitcoin:'BTC', bitcoincash:'BCH', solana:'SOL', tron:'TRX'
};
const networkAliases = {
    ...Object.fromEntries(Object.entries(nativeNetworks).map(([network,code]) => [network,[code]])),
    polygon:['MATIC','POLYGON','POLYGON2','MATIC1'],
    avalanche:['AVAXC','CCHAIN']
};
const nativeContract = value => !value || /^0x(?:0{40}|e{40})$/i.test(value);
const providersCodes = { QIEV3:'QIE' };
const decimal = value => typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString('en-US',{useGrouping:false,maximumSignificantDigits:16}) : String(value);
function exchangeLimit(value, asset, roundUp = false) {
    if (value === undefined || value === null) return null;
    const text = decimal(value);
    if (!/^[0-9]{1,40}(\.[0-9]{1,40})?$/.test(text)) return null;
    const [whole, fraction = ''] = text.split('.');
    const units = BigInt(whole + fraction.slice(0,asset.decimals).padEnd(asset.decimals,'0'));
    const limit = units + (roundUp && /[1-9]/.test(fraction.slice(asset.decimals)) ? 1n : 0n);
    return limit > 0n && limit < 2n ** 256n ? limit : null;
}
const sameAddress = (a,b,network) => typeof a === 'string' && typeof b === 'string' &&
    (networks[network].family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b);
const party = (side, pair, prefix) => side?.coinCode === pair['coin'+prefix] && side.network === pair['network'+prefix];

export function installAssetSwaps(app, { db, withdrawals, requireSession, requireTransactionPin, enabled, assets, chainEnabled, apiKey, changeNowApiKey, simpleSwapApiKey, changellyPrivateKey, swapsXyzApiKey, masterKey, accountFor, now, fetcher = fetch }) {
    const route = '/api/v1/asset-swaps';
    const catalog = enabled ? assets.filter(asset => nativeNetworks[asset.network]) : [];
    const cache = new Map();
    const estimateWeex = weexQieEstimate({fetcher,now});
    const estimateRoutes = enabled ? catalog.flatMap(from => catalog.filter(to =>
        weexQiePair(from,to) && chainEnabled(from.network) && chainEnabled(to.network)).map(to => ({from:from.id,to:to.id}))) : [];
    const adapterOptions = {fetcher,now,sameAddress,nativeContract};
    const adapters = new Map();
    if (changeNowApiKey) adapters.set('changenow',changeNowExchange({...adapterOptions,key:changeNowApiKey}));
    if (simpleSwapApiKey) adapters.set('simpleswap',simpleSwapExchange({...adapterOptions,key:simpleSwapApiKey}));
    if (enabled && changellyPrivateKey) adapters.set('changelly',changellyExchange({privateKeyHex:changellyPrivateKey,fetcher,now}));
    if (enabled && swapsXyzApiKey) adapters.set('swapsxyz',swapsXyzExchange({...adapterOptions,key:swapsXyzApiKey}));
    const providerName = id => ({changenow:'ChangeNOW',simpleswap:'SimpleSwap',changelly:'Changelly',swapsxyz:'Swaps.xyz'})[id] || 'Exolix';
    const mac = value => createHmac('sha256',masterKey).update('asset-swap-v1:' + value).digest();
    const seal = data => {
        const value = Buffer.from(JSON.stringify(data)).toString('base64url');
        return value + '.' + mac(value).toString('base64url');
    };
    function unseal(token, session, allowExpired = false) {
        try {
            if (typeof token !== 'string' || !/^[\w-]{10,1500}\.[\w-]{43}$/.test(token)) throw Error();
            const [value,signature] = token.split('.');
            if (!timingSafeEqual(mac(value),Buffer.from(signature,'base64url'))) throw Error();
            const data = JSON.parse(Buffer.from(value,'base64url').toString());
            if (data.user !== session.user_id || (!allowExpired && data.expires <= now())) throw Error();
            return data;
        } catch { throw failure(409,'This swap quote expired. Get a fresh quote.'); }
    }
    function ready() {
        if (!enabled || (!apiKey && !adapters.size)) throw failure(503,'Fatropay balance swaps are awaiting exchange configuration.');
    }
    async function request(path, options = {}, onUnavailable) {
        let response;
        try {
            response = await fetcher(base + path,{ ...options, redirect:'error',signal:AbortSignal.timeout(7000),
                headers:{Accept:'application/json', 'Content-Type':'application/json', 'api-key':apiKey} });
        } catch { throw failure(503,'The exchange is unavailable. Try again later.'); }
        if ([400,404,409,422].includes(response.status)) {
            if (onUnavailable) onUnavailable(await response.json().catch(() => null));
            throw failure(409,'The exchange has no live route for this pair and amount. Try another amount or pair.');
        }
        if (!response.ok) throw failure(503,'The exchange is unavailable. Try again later.');
        try { return await response.json(); }
        catch { throw failure(503,'The exchange returned an invalid response.'); }
    }
    async function endpoint(asset) {
        const code = providersCodes[asset.symbol] || asset.symbol;
        let item = cache.get(code);
        if (!item || item.expires <= now()) {
            item = { expires:now() + 300000, list:request('currencies/' + encodeURIComponent(code) + '/networks') };
            cache.set(code,item);
            item.list.catch(() => { if (cache.get(code) === item) cache.delete(code); });
        }
        const list = await item.list;
        const network = Array.isArray(list) && list.find(entry => !entry.memoNeeded &&
            (asset.contract
                ? networkAliases[asset.network].includes(entry.network?.toUpperCase()) && sameAddress(entry.contract,asset.contract,asset.network)
                : entry.network?.toUpperCase() === nativeNetworks[asset.network] && nativeContract(entry.contract)));
        if (!network || typeof network.network !== 'string' || !/^[A-Za-z0-9_-]{1,30}$/.test(network.network))
            throw failure(409,'The exchange does not support ' + asset.symbol + ' on ' + asset.network_name + '.');
        return {code,network:network.network};
    }
    function terms(fromId,toId,rawAmount) {
        const from = catalog.find(asset => asset.id === fromId);
        const to = catalog.find(asset => asset.id === toId);
        if (!from || !to || from === to) throw failure(400,'Choose two different assets and networks.');
        if (!chainEnabled(from.network) || !chainEnabled(to.network))
            throw failure(409,'One of these networks is unavailable in Fatropay.');
        return {from,to,amount:formatUnits(amountUnits(rawAmount,from),from.decimals)};
    }
    async function pairFor(from,to) {
        const [source,target] = await Promise.all([endpoint(from),endpoint(to)]);
        return {coinFrom:source.code,networkFrom:source.network,coinTo:target.code,networkTo:target.network,rateType:'fixed'};
    }
    app.get(route, requireSession, (req,res) => {
        res.set('Cache-Control','no-store').json({enabled:!!(apiKey || adapters.size) && enabled,estimate_routes:estimateRoutes,assets:catalog.map(asset => ({
            id:asset.id, symbol:asset.symbol, network_name:asset.network_name,
            available:chainEnabled(asset.network) && Boolean(apiKey || [...adapters.values()].some(adapter => !adapter.supportsAsset || adapter.supportsAsset(asset)))
        }))});
    });
    app.post(route + '/quote', requireSession, async (req,res) => {
        const weexEligible = estimateRoutes.some(pair => pair.from === req.body.from && pair.to === req.body.to);
        if (!weexEligible) ready();
        const {from,to,amount} = terms(req.body.from,req.body.to,req.body.amount);
        const requested = amountUnits(amount,from);
        function validateLimits(rate) {
            const min = exchangeLimit(rate?.minAmount,from,true);
            const max = exchangeLimit(rate?.maxAmount,from);
            if (min !== null && requested < min)
                throw failure(409,'Minimum amount allowed is ' + formatUnits(min,from.decimals) + ' ' + from.symbol + '.');
            if (max !== null && requested > max)
                throw failure(409,'Maximum amount allowed is ' + formatUnits(max,from.decimals) + ' ' + from.symbol + '.');
            return { minimum_amount:min ? formatUnits(min,from.decimals) : null,
                maximum_amount:max ? formatUnits(max,from.decimals) : null };
        }
        async function candidate(provider) {
            let rate;
            const adapter = adapters.get(provider);
            let wallets;
            if (adapter?.supports && !adapter.supports(from,to)) throw failure(409,'The exchange does not cover this pair.');
            if (adapter?.needsWallets) {
                const [refund,payout] = await Promise.all([
                    accountFor(req.merchant.id,from.network),accountFor(req.merchant.id,to.network)
                ]);
                rate = await adapter.quote(from,to,amount,payout.address,refund.address);
                wallets = {refund:refund.address,payout:payout.address};
            } else if (adapter) {
                try { rate = await adapter.quote(from,to,amount); }
                catch (error) {
                    if (provider === 'simpleswap' && error.limits) validateLimits(error.limits);
                    throw error;
                }
            }
            else {
                const pair = await pairFor(from,to);
                rate = await request('rate?' + new URLSearchParams({...pair,amount}),{},validateLimits);
            }
            const limits = validateLimits(rate);
            try {
                if (amountUnits(decimal(rate.fromAmount),from) !== requested) throw Error();
                const units = amountUnits(decimal(rate.toAmount),to);
                return {provider,units,limits,wallets,rateId:rate.rateId,expires:Math.min(now()+90000,rate.validUntil ?? Infinity)};
            } catch { throw failure(409,'The exchange returned no usable quote for that amount. Try a different amount or pair.'); }
        }
        const providers = [...(apiKey ? ['exolix'] : []),...adapters.keys()];
        const results = await Promise.allSettled(providers.map(candidate));
        const quotes = results.flatMap(result => result.status === 'fulfilled' && result.value.expires > now() ? [result.value] : []);
        if (!quotes.length) {
            if (weexEligible) {
                try { return res.set('Cache-Control','no-store').json(await estimateWeex(from,to,amount)); }
                catch (error) { if (!results.length) throw error; }
            }
            if (results.length === 1 && results[0].status === 'rejected') throw results[0].reason;
            const limits = results.find(result => result.status === 'rejected' && /^(?:Minimum|Maximum) amount allowed is /.test(result.reason?.message));
            if (limits) throw limits.reason;
            if (results.every(result => result.status === 'rejected' && result.reason?.status >= 500))
                throw failure(503,'The exchanges are temporarily unavailable. Try again shortly.');
            throw failure(409,'No configured exchange returned a usable quote for this pair and amount.');
        }
        const fixed = quotes.filter(quote=>!adapters.get(quote.provider)?.floating);
        const best = (fixed.length ? fixed : quotes).reduce((first,next) => next.units > first.units ? next:first);
        const estimate = formatUnits(best.units,to.decimals);
        const {provider,rateId,expires} = best;
        const ticket = seal({from:from.id,to:to.id,amount,estimate,expires,provider,rateId,...best.wallets,nonce:randomUUID(),user:req.session.user_id});
        res.set('Cache-Control','no-store').json({amount,estimate,expires_at:expires,ticket,provider:providerName(provider),floating:adapters.get(provider)?.floating || false,...best.limits});
    });
    async function createOrder(req,saved) {
        const {from,to,amount} = terms(saved.from,saved.to,saved.amount);
        const adapter = adapters.get(saved.provider);
        if (!adapter && (saved.provider && saved.provider !== 'exolix' || !apiKey)) throw failure(409,'The selected exchange is unavailable. Get a fresh quote.');
        const [pair, source, destination] = await Promise.all([
            adapter ? null : pairFor(from,to), accountFor(req.merchant.id,from.network), accountFor(req.merchant.id,to.network)
        ]);
        const refundAddress = source.address, withdrawalAddress = destination.address;
        const numeric = Number(amount);
        if (!refundAddress || !withdrawalAddress || amountUnits(decimal(numeric),from) !== amountUnits(amount,from))
            throw failure(409,'The selected wallets or amount cannot be used for this swap.');
        const order = adapter ? await adapter.order(from,to,amount,withdrawalAddress,refundAddress,saved.rateId,saved)
            : await request('transactions',{method:'POST',body:JSON.stringify({...pair,amount:numeric,withdrawalAddress,refundAddress})});
        let estimate;
        try {
            if (!adapter && (!party(order.coinFrom,pair,'From') || !party(order.coinTo,pair,'To') ||
                (from.contract && !sameAddress(order.coinFrom.contract,from.contract,from.network)) ||
                (to.contract && !sameAddress(order.coinTo.contract,to.contract,to.network)) ||
                order.rateType !== 'fixed' || order.status !== 'wait')) throw Error();
            if (!sameAddress(order.withdrawalAddress,withdrawalAddress,to.network) ||
                !sameAddress(order.refundAddress,refundAddress,from.network) ||
                !/^[A-Za-z0-9-]{8,120}$/.test(order.id) || order.depositExtraId ||
                typeof order.depositAddress !== 'string' || !/^[A-Za-z0-9:]{20,160}$/.test(order.depositAddress) ||
                amountUnits(decimal(order.amount),from) !== amountUnits(amount,from)) throw Error();
            estimate = amountUnits(decimal(order.amountTo),to);
        } catch { throw failure(503,'The exchange returned inconsistent terms. No funds were sent.'); }
        if (estimate < amountUnits(saved.estimate,to)) throw failure(409,'The exchange rate moved. Get a fresh quote before sending funds.');
        const created = Date.parse(order.createdAt);
        if (!Number.isFinite(created) || Math.abs(created - now()) > 120000)
            throw failure(503,'The exchange returned an invalid order time. No funds were sent.');
        const providerExpiry = Date.parse(order.validUntil);
        const fundBy = Math.min(created + 120000,Number.isFinite(providerExpiry) ? providerExpiry : Infinity);
        if (fundBy <= now()) throw failure(409,'The exchange order expired. Get a new quote.');
        const funding_ticket = saved.provider === 'swapsxyz' || (saved.provider === 'changelly' && from.network === 'qie')
            ? seal({kind:'changelly-funding',asset:from.id,amount,destination:order.depositAddress,expires:fundBy,user:req.session.user_id}) : undefined;
        return {funding_ticket,id:order.id,provider:providerName(saved.provider),asset_id:from.id,amount,fund_by:fundBy,
            estimated:formatUnits(estimate,to.decimals),floating:adapter?.floating || false,symbol:to.symbol,
            source:refundAddress,destination:order.depositAddress,payout:withdrawalAddress,
            tracking:seal({id:order.id,provider:saved.provider,expires:now() + 7 * 86400000,user:req.session.user_id})};
    }
    app.post(route + '/order', requireSession, async (req,res) => {
        requireTransactionPin(req);
        ready();
        res.set('Cache-Control','no-store').json(await createOrder(req,unseal(req.body.ticket,req.session)));
    });
    if (withdrawals) app.post(route + '/prepare', requireSession, async (req,res) => {
        requireTransactionPin(req);
        ready();
        const saved = unseal(req.body.ticket,req.session,true);
        if (!saved.from || !saved.to || !saved.estimate) throw failure(409,'Get a fresh swap quote.');
        const {id:merchant} = req.merchant, {user_id:user} = req.session;
        const quoteId = 'wq_' + mac(req.body.ticket).toString('hex');
        const result = await withDatabaseLease(db,'exchange-swap:'+quoteId,async () => {
            const existing = await withdrawals.exchangeReview(merchant,user,quoteId);
            if (existing) return existing;
            if (saved.expires <= now()) throw failure(409,'This swap quote expired. Get a fresh quote.');
            const order = await createOrder(req,saved);
            const transfer = await withdrawals.quote(merchant,user,{
                asset_id:order.asset_id,amount:order.amount,destination:order.destination,source_address:order.source
            },false,order.fund_by,true,undefined,{quoteId,order});
            return {...order,transfer};
        });
        res.set('Cache-Control','no-store').json(result);
    });
    app.post(route + '/status', requireSession, async (req,res) => {
        ready();
        const saved = unseal(req.body.tracking,req.session);
        if (typeof saved.id !== 'string' || !/^[A-Za-z0-9-]{8,120}$/.test(saved.id))
            throw failure(400,'Invalid swap order.');
        const adapter = adapters.get(saved.provider);
        if (!adapter && (saved.provider && saved.provider !== 'exolix' || !apiKey)) throw failure(503,'The selected exchange is unavailable.');
        const order = adapter ? await adapter.status(saved.id) : await request('transactions/' + encodeURIComponent(saved.id));
        if (order.id !== saved.id) throw failure(503,'The exchange returned a different order.');
        const state = new Map([
            ['wait','Waiting for funding confirmation'], ['new','Waiting for funding confirmation'], ['waiting','Waiting for funding confirmation'],
            ['confirming','Confirming deposit'], ['finished','Completed'], ['failed','Failed'], ['verifying','Verification required'], ['confirmation','Confirming deposit'], ['confirmed','Deposit confirmed'],
            ['exchanging','Exchanging'], ['sending','Sending payout'], ['success','Completed'],
            ['overdue','Expired'], ['expired','Expired'], ['refund','Refund pending'], ['refunded','Refunded']
        ]);
        res.set('Cache-Control','no-store').json({id:saved.id,status:state.get(order.status) || 'Status unavailable'});
    });
    return function changellyFunding(ticket,session,body) {
        const funding = unseal(ticket,session);
        if (funding.kind !== 'changelly-funding' || body.asset_id !== funding.asset ||
            body.amount !== funding.amount || body.destination !== funding.destination ||
            body.send_all || body.usd_amount !== undefined)
            throw failure(409,'The exchange funding details changed. Get a new quote.');
        return funding.expires;
    };
}
