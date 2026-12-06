import { Interface, ZeroAddress, formatUnits, getAddress, toQuantity } from 'ethers';
import { failure } from './chain-utils.js';

const holder = getAddress('0x0000000000001ff3684f28c67538d4d072c22734');
const registry = '0x00000000000004533Fe15556B1E086BB1A72cEae';
const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const abi = new Interface([
    'function ownerOf(uint256) view returns (address)',
    'function prev(uint128) view returns (address)',
    'function exec(address operator,address token,uint256 amount,address target,bytes data)',
    'function execute((address recipient,address buyToken,uint256 minAmountOut) slippage,bytes[] actions,bytes32 affiliate)'
]);
const same = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const units = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < 2n**256n;

async function publishedSettler(rpc, network, target) {
    const provider = await rpc(network);
    async function read(method) {
        const result = await provider.call({to:registry,data:abi.encodeFunctionData(method,[2])});
        return abi.decodeFunctionResult(method,result)[0];
    }
    const current = await read('ownerOf');
    return current !== ZeroAddress && (same(current,target) || same(await read('prev'),target));
}

export async function zeroXSwap({from,to,wallet,amount,bps,apiKey,rpc,request,tokenApproval,now}) {
    const sellToken = from.contract || native, buyToken = to.contract || native;
    const started = now();
    const quote = await request('https://api.0x.org/swap/allowance-holder/quote','0x',{
        chainId:String(from.chain_id), sellToken, buyToken, sellAmount:String(amount), taker:wallet,
        recipient:wallet, slippagePpm:String(bps * 100)
    },{'0x-api-key':apiKey,'0x-version':'v2'});
    if (quote.liquidityAvailable !== true) throw failure(409,'0x has no live route for this pair and amount.');

    const value = from.contract ? 0n : amount;
    const expires = started + 45000;
    try {
        const tx = quote.transaction;
        if (!same(quote.sellToken,sellToken) || !same(quote.buyToken,buyToken) ||
            quote.sellAmount !== String(amount) || !units(quote.buyAmount) || !units(quote.minBuyAmount) ||
            BigInt(quote.minBuyAmount) > BigInt(quote.buyAmount) ||
            BigInt(quote.minBuyAmount) < BigInt(quote.buyAmount) * BigInt(10000 - bps) / 10000n ||
            (tx.from && !same(tx.from,wallet)) ||
            typeof tx.value !== 'string' || BigInt(tx.value) !== value ||
            !/^0x(?:[\da-f]{2}){4,14000}$/i.test(tx.data)) throw Error();
        const spender = quote.issues?.allowance?.spender;
        if (spender && !same(spender,holder) || quote.allowanceTarget &&
            !same(quote.allowanceTarget,holder) && !same(quote.allowanceTarget,ZeroAddress)) throw Error();

        let target = getAddress(tx.to), data = tx.data;
        if (same(target,holder)) {
            const [operator,token,sell,settler,inner] = abi.decodeFunctionData('exec',data);
            if (settler === ZeroAddress || operator !== settler ||
                (from.contract ? !same(token,sellToken) || sell !== amount :
                    (!same(token,native) && token !== ZeroAddress) || (sell !== 0n && sell !== amount))) throw Error();
            target = settler;
            data = inner;
        } else if (from.contract) throw Error();

        const [slippage,actions] = abi.decodeFunctionData('execute',data);
        if (!actions.length || !same(slippage.recipient,wallet) || !same(slippage.buyToken,buyToken) ||
            slippage.minAmountOut !== BigInt(quote.minBuyAmount) ||
            !await publishedSettler(rpc,from.network,target) || expires <= now()) throw Error();
        return {
            destination:wallet, estimated:formatUnits(quote.buyAmount,to.decimals),
            minimum:formatUnits(quote.minBuyAmount,to.decimals), expires_at:expires,
            approval:tokenApproval(from,wallet,holder,amount),
            tx:{from:wallet,to:getAddress(tx.to),value:toQuantity(value),data:tx.data}
        };
    } catch {
        throw failure(409,'0x did not return a supported, verifiable route for this pair and amount.');
    }
}
