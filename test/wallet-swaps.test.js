import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, ZeroAddress } from 'ethers';
import { assetRegistry } from '../src/assets.js';
import { installWalletSwaps } from '../src/wallet-swaps.js';
import { vault as credentialVault } from '../src/vault.js';

const wallet = '0x3021c479f7f8c9f1d5c7d8523ba5e22c0bcb5430';
const payout = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const thorRouter = '0xd37bbe5744d730a1d98d8dc97c42f0ca46ad7146';
const classicRouter = '0x111111125421ca6dc452d289314280a0f8842a65';
const vault = '0x8c479a5882246ee5dd6937f128712e7f30eeb3a5';
const usdc = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const ether = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const now = 1795973000000;
const abi = new Interface([
    'function depositWithExpiry(address,address,uint256,string,uint256)',
    'function swap(address,(address,address,address,address,uint256,uint256,uint256),bytes)'
]);

function setup(fetcher) {
    let get;
    const posts = new Map();
    installWalletSwaps({
        get(_path,_auth,fn) { get = fn; },
        post(path,_auth,fn) { posts.set(path, fn); }
    }, {
        requireSession(){}, authorizeTransaction(req){
            if (req.body.pin !== '482706') throw Object.assign(Error('Incorrect transaction PIN'),{status:403});
        }, keys:credentialVault('ab'.repeat(32)), enabled:true, thorchainEnabled:true, oneInchApiKey:'test-key',
        assets:assetRegistry(), chainEnabled:() => true, now:() => now, fetcher,
        accountFor(id,network) {
            assert.equal(id,'merchant');
            assert.equal(network,'bitcoin');
            return {address:payout};
        }
    });
    async function response(handler,body,token_hash = 'current-session') {
        let result;
        await handler({body,session:{token_hash},merchant:{id:'merchant'}},{set(){return this;},json(value){result = value;}});
        return result;
    }
    return {
        quote:body => response(posts.get('/api/v1/wallet-swaps/quote'),{wallet,...body}),
        authorize:(ticket,pin,session) => response(posts.get('/api/v1/wallet-swaps/authorize'),{ticket,pin},session),
        catalog:() => response(get)
    };
}

test('THORChain binds the deposit to the confirmed source router, merchant payout and wallet refund', async () => {
    const liveQuote = {
        router:thorRouter, inbound_address:vault, expected_amount_out:'1000000', recommended_min_amount_in:'500000',
        expiry:now / 1000 + 900, memo:'=:b:' + payout + '/' + wallet + ':990000'
    };
    const app = setup(url => {
        if (url.endsWith('/inbound_addresses')) return Response.json([
            {chain:'ETH',router:thorRouter,address:vault,halted:false},
            {chain:'BTC',halted:false}
        ]);
        const params = new URL(url).searchParams;
        assert.equal(params.get('amount'),'100000000');
        assert.equal(params.get('destination'),payout);
        assert.equal(params.get('refund_address').toLowerCase(),wallet);
        return Response.json(liveQuote);
    });
    const {routes} = await app.catalog();
    assert.ok(routes.some(route => route.from === 'ethereum:ETH' && route.to === 'bitcoin:BTC' && route.provider === 'THORChain'));
    const terms = {from:'ethereum:ETH',to:'bitcoin:BTC',amount:'1'};
    const quote = await app.quote(terms);
    assert.equal(quote.tx,undefined);
    assert.equal(quote.approval,undefined);
    await assert.rejects(app.authorize(quote.ticket),{status:403});
    await assert.rejects(app.authorize(quote.ticket,'482706','different-session'),{status:409});
    const prepared = await app.authorize(quote.ticket,'482706');
    const [deposit,asset,amount,memo,expiry] = abi.decodeFunctionData('depositWithExpiry',prepared.tx.data);
    assert.equal(prepared.tx.to.toLowerCase(),thorRouter);
    assert.equal(deposit.toLowerCase(),vault);
    assert.equal(asset,ZeroAddress);
    assert.equal(BigInt(prepared.tx.value),amount);
    assert.equal(amount,10n ** 18n);
    assert.equal(memo,liveQuote.memo);
    assert.equal(expiry,BigInt(now / 1000 + 180));
    liveQuote.memo = liveQuote.memo.replace(wallet,thorRouter);
    await assert.rejects(app.quote(terms),{status:503});
    liveQuote.memo = '=:b:' + payout + '/' + wallet + ':1';
    await assert.rejects(app.quote(terms),{status:503});
    await assert.rejects(app.quote({...terms,amount:'1.000000001'}),{status:400});
});

test('1inch validates the router, amount, payout and minimum before offering an exact approval', async () => {
    let receiver = wallet;
    const app = setup((url,options) => {
        assert.equal(options.headers.Authorization,'Bearer test-key');
        if (new URL(url).pathname.endsWith('/quote')) return Response.json({dstAmount:'1000000000000000000'});
        return Response.json({dstAmount:'1000000000000000000',tx:{
            from:wallet,to:classicRouter,value:'0',
            data:abi.encodeFunctionData('swap',[vault,[usdc,ether,vault,receiver,1000000n,990000000000000000n,0n],'0x01'])
        }});
    });
    const terms = {from:'ethereum:USDC',to:'ethereum:ETH',amount:'1'};
    const quote = await app.quote(terms);
    assert.equal(quote.provider,'1inch');
    assert.equal(quote.minimum,'0.99');
    assert.equal(quote.cross_chain,false);
    const prepared = await app.authorize(quote.ticket,'482706');
    assert.equal(prepared.approval.tx.to.toLowerCase(),usdc);
    assert.equal(BigInt('0x' + prepared.approval.tx.data.slice(-64)),1000000n);
    receiver = vault;
    await assert.rejects(app.quote(terms),{status:409});
});
