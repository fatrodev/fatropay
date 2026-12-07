import { Interface, ZeroAddress, formatUnits, getAddress, toQuantity } from 'ethers';
import { amountUnits, qieDexAssets } from './assets.js';
import { failure } from './chain-utils.js';
import { connectedSwapAuthorization } from './connected-swap-authorization.js';

const router = getAddress('0x08cd2e72e156d8563b4351eb4065c262a9f553ef');
const wrappedQie = getAddress('0x0087904d95bee9e5f24dc8852804b547981a9139');
const native = { symbol:'QIE', asset_id:'qie:QIEV3', address:null, decimals:18 };
const tokens = [native,...qieDexAssets.map(asset => ({
    symbol:asset.dexSymbol, asset_id:'qie:' + asset.symbol, address:getAddress(asset.contract), decimals:asset.decimals
}))];
const approvedPath = new Set([wrappedQie,...tokens.slice(1).map(token => token.address)]);
const signatures = new Interface([
    'function swapExactETHForTokens(uint amountOutMin,address[] path,address to,uint deadline) payable',
    'function swapExactTokensForETH(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline)',
    'function swapExactTokensForTokens(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline)',
    'function allowance(address owner,address spender) view returns (uint)',
    'function approve(address spender,uint amount) returns (bool)'
]);
const positiveUnits = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n**256n;

export function installQieSwaps(app, { requireSession, authorizeTransaction, keys, enabled, now, withdrawals, accountFor, assets = [], managedEnabled, fetcher = fetch }) {
    const route = '/api/v1/qie-swaps';
    const review = connectedSwapAuthorization(app, { route, requireSession, authorizeTransaction, keys, now });
    const managedTokens = enabled && managedEnabled && withdrawals ? tokens.slice(1).filter(token =>
        assets.some(asset => asset.id === token.asset_id && asset.contract === token.address && asset.decimals === token.decimals)) : [];
    app.get(route, requireSession, (req, res) => res.json({
        enabled, tokens:enabled ? tokens : [], managed_tokens:managedTokens.map(token => token.symbol)
    }));
    const quoteRoute = managed => async (req, res) => {
        if (!enabled) throw failure(404, 'Swaps are available on QIE Mainnet.');
        const from = tokens.find(token => token.symbol === req.body.from);
        const to = tokens.find(token => token.symbol === req.body.to);
        if (!from || !to || from === to) throw failure(400, 'Choose two different supported tokens.');
        if (managed && (from !== native || !managedTokens.includes(to)))
            throw failure(409,'Fatropay wallet swaps are unavailable for this QIEDEX pair.');
        let wallet;
        if (managed) wallet = getAddress((await accountFor(req.merchant.id,'qie')).address);
        else {
            try { wallet = getAddress(req.body.wallet); }
            catch { throw failure(400, 'Connect a valid QIE wallet.'); }
        }
        if (wallet === ZeroAddress) throw failure(400, 'Connect a valid QIE wallet.');
        const amount = amountUnits(req.body.amount, from);
        const slippageBps = 50;
        const query = new URLSearchParams({tokenIn:from.address || 'QIE', tokenOut:to.address || 'QIE',
            amountIn:amount.toString(), slippageBps:String(slippageBps)});
        let quote;
        try {
            const response = await fetcher('https://api.dex.qie.digital/quote?' + query, {
                signal:AbortSignal.timeout(8000), redirect:'error'
            });
            if (response.status === 404) throw failure(409, 'QIEDEX found no route for this swap.');
            if (!response.ok) throw Error();
            quote = await response.json();
        } catch (error) {
            if (error.status === 409) throw error;
            throw failure(503, 'Could not get a QIEDEX quote. Try again shortly.');
        }
        let path;
        try { path = quote.path.map(getAddress); }
        catch { throw failure(503, 'QIEDEX returned an invalid route.'); }
        if (quote.chainId !== 1990 || quote.kind !== 'swap' || quote.amountIn !== amount.toString() ||
            !quote.routerCheck?.matches || quote.routerCheck.amounts?.[0] !== quote.amountIn ||
            quote.routerCheck.amounts?.at(-1) !== quote.amountOut || !positiveUnits(quote.amountOut) ||
            path.length < 2 || path.length > 4 || new Set(path).size !== path.length ||
            path[0] !== (from.address ?? wrappedQie) || path.at(-1) !== (to.address ?? wrappedQie) ||
            path.some(address => !approvedPath.has(address))) throw failure(503, 'QIEDEX could not verify a supported swap route.');
        if (quote.requiresConfirmation || !Number.isFinite(quote.priceImpactPct) || quote.priceImpactPct > 5)
            throw failure(409, 'Price impact is too high. Try a smaller swap.');
        const out = BigInt(quote.amountOut), minimum = out * BigInt(10000 - slippageBps) / 10000n;
        if (minimum <= 0n) throw failure(409, 'This swap is below the minimum transferable amount.');
        const deadline = Math.floor(now() / 1000) + 120;
        const method = !from.address ? 'swapExactETHForTokens' : !to.address ? 'swapExactTokensForETH' : 'swapExactTokensForTokens';
        const args = from.address ? [amount,minimum,path,wallet,deadline] : [minimum,path,wallet,deadline];
        const approval = from.address ? {
            allowance:{to:from.address,data:signatures.encodeFunctionData('allowance',[wallet,router])},
            tx:{from:wallet,to:from.address,data:signatures.encodeFunctionData('approve',[router,amount])}
        } : null;
        const result = {
            from:from.symbol, to:to.symbol, amount:formatUnits(amount,from.decimals),
            estimated:formatUnits(out,to.decimals), minimum:formatUnits(minimum,to.decimals),
            price_impact:quote.priceImpactPct, slippage_bps:slippageBps, expires_at:deadline * 1000
        };
        const tx = {from:wallet,to:router,data:signatures.encodeFunctionData(method,args),value:toQuantity(from.address ? 0n : amount)};
        res.set('Cache-Control','no-store');
        if (!managed) return res.json(review(req,{...result,approval,amount_units:amount.toString(),tx}));
        try {
            const transfer = await withdrawals.quote(req.merchant.id,req.session.user_id,{
                asset_id:native.asset_id,amount:result.amount,destination:router,source_address:wallet
            },false,result.expires_at,true,{...tx,deadline:result.expires_at});
            return res.json({...result,provider:'QIEDEX',destination:wallet,quote_id:transfer.id,
                expires_at:Date.parse(transfer.expires_at),fee:transfer.maximum_network_fee + ' ' + transfer.fee_currency});
        } catch (error) {
            if (!error.status) console.warn('QIEDEX swap preparation failed:',error.code || error.name);
            return res.json({...result,minimum:undefined,provider:'QIEDEX',estimate_only:true,
                unavailable_reason:error.status && error.status < 500 ? error.message :
                    'Transaction preparation is unavailable. Get a fresh quote when ready to swap.'});
        }
    };
    app.post(route + '/quote',requireSession,quoteRoute(false));
    app.post(route + '/managed-quote',requireSession,quoteRoute(true));
}
