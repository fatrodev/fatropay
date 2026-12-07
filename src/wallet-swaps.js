import { liquidMeshSupports, liquidMeshSwap } from './liquidmesh-swap.js';
import { cowSupports, cowSwap, cowSigningData, submitCowOrder } from './cow-swap.js';
import { bridgersSupports, bridgersSwap } from './bridgers-swap.js';
import { swapKitSwap } from './swapkit-swap.js';
import { rangoSwap } from './rango-swap.js';
import { zeroXSwap } from './zero-x-swap.js';
import { Interface, ZeroAddress, formatUnits, getAddress, toQuantity } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';
import { networks } from './networks.js';
import { connectedSwapAuthorization } from './connected-swap-authorization.js';

const classicRouter = getAddress('0x111111125421ca6dc452d289314280a0f8842a65');
const native = getAddress('0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
const classicChains = new Set([1,56,137,43114]);
const thorBase = 'https://gateway.liquify.com/chain/thorchain_api/thorchain';
const thorAssets = {
    'ethereum:ETH': {chain:'ETH', asset:'ETH.ETH', alias:'e', router:'0xd37bbe5744d730a1d98d8dc97c42f0ca46ad7146'},
    'bsc:BNB': {chain:'BSC', asset:'BSC.BNB', alias:'s', router:'0xb30ec53f98ff5947ede720d32ac2da7e52a5f56b'},
    'avalanche:AVAX': {chain:'AVAX', asset:'AVAX.AVAX', alias:'a', router:'0x00dc6100103bc402d490aee3f9a5560cbd91f1d4'},
    'bitcoin:BTC': {chain:'BTC', asset:'BTC.BTC', alias:'b'},
    'solana:SOL': {chain:'SOL', asset:'SOL.SOL', alias:'o'},
    'bitcoincash:BCH': {chain:'BCH', asset:'BCH.BCH', alias:'c'},
    'tron:TRX': {chain:'TRON', asset:'TRON.TRX', alias:'tr'},
    'ethereum:USDC': {chain:'ETH', asset:'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', alias:'ETH.USDC'},
    'ethereum:USDT': {chain:'ETH', asset:'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7', alias:'ETH.USDT'}
};
const calls = new Interface([
    'function depositWithExpiry(address vault,address asset,uint256 amount,string memo,uint256 expiration) payable',
    'function swap(address executor,(address srcToken,address dstToken,address srcReceiver,address dstReceiver,uint256 amount,uint256 minReturnAmount,uint256 flags) desc,bytes data) payable',
    'function allowance(address owner,address spender) view returns (uint256)',
    'function approve(address spender,uint256 amount) returns (bool)'
]);
const positive = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n**256n;
const thorAsset = asset => {
    const mapped = thorAssets[asset.id];
    if (!mapped || (asset.contract && mapped.asset.split('-')[1] !== asset.contract.toUpperCase())) return null;
    return mapped;
};
const bps = 100;
const sameAddress = (a,b) => typeof a === 'string' && a.toLowerCase() === b?.toLowerCase();

export function installWalletSwaps(app, {requireSession, authorizeTransaction, withdrawals, keys, enabled, assets, chainEnabled, accountFor, oneInchApiKey, uniswapApiKey, zeroXApiKey, rangoApiKey, swapKitApiKey, bridgersSourceFlag, cowSwapEnabled, liquidMeshApiKey, liquidMeshSigningKey, rpc, thorchainEnabled, now, fetcher = fetch}) {
    const path = '/api/v1/wallet-swaps';
    const cowContext = req => 'cow-swap-submit:' + req.session.token_hash;
    const review = connectedSwapAuthorization(app, { route:path, requireSession, authorizeTransaction, keys, now,
        onAuthorize(req, prepared) {
            if (!prepared.order) return prepared;
            return {approval:prepared.approval, expires_at:prepared.expires_at,
                signing:cowSigningData(prepared.order), wallet_address:prepared.order.wallet,
                submission:keys.encrypt(JSON.stringify({order:prepared.order,expires_at:prepared.expires_at}),cowContext(req))};
        }
    });
    const catalog = enabled ? assets.filter(asset => classicChains.has(asset.chain_id) || Object.hasOwn(thorAssets,asset.id) || bridgersSourceFlag && ['solana','bitcoin'].includes(asset.network)) : [];

    function providersFor(from,to) {
        if (from.id === to.id) return [];
        if (from.chain_id === to.chain_id && classicChains.has(from.chain_id)) {
            return [
                ...(oneInchApiKey ? ['1inch'] : []),
                ...(uniswapApiKey && [1,56].includes(from.chain_id) && !from.contract && chainEnabled(from.network) ? ['Uniswap'] : []),
                ...(zeroXApiKey && rpc && chainEnabled(from.network) ? ['0x'] : []),
                ...(rangoApiKey && chainEnabled(from.network) ? ['Rango'] : []),
                ...(swapKitApiKey && chainEnabled(from.network) ? ['SwapKit'] : []),
                ...(cowSwapEnabled && cowSupports(from,to) && chainEnabled(from.network) ? ['CoW Swap'] : []),
                ...(liquidMeshApiKey && liquidMeshSigningKey && liquidMeshSupports(from,to) && chainEnabled(from.network) ? ['LiquidMesh'] : [])
            ];
        }
        return [
            ...(thorchainEnabled && from.network !== to.network && thorAsset(from) &&
                thorAssets[from.network + ':' + from.native_symbol]?.router && thorAsset(to) && chainEnabled(to.network) ? ['THORChain'] : []),
            ...(bridgersSourceFlag && bridgersSupports(from,to) && chainEnabled(from.network) &&
                chainEnabled(to.network) ? ['SWFT Bridgers'] : [])
        ];
    }

    async function request(url,provider,params,headers,body) {
        try {
            const response = await fetcher(url + (params ? '?' + new URLSearchParams(params) : ''), {
                ...(body ? {method:'POST',body:JSON.stringify(body),headers:{...headers,'Content-Type':'application/json'}} : {headers}),
                redirect:'error', signal:AbortSignal.timeout(7000)
            });
            if ([400,404,409,422].includes(response.status)) {
                if (provider === 'SwapKit' && url === 'https://api.swapkit.dev/v3/swap') {
                    const detail = await response.json().catch(() => null);
                    const reason = [detail?.message,detail?.error,detail?.error?.message].find(value => typeof value === 'string');
                    if (/insufficient balance|not enough (?:balance|funds)/i.test(reason || ''))
                        throw Object.assign(failure(409,'The source wallet does not have enough funds to build the swap.'),{code:'SWAPKIT_BALANCE'});
                }
                throw failure(409,provider + ' has no live route for this pair and amount.');
            }
            if (!response.ok) throw Error();
            const data = await response.json();
            if (!data || !['object','string'].includes(typeof data)) throw Error();
            return data;
        } catch (error) {
            if (error.status === 409) throw error;
            throw failure(503,provider + ' quotes are unavailable. Try again shortly.');
        }
    }

    async function thorQuote(req,from,to,wallet,amount) {
        const source = thorAssets[from.id], target = thorAssets[to.id];
        const router = getAddress(thorAssets[from.network + ':' + from.native_symbol].router);
        const scale = 10n ** BigInt(from.decimals);
        const scaledAmount = amount * 100000000n;
        if (scaledAmount % scale) throw failure(400,'THORChain amounts can have up to eight decimal places.');
        const normalized = scaledAmount / scale;
        const destination = (await accountFor(req.merchant.id,to.network)).address;
        // The memo uses a colon separator, so CashAddr must omit its network prefix.
        const memoAddress = to.network === 'bitcoincash' ? destination?.replace(/^bitcoincash:/i,'') : destination;
        if (!/^[a-zA-Z0-9]{10,90}$/.test(memoAddress || '')) throw failure(503,'Your destination wallet is unavailable.');
        const [quote,inbound] = await Promise.all([
            request(thorBase + '/quote/swap','THORChain',{
                from_asset:source.asset, to_asset:target.asset, amount:String(normalized),
                destination:memoAddress, refund_address:wallet, tolerance_bps:String(bps)
            }),
            request(thorBase + '/inbound_addresses','THORChain')
        ]);
        const entry = Array.isArray(inbound) && inbound.find(item => item.chain === source.chain);
        const outbound = Array.isArray(inbound) && inbound.find(item => item.chain === target.chain);
        const active = item => item && item.halted === false && !item.global_trading_paused && !item.chain_trading_paused;
        if (!active(entry) || !active(outbound)) throw failure(409,'THORChain trading is paused on this route.');
        if (!sameAddress(entry.router,router) || !sameAddress(quote.router,router) ||
            !/^0x[0-9a-f]{40}$/i.test(entry.address || '') || sameAddress(entry.address,ZeroAddress) ||
            !sameAddress(quote.inbound_address,entry.address)) throw failure(503,'THORChain could not verify the live deposit address.');
        if (!positive(quote.expected_amount_out) || !positive(quote.recommended_min_amount_in) ||
            !Number.isSafeInteger(quote.expiry) || quote.expiry * 1000 <= now() + 15000 ||
            typeof quote.memo !== 'string' || quote.memo.length > 250) throw failure(503,'THORChain returned an invalid quote.');
        if (normalized < BigInt(quote.recommended_min_amount_in))
            throw failure(409,'THORChain minimum for this route is ' + formatUnits(quote.recommended_min_amount_in,8) + ' ' + from.symbol + '.');

        const [action,asset,addresses,limit,...extra] = quote.memo.split(':');
        const [recipient,refund,...more] = (addresses || '').split('/');
        const [minimum,interval,quantity,...streamExtra] = (limit || '').split('/');
        const recipientMatches = to.chain_id ? sameAddress(recipient,memoAddress) : recipient === memoAddress;
        const expected = BigInt(quote.expected_amount_out);
        if (action !== '=' || !asset || ![target.asset,target.alias].includes(asset) || !recipientMatches ||
            !sameAddress(refund,wallet) || more.length || extra.length || streamExtra.length ||
            [interval,quantity].some(value => value !== undefined && !/^\d{1,9}$/.test(value)) ||
            !positive(minimum) || BigInt(minimum) < expected * BigInt(10000 - bps) / 10000n)
            throw failure(503,'THORChain could not verify the payout and swap limit.');
        const expiry = Math.min(quote.expiry,Math.floor(now() / 1000) + 180);
        const memo = ['=',to.contract ? target.asset : asset,addresses,limit].join(':');
        return {
            destination, estimated:formatUnits(expected,8), minimum:formatUnits(minimum,8),
            expires_at:expiry * 1000, approval:tokenApproval(from,wallet,router,amount),
            tx:{from:wallet,to:router,value:toQuantity(from.contract ? 0n : amount),
                data:calls.encodeFunctionData('depositWithExpiry',[entry.address.toLowerCase(),from.contract || ZeroAddress,amount,memo,expiry])}
        };
    }

    function tokenApproval(asset,wallet,router,amount) {
        if (!asset.contract) return null;
        return {
            allowance:{to:asset.contract,data:calls.encodeFunctionData('allowance',[wallet,router])},
            tx:{from:wallet,to:asset.contract,data:calls.encodeFunctionData('approve',[router,amount])}
        };
    }

    async function classicQuote(from,to,wallet,amount,allowEstimate = false) {
        const url = 'https://api.1inch.com/swap/v6.1/' + from.chain_id;
        const headers = {Authorization:'Bearer ' + oneInchApiKey};
        const params = {src:from.contract || native,dst:to.contract || native,amount:String(amount)};
        const quote = await request(url + '/quote','1inch',params,headers);
        if (!positive(quote.dstAmount)) throw failure(503,'1inch returned an invalid quote.');
        const floor = BigInt(quote.dstAmount) * BigInt(10000 - bps) / 10000n;
        if (floor <= 0n) throw failure(409,'This amount is below the minimum transferable amount.');
        let swap;
        try {
            swap = await request(url + '/swap','1inch',{
                ...params,from:wallet,receiver:wallet,minReturn:String(floor),disableEstimate:'true'
            },headers);
        } catch (error) {
            if (!allowEstimate || !error.status) throw error;
            return {estimated:formatUnits(quote.dstAmount,to.decimals),expires_at:now()+45000,estimate_only:true,
                unavailable_reason:'1inch could not prepare this transaction. Get a fresh quote when ready to swap.'};
        }
        return verifyClassic(from,to,wallet,amount,swap,floor);
    }

    function verifyClassic(from,to,wallet,amount,swap,floor) {
        const value = from.contract ? 0n : amount;
        let minimum;
        try {
            const tx = swap.tx;
            if (!sameAddress(tx.from,wallet) || !sameAddress(tx.to,classicRouter) || BigInt(tx.value) !== value ||
                !positive(swap.dstAmount) || typeof tx.data !== 'string' || tx.data.length > 30000) throw Error();
            const [executor,desc] = calls.decodeFunctionData('swap',tx.data);
            if (executor === ZeroAddress || !sameAddress(desc.srcToken,from.contract || native) || !sameAddress(desc.dstToken,to.contract || native) ||
                (desc.dstReceiver !== wallet && desc.dstReceiver !== ZeroAddress) ||
                (from.contract && desc.srcReceiver !== executor && desc.srcReceiver !== classicRouter) ||
                desc.amount !== amount || desc.flags !== 0n || desc.minReturnAmount < floor ||
                desc.minReturnAmount > BigInt(swap.dstAmount)) throw Error();
            minimum = desc.minReturnAmount;
        } catch {
            throw failure(409,'1inch did not return a supported, verifiable route for this pair and amount.');
        }
        return {
            destination:wallet, estimated:formatUnits(swap.dstAmount,to.decimals), minimum:formatUnits(minimum,to.decimals),
            expires_at:now() + 60000, approval:tokenApproval(from,wallet,classicRouter,amount),
            tx:{from:wallet,to:classicRouter,value:toQuantity(value),data:swap.tx.data}
        };
    }

    async function uniswapEstimate(from,to,wallet,amount) {
        const tokenIn = from.contract || ZeroAddress, tokenOut = to.contract || ZeroAddress;
        const response = await request('https://trade-api.gateway.uniswap.org/v1/quote','Uniswap',null,
            {'x-api-key':uniswapApiKey},{
                swapper:wallet, tokenIn, tokenOut, tokenInChainId:from.chain_id, tokenOutChainId:to.chain_id,
                amount:String(amount), type:'EXACT_INPUT', slippageTolerance:bps/100
            });
        const quote = response.quote;
        if (response.routing !== 'CLASSIC' || quote?.chainId !== from.chain_id ||
            !sameAddress(quote.input?.token,tokenIn) || quote.input.amount !== String(amount) ||
            !sameAddress(quote.output?.token,tokenOut) || !sameAddress(quote.output.recipient,wallet) ||
            !positive(quote.output.amount)) throw failure(409,'Uniswap did not return a usable estimate.');
        const gasUsd = Number(quote.gasFeeUSD);
        return {estimated:formatUnits(quote.output.amount,to.decimals), expires_at:now()+45000, estimate_only:true,
            ...(quote.gasFeeUSD != null && Number.isFinite(gasUsd) && gasUsd >= 0 ? {gas_usd:gasUsd} : {}),
            unavailable_reason:'Uniswap estimate. Execution is unavailable in Fatropay.'};
    }

    function managedProviders(from,to) {
        if (!withdrawals || from.contract || !chainEnabled(from.network)) return [];
        return providersFor(from,to).filter(provider => provider === '1inch' || provider === 'SwapKit' || provider === 'Uniswap');
    }

    app.get(path,requireSession,(_req,res) => {
        const routes = catalog.flatMap(from => catalog.flatMap(to => {
            const providers = providersFor(from,to);
            const managed = managedProviders(from,to).length > 0;
            return providers.length ? [{from:from.id,to:to.id,provider:providers.join(' / '),...(managed ? {managed} : {})}] : [];
        }));
        const tokens = Object.fromEntries(catalog.map(asset => [asset.id,{
            chain_id:asset.chain_id, address:asset.contract, decimals:asset.decimals
        }]));
        res.set('Cache-Control','no-store').json({routes,tokens});
    });

    app.post(path + '/managed-quote',requireSession,async (req,res) => {
        const from = catalog.find(asset => asset.id === req.body.from), to = catalog.find(asset => asset.id === req.body.to);
        const providers = from && to ? managedProviders(from,to) : [];
        if (!providers.length) throw failure(409,'No Fatropay wallet swap is available for this pair.');
        const amount = amountUnits(req.body.amount,from);
        const wallet = getAddress((await accountFor(req.merchant.id,from.network)).address);
        const results = await Promise.allSettled(providers.map(async provider => ({
            provider, quote:provider === '1inch' ? await classicQuote(from,to,wallet,amount,true)
                : provider === 'Uniswap' ? await uniswapEstimate(from,to,wallet,amount)
                : await swapKitSwap({from,to,wallet,amount,bps,apiKey:swapKitApiKey,request,verifyClassic,now,allowEstimate:true})
        })));
        const candidates = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        const uniswap = candidates.find(candidate => candidate.provider === 'Uniswap')?.quote;
        const comparison = uniswap ? {uniswap_estimate:uniswap.estimated,uniswap_gas_usd:uniswap.gas_usd,uniswap_expires_at:uniswap.expires_at} : {};
        candidates.sort((a,b) => {
            const left = amountUnits(a.quote.minimum || a.quote.estimated,to), right = amountUnits(b.quote.minimum || b.quote.estimated,to);
            return left === right ? 0 : left > right ? -1 : 1;
        });
        let lastError = results.find(result => result.status === 'rejected')?.reason, estimate;
        for (const {provider,quote} of candidates) {
            if (quote.expires_at <= now()) continue;
            const display = {...comparison,provider,amount:formatUnits(amount,from.decimals),estimated:quote.estimated,expires_at:quote.expires_at};
            if (quote.estimate_only) {
                estimate ||= {...display,estimate_only:true,unavailable_reason:quote.unavailable_reason};
                continue;
            }
            try {
                const transfer = await withdrawals.quote(req.merchant.id,req.session.user_id,{
                    asset_id:from.id, amount:formatUnits(amount,from.decimals), destination:quote.tx.to, source_address:wallet
                },false,quote.expires_at,true,quote.tx);
                return res.set('Cache-Control','no-store').json({
                    ...comparison, provider, amount:transfer.amount, estimated:quote.estimated, minimum:quote.minimum,
                    slippage_bps:bps, expires_at:Date.parse(transfer.expires_at), destination:quote.destination,
                    fee:transfer.maximum_network_fee + ' ' + transfer.fee_currency, quote_id:transfer.id
                });
            } catch (error) {
                if (!error.status) console.warn('Managed swap preparation failed:',error.code || error.name);
                estimate ||= {...display,estimate_only:true,unavailable_reason:error.status && error.status < 500 ?
                    error.message : 'Transaction preparation is unavailable. Get a fresh quote when ready to swap.'};
                lastError = error;
            }
        }
        if (estimate?.expires_at > now()) return res.set('Cache-Control','no-store').json(estimate);
        throw lastError || failure(409,'The quotes expired. Get a fresh quote.');
    });

    app.post(path + '/quote',requireSession,async (req,res) => {
        const from = catalog.find(asset => asset.id === req.body.from), to = catalog.find(asset => asset.id === req.body.to);
        const providers = from && to ? providersFor(from,to) : [];
        if (!providers.length) throw failure(409,'No connected wallet route is configured for this pair.');
        let wallet;
        try { wallet = getAddress(req.body.wallet); } catch {}
        if (!wallet || wallet === ZeroAddress) throw failure(400,'Connect a valid EVM wallet.');
        const amount = amountUnits(req.body.amount,from);
        const results = await Promise.allSettled(providers.map(async provider => {
            const quote = provider === 'THORChain' ? await thorQuote(req,from,to,wallet,amount)
                : provider === 'Uniswap' ? await uniswapEstimate(from,to,wallet,amount)
                : provider === '0x' ? await zeroXSwap({from,to,wallet,amount,bps,apiKey:zeroXApiKey,rpc,request,tokenApproval,now})
                : provider === 'Rango' ? await rangoSwap({from,to,wallet,amount,bps,apiKey:rangoApiKey,request,tokenApproval,now})
                : provider === 'SwapKit' ? await swapKitSwap({from,to,wallet,amount,bps,apiKey:swapKitApiKey,request,verifyClassic,now,allowEstimate:true})
                : provider === 'SWFT Bridgers' ? await bridgersSwap({from,to,wallet,amount,bps,sourceFlag:bridgersSourceFlag,
                    payout:(await accountFor(req.merchant.id,to.network)).address,request,tokenApproval,now})
                : provider === 'CoW Swap' ? await cowSwap({from,to,wallet,amount,bps,request,tokenApproval,now})
                : provider === 'LiquidMesh' ? await liquidMeshSwap({from,to,wallet,amount,bps,apiKey:liquidMeshApiKey,seed:liquidMeshSigningKey,request,tokenApproval,now})
                : await classicQuote(from,to,wallet,amount,true);
            return {provider,quote};
        }));
        const candidates = results.flatMap(result => result.status === 'fulfilled' && result.value.quote.expires_at > now()
            ? [result.value] : []);
        if (!candidates.length)
            throw results.find(result => result.status === 'rejected')?.reason || failure(409,'Get a fresh swap quote.');
        const executable = candidates.filter(candidate => !candidate.quote.estimate_only);
        const {provider,quote} = (executable.length ? executable : candidates).reduce((best,next) =>
            amountUnits(next.quote.minimum || next.quote.estimated,to) > amountUnits(best.quote.minimum || best.quote.estimated,to) ? next : best);
        if (quote.estimate_only) return res.set('Cache-Control','no-store').json({
            ...quote,provider,amount:formatUnits(amount,from.decimals)
        });
        res.set('Cache-Control','no-store').json(review(req, {
            ...quote, provider, chain_id:from.chain_id, cross_chain:quote.cross_chain || provider === 'THORChain',
            explorer:networks[from.network].explorer.replace(/address\/$/,'tx/'),
            amount:formatUnits(amount,from.decimals), amount_units:String(amount), slippage_bps:bps
        }));
    });
    app.post(path + '/submit-cow',requireSession,async (req,res) => {
        let prepared;
        try {
            if (!enabled || !cowSwapEnabled || typeof req.body.submission !== 'string' || req.body.submission.length > 12000)
                throw Error();
            prepared = JSON.parse(keys.decrypt(req.body.submission,cowContext(req)));
            if (prepared.expires_at <= now() || !/^0x[0-9a-f]{130}$/i.test(req.body.signature)) throw Error();
        } catch {
            throw failure(409,'This CoW Swap authorization is invalid or expired.');
        }
        const result = await submitCowOrder({prepared:prepared.order,signature:req.body.signature,request});
        res.set('Cache-Control','no-store').json(result);
    });
}
