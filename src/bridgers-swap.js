import { Interface, formatUnits, getAddress, toQuantity } from 'ethers';
import { amountUnits, assetRegistry } from './assets.js';
import { failure } from './chain-utils.js';

const router = getAddress('0xc1d13492285eb664951e201bf7c80c7c6318a1b5');
const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const sources = {bsc:'BSC',polygon:'POLYGON',avalanche:'AVALANCHE'};
const destinations = {...sources,ethereum:'ETH',bitcoin:'BTC',solana:'SOLANA'};
const codes = {
    'bsc:BNB':'BNB(BSC)', 'bsc:USDC':'USDC(BSC)', 'bsc:USDT':'USDT(BSC)',
    'polygon:POL':'POL(POL)', 'polygon:USDC':'USDC(POL)', 'polygon:USDT':'USDT(POL)',
    'avalanche:AVAX':'AVAX(C-Chain)', 'avalanche:USDC':'USDC(C-Chain)', 'avalanche:USDT':'USDT(C-Chain)',
    'ethereum:ETH':'ETH', 'ethereum:USDC':'USDC', 'ethereum:USDT':'USDT(ERC20)',
    'bitcoin:BTC':'BTC', 'solana:SOL':'SOL', 'solana:USDC':'USDC(SOL)', 'solana:USDT':'USDT(SOL)'
};
const known = new Map(assetRegistry().map(asset => [asset.id,asset]));
const abi = new Interface([
    'function swap(address fromToken,string toToken,string destination,uint256 fromAmount,uint256 minReturnAmount)',
    'function swapEth(string toToken,string destination,uint256 minReturnAmount)'
]);
function supported(asset) {
    const original = known.get(asset.id);
    return Object.hasOwn(codes,asset.id) && original?.contract === asset.contract && original.decimals === asset.decimals;
}
export const bridgersSupports = (from,to) => from.network !== to.network &&
    Object.hasOwn(sources,from.network) && Object.hasOwn(destinations,to.network) && supported(from) && supported(to);

export async function bridgersSwap({from,to,wallet,amount,bps,sourceFlag,payout,request,tokenApproval,now}) {
    const started = now();
    const params = {
        sourceFlag, sourceType:'H5', equipmentNo:wallet, userAddr:wallet,
        fromTokenAddress:from.contract || native, toTokenAddress:to.contract || native,
        fromTokenAmount:String(amount), fromTokenChain:sources[from.network], toTokenChain:destinations[to.network]
    };
    const call = async (method,body) => {
        const result = await request('https://api.bridgers.xyz/api/sswap/' + method,'SWFT Bridgers',null,{},body);
        if (String(result.resCode) !== '100' || !result.data?.txData)
            throw failure(409,'SWFT Bridgers has no route for this pair and amount.');
        return result.data.txData;
    };
    const quote = await call('quote',params);
    let output, minimum;
    try {
        output = amountUnits(quote.toTokenAmount,to);
        if (!/^[1-9][0-9]{0,77}$/.test(quote.amountOutMin)) throw Error();
        minimum = BigInt(quote.amountOutMin);
        if (minimum > output || minimum < output * BigInt(10000-bps) / 10000n ||
            amount < amountUnits(quote.depositMin,from) || amount > amountUnits(quote.depositMax,from)) throw Error();
    } catch {
        throw failure(409,'SWFT Bridgers returned unusable limits for this swap.');
    }
    const slippage = String(bps/10000);
    const expires = started + 45000;
    let tx;
    try {
        tx = await call('swap',{
            ...params, fromAddress:wallet,toAddress:payout,amountOutMin:String(minimum),slippage,
            fromCoinCode:codes[from.id],toCoinCode:codes[to.id]
        });
    } catch (error) {
        if (!error.status || expires <= now()) throw error;
        return {estimated:formatUnits(output,to.decimals),expires_at:expires,estimate_only:true,
            unavailable_reason:'SWFT Bridgers could not prepare this transaction. Get a fresh quote when ready to swap.'};
    }
    const value = from.contract ? 0n : amount;
    try {
        if (!payout || getAddress(tx.to) !== router || BigInt(tx.value) !== value ||
            !/^0x(?:[\da-f]{2}){4,6000}$/i.test(tx.data)) throw Error();
        const swap = abi.decodeFunctionData(from.contract ? 'swap' : 'swapEth',tx.data);
        if (from.contract && (swap.fromToken.toLowerCase() !== from.contract.toLowerCase() || swap.fromAmount !== amount)) throw Error();
        const [code,channel,tolerance] = swap.toToken.split('|');
        if (code !== codes[to.id] || !channel || tolerance !== slippage ||
            swap.destination !== payout || swap.minReturnAmount !== minimum || expires <= now()) throw Error();
    } catch {
        throw failure(409,'SWFT Bridgers returned a transaction that could not be verified.');
    }
    return { destination:payout, estimated:formatUnits(output,to.decimals), minimum:formatUnits(minimum,to.decimals),
        expires_at:expires, cross_chain:true, approval:tokenApproval(from,wallet,router,amount),
        tx:{from:wallet,to:router,value:toQuantity(value),data:tx.data} };
}
