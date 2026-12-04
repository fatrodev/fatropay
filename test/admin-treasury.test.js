import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Transaction,Wallet,parseEther,keccak256} from 'ethers';
import {erc20} from '../src/assets.js';
import {createApp} from '../src/app.js';
import {client} from './helpers/client.js';
import {vault} from '../src/vault.js';

async function fixture({tokenDeposit=false,bsc=false,actualGas=false}={}) {
    let time = Date.now(), mined = false;
    const balances = new Map(), tokenBalances=new Map(), receipts = new Map(), sent = [];
    const contract=bsc?'0x55d398326f99059fF775485246999027B3197955':'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    let gasPrice=1000000000n,loseBroadcast=false;
    const key = address => address.toLowerCase();
    const provider = {
        getNetwork:async()=>({chainId:bsc?56n:1n}),getBlockNumber:async()=>100,
        getBalance:async address=>balances.get(key(address)) || 0n,
        getFeeData:async()=>({gasPrice}),estimateGas:async()=>21000n,
        getCode:async()=> '0x6000',
        call:async tx=>{
            if(tx.data.startsWith(erc20.getFunction('decimals').selector))return erc20.encodeFunctionResult('decimals',[bsc?18:6]);
            if(tx.data.startsWith(erc20.getFunction('balanceOf').selector)){const [address]=erc20.decodeFunctionData('balanceOf',tx.data);return erc20.encodeFunctionResult('balanceOf',[tokenBalances.get(key(address))||0n]);}
            return erc20.encodeFunctionResult('transfer',[true]);
        },
        getTransactionCount:async address=>sent.filter(raw=>Transaction.from(raw).from.toLowerCase()===key(address)).length,
        getTransaction:async hash=>sent.some(raw=>keccak256(raw)===hash)?{}:null,
        getTransactionReceipt:async hash=>mined ? receipts.get(hash) || null : null,
        broadcastTransaction:async raw=>{
            const tx = Transaction.from(raw);
            if (!sent.includes(raw)) {
                const usedGas=actualGas?21000n:tx.gasLimit;
                const debit=tx.value+usedGas*tx.gasPrice;
                assert.ok((balances.get(key(tx.from))||0n)>=debit);
                balances.set(key(tx.from),balances.get(key(tx.from))-debit);
                balances.set(key(tx.to),(balances.get(key(tx.to))||0n)+tx.value);
                const logs=[];
                if(tx.data!=='0x'){
                    const [destination,units]=erc20.decodeFunctionData('transfer',tx.data);
                    assert.ok((tokenBalances.get(key(tx.from))||0n)>=units);
                    tokenBalances.set(key(tx.from),tokenBalances.get(key(tx.from))-units);
                    tokenBalances.set(key(destination),(tokenBalances.get(key(destination))||0n)+units);
                    logs.push({address:tx.to,...erc20.encodeEventLog(erc20.getEvent('Transfer'),[tx.from,destination,units])});
                }
                sent.push(raw);receipts.set(tx.hash,{status:1,blockNumber:100,gasUsed:usedGas,logs});
                if(loseBroadcast){loseBroadcast=false;throw Error('Simulated lost broadcast acknowledgement');}
            }
            return {hash:tx.hash};
        },
    };
    const token = 'treasury-admin-'.repeat(4);
    const service = await createApp({dbPath:':memory:',masterKey:'ab'.repeat(32),adminToken:token,tokens:tokenDeposit?[{symbol:'USDC',name:'Fixture token',network:bsc?'bsc':'ethereum',contract,decimals:bsc?18:6}]:[],provider:bsc?undefined:provider,bscProvider:bsc?provider:undefined,confirmations:1,now:()=>time,priceFeed:async()=>({ETH:{usd:2000,updated_at:new Date(time).toISOString()}})});
    const request=client(service.app);
    const merchant=(await request('/api/admin/merchants',token,'POST',{name:'Treasury test'})).body;
    async function payment(id='payment') {
        const result=await request('/api/v1/payments',merchant.api_key,'POST',{amount:'1',reference:id,...(tokenDeposit?{asset_id:(bsc?'bsc':'ethereum')+':USDC'}:bsc?{asset_id:'bsc:BNB'}:{})},{'idempotency-key':id});
        assert.equal(result.status,201);return result.body;
    }
    return {...service,request,token,merchant,payment,balances,tokenBalances,receipts,sent,key,provider,contract,loseBroadcast:()=>{loseBroadcast=true;},fees:value=>{gasPrice=value;},mine:()=>{mined=true;},expire:()=>{time+=31*60000;}};
}

test('expired underpayments reconcile to the merchant and collect only the reserved fee into the admin wallet',async()=>{
    const s=await fixture();try{
        const p=await s.payment();s.expire();s.balances.set(s.key(p.address),parseEther('0.2'));
        assert.equal((await s.request('/api/admin/wallet',s.merchant.api_key)).status,401);
        let r=await s.request('/api/admin/reconcile/scan',s.token,'POST',{});
        assert.equal(r.status,200);assert.equal(r.body.data[0].funding_status,'underpaid');assert.equal(r.body.data[0].expired,true);assert.equal(s.sent.length,0);
        const path='/api/admin/payments/'+p.id+'/reconcile';
        r=await s.request(path,s.token,'POST',{});assert.equal(r.status,200);assert.equal(r.body.status,'pending_merchant');assert.equal(s.sent.length,1);
        assert.equal(Transaction.from(s.sent[0]).to,s.merchant.wallet);
        assert.equal(Transaction.from(s.sent[0]).value,parseEther('0.1989748'));
        const repeat=await s.request(path,s.token,'POST',{});assert.equal(repeat.body.status,'pending_merchant');assert.equal(s.sent.length,1);
        s.mine();r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_fee');assert.equal(s.sent.length,2);
        const fee=Transaction.from(s.sent[1]);assert.equal(fee.value,parseEther('0.0009748'));assert.equal(fee.nonce,1);assert.notEqual(fee.to,s.merchant.wallet);
        const wallet=await s.request('/api/admin/wallet',s.token);assert.equal(wallet.status,200);
        const eth=wallet.body.assets.find(a=>a.id==='ethereum:ETH');assert.equal(eth.address,fee.to);assert.equal(eth.balance,'0.0009748');
        r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'complete');assert.equal(s.sent.length,2);
        r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'empty');assert.equal(s.sent.length,2);
        assert.equal((await s.db.prepare('SELECT status FROM payments WHERE id=?').get(p.id)).status,'confirming');
        const signals=await s.db.prepare("SELECT * FROM webhook_signals WHERE payment_id=? AND type='payment.confirmed'").all(p.id);assert.equal(signals.length,0);
        const checked=await s.request('/api/admin/payments/'+p.id+'/check',s.token,'POST',{});assert.equal(checked.body.received_amount,'0.2');assert.equal(checked.body.confirmed_received_amount,'0.2');
        const checkout=await s.request('/api/checkout/'+p.checkout_url.split('/').pop(),'');assert.equal(checkout.body.amount_due,'0.8');
        const cron=await s.treasury.tick();assert.equal(cron,undefined);
        const second=await s.payment('second-source');s.balances.set(s.key(second.address),parseEther('0.2'));
        const secondResult=await s.request('/api/admin/payments/'+second.id+'/reconcile',s.token,'POST',{});assert.equal(secondResult.body.status,'pending_merchant');
        assert.equal(Transaction.from(s.sent.at(-1)).nonce,0,'Different deposit sources have independent EVM nonces');
    }finally{await s.db.close();}
});

test('admin withdrawals use the selected previous network wallet as the signing source', async () => {
    const s = await fixture({bsc:true});
    try {
        const walletPath = '/api/admin/wallet';
        const quotePath = '/api/admin/withdrawals/quote';
        const owner = 'fatropay-admin-fees';
        const assetId = 'bsc:BNB';
        const previous = Wallet.createRandom();
        const destination = Wallet.createRandom().address;
        const initial = await s.request(walletPath,s.token);
        const current = initial.body.assets.find(asset => asset.id === assetId).address;
        const keys = vault('ab'.repeat(32));
        await s.db.prepare('INSERT INTO network_wallets VALUES(?,?,?,?,?)').run(owner,'bsc',previous.address,
            keys.encrypt(previous.privateKey,'account:' + owner + ':bsc'),new Date().toISOString());
        s.balances.set(s.key(previous.address),parseEther('1'));
        const view = await s.request(walletPath,s.token);
        const asset = view.body.assets.find(asset => asset.id === assetId);
        assert.equal(asset.address,current);
        assert.equal(asset.legacy_wallet.address,previous.address);
        assert.equal(asset.legacy_wallet.available_balance,'1.0');
        const request = {asset_id:assetId,destination,amount:'0.25',source_address:previous.address};
        const quote = await s.request(quotePath,s.token,'POST',request);
        assert.equal(quote.status,201);
        assert.equal(quote.body.source,previous.address);
        assert.equal(s.sent.length,0);
        const sent = await s.request('/api/admin/withdrawals',s.token,'POST',{quote_id:quote.body.id});
        assert.equal(sent.status,202);
        assert.equal(Transaction.from(s.sent[0]).from,previous.address);
        assert.equal(Transaction.from(s.sent[0]).to,destination);
    } finally {
        await s.db.close();
    }
});

test('scans paginate all addresses and fee failures retain funds and explain the blocked stage',async()=>{
    const s=await fixture();try{
        for(let i=0;i<7;i++)await s.payment('p'+i);
        let page=await s.request('/api/admin/reconcile/scan',s.token,'POST',{});assert.equal(page.body.data.length,5);assert.equal(page.body.complete,false);
        const next=await s.request('/api/admin/reconcile/scan',s.token,'POST',{cursor:page.body.next_cursor,end_cursor:page.body.end_cursor});assert.equal(next.body.data.length,2);assert.equal(next.body.complete,true);
        const p=(await s.request('/api/v1/payments',s.merchant.api_key)).body.data[0];
        s.balances.set(s.key(p.address),100n);
        const blocked=await s.request('/api/admin/payments/'+p.id+'/reconcile',s.token,'POST',{});
        assert.equal(blocked.status,200);assert.equal(blocked.body.status,'blocked_merchant');assert.equal(blocked.body.reconciliation.rounds[0].failure_reason,'network_fee_or_balance');assert.equal(s.sent.length,0);
        s.balances.set(s.key(p.address),parseEther('0.2'));
        const retry=await s.request('/api/admin/payments/'+p.id+'/reconcile',s.token,'POST',{});assert.equal(retry.body.status,'pending_merchant');assert.equal(retry.body.reconciliation.rounds[0].received_units,parseEther('0.2').toString());
        assert.equal((await s.request('/api/admin/reconcile/scan',s.token,'POST',{cursor:-1})).status,400);
        assert.equal((await s.request('/api/admin/reconcile/scan',s.token,'POST',{sweep:'yes'})).status,400);
    }finally{await s.db.close();}
});


test('bulk sweep checks older addresses once and keeps individual late-deposit recovery available', async () => {
    const s = await fixture();
    try {
        const old = await s.payment('older'), recent = await s.payment('recent'), active = await s.payment('active');
        const expire = (payment, hours) => s.db.prepare('UPDATE payments SET expires_at=? WHERE id=?')
            .run(new Date(Date.now() - hours * 3600000).toISOString(), payment.id);
        await expire(old, 25);
        await expire(recent, 23);
        const sweep = () => s.request('/api/admin/reconcile/scan', s.token, 'POST', {sweep:true});
        const first = await sweep();
        assert.equal(first.status, 200);
        assert.deepEqual(first.body.data.map(item => item.payment_id), [old.id, recent.id, active.id]);
        assert.equal(first.body.data[0].result.status, 'empty');
        s.balances.set(s.key(old.address), parseEther('0.2'));
        const second = await sweep();
        assert.deepEqual(second.body.data.map(item => item.payment_id), [recent.id, active.id]);
        assert.equal(s.sent.length, 0);
        const manual = await s.request('/api/admin/payments/' + old.id + '/reconcile', s.token, 'POST', {});
        assert.equal(manual.body.status, 'pending_merchant');
        assert.equal(s.sent.length, 1);
    } finally { await s.db.close(); }
});

test('retained fees from completed standard sweeps collect to the admin without charging a second platform fee',async()=>{
    const s=await fixture();try{
        const p=await s.payment();
        await s.db.prepare("UPDATE payments SET status='swept',received_amount=?,confirmed_received_amount=? WHERE id=?").run(parseEther('1').toString(),parseEther('1').toString(),p.id);
        await s.db.prepare("INSERT INTO sweeps(id,payment_id,status,amount,amount_units,fee,created_at) VALUES(?,?,?,?,?,?,?)").run('standard-sweep',p.id,'confirmed','0.994','994000000000000000','0.001',new Date().toISOString());
        s.balances.set(s.key(p.address),parseEther('0.005'));
        const r=await s.request('/api/admin/payments/'+p.id+'/reconcile',s.token,'POST',{});
        assert.equal(r.status,200);assert.equal(r.body.status,'pending_fee');assert.equal(s.sent.length,1);
        assert.equal(r.body.reconciliation.rounds[0].fee_units,parseEther('0.005').toString());
        assert.equal(Transaction.from(s.sent[0]).value,parseEther('0.0049748'));
        assert.notEqual(Transaction.from(s.sent[0]).to,s.merchant.wallet);
        s.mine();await s.treasury.tick();
        const state=JSON.parse((await s.db.prepare('SELECT value FROM app_meta WHERE key=?').get('admin_reconcile:'+p.id)).value);
        assert.equal(state.rounds[0].status,'complete');assert.equal(s.sent.length,1);
    }finally{await s.db.close();}
});


test('admin token recovery funds gas, waits for finality, survives an uncertain broadcast, and sweeps both legs once',async()=>{
    const s=await fixture({tokenDeposit:true,bsc:true});try{
        const p=await s.payment('underpaid-token');s.expire();
        s.tokenBalances.set(s.key(p.address),200000000000000000n);
        const merchantWallet=await s.db.prepare("SELECT address FROM account_wallets WHERE merchant_id=?").get(s.merchant.id);
        s.balances.set(s.key(merchantWallet.address),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile';s.loseBroadcast();
        let r=await s.request(path,s.token,'POST',{});
        assert.equal(r.body.status,'pending_gas_merchant');assert.equal(s.sent.length,1);
        const gas=Transaction.from(s.sent[0]);assert.equal(gas.chainId,56n);assert.equal(gas.from,merchantWallet.address);assert.equal(gas.to,p.address);
        assert(gas.value>0n&&gas.value<=parseEther('0.002'));
        assert.equal(r.body.reconciliation.rounds[0].received_units,'200000000000000000');
        r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_gas_merchant');assert.equal(s.sent.length,1);
        s.mine();await s.treasury.tick();
        r=await s.request(path,s.token,'POST',{});
        for(let i=0;i<5&&r.body.status!=='complete';i++)r=await s.request(path,s.token,'POST',{});
        assert.equal(r.body.status,'complete');
        const tokens=s.sent.map(raw=>Transaction.from(raw)).filter(tx=>tx.data!=='0x');assert.equal(tokens.length,2);
        const merchant=erc20.decodeFunctionData('transfer',tokens[0].data),fee=erc20.decodeFunctionData('transfer',tokens[1].data);
        assert.equal(merchant[0],merchantWallet.address);assert.equal(merchant[1],199000000000000000n);assert.equal(fee[1],1000000000000000n);
        assert.equal(tokens[0].nonce,0);assert.equal(tokens[1].nonce,1);
        assert.equal(s.sent.length,3,'One persisted top-up must cover both token transfers at these fees');
        assert.equal((await s.db.prepare("SELECT COUNT(*) count FROM webhook_signals WHERE payment_id=? AND type='payment.confirmed'").get(p.id)).count,0);
        const count=s.sent.length;await s.request(path,s.token,'POST',{});assert.equal(s.sent.length,count);
    }finally{await s.db.close();}
});

test('merchant gas shortfalls and high gas costs block safely without changing received token funds',async()=>{
    const s=await fixture({tokenDeposit:true});try{
        const p=await s.payment('missing-gas');s.tokenBalances.set(s.key(p.address),200000n);
        const path='/api/admin/payments/'+p.id+'/reconcile';
        let r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'blocked_merchant');assert.match(r.body.reconciliation.rounds[0].error,/merchant gas wallet/);assert.equal(s.sent.length,0);
        s.fees(100000000000n);r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'blocked_merchant');assert.match(r.body.reconciliation.rounds[0].error,/top-up limit/);assert.equal(s.sent.length,0);
        assert.equal(s.tokenBalances.get(s.key(p.address)),200000n);
    }finally{await s.db.close();}
});

test('native dust recovery excludes sponsored gas from the customer amount and reserves separate fee-leg funding',async()=>{
    const s=await fixture();try{
        const p=await s.payment('native-dust');s.balances.set(s.key(p.address),1000n);s.balances.set(s.key(s.merchant.wallet),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile';
        let r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_gas_merchant');
        assert.equal(r.body.reconciliation.rounds[0].received_units,'1000');assert.equal(r.body.reconciliation.rounds[0].fee_units,'5');
        const firstHash=Transaction.from(s.sent[0]).hash;
        const concurrent=await Promise.all([s.request(path,s.token,'POST',{}),s.request(path,s.token,'POST',{})]);assert.equal(s.sent.length,1);assert(concurrent.every(item=>[200,409].includes(item.status)));
        s.mine();for(let i=0;i<7&&r.body.status!=='complete';i++)r=await s.request(path,s.token,'POST',{});
        assert.equal(r.body.status,'complete',r.body.reconciliation.rounds[0].error);assert.equal(s.sent.length,4);
        const txs=s.sent.map(raw=>Transaction.from(raw));assert.equal(txs[0].hash,firstHash);assert.equal(txs[1].value,995n);assert.equal(txs[3].value,5n);
        assert.equal(txs[0].from,s.merchant.wallet);assert.equal(txs[2].from,s.merchant.wallet);assert.equal(txs[2].nonce,1);
        assert.equal(r.body.reconciliation.rounds[0].received_units,'1000');
    }finally{await s.db.close();}
});


test('unused sponsored gas is not treated as another customer deposit or repeatedly funded',async()=>{
    const s=await fixture({actualGas:true});try{
        const p=await s.payment('gas-residue');s.balances.set(s.key(p.address),100n);s.balances.set(s.key(s.merchant.wallet),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile';let r=await s.request(path,s.token,'POST',{});s.mine();
        for(let i=0;i<8&&r.body.status!=='complete';i++)r=await s.request(path,s.token,'POST',{});
        assert.equal(r.body.status,'complete');const carry=BigInt(r.body.reconciliation.rounds[0].native_remainder_units);assert(carry>0n);
        const count=s.sent.length;for(let i=0;i<3;i++){r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'empty');}assert.equal(s.sent.length,count);
        s.balances.set(s.key(p.address),s.balances.get(s.key(p.address))+parseEther('0.1'));
        r=await s.request(path,s.token,'POST',{});assert.equal(r.body.reconciliation.rounds.at(-1).received_units,parseEther('0.1').toString(),'Only new customer funds are charged a platform fee');
    }finally{await s.db.close();}
});


test('failed gas funding requires review and never authorizes a replacement top-up',async()=>{
    const s=await fixture({tokenDeposit:true});try{
        const p=await s.payment('failed-funding');s.tokenBalances.set(s.key(p.address),200000n);s.balances.set(s.key(s.merchant.wallet),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile';let r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_gas_merchant');
        s.receipts.get(Transaction.from(s.sent[0]).hash).status=0;s.mine();
        r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'needs_review');const count=s.sent.length;
        await s.treasury.tick();await s.request(path,s.token,'POST',{});assert.equal(s.sent.length,count);assert.equal(s.tokenBalances.get(s.key(p.address)),200000n);
    }finally{await s.db.close();}
});

test('an expired unsigned funding quote is replaced while signed funding always keeps its original quote',async()=>{
    const s=await fixture({tokenDeposit:true});try{
        const p=await s.payment('expired-funding');s.tokenBalances.set(s.key(p.address),200000n);s.balances.set(s.key(s.merchant.wallet),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile',submit=s.withdrawals.submit;
        s.withdrawals.submit=async()=>{throw Object.assign(Error('Interrupted before signing'),{status:503});};
        let r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'blocked_merchant');const first=r.body.reconciliation.rounds[0].gas_funding.merchant.quote_id;assert.equal(s.sent.length,0);
        s.expire();s.withdrawals.submit=submit;r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_gas_merchant');const second=r.body.reconciliation.rounds[0].gas_funding.merchant.quote_id;assert.notEqual(second,first);assert.equal(s.sent.length,1);
        s.expire();r=await s.request(path,s.token,'POST',{});assert.equal(r.body.reconciliation.rounds[0].gas_funding.merchant.quote_id,second);assert.equal(s.sent.length,1);
        assert.equal((await s.db.prepare('SELECT COUNT(*) count FROM withdrawals WHERE quote_id=?').get(first)).count,0);
    }finally{await s.db.close();}
});

test('gas sponsorship never replaces missing native payment proceeds',async()=>{
    const s=await fixture();try{
        const p=await s.payment('drained-principal');s.balances.set(s.key(p.address),1000n);s.balances.set(s.key(s.merchant.wallet),parseEther('0.01'));
        const path='/api/admin/payments/'+p.id+'/reconcile';let r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'pending_gas_merchant');
        s.balances.set(s.key(p.address),0n);s.mine();r=await s.request(path,s.token,'POST',{});assert.equal(r.body.status,'blocked_merchant');assert.match(r.body.reconciliation.rounds[0].error,/no longer covers recorded proceeds/);assert.equal(s.sent.length,1);
    }finally{await s.db.close();}
});
