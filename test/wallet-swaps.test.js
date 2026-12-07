import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, ZeroAddress, Wallet, getAddress, TypedDataEncoder, concat, toBeHex } from 'ethers';
import { verify, createPublicKey, createHash } from 'node:crypto';
import { swapsXyzExchange } from '../src/swaps-xyz.js';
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

function setup(fetcher, options = {}) {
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
        }, ...options
    });
    async function response(handler,body,token_hash = 'current-session') {
        let result;
        await handler({body,session:{token_hash},merchant:{id:'merchant'}},{set(){return this;},json(value){result = value;}});
        return result;
    }
    return {
        quote:body => response(posts.get('/api/v1/wallet-swaps/quote'),{wallet,...body}),
        managedQuote:body => response(posts.get('/api/v1/wallet-swaps/managed-quote'),body),
        authorize:(ticket,pin,session) => response(posts.get('/api/v1/wallet-swaps/authorize'),{ticket,pin},session),
        submit:(body,session)=>response(posts.get('/api/v1/wallet-swaps/submit-cow'),body,session),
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

test('0x verifies the Settler, output floor and exact approval before PIN authorization', async () => {
    const holder = '0x0000000000001ff3684f28c67538d4d072c22734';
    const registry = '0x00000000000004533fe15556b1e086bb1a72ceae';
    const zeroX = new Interface([
        'function ownerOf(uint256) view returns (address)',
        'function prev(uint128) view returns (address)',
        'function exec(address,address,uint256,address,bytes)',
        'function execute((address,address,uint256),bytes[],bytes32)'
    ]);
    let receiver = wallet, destination = vault, spender = holder, paused = false;
    const app = setup((url,options) => {
        const request = new URL(url);
        assert.equal(request.origin,'https://api.0x.org');
        assert.equal(request.searchParams.get('sellAmount'),'1000000');
        assert.equal(options.headers['0x-api-key'],'test-zero-x');
        const data = zeroX.encodeFunctionData('execute',[[receiver,ether,990000000000000000n],['0x12345678'],'0x' + '00'.repeat(32)]);
        return Response.json({
            liquidityAvailable:true, sellToken:usdc, buyToken:ether, sellAmount:'1000000',
            buyAmount:'1000000000000000000', minBuyAmount:'990000000000000000',
            issues:{allowance:{spender}},
            transaction:{to:holder,value:'0',data:zeroX.encodeFunctionData('exec',[destination,usdc,1000000n,destination,data])}
        });
    }, {oneInchApiKey:undefined, zeroXApiKey:'test-zero-x', async rpc(network) {
        assert.equal(network,'ethereum');
        return {async call({to,data}) {
            assert.equal(to.toLowerCase(),registry);
            if (paused) throw Error('paused');
            const {name,args} = zeroX.parseTransaction({data});
            assert.equal(args[0],2n);
            return zeroX.encodeFunctionResult(name,[name === 'ownerOf' ? vault : ZeroAddress]);
        }};
    }});

    const terms = {from:'ethereum:USDC',to:'ethereum:ETH',amount:'1'};
    const quote = await app.quote(terms);
    assert.equal(quote.provider,'0x');
    assert.equal(quote.minimum,'0.99');
    assert.equal(quote.tx,undefined);
    const prepared = await app.authorize(quote.ticket,'482706');
    assert.equal(prepared.tx.to.toLowerCase(),holder);
    assert.equal(prepared.approval.tx.to.toLowerCase(),usdc);
    assert.equal(BigInt('0x' + prepared.approval.tx.data.slice(-64)),1000000n);
    for (const invalid of [
        () => { receiver = classicRouter; },
        () => { destination = classicRouter; },
        () => { spender = classicRouter; },
        () => { paused = true; }
    ]) {
        receiver = wallet; destination = vault; spender = holder;
        invalid();
        await assert.rejects(app.quote(terms),{status:409});
    }
});

test('Rango validates its payout and rejects extra wallet debits before preparing a swap', async () => {
    const router = '0x69460570c93f9de5e2edbc3052bf10125f0ca22d';
    const rango = new Interface([
        'function onChainSwaps((address,address,address,uint256,uint256,uint256,uint256,address,uint256,bool,uint16,string),(address,address,address,address,bool,uint256,bytes)[],address)'
    ]);
    let recipient = wallet, pullsExtra = false;
    const app = setup(url => {
        const {origin,searchParams} = new URL(url);
        assert.equal(origin,'https://api.rango.exchange');
        assert.equal(searchParams.get('apiKey'),'test-rango');
        assert.equal(searchParams.get('to'),'ETH.ETH');
        assert.equal(searchParams.get('amount'),'1000000');
        const data = rango.encodeFunctionData('onChainSwaps',[
            [vault,usdc,ZeroAddress,1000000n,0n,0n,0n,ZeroAddress,990000000000000000n,false,0,''],
            [[vault,vault,usdc,ZeroAddress,pullsExtra,1000000n,'0x12345678']],
            recipient
        ]);
        return Response.json({resultType:'OK',route:{
            from:{blockchain:'ETH',chainId:'1',address:usdc,decimals:6},
            to:{blockchain:'ETH',chainId:'1',address:null,symbol:'ETH',decimals:18},
            outputAmount:'1000000000000000000',outputAmountMin:'990000000000000000'
        },tx:{type:'EVM',blockChain:{chainId:'1'},from:wallet,txTo:router,approveTo:router,txData:data,value:'0x0'}});
    }, {oneInchApiKey:undefined,rangoApiKey:'test-rango'});
    const terms = {from:'ethereum:USDC',to:'ethereum:ETH',amount:'1'};
    const quote = await app.quote(terms);
    assert.equal(quote.provider,'Rango');
    assert.equal(quote.minimum,'0.99');
    const {tx,approval} = await app.authorize(quote.ticket,'482706');
    assert.equal(tx.to.toLowerCase(),router);
    assert.equal(approval.tx.to.toLowerCase(),usdc);
    pullsExtra = true;
    await assert.rejects(app.quote(terms),{status:409});
    pullsExtra = false;
    recipient = classicRouter;
    await assert.rejects(app.quote(terms),{status:409});
});

test('SwapKit builds a reviewed 1inch route and rejects a changed receiver', async () => {
    const sellAsset='ETH.USDC-'+usdc, buyAsset='ETH.ETH';
    const route={sellAsset,buyAsset,sellAmount:'1',providers:['ONEINCH'],routeId:'route-verified',
        expectedBuyAmount:'1',expectedBuyAmountMaxSlippage:'0.99'};
    let receiver=wallet;
    const app=setup((url,options)=>{
        const body=JSON.parse(options.body);
        assert.equal(options.headers['x-api-key'],'swapkit-test');
        if (url.endsWith('/quote')) {
            assert.deepEqual(body.providers,['ONEINCH']);
            assert.equal(body.sellAsset.toLowerCase(),sellAsset.toLowerCase());
            return Response.json({routes:[route]});
        }
        assert.equal(body.routeId,route.routeId);
        const data=abi.encodeFunctionData('swap',[vault,[usdc,ether,vault,receiver,1000000n,990000000000000000n,0n],'0x01']);
        return Response.json({...route,txType:'EVM',tx:{from:wallet,to:classicRouter,value:'0',data}});
    },{oneInchApiKey:undefined,swapKitApiKey:'swapkit-test'});
    const terms={from:'ethereum:USDC',to:'ethereum:ETH',amount:'1'};
    assert.equal((await app.quote(terms)).provider,'SwapKit');
    receiver=vault;
    await assert.rejects(app.quote(terms),{status:409});
});

test('Bridgers binds the destination wallet, token and minimum to the swap calldata', async () => {
    const router='0xc1d13492285eb664951e201bf7c80c7c6318a1b5';
    const bridgeAbi=new Interface(['function swapEth(string,string,uint256)']);
    let destination=payout;
    const app=setup((url,options)=>{
        const body=JSON.parse(options.body);
        assert.equal(body.fromTokenChain,'BSC');
        assert.equal(body.toTokenChain,'BTC');
        assert.equal(body.sourceFlag,'fatropay-test');
        if (url.endsWith('/quote')) return Response.json({resCode:'100',data:{txData:{
            toTokenAmount:'0.001',depositMin:'0.1',depositMax:'100',amountOutMin:'99000'
        }}});
        const data=bridgeAbi.encodeFunctionData('swapEth',['BTC|test|0.01|bridgers|0',destination,99000n]);
        return Response.json({resCode:'100',data:{txData:{to:router,value:'1000000000000000000',data}}});
    },{thorchainEnabled:false,bridgersSourceFlag:'fatropay-test'});
    const terms={from:'bsc:BNB',to:'bitcoin:BTC',amount:'1'};
    const quote=await app.quote(terms);
    assert.equal(quote.provider,'SWFT Bridgers');
    assert.equal(quote.cross_chain,true);
    assert.equal(quote.destination,payout);
    assert.equal((await app.authorize(quote.ticket,'482706')).tx.to.toLowerCase(),router);
    destination=wallet;
    await assert.rejects(app.quote(terms),{status:409});
});

test('LiquidMesh signs the actual request and checks the router’s encoded input and output', async () => {
    const router='0x3d90f66b534dd8482b181e24655a9e8265316be9';
    const seed=Buffer.alloc(32,7);
    const privateDer=Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed]);
    const pub=createPublicKey({key:privateDer,type:'pkcs8',format:'der'});
    const info={inputToken:usdc,outputToken:ether,chainId:'1',inputAmount:'1000000',outputAmount:'1000000000000000000'};
    let malicious=false;
    const app=setup((url,options)=>{
        const uri=new URL(url);
        const [header,claims,signature]=options.headers.Authorization.split(' ')[1].split('.');
        assert.ok(verify(null,Buffer.from(header+'.'+claims),pub,Buffer.from(signature,'base64url')));
        const token=JSON.parse(Buffer.from(claims,'base64url'));
        const preimage=now+(options.method||'GET')+uri.pathname+uri.search+(options.body||'');
        assert.equal(token.message,createHash('sha256').update(preimage).digest('hex'));
        if (uri.pathname.endsWith('/quote')) return Response.json({data:{swapInfo:info}});
        assert.equal(JSON.parse(options.body).receiver.toLowerCase(),wallet);
        const words=Array(14).fill('0'.repeat(64));
        words[6]=usdc.slice(2).padStart(64,'0');
        words[7]=(malicious?usdc:ether).slice(2).padStart(64,'0');
        words[8]=(1000000n).toString(16).padStart(64,'0');
        words[9]=(990000000000000000n).toString(16).padStart(64,'0');
        words[10]=Math.floor(now/1000+330).toString(16).padStart(64,'0');
        return Response.json({data:{callMsg:{from:wallet,to:router,value:'0',data:'0x47ee97ff'+words.join('')}}});
    },{oneInchApiKey:undefined,liquidMeshApiKey:'lm-test',liquidMeshSigningKey:seed.toString('base64')});
    const terms={from:'ethereum:USDC',to:'ethereum:ETH',amount:'1'};
    const quote=await app.quote(terms);
    assert.equal(quote.provider,'LiquidMesh');
    malicious=true;
    await assert.rejects(app.quote(terms),{status:409});
});

test('CoW Swap submits only a session-authorized EIP-712 order signed by the connected wallet', async () => {
    const signer=new Wallet('0x'+'22'.repeat(32));
    const target='0xdac17f958d2ee523a2206206994597c13d831ec7';
    let expectedUid;
    const app=setup((url,options)=>{
        const body=JSON.parse(options.body);
        if (url.endsWith('/quote')) {
            assert.equal(body.sellAmountBeforeFee,'1000000');
            const {from,sellAmountBeforeFee,signingScheme,...order}=body;
            return Response.json({from,id:4,expiration:new Date(now+55000).toISOString(),
                quote:{...order,sellAmount:'990000',buyAmount:'1000000',feeAmount:'10000'}});
        }
        assert.equal(body.sellAmount,'1000000');
        assert.equal(body.buyAmount,'990000');
        assert.equal(body.feeAmount,'0');
        assert.equal(body.quoteId,4);
        return Response.json(expectedUid,{status:201});
    },{oneInchApiKey:undefined,cowSwapEnabled:true});
    const quote=await app.quote({wallet:signer.address,from:'ethereum:USDC',to:'ethereum:USDT',amount:'1'});
    assert.equal(quote.provider,'CoW Swap');
    assert.equal(quote.signing,undefined);
    const approved=await app.authorize(quote.ticket,'482706');
    const {domain,types,message}=approved.signing;
    assert.equal(message.buyToken.toLowerCase(),target);
    const signature=await signer.signTypedData(domain,{Order:types.Order},message);
    expectedUid=concat([TypedDataEncoder.hash(domain,{Order:types.Order},message),signer.address,toBeHex(message.validTo,4)]);
    const submission={submission:approved.submission,signature};
    await assert.rejects(app.submit(submission,'other-session'),{status:409});
    const wrong=await new Wallet('0x'+'33'.repeat(32)).signTypedData(domain,{Order:types.Order},message);
    await assert.rejects(app.submit({...submission,signature:wrong}),{status:400});
    assert.equal((await app.submit(submission)).uid,expectedUid);
});

test('Swaps.xyz binds the provider order to both wallets and tracks the deposit by provider ID', async () => {
    const provider=swapsXyzExchange({key:'swaps-test',now:()=>now,fetcher:(url,options)=>{
        assert.equal(options.headers['x-api-key'],'swaps-test');
        if (url.includes('getStatus')) return Response.json({txId:'swap-id-123',status:'completed'});
        const body=JSON.parse(options.body);
        assert.equal(body.receiverAddress.toLowerCase(),vault);
        assert.equal(body.refundAddress.toLowerCase(),wallet);
        if (url.endsWith('/postQuote')) return Response.json({quoteId:'quote-id-123',amount:'1',amountTo:'10',expiryUnix:now/1000+60});
        assert.equal(body.quoteId,'quote-id-123');
        return Response.json({swapId:'swap-id-123',depositAddress:classicRouter,expiryUnix:now/1000+80});
    }});
    const assets=assetRegistry(),from=assets.find(x=>x.id==='ethereum:USDC'),to=assets.find(x=>x.id==='bsc:USDT');
    const quote=await provider.quote(from,to,'1',vault,wallet);
    const saved={estimate:quote.toAmount,expires:quote.validUntil,refund:wallet,payout:vault};
    await assert.rejects(provider.order(from,to,'1',wallet,wallet,quote.rateId,saved),{status:409});
    const order=await provider.order(from,to,'1',vault,wallet,quote.rateId,saved);
    assert.equal(order.depositAddress.toLowerCase(),classicRouter);
    assert.deepEqual(await provider.status(order.id),{id:order.id,status:'success'});
});

test('managed SwapKit quotes use the assigned wallet and preserve reviewed calldata', async () => {
    const assigned = getAddress(wallet);
    let canBuild = true;
    const amount = '30000000000000000';
    const route = {
        sellAsset:'ETH.ETH', buyAsset:'ETH.USDC-' + usdc, sellAmount:'0.03',
        expectedBuyAmount:'100', expectedBuyAmountMaxSlippage:'100', providers:['ONEINCH'], routeId:'managed-route'
    };
    const data = abi.encodeFunctionData('swap',[classicRouter,[ether,usdc,classicRouter,assigned,amount,100000000,0],'0x']);
    const app = setup(async (url,options) => {
        const body = JSON.parse(options.body);
        assert.equal(body.sourceAddress,assigned);
        assert.equal(body.destinationAddress,assigned);
        if (url.endsWith('/swap') && !canBuild)
            return Response.json({message:'Cannot build transaction. Insufficient balance for asset ETH.ETH'},{status:400});
        return Response.json(url.endsWith('/quote') ? {routes:[route]} :
            {...route,txType:'EVM',tx:{from:wallet,to:classicRouter,value:amount,data}});
    }, {
        oneInchApiKey:undefined, swapKitApiKey:'swapkit-test',
        accountFor(merchant,network) {
            assert.equal(merchant,'merchant');
            assert.equal(network,'ethereum');
            return {address:assigned};
        },
        withdrawals:{async quote(merchant,user,body,payout,expires,latest,swap) {
            assert.equal(merchant,'merchant');
            assert.equal(body.source_address,assigned);
            assert.equal(body.amount,'0.03');
            assert.equal(swap.data,data);
            assert.equal(payout,false);
            assert.ok(expires > now && latest);
            return {id:'managed-review',amount:body.amount,expires_at:new Date(expires).toISOString(),maximum_network_fee:'0.001',fee_currency:'ETH'};
        }}
    });
    const pair = {from:'ethereum:ETH',to:'ethereum:USDC'};
    assert.ok((await app.catalog()).routes.some(r=>r.from===pair.from && r.to===pair.to && r.managed));
    const quote = await app.managedQuote({...pair,amount:'0.03',wallet:payout});
    assert.equal(quote.quote_id,'managed-review');
    assert.equal(quote.destination,assigned);
    assert.equal(quote.fee,'0.001 ETH');
    canBuild = false;
    const estimate = await app.managedQuote({...pair,amount:'0.03'});
    assert.equal(estimate.estimate_only,true);
    assert.equal(estimate.quote_id,undefined);
    assert.match(estimate.unavailable_reason,/Not enough ETH.*network fees/);
});

test('managed 1inch quotes use the Fatropay wallet and reject cross-chain or token input', async () => {
    const assigned = getAddress(wallet);
    const amount = '30000000000000000';
    const expected = '100000000', minimum = '99000000';
    const data = abi.encodeFunctionData('swap',[vault,[ether,usdc,vault,assigned,amount,minimum,0n],'0x01']);
    const calls = [];
    let canFund = true, canBuild = true;
    const app = setup(async (url, options) => {
        const {pathname,searchParams} = new URL(url);
        calls.push(pathname);
        assert.equal(options.headers.Authorization,'Bearer test-key');
        assert.equal(searchParams.get('amount'),amount);
        if (pathname.endsWith('/quote')) return Response.json({dstAmount:expected});
        assert.equal(searchParams.get('from'),assigned);
        assert.equal(searchParams.get('receiver'),assigned);
        assert.equal(searchParams.get('minReturn'),minimum);
        return canBuild ? Response.json({dstAmount:expected,tx:{from:assigned,to:classicRouter,value:amount,data}}) :
            Response.json({}, {status:400});
    }, {
        accountFor:async () => ({address:assigned}),
        withdrawals:{async quote(_merchant,_user,body,_payout,expires,_latest,swap) {
            assert.equal(body.source_address,assigned);
            assert.equal(swap.data,data);
            if (!canFund) throw Object.assign(Error('Insufficient ETH for amount and gas'),{status:409});
            return {id:'managed-review',amount:body.amount,expires_at:new Date(expires).toISOString(),
                maximum_network_fee:'0.001',fee_currency:'ETH'};
        }}
    });
    const pair = {from:'ethereum:ETH',to:'ethereum:USDC',amount:'0.03'};
    assert.ok((await app.catalog()).routes.some(route=>route.from===pair.from && route.to===pair.to && route.managed));
    const quote = await app.managedQuote({...pair,wallet:vault});
    assert.equal(quote.provider,'1inch');
    assert.equal(quote.destination,assigned);
    assert.equal(quote.quote_id,'managed-review');
    await assert.rejects(app.managedQuote({...pair,from:'solana:SOL'}),{status:409});
    await assert.rejects(app.managedQuote({...pair,from:'ethereum:USDC',to:'ethereum:ETH'}),{status:409});
    assert.deepEqual(calls,['/swap/v6.1/1/quote','/swap/v6.1/1/swap']);
    canFund = false;
    const estimate = await app.managedQuote(pair);
    assert.equal(estimate.estimated,'100.0');
    assert.equal(estimate.estimate_only,true);
    assert.equal(estimate.quote_id,undefined);
    assert.match(estimate.unavailable_reason,/Insufficient ETH/);
    canBuild = false;
    for (const quote of [await app.managedQuote(pair), await app.quote(pair)]) {
        assert.equal(quote.estimate_only,true);
        assert.equal(quote.estimated,'100.0');
        assert.equal(quote.quote_id,undefined);
        assert.equal(quote.ticket,undefined);
        assert.equal(quote.tx,undefined);
    }
});
