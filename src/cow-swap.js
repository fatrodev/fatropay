import { TypedDataEncoder, ZeroAddress, concat, formatUnits, toBeHex, verifyTypedData } from 'ethers';
import { failure } from './chain-utils.js';

const endpoint = 'https://api.cow.fi/mainnet/api/v1/';
const relayer = '0xc92e8bdf79f0507f65a392b0ab4667716bfe0110';
const domain = {name:'Gnosis Protocol',version:'v2',chainId:1,verifyingContract:'0x9008d19f58aabd9ed0d60971565aa8510560ab41'};
const domainTypes = [['name','string'],['version','string'],['chainId','uint256'],['verifyingContract','address']];
const fields = [
    ['sellToken','address'],['buyToken','address'],['receiver','address'],['sellAmount','uint256'],
    ['buyAmount','uint256'],['validTo','uint32'],['appData','bytes32'],['feeAmount','uint256'],['kind','string'],
    ['partiallyFillable','bool'],['sellTokenBalance','string'],['buyTokenBalance','string']
];
const typedFields = list => list.map(([name,type])=>({name,type}));
const types = {Order:typedFields(fields)};
const appData = '0x' + '00'.repeat(32);
const same = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const uint = value => typeof value === 'string' && /^[0-9]{1,78}$/.test(value) && BigInt(value) < 2n**256n;
export const cowSupports = (from,to) => from.network === 'ethereum' && to.network === 'ethereum' &&
    Boolean(from.contract && to.contract);

export async function cowSwap({from,to,wallet,amount,bps,request,tokenApproval,now}) {
    const requestedAt = now();
    const validTo = Math.floor(requestedAt/1000)+300;
    const terms = {sellToken:from.contract,buyToken:to.contract,receiver:wallet,sellTokenBalance:'erc20',buyTokenBalance:'erc20',
        kind:'sell',partiallyFillable:false,validTo,appData};
    const result = await request(endpoint+'quote','CoW Swap',null,{},{
        ...terms,from:wallet,sellAmountBeforeFee:String(amount),signingScheme:'eip712'
    });
    const quote = result.quote;
    const expires_at = Math.min(Date.parse(result.expiration),requestedAt+45000);
    if (!quote || !same(result.from,wallet) || !same(quote.sellToken,terms.sellToken) ||
        !same(quote.buyToken,terms.buyToken) || !same(quote.receiver || ZeroAddress,wallet) ||
        !uint(quote.sellAmount) || !uint(quote.feeAmount) || !uint(quote.buyAmount) ||
        BigInt(quote.sellAmount)+BigInt(quote.feeAmount) !== amount || quote.kind !== 'sell' ||
        quote.partiallyFillable !== false || quote.sellTokenBalance !== 'erc20' || quote.buyTokenBalance !== 'erc20' ||
        quote.validTo !== validTo || quote.appData !== appData || !Number.isFinite(expires_at) || expires_at <= now())
        throw failure(409,'CoW Swap returned an order that could not be verified.');
    const minimum = BigInt(quote.buyAmount)*BigInt(10000-bps)/10000n;
    if (minimum <= 0n) throw failure(409,'CoW Swap has no usable quote for this amount.');
    const order = {...terms,sellAmount:String(amount),buyAmount:String(minimum),feeAmount:'0'};
    return {destination:wallet,estimated:formatUnits(quote.buyAmount,to.decimals),minimum:formatUnits(minimum,to.decimals),
        expires_at, approval:tokenApproval(from,wallet,relayer,amount),
        order:{wallet,order,quoteId:result.id}, order_type:'signed'};
}

export function cowSigningData({order}) {
    return {domain,types:{EIP712Domain:typedFields(domainTypes),...types},primaryType:'Order',message:order};
}

export async function submitCowOrder({prepared,signature,request}) {
    const {order,wallet,quoteId} = prepared;
    const uid = concat([TypedDataEncoder.hash(domain,types,order),wallet,toBeHex(order.validTo,4)]);
    let signer;
    try { signer = verifyTypedData(domain,types,order,signature); } catch {}
    if (!same(signer,wallet)) throw failure(400,'The connected wallet did not sign the reviewed order.');
    let result;
    try {
        result = await request(endpoint+'orders','CoW Swap',null,{},{
            ...order,from:wallet,signature,signingScheme:'eip712',
            ...(Number.isSafeInteger(quoteId) ? {quoteId} : {})
        });
    } catch (error) {
        const existing = await request(endpoint+'orders/'+uid,'CoW Swap').catch(()=>null);
        if (!same(existing?.uid,uid) || !same(existing?.owner,wallet)) throw error;
        result = uid;
    }
    if (!same(result,uid)) throw failure(503,'Could not verify the order ID. Check your CoW Swap activity before retrying.');
    return {uid, url:'https://explorer.cow.fi/orders/'+uid};
}
