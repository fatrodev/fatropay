import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetRegistry } from '../src/assets.js';
import { installAssetSwaps } from '../src/asset-swaps.js';

test('WEEX can show a depth-based QIE estimate without issuing funding authorization', async () => {
    const routes = new Map();
    let deposits = true, clock = 1900000000000;
    installAssetSwaps({
        get(path,_auth,fn){routes.set(path,fn);},
        post(path,_auth,fn){routes.set(path,fn);}
    },{
        requireSession(){}, requireTransactionPin(){throw Error('Estimates do not require a PIN');},
        enabled:true, assets:assetRegistry(), chainEnabled:()=>true, masterKey:'test', now:()=>clock,
        fetcher:async url => {
            const path = new URL(url).pathname;
            if (path.endsWith('/coins')) return Response.json([
                {coin:'USDT',networkList:[{network:'BSC',depositEnable:deposits,depositDust:'0.1'}]},
                {coin:'QIE',networkList:[{network:'QIE',withdrawEnable:true,withdrawMin:'52',withdrawFee:'1'}]}
            ]);
            if (path.endsWith('/exchangeInfo')) return Response.json({symbols:[
                {symbol:'QIEUSDT',status:'TRADING',enableTrade:true,takerFeeRate:'0.001',minTradeAmount:'0.59',maxTradeAmount:'300000'}
            ]});
            return Response.json({asks:[['0.1','100'],['0.2','100']]});
        }
    });
    async function call(path,body) {
        let result;
        await routes.get('/api/v1/asset-swaps'+path)({body,session:{user_id:'user'}},
            {set(){return this;},json(value){result=value;}});
        return result;
    }
    const pair = {from:'bsc:USDT',to:'qie:QIEV3'};
    assert.deepEqual((await call('')).estimate_routes,[pair]);
    const quote = await call('/quote',{...pair,amount:'20'});
    assert.equal(quote.provider,'WEEX');
    assert.equal(quote.estimate,'148.85');
    assert.equal(quote.estimate_only,true);
    assert.equal(quote.ticket,undefined);
    await assert.rejects(call('/quote',{...pair,amount:'60'}),/visible liquidity/);
    deposits = false;
    clock += 61000;
    await assert.rejects(call('/quote',{...pair,amount:'20'}),/cannot currently settle/);
});
