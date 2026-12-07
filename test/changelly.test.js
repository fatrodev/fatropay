import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { assetRegistry } from '../src/assets.js';
import { installAssetSwaps } from '../src/asset-swaps.js';

test('Changelly quotes, validates funding details, and tracks native QIE in both directions', async () => {
    const { privateKey,publicKey } = generateKeyPairSync('rsa',{modulusLength:2048});
    const key = createHash('sha256').update(publicKey.export({format:'der',type:'pkcs1'})).digest('base64');
    const now = Date.parse('2026-11-29T10:00:00Z');
    const qieWallet = '0x' + '1'.repeat(40), ethWallet = '0x' + '2'.repeat(40), deposit = '0x' + '3'.repeat(40);
    const routes = new Map();
    let changedPayout = false, qieEnabled = true, elapsed = 0, ordersCreated = 0;
    const reviews = new Map();
    const catalog = (ticker,blockchain,protocol) => ({
        ticker,blockchain,protocol,enabled:true,enabledFrom:true,enabledTo:true,fixRateEnabled:true
    });

    const fundingFor = installAssetSwaps({get(){},post(path,_auth,fn){routes.set(path,fn);}},{
        db:{dialect:'sqlite'},
        withdrawals:{
            exchangeReview(merchant,user,id) {
                assert.equal(merchant,'merchant');
                assert.equal(user,'user');
                return reviews.get(id);
            },
            quote(merchant,user,body,payout,deadline,useLatest,swap,exchange) {
                assert.equal(merchant,'merchant');
                assert.equal(user,'user');
                assert.deepEqual(body,{asset_id:'qie:QIEV3',amount:'1.0',destination:deposit,source_address:qieWallet});
                assert.equal(payout,false);
                assert.equal(deadline,now+120000);
                assert.equal(useLatest,true);
                assert.equal(swap,undefined);
                const transfer={id:exchange.quoteId,expires_at:new Date(deadline).toISOString()};
                reviews.set(exchange.quoteId,{...exchange.order,transfer});
                return transfer;
            }
        },
        requireSession(){}, requireTransactionPin(req) {
            if (!req.session.pin_user) throw Object.assign(Error('Set up a transaction PIN'),{status:403});
        },
        enabled:true,assets:assetRegistry(),chainEnabled:()=>true,masterKey:'test-key',now:()=>now + elapsed,
        changellyPrivateKey:privateKey.export({format:'der',type:'pkcs8'}).toString('hex'),
        accountFor:(_merchant,network) => ({address:network === 'qie' ? qieWallet : ethWallet}),
        fetcher(url,options) {
            assert.equal(url,'https://api.changelly.com/v2');
            assert.equal(options.headers['X-Api-Key'],key);
            assert.ok(verify('sha256',Buffer.from(options.body),publicKey,Buffer.from(options.headers['X-Api-Signature'],'base64')));
            const {id,method,params} = JSON.parse(options.body);
            let result;
            if (method === 'getCurrenciesFull') {
                result = [{...catalog('qie','qie','QIE'),enabled:qieEnabled},catalog('eth','ethereum','ETH')];
            } else if (method === 'getFixRateForAmount') {
                const [{from,to,amountFrom}] = params;
                assert.ok(from === 'qie' ? to === 'eth' : to === 'qie');
                result = [{id:'example-rate',from,to,amountFrom,amountTo:'2.6',networkFee:'0.1',
                    minFrom:'0.1',maxFrom:'1000',expiredAt:now / 1000 + 60}];
            } else if (method === 'createFixTransaction') {
                ordersCreated++;
                assert.equal(params.rateId,'example-rate');
                assert.equal(params.fromAddress,params.refundAddress);
                result = {id:'example-order',type:'fixed',status:'new',currencyFrom:params.from,currencyTo:params.to,
                    amountExpectedFrom:params.amountFrom,amountExpectedTo:'2.6',networkFee:'0.1',payinAddress:deposit,
                    payoutAddress:changedPayout ? deposit : params.address,refundAddress:params.refundAddress,
                    createdAt:now * 1000,payTill:new Date(now + 600000).toISOString()};
            } else {
                assert.equal(method,'getStatus');
                assert.equal(params.id,'example-order');
                result = 'hold';
            }
            return Response.json({id,jsonrpc:'2.0',result});
        }
    });
    async function call(route,body,pin_user = 'user') {
        let value;
        await routes.get('/api/v1/asset-swaps/' + route)({body,session:{user_id:'user',pin_user},merchant:{id:'merchant'}},{
            set(){return this;},json(result){value = result;}
        });
        return value;
    }

    const qieToEth = {from:'qie:QIEV3',to:'ethereum:ETH',amount:'1'};
    const unauthenticatedQuote = await call('quote',qieToEth,null);
    assert.equal(unauthenticatedQuote.estimate,'2.5');
    await assert.rejects(call('order',{ticket:unauthenticatedQuote.ticket},null),{status:403});
    for (const terms of [qieToEth,{from:qieToEth.to,to:qieToEth.from,amount:'1'}]) {
        const quote = await call('quote',terms);
        assert.equal(quote.provider,'Changelly');
        assert.equal(quote.estimate,'2.5');
        const order = await call('order',{ticket:quote.ticket});
        assert.equal(order.payout,terms.to === 'qie:QIEV3' ? qieWallet : ethWallet);
        assert.equal(order.destination,deposit);
        assert.equal(order.fund_by,now + 120000);
        if (terms.from === 'qie:QIEV3') {
            const session = {user_id:'user'}, body = {asset_id:terms.from,amount:order.amount,destination:deposit};
            assert.equal(fundingFor(order.funding_ticket,session,body),order.fund_by);
            assert.throws(() => fundingFor(order.funding_ticket,session,{...body,destination:ethWallet}),{status:409});
        } else assert.equal(order.funding_ticket,undefined);
        assert.equal((await call('status',{tracking:order.tracking})).status,'Verification required');
    }
    const approvedQuote = await call('quote',qieToEth);
    const before = ordersCreated;
    await assert.rejects(call('prepare',{ticket:approvedQuote.ticket},null),{status:403});
    const review = await call('prepare',{ticket:approvedQuote.ticket});
    assert.equal(review.destination,deposit);
    assert.equal(review.payout,ethWallet);
    assert.match(review.transfer.id,/^wq_[a-f0-9]{64}$/);
    assert.deepEqual(await call('prepare',{ticket:approvedQuote.ticket}),review);
    elapsed = 61000;
    assert.deepEqual(await call('prepare',{ticket:approvedQuote.ticket}),review);
    assert.equal(ordersCreated,before+1);
    elapsed = 0;
    changedPayout = true;
    const quote = await call('quote',qieToEth);
    await assert.rejects(call('order',{ticket:quote.ticket}),{status:503});
    qieEnabled = false;
    elapsed = 300001;
    await assert.rejects(call('quote',qieToEth),{status:409});
});
