import { Interface, ZeroAddress, formatUnits, getAddress, toQuantity } from 'ethers';
import { failure } from './chain-utils.js';

const router = getAddress('0x69460570c93f9DE5E2edbC3052bf10125f0Ca22d');
const chains = {ethereum:'ETH',bsc:'BSC',polygon:'POLYGON',avalanche:'AVAX_CCHAIN'};
const abi = new Interface([
    'function onChainSwaps((address requestId,address fromToken,address toToken,uint256 amountIn,uint256 platformFee,uint256 destinationExecutorFee,uint256 affiliateFee,address affiliatorAddress,uint256 minimumAmountExpected,bool feeFromInputToken,uint16 dAppTag,string dAppName) request,(address spender,address target,address swapFromToken,address swapToToken,bool needsTransferFromUser,uint256 amount,bytes callData)[] calls,address receiver)'
]);
const same = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const units = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n**256n;
const id = asset => chains[asset.network] + (asset.contract ? '--' + asset.contract : '.' + asset.symbol);
const matches = (token,asset) => token?.blockchain === chains[asset.network] &&
    String(token.chainId) === String(asset.chain_id) && token.decimals === asset.decimals &&
    (asset.contract ? same(token.address,asset.contract) : token.address === null && token.symbol === asset.symbol);

export async function rangoSwap({from,to,wallet,amount,bps,apiKey,request,tokenApproval,now}) {
    const expires = now() + 45000;
    const result = await request('https://api.rango.exchange/basic/swap','Rango',{
        apiKey, from:id(from), to:id(to), amount:String(amount), slippage:String(bps/100),
        fromAddress:wallet, toAddress:wallet, disableEstimate:'true'
    });
    if (result.resultType !== 'OK' || result.error) throw failure(409,'Rango has no live route for this pair and amount.');
    const value = from.contract ? 0n : amount;
    try {
        const {route,tx} = result;
        if (!matches(route.from,from) || !matches(route.to,to) || !units(route.outputAmount) ||
            !units(route.outputAmountMin) || tx.type !== 'EVM' ||
            String(tx.blockChain?.chainId) !== String(from.chain_id) ||
            !same(tx.from,wallet) || !same(tx.txTo,router) ||
            (tx.approveTo && !same(tx.approveTo,router)) ||
            typeof tx.value !== 'string' || BigInt(tx.value) !== value ||
            !/^0x(?:[\da-f]{2}){4,14000}$/i.test(tx.txData)) throw Error();

        const [swap,calls,recipient] = abi.decodeFunctionData('onChainSwaps',tx.txData);
        const expected = BigInt(route.outputAmount);
        if (!same(recipient,wallet) || !same(swap.fromToken,from.contract || ZeroAddress) ||
            !same(swap.toToken,to.contract || ZeroAddress) || swap.amountIn !== amount ||
            swap.destinationExecutorFee !== 0n || swap.affiliateFee !== 0n ||
            (swap.feeFromInputToken && swap.platformFee !== 0n) ||
            !calls.length || calls.some(call => call.needsTransferFromUser) ||
            swap.minimumAmountExpected < BigInt(route.outputAmountMin) ||
            swap.minimumAmountExpected < expected * BigInt(10000-bps) / 10000n ||
            swap.minimumAmountExpected > expected || expires <= now()) throw Error();

        return {
            destination:wallet, estimated:formatUnits(expected,to.decimals),
            minimum:formatUnits(swap.minimumAmountExpected,to.decimals), expires_at:expires,
            approval:tokenApproval(from,wallet,router,amount),
            tx:{from:wallet,to:router,value:toQuantity(value),data:tx.txData}
        };
    } catch {
        throw failure(409,'Rango did not return a supported, verifiable route for this pair and amount.');
    }
}
