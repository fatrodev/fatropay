import { Interface, ZeroAddress, formatUnits, getAddress, toQuantity } from 'ethers';
import { amountUnits } from './assets.js';
import { failure } from './chain-utils.js';
import { connectedSwapAuthorization } from './connected-swap-authorization.js';

const router = getAddress('0x08cd2e72e156d8563b4351eb4065c262a9f553ef');
const wrappedQie = getAddress('0x0087904d95bee9e5f24dc8852804b547981a9139');
const native = { symbol:'QIE', address:null, decimals:18 };
const tokens = [native,
    { symbol:'QUSDC', address:getAddress('0x3f43da82ec9a4f5285f10faf1f26eca7319e5da5'), decimals:6 },
    { symbol:'wUSDC.eth', address:getAddress('0x0e93facc0a2cfd418403f3ad3eefb5c8b2dfaec7'), decimals:6 },
    { symbol:'wUSDT.eth', address:getAddress('0xcb7bbc584475dce754a918ccd92ff6e0211f3cee'), decimals:6 }
];
const approvedPath = new Set([wrappedQie,...tokens.slice(1).map(token => token.address)]);
const signatures = new Interface([
    'function swapExactETHForTokens(uint amountOutMin,address[] path,address to,uint deadline) payable',
    'function swapExactTokensForETH(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline)',
    'function swapExactTokensForTokens(uint amountIn,uint amountOutMin,address[] path,address to,uint deadline)',
    'function allowance(address owner,address spender) view returns (uint)',
    'function approve(address spender,uint amount) returns (bool)'
]);
const positiveUnits = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n**256n;

export function installQieSwaps(app, { requireSession, authorizeTransaction, keys, enabled, now, fetcher = fetch }) {
    const route = '/api/v1/qie-swaps';
    const review = connectedSwapAuthorization(app, { route, requireSession, authorizeTransaction, keys, now });
    app.get(route, requireSession, (req, res) => res.json({ enabled, tokens:enabled ? tokens : [] }));
    app.post(route + '/quote', requireSession, async (req, res) => {
        if (!enabled) throw failure(404, 'Swaps are available on QIE Mainnet.');
        const from = tokens.find(token => token.symbol === req.body.from);
        const to = tokens.find(token => token.symbol === req.body.to);
        if (!from || !to || from === to) throw failure(400, 'Choose two different supported tokens.');
        let wallet;
        try { wallet = getAddress(req.body.wallet); }
        catch { throw failure(400, 'Connect a valid QIE wallet.'); }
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
        res.set('Cache-Control','no-store').json(review(req, {
            from:from.symbol, to:to.symbol, amount:formatUnits(amount,from.decimals),
            estimated:formatUnits(out,to.decimals), minimum:formatUnits(minimum,to.decimals),
            price_impact:quote.priceImpactPct, slippage_bps:slippageBps, expires_at:deadline * 1000,
            approval, amount_units:amount.toString(),
            tx:{from:wallet,to:router,data:signatures.encodeFunctionData(method,args),value:toQuantity(from.address ? 0n : amount)}
        }));
    });
}
