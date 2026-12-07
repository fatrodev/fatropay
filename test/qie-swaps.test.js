import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Wallet } from 'ethers';
import { qieDexAssets, assetRegistry } from '../src/assets.js';
import { installQieSwaps } from '../src/qie-swaps.js';

test('native QIEDEX quotes bind the Fatropay debit and payout to the assigned wallet', async () => {
    const assigned = Wallet.createRandom().address, other = Wallet.createRandom().address;
    const asset = qieDexAssets[0];
    const input = '1000000000000000000', output = '134331', now = Date.now();
    const routerAbi = new Interface(['function swapExactETHForTokens(uint,address[],address,uint) payable']);
    const posts = new Map();
    let catalog, canFund = true, quoteCalls = 0;
    installQieSwaps({
        get(_path,_auth,handler) { catalog = handler; },
        post(path,_auth,handler) { posts.set(path,handler); }
    }, {
        enabled:true, managedEnabled:true, assets:assetRegistry(), keys:{},
        requireSession(){}, authorizeTransaction(){}, now:() => now,
        accountFor:async (merchant,network) => {
            assert.equal(merchant,'merchant');
            assert.equal(network,'qie');
            return {address:assigned};
        },
        withdrawals:{async quote(merchant,user,body,payout,deadline,latest,tx) {
            assert.equal(merchant,'merchant');
            assert.equal(user,'user');
            assert.equal(body.asset_id,'qie:QIEV3');
            assert.equal(body.source_address,assigned);
            assert.equal(body.destination,tx.to);
            assert.equal(tx.from,assigned);
            assert.equal(BigInt(tx.value),BigInt(input));
            const [minimum,path,recipient,expires] = routerAbi.decodeFunctionData('swapExactETHForTokens',tx.data);
            assert.equal(recipient,assigned);
            assert.equal(path.at(-1).toLowerCase(),asset.contract);
            assert.equal(minimum,133659n);
            assert.equal(Number(expires)*1000,deadline);
            assert.equal(tx.deadline,deadline);
            assert.equal(payout,false);
            assert.equal(latest,true);
            if (!canFund) throw Object.assign(Error('Insufficient QIE for the amount and gas.'),{status:409});
            return {id:'review-id',expires_at:new Date(deadline).toISOString(),maximum_network_fee:'0.001',fee_currency:'QIEV3'};
        }},
        fetcher:async url => {
            quoteCalls++;
            const query = new URL(url).searchParams;
            assert.equal(query.get('tokenIn'),'QIE');
            assert.equal(query.get('tokenOut').toLowerCase(),asset.contract);
            assert.equal(query.get('amountIn'),input);
            return Response.json({
                chainId:1990,kind:'swap',amountIn:input,amountOut:output,
                routerCheck:{matches:true,amounts:[input,output]},
                path:['0x0087904d95bee9e5f24dc8852804b547981a9139',asset.contract],
                priceImpactPct:0.01
            });
        }
    });
    const invoke = async (handler,body) => {
        let result;
        await handler({body,merchant:{id:'merchant'},session:{user_id:'user'}},
            {set(){return this;},json(value){result=value;}});
        return result;
    };
    assert.deepEqual((await invoke(catalog)).managed_tokens,['QUSDC','wUSDC.eth','wUSDT.eth']);
    const quote = body => invoke(posts.get('/api/v1/qie-swaps/managed-quote'),body);
    const pair = {from:'QIE',to:'QUSDC',amount:'1',wallet:other};
    const result = await quote(pair);
    assert.equal(result.destination,assigned);
    assert.equal(result.quote_id,'review-id');
    assert.equal(result.tx,undefined);
    canFund = false;
    const estimate = await quote(pair);
    assert.equal(estimate.estimate_only,true);
    assert.equal(estimate.estimated,'0.134331');
    assert.equal(estimate.quote_id,undefined);
    await assert.rejects(quote({...pair,from:'QUSDC',to:'QIE'}),{status:409});
    assert.equal(quoteCalls,2);
});
